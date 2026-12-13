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
