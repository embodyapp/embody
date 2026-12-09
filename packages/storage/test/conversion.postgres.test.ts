import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConversionError, PostgresStorage, type ConversionPlan } from "../src/index.js";

const connectionString = process.env["EMBODY_POSTGRES_URL"]?.trim() || undefined;
if (process.env["EMBODY_POSTGRES_REQUIRED"] === "true" && !connectionString)
  throw new Error("Mandatory PostgreSQL suite requires EMBODY_POSTGRES_URL");
const describePostgres = connectionString === undefined ? describe.skip : describe;
let storage: PostgresStorage | undefined;

beforeAll(async () => {
  if (connectionString === undefined) return;
  storage = new PostgresStorage({ connectionString });
  if (process.env["EMBODY_POSTGRES_SKIP_SCHEMA"] !== "true") await storage.ensureSchema();
});
afterAll(async () => {
  await storage?.close();
});

type Card = Record<string, unknown>;
const TYPE = "kanban.card";
/** Not idempotent on purpose: converting a record twice would show as n = 2. */
const rename = {
  id: "title-to-name",
  apply: (data: Card) => {
    const { title, ...rest } = data;
    return { ...rest, name: title, n: Number(data["n"] ?? 0) + 1 };
  },
};
const plan = (orgId: string, overrides: Partial<ConversionPlan> = {}): ConversionPlan => ({
  runId: `dep_${randomUUID().replaceAll("-", "")}`,
  orgId,
  entityType: TYPE,
  steps: [rename],
  ...overrides,
});

async function seed(orgId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  await storage!.transaction(orgId, async (tx) => {
    for (let i = 0; i < count; i++) {
      const record = await tx.entities.create(orgId, TYPE, { data: { title: `card ${i}` } });
      ids.push(record.id);
    }
  });
  return ids;
}
const live = (orgId: string) =>
  storage!.transaction(orgId, async (tx) => {
    const records = await tx.entities.list<Card>(orgId, TYPE, { limit: 100 });
    return Object.fromEntries(records.map((record) => [record.id, record.data]));
  });

describePostgres("entity conversions on PostgreSQL", { timeout: 60_000 }, () => {
  it("converts more records than one batch, once each, and leaves other types alone", async () => {
    const org = `org-${randomUUID()}`;
    const ids = await seed(org, 25);
    await storage!.transaction(org, (tx) =>
      tx.entities.create(org, "kanban.other", { data: { title: "untouched" } }),
    );
    const p = plan(org);
    expect(await storage!.conversions.stage(p, { batchSize: 7 })).toMatchObject({
      state: "ready",
      staged: 25,
    });
    // Staging does not change what the previous release reads.
    expect(Object.values(await live(org)).every((data) => "title" in data)).toBe(true);
    expect(await storage!.conversions.apply(p)).toEqual({
      applied: true,
      converted: 25,
      replay: false,
    });
    const after = await live(org);
    expect(Object.keys(after).sort()).toEqual([...ids].sort());
    for (const data of Object.values(after))
      expect(data).toMatchObject({ name: expect.stringMatching(/^card /), n: 1 });
    expect(Object.values(after).some((data) => "title" in data)).toBe(false);
    const other = await storage!.transaction(org, (tx) =>
      tx.entities.list<Card>(org, "kanban.other"),
    );
    expect(other[0]!.data).toEqual({ title: "untouched" });
    // A replay converts nothing again.
    expect(await storage!.conversions.apply(p)).toMatchObject({ applied: true, replay: true });
    await storage!.conversions.discard(p);
    expect(await storage!.conversions.stage(p)).toMatchObject({ state: "applied", staged: 0 });
    expect(Object.values(await live(org)).every((data) => data["n"] === 1)).toBe(true);
  });

  it("a conversion that fails halfway leaves live data unchanged, and a retry converts each record once", async () => {
    const org = `org-${randomUUID()}`;
    await seed(org, 20);
    const before = await live(org);
    let calls = 0;
    const flaky = {
      ...rename,
      apply: (data: Card) => {
        calls += 1;
        if (calls === 13) throw new Error("boom: secret provider detail");
        return rename.apply(data);
      },
    };
    const p = plan(org, { steps: [flaky] });
    await expect(storage!.conversions.stage(p, { batchSize: 5 })).rejects.toThrow(ConversionError);
    await expect(storage!.conversions.stage(p, { batchSize: 5 })).resolves.toMatchObject({
      state: "ready",
    });
    // Live data is the old shape until apply, even after a failure and a resumed run.
    expect(await live(org)).toEqual(before);
    expect(await storage!.conversions.apply(p)).toMatchObject({ applied: true, converted: 20 });
    for (const data of Object.values(await live(org))) expect(data["n"]).toBe(1);
  });

  it("a failure is a ConversionError that never carries the author's error text", async () => {
    const org = `org-${randomUUID()}`;
    await seed(org, 1);
    const p = plan(org, {
      steps: [
        {
          id: "bad",
          apply: () => {
            throw new Error("secret provider detail");
          },
        },
      ],
    });
    const error = await storage!.conversions.stage(p).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConversionError);
    expect(String((error as Error).message)).not.toContain("secret");
  });

  it("records written while staging are converted, none are lost or left in the old shape", async () => {
    const org = `org-${randomUUID()}`;
    const ids = await seed(org, 12);
    const p = plan(org);
    await storage!.conversions.stage(p, { batchSize: 5 });
    // The previous release keeps serving: edit one staged record, delete one, add one.
    const created = await storage!.transaction(org, async (tx) => {
      await tx.entities.update(org, TYPE, ids[0]!, { data: { title: "edited after staging" } });
      await tx.entities.delete(org, TYPE, ids[1]!);
      return tx.entities.create(org, TYPE, { data: { title: "added after staging" } });
    });
    expect(await storage!.conversions.apply(p)).toMatchObject({ applied: true, converted: 12 });
    const after = await live(org);
    expect(Object.keys(after)).toHaveLength(12);
    expect(after[ids[1]!]).toBeUndefined();
    expect(after[ids[0]!]).toMatchObject({ name: "edited after staging", n: 1 });
    expect(after[created.id]).toMatchObject({ name: "added after staging", n: 1 });
    expect(Object.values(after).every((data) => !("title" in data) && data["n"] === 1)).toBe(true);
  });

  it("asks to stage again instead of holding the write lock when too much changed", async () => {
    const org = `org-${randomUUID()}`;
    const ids = await seed(org, 10);
    const p = plan(org);
    await storage!.conversions.stage(p);
    await storage!.transaction(org, async (tx) => {
      for (const id of ids.slice(0, 6))
        await tx.entities.update(org, TYPE, id, { data: { title: "x" } });
    });
    expect(await storage!.conversions.apply(p, { maxChanges: 3 })).toEqual({
      applied: false,
      reason: "TOO_MANY_CHANGES",
    });
    await storage!.conversions.stage(p);
    expect(await storage!.conversions.apply(p, { maxChanges: 3 })).toMatchObject({ applied: true });
  });

  it("refuses to apply before every record was staged, and to reuse a run ID for another run", async () => {
    const org = `org-${randomUUID()}`;
    await seed(org, 10);
    const p = plan(org);
    await storage!.conversions.stage(p, { batchSize: 3, deadlineMs: 0 });
    expect(await storage!.conversions.apply(p)).toEqual({ applied: false, reason: "NOT_READY" });
    await expect(
      storage!.conversions.stage({ ...p, steps: [{ ...rename, id: "other" }] }),
    ).rejects.toThrow(/different run/);
  });

  it("runs per workspace, and an abandoned run leaves nothing behind", async () => {
    const a = `org-${randomUUID()}`;
    const b = `org-${randomUUID()}`;
    await seed(a, 3);
    await seed(b, 3);
    const p = plan(a);
    await storage!.conversions.stage(p);
    await storage!.conversions.abandon(p);
    expect(Object.values(await live(a)).every((data) => "title" in data)).toBe(true);
    const q = plan(b);
    await storage!.conversions.stage(q);
    await storage!.conversions.apply(q);
    expect(Object.values(await live(a)).every((data) => "title" in data)).toBe(true);
    expect(Object.values(await live(b)).every((data) => "name" in data)).toBe(true);
  });

  it("purges unapplied runs by prefix and keeps applied ones", async () => {
    const org = `org-${randomUUID()}`;
    await seed(org, 4);
    const prefix = `dep_${randomUUID().replaceAll("-", "")}.`;
    const dropped = plan(org, { runId: `${prefix}kanban.card.up` });
    await storage!.conversions.stage(dropped);
    await storage!.conversions.purge(org, prefix);
    // The purged run starts over: nothing was staged, so it stages everything again.
    expect(await storage!.conversions.stage(dropped)).toMatchObject({ staged: 4 });
    expect(await storage!.conversions.apply(dropped)).toMatchObject({ applied: true });
    await storage!.conversions.purge(org, prefix);
    expect(await storage!.conversions.apply(dropped)).toMatchObject({
      applied: true,
      replay: true,
    });
    expect(Object.values(await live(org)).every((data) => data["n"] === 1)).toBe(true);
  });

  it("reverses a conversion, keeping records written since", async () => {
    const org = `org-${randomUUID()}`;
    await seed(org, 4);
    const up = plan(org);
    await storage!.conversions.stage(up);
    await storage!.conversions.apply(up);
    await storage!.transaction(org, (tx) =>
      tx.entities.create(org, TYPE, { data: { name: "written under the new version", n: 1 } }),
    );
    const down = plan(org, {
      steps: [
        {
          id: "title-to-name",
          apply: (data: Card) => {
            const { name, n, ...rest } = data;
            return { ...rest, title: name, n: Number(n) - 1 };
          },
        },
      ],
    });
    await storage!.conversions.stage(down);
    expect(await storage!.conversions.apply(down)).toMatchObject({ applied: true, converted: 5 });
    const after = Object.values(await live(org));
    expect(after).toHaveLength(5);
    expect(after.every((data) => "title" in data && !("name" in data))).toBe(true);
    expect(after.map((data) => data["title"])).toContain("written under the new version");
  });
});
