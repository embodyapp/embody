import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Kernel, definePlugin, z, type Principal } from "@embody/core";
import { SqliteStorage } from "@embody/storage";

const principal: Principal = {
  orgId: "org-a",
  actorId: "alice",
  actorType: "human",
  roles: [],
  scopes: ["board:*"],
};
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const schema = z.object({
  title: z.string().min(1),
  listId: z.string(),
});
const legacy = definePlugin({
  id: "board",
  version: "1.0.0",
  entities: {
    card: { schema },
    note: { schema: z.object({ cardId: z.string(), text: z.string() }) },
  },
});
const declared = definePlugin({
  id: "board",
  version: "2.0.0",
  entities: {
    card: {
      schema,
      concurrency: "revision",
      archivable: true,
      ordered: { within: "listId" },
    },
    note: {
      schema: z.object({ cardId: z.string(), text: z.string() }),
      history: { on: "cardId" },
    },
  },
});

async function open(...plugins: Parameters<typeof definePlugin>[0][]) {
  const dir = await mkdtemp(join(tmpdir(), "embody-backfill-"));
  dirs.push(dir);
  const filename = join(dir, "app.sqlite");
  const boot = async (plugin: ReturnType<typeof definePlugin>) => {
    const kernel = new Kernel({ plugins: [plugin], storage: new SqliteStorage({ filename }) });
    await kernel.boot();
    return kernel;
  };
  return { boot, plugins };
}

it("adopts a declaration over existing records: backfills revision, archived, position and sequence", async () => {
  const { boot } = await open();
  const before = await boot(legacy);
  const ids: string[] = [];
  for (const [title, listId] of [
    ["first", "todo"],
    ["second", "todo"],
    ["third", "done"],
  ] as const) {
    const card = (await before.execute(
      "board.card.create",
      { data: { title, listId } },
      principal,
    )) as { id: string };
    ids.push(card.id);
    // Creation order is recovered from `createdAt` (millisecond resolution; ties break by ID).
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  for (const text of ["one", "two"]) {
    await before.execute("board.note.create", { data: { cardId: ids[0], text } }, principal);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await before.stop();

  const kernel = await boot(declared);
  // Without a backfill, the new declaration hides the old records and breaks revisions.
  const hidden = (await kernel.execute("board.card.list", {}, principal)) as unknown[];
  expect(hidden).toHaveLength(0);

  const report = await kernel.backfillEntities("org-a");
  expect(report).toEqual({
    "board.card": { scanned: 3, updated: 3 },
    "board.note": { scanned: 2, updated: 2 },
  });

  const cards = (await kernel.execute("board.card.list", {}, principal)) as {
    id: string;
    data: Record<string, unknown>;
  }[];
  expect(cards.map((card) => card.data["title"]).sort()).toEqual(["first", "second", "third"]);
  expect(cards.map((card) => [card.data["revision"], card.data["archived"]])).toEqual([
    [0, false],
    [0, false],
    [0, false],
  ]);
  // Positions follow creation order within each list, so ordering is preserved.
  const position = (title: string) =>
    cards.find((card) => card.data["title"] === title)!.data["position"] as number;
  expect(position("first")).toBeLessThan(position("second"));
  expect(position("third")).toBeGreaterThan(0);
  // A revision-guarded update works on a migrated record.
  const updated = (await kernel.execute(
    "board.card.update",
    { id: ids[0], expectedRevision: 0, data: { title: "renamed" } },
    principal,
  )) as { data: { revision: number } };
  expect(updated.data.revision).toBe(1);
  // New records continue after the migrated ones.
  const created = (await kernel.execute(
    "board.card.create",
    { data: { title: "fourth", listId: "todo" } },
    principal,
  )) as { data: { position: number } };
  expect(created.data.position).toBeGreaterThan(position("second"));
  // History is sequenced in creation order, and the next entry continues it.
  const notes = (await kernel.execute(
    "board.note.list",
    { filter: { cardId: ids[0] } },
    principal,
  )) as { data: { text: string; sequence: number; authorType: string } }[];
  expect(notes.map((note) => [note.data.text, note.data.sequence])).toEqual([
    ["one", 1],
    ["two", 2],
  ]);
  expect(notes[0]!.data.authorType).toBe("system");
  const next = (await kernel.execute(
    "board.note.create",
    { data: { cardId: ids[0], text: "three" } },
    principal,
  )) as { data: { sequence: number } };
  expect(next.data.sequence).toBe(3);

  // Idempotent: a second run touches nothing, and other organizations are untouched.
  expect(await kernel.backfillEntities("org-a")).toEqual({
    "board.card": { scanned: 4, updated: 0 },
    "board.note": { scanned: 3, updated: 0 },
  });
  expect(await kernel.backfillEntities("org-b")).toEqual({
    "board.card": { scanned: 0, updated: 0 },
    "board.note": { scanned: 0, updated: 0 },
  });
  await kernel.stop();
});

it("reports only entities that declare server-owned fields", async () => {
  const { boot } = await open();
  const kernel = await boot(legacy);
  expect(await kernel.backfillEntities("org-a")).toEqual({});
  await kernel.stop();
});
