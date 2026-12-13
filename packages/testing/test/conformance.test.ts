import { expect, it } from "vitest";
import { definePlugin, ref, z } from "@embody/core";
import { runConformance } from "../src/index.js";

const tracker = definePlugin({
  id: "tracker",
  version: "1.0.0",
  entities: {
    board: {
      schema: z.object({ name: z.string().min(1) }),
      archivable: { locksChildren: true },
      policy: { delete: { actorType: "human", role: "owner" } },
    },
    list: {
      schema: z.object({ boardId: ref("board", { onDelete: "cascade" }), name: z.string() }),
      ordered: { within: "boardId" },
    },
    card: {
      schema: z.object({
        listId: ref("list"),
        title: z.string().min(1),
        status: z.enum(["todo", "doing", "done", "canceled"]).default("todo"),
        cancellationReason: z.string().nullable().default(null),
      }),
      concurrency: "revision",
      states: {
        field: "status",
        transitions: {
          todo: ["doing", "canceled"],
          doing: ["todo", "done", "canceled"],
          done: ["doing"],
          canceled: ["todo"],
        },
        initial: ["todo"],
        requires: { canceled: ["cancellationReason"] },
      },
    },
    comment: {
      schema: z.object({ cardId: ref("card", { onDelete: "cascade" }), body: z.string().min(1) }),
      history: { on: "cardId" },
    },
  },
});

it("generates passing checks for every declared rule", async () => {
  const report = await runConformance([tracker]);
  expect(report.results.filter((result) => result.status === "fail")).toEqual([]);
  const names = report.results.map((result) => result.name);
  for (const expected of [
    "tracker.card states: todo → done is refused",
    "tracker.card states: doing → done is allowed",
    "tracker.card states: entering canceled requires cancellationReason",
    "tracker.card states: creating in doing is refused",
    "tracker.card reference listId: a missing tracker.list is refused",
    "tracker.card reference listId: onDelete restrict",
    "tracker.list reference boardId: onDelete cascade",
    "tracker.card concurrency: a stale expectedRevision is refused",
    "tracker.comment history: records cannot be changed or deleted",
    "tracker.board archivable: archived records leave the default list",
    "tracker.list ordered: move places a record before another",
    'tracker.board policy delete: {"actorType":"human","role":"owner"}',
  ])
    expect(names).toContain(expected);
  expect(report.passed).toBeGreaterThan(30);
});

it("reports a rule a hook breaks and skips entities it cannot sample", async () => {
  const broken = definePlugin({
    id: "broken",
    version: "1.0.0",
    entities: {
      task: {
        schema: z.object({ status: z.enum(["open", "closed"]).default("open") }),
        states: { field: "status", transitions: { open: ["closed"], closed: [] } },
      },
      odd: { schema: z.object({ code: z.string().regex(/^[A-Z]{3}$/) }) },
    },
    hooks: {
      // A hook that forbids what the declaration allows.
      "broken.task.beforeUpdate": () => {
        throw new Error("Tasks are frozen");
      },
    },
  });
  const report = await runConformance([broken]);
  expect(report.results).toContainEqual(
    expect.objectContaining({
      name: "broken.task states: open → closed is allowed",
      status: "fail",
    }),
  );
  expect(report.results).toContainEqual(
    expect.objectContaining({ name: "broken.odd sample: a record can be created", status: "skip" }),
  );
});

it("skips samples an app's own rules refuse, and orders records in a null group", async () => {
  const strict = definePlugin({
    id: "strict",
    version: "1.0.0",
    entities: {
      board: { schema: z.object({ name: z.string().min(1) }) },
      card: {
        schema: z.object({
          boardId: ref("board"),
          parentId: ref("card").nullable().default(null),
          lane: z.string().nullable().default(null),
        }),
        ordered: { within: "lane" },
      },
    },
    hooks: {
      // App rule stricter than the declaration: a parent card must be on the same board.
      "strict.card.beforeCreate": async (payload, ctx) => {
        const { data } = payload as { data: { boardId: string; parentId: string | null } };
        if (data.parentId === null) return;
        const store = ctx.entities["card"] as unknown as {
          get(id: string): Promise<{ data: { boardId: string } }>;
        };
        if ((await store.get(data.parentId)).data.boardId !== data.boardId)
          throw new Error("Parent must be on the same board");
      },
    },
  });
  const report = await runConformance([strict]);
  expect(report.results).toContainEqual(
    expect.objectContaining({
      name: "strict.card reference parentId: onDelete restrict",
      status: "skip",
    }),
  );
  expect(report.results).toContainEqual(
    expect.objectContaining({
      name: "strict.card ordered: move places a record before another",
      status: "pass",
    }),
  );
  expect(report.failed).toBe(0);
});

it("creates samples in states that require fields when every state is an initial state", async () => {
  const tickets = definePlugin({
    id: "tickets",
    version: "1.0.0",
    entities: {
      ticket: {
        schema: z.object({
          status: z.enum(["open", "closed"]).default("open"),
          reason: z.string().nullable().default(null),
        }),
        concurrency: "revision",
        // No `initial`: a ticket may also be created closed, with its reason.
        states: {
          field: "status",
          transitions: { open: ["closed"], closed: ["open"] },
          requires: { closed: ["reason"] },
          clears: { open: ["reason"] },
        },
      },
    },
  });
  const report = await runConformance([tickets]);
  expect(report.results).toContainEqual(
    expect.objectContaining({
      name: "tickets.ticket states: closed → open is allowed",
      status: "pass",
    }),
  );
  expect(report.failed).toBe(0);
});
