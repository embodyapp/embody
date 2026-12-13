import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  assertAcyclic,
  compileEntity,
  compileManifest,
  ConflictError,
  definePlugin,
  HookVetoError,
  Kernel,
  NotFoundError,
  ref,
  refs,
  ValidationError,
  z,
  type EntityRecord,
} from "@embody/core";
import { createTestHarness, type TestHarness } from "../src/index.js";

const tracker = definePlugin(
  {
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
        description: "a work item",
        schema: z.object({
          listId: ref("list"),
          title: z.string().min(1),
          note: z.string().default(""),
          status: z.enum(["todo", "doing", "done", "canceled"]).default("todo"),
          cancellationReason: z.string().nullable().default(null),
          blockerIds: refs("card", { onDelete: "nullify" }).max(100).default([]),
        }),
        display: { title: "title" },
        ordered: { within: "listId" },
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
          clears: { todo: ["cancellationReason"] },
        },
        policy: { transition: { done: { actorType: "human" } } },
      },
      comment: {
        schema: z.object({ cardId: ref("card", { onDelete: "cascade" }), body: z.string().min(1) }),
        history: { on: "cardId" },
      },
    },
  },
  ({ action, beforeUpdate }) => ({
    actions: {
      editComment: action({
        input: z.object({ id: z.uuid() }),
        handler: ({ id }, ctx) => ctx.entities.comment.update(id, { body: "rewritten" }),
      }),
      place: action({
        input: z.object({ id: z.uuid(), position: z.number() }),
        handler: ({ id, position }, ctx) => ctx.entities.card.update(id, { position }),
      }),
      countCards: action({
        input: z.object({ max: z.number().int() }),
        handler: async ({ max }, ctx) => (await ctx.entities.card.listAll({ max })).length,
      }),
    },
    hooks: [
      beforeUpdate("card", async ({ current, patch }, ctx) => {
        expectTypeOf(current.data.revision).toEqualTypeOf<number>();
        expectTypeOf(current.data.position).toEqualTypeOf<number>();
        if (patch.blockerIds !== undefined)
          await assertAcyclic({
            store: ctx.entities.card,
            id: current.id,
            field: "blockerIds",
            next: patch.blockerIds,
          });
      }),
    ],
  }),
);

type Card = EntityRecord<{
  listId: string;
  title: string;
  note: string;
  status: string;
  cancellationReason: string | null;
  blockerIds: string[];
  position: number;
  revision: number;
}>;
type Row = EntityRecord<Record<string, unknown>>;

let harness: TestHarness;
afterEach(async () => harness?.close());

async function setup() {
  harness = await createTestHarness({ plugins: [tracker], tenantId: "org-a" });
  const board = (await harness.call("tracker.board.create", { data: { name: "Launch" } })) as Row;
  const list = (await harness.call("tracker.list.create", {
    data: { boardId: board.id, name: "Doing" },
  })) as Row;
  const card = async (title: string, listId = list.id): Promise<Card> =>
    (await harness.call("tracker.card.create", { data: { listId, title } })) as Card;
  return { board, list, card };
}

const vetoOf = (promise: Promise<unknown>) => harness.veto(() => promise);

describe("patch defaults", () => {
  it("keeps omitted fields with defaults and refuses server-owned fields in generated input", async () => {
    const { card } = await setup();
    const created = await card("Write spec");
    const noted = (await harness.call("tracker.card.update", {
      id: created.id,
      expectedRevision: 0,
      data: { note: "draft" },
    })) as Card;
    const renamed = (await harness.call("tracker.card.update", {
      id: created.id,
      expectedRevision: noted.data.revision,
      data: { title: "Write the spec" },
    })) as Card;
    expect(renamed.data).toMatchObject({ title: "Write the spec", note: "draft", blockerIds: [] });
    for (const data of [{ revision: 9 }, { position: 1 }, { status: "done" }])
      await expect(
        harness.call("tracker.card.update", { id: created.id, expectedRevision: 2, data }),
      ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("references", () => {
  it("refuses records that do not exist in the caller's organization", async () => {
    const { list } = await setup();
    const missing = await vetoOf(
      harness.call("tracker.card.create", {
        data: { listId: "00000000-0000-4000-8000-000000000999", title: "x" },
      }),
    );
    expect(missing.message).toContain("listId: list");
    const otherOrg = harness.as({ ...harness.principal, orgId: "org-b" });
    await expect(
      otherOrg.call("tracker.card.create", { data: { listId: list.id, title: "x" } }),
    ).rejects.toBeInstanceOf(HookVetoError);
  });

  it("restricts, cascades and nullifies on delete", async () => {
    const { board, list, card } = await setup();
    const blocker = await card("Blocker");
    const blocked = await card("Blocked");
    await harness.call("tracker.card.update", {
      id: blocked.id,
      expectedRevision: 0,
      data: { blockerIds: [blocker.id] },
    });
    expect((await vetoOf(harness.call("tracker.list.delete", { id: list.id }))).message).toContain(
      "card records reference it through listId",
    );
    await harness.call("tracker.comment.create", { data: { cardId: blocker.id, body: "note" } });
    await harness.call("tracker.card.delete", { id: blocker.id });
    const after = (await harness.call("tracker.card.get", { id: blocked.id })) as Card;
    expect(after.data.blockerIds).toEqual([]);
    expect(await harness.call("tracker.comment.list", {})).toEqual([]);

    await harness.call("tracker.card.delete", { id: blocked.id });
    const owner = harness.asHuman("owner-1", { roles: ["owner"] });
    await owner.call("tracker.board.delete", { id: board.id });
    expect(await harness.call("tracker.list.list", {})).toEqual([]);
  });

  it("supports cycle checks through the assertAcyclic helper", async () => {
    const { card } = await setup();
    const a = await card("A");
    const b = await card("B");
    await harness.call("tracker.card.update", {
      id: b.id,
      expectedRevision: 0,
      data: { blockerIds: [a.id] },
    });
    const cycle = await vetoOf(
      harness.call("tracker.card.update", {
        id: a.id,
        expectedRevision: 0,
        data: { blockerIds: [b.id] },
      }),
    );
    expect(cycle.message).toContain("cycle");
    const duplicate = await vetoOf(
      harness.call("tracker.card.update", {
        id: a.id,
        expectedRevision: 0,
        data: { blockerIds: [b.id, b.id] },
      }),
    );
    expect(duplicate.message).toContain("more than once");
  });
});

describe("states", () => {
  it("enforces initial states, transitions, required fields, clears and transition policy", async () => {
    const { list, card } = await setup();
    await expect(
      harness.call("tracker.card.create", {
        data: { listId: list.id, title: "x", status: "doing" },
      }),
    ).rejects.toThrow("cannot start in state doing");
    const item = await card("Ship");
    expect(
      (
        await vetoOf(
          harness.call("tracker.card.transition", { id: item.id, to: "done", expectedRevision: 0 }),
        )
      ).message,
    ).toContain("Allowed: doing, canceled");
    expect(
      (
        await vetoOf(
          harness.call("tracker.card.transition", {
            id: item.id,
            to: "canceled",
            expectedRevision: 0,
          }),
        )
      ).message,
    ).toContain("requires cancellationReason");
    const canceled = (await harness.call("tracker.card.transition", {
      id: item.id,
      to: "canceled",
      expectedRevision: 0,
      data: { cancellationReason: "Out of scope" },
    })) as Card;
    expect(canceled.data).toMatchObject({ status: "canceled", cancellationReason: "Out of scope" });
    const reopened = (await harness.call("tracker.card.transition", {
      id: item.id,
      to: "todo",
      expectedRevision: canceled.data.revision,
    })) as Card;
    expect(reopened.data.cancellationReason).toBeNull();
    const doing = (await harness.call("tracker.card.transition", {
      id: item.id,
      to: "doing",
      expectedRevision: reopened.data.revision,
    })) as Card;
    const agentDone = await vetoOf(
      harness.call("tracker.card.transition", {
        id: item.id,
        to: "done",
        expectedRevision: doing.data.revision,
      }),
    );
    expect(agentDone.message).toContain("limited to humans");
    const done = (await harness.asHuman("person-1").call("tracker.card.transition", {
      id: item.id,
      to: "done",
      expectedRevision: doing.data.revision,
    })) as Card;
    expect(done.data.status).toBe("done");
    await expect(
      harness.call("tracker.card.transition", {
        id: item.id,
        to: "done",
        expectedRevision: done.data.revision,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("concurrency", () => {
  it("bumps the revision on every write and refuses stale writes", async () => {
    const { card } = await setup();
    const item = await card("Ship");
    expect(item.data.revision).toBe(0);
    const first = (await harness.call("tracker.card.update", {
      id: item.id,
      expectedRevision: 0,
      data: { note: "a" },
    })) as Card;
    expect(first.data.revision).toBe(1);
    await expect(
      harness.call("tracker.card.update", {
        id: item.id,
        expectedRevision: 0,
        data: { note: "b" },
      }),
    ).rejects.toThrow("changed since you read it");
    await expect(
      harness.call("tracker.card.update", { id: item.id, data: { note: "b" } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("ordering", () => {
  const titles = async (listId: string) =>
    ((await harness.call("tracker.card.list", { filter: { listId } })) as Card[]).map(
      (c) => c.data.title,
    );

  it("appends, moves within and across groups, and rebalances exhausted gaps", async () => {
    const { board, list, card } = await setup();
    const a = await card("A");
    const b = await card("B");
    const c = await card("C");
    expect(await titles(list.id)).toEqual(["A", "B", "C"]);
    await harness.call("tracker.card.move", { id: c.id, beforeId: a.id, expectedRevision: 0 });
    expect(await titles(list.id)).toEqual(["C", "A", "B"]);

    // Adjacent floating-point positions leave no midpoint, so the move must respace the group.
    await harness.call("tracker.place", { id: a.id, position: 1 });
    await harness.call("tracker.place", { id: b.id, position: 1 + Number.EPSILON });
    await harness.call("tracker.place", { id: c.id, position: 0.5 });
    const placed = (await harness.call("tracker.card.get", { id: c.id })) as Card;
    await harness.call("tracker.card.move", {
      id: c.id,
      beforeId: b.id,
      expectedRevision: placed.data.revision,
    });
    expect(await titles(list.id)).toEqual(["A", "C", "B"]);
    const positions = (
      (await harness.call("tracker.card.list", { filter: { listId: list.id } })) as Card[]
    ).map((x) => x.data.position);
    expect(positions).toEqual([2048, 3072, 4096]);

    const other = (await harness.call("tracker.list.create", {
      data: { boardId: board.id, name: "Done" },
    })) as Row;
    const d = await card("D", other.id);
    const fresh = (await harness.call("tracker.card.get", { id: b.id })) as Card;
    await harness.call("tracker.card.move", {
      id: b.id,
      beforeId: null,
      listId: other.id,
      expectedRevision: fresh.data.revision,
    });
    expect(await titles(other.id)).toEqual(["D", "B"]);
    expect(await titles(list.id)).toEqual(["A", "C"]);
    await expect(
      harness.call("tracker.card.move", { id: d.id, beforeId: c.id, expectedRevision: 0 }),
    ).rejects.toThrow("not a record in the destination group");
  });
});

describe("history", () => {
  it("assigns sequence and authorship and refuses edits and deletes", async () => {
    const { card } = await setup();
    const item = await card("Ship");
    const person = harness.asHuman("person-1");
    const first = (await person.call("tracker.comment.create", {
      data: { cardId: item.id, body: "one", authorId: "spoofed", sequence: 99 },
    })) as Row;
    const second = (await harness.call("tracker.comment.create", {
      data: { cardId: item.id, body: "two" },
    })) as Row;
    expect(first.data).toMatchObject({ sequence: 1, authorId: "person-1", authorType: "human" });
    expect(second.data).toMatchObject({ sequence: 2, authorId: "test-agent", authorType: "agent" });
    await expect(
      harness.call("tracker.comment.update", { id: first.id, data: {} }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(harness.call("tracker.comment.delete", { id: first.id })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await vetoOf(harness.call("tracker.editComment", { id: first.id }))).message).toContain(
      "append-only",
    );
  });
});

describe("archiving", () => {
  it("hides archived records, locks children and restores", async () => {
    const { board } = await setup();
    const archived = (await harness.call("tracker.board.archive", { id: board.id })) as Row;
    expect(archived.data["archived"]).toBe(true);
    expect(await harness.call("tracker.board.list", {})).toEqual([]);
    expect(await harness.call("tracker.board.list", { includeArchived: true })).toHaveLength(1);
    const locked = await vetoOf(
      harness.call("tracker.list.create", { data: { boardId: board.id, name: "Later" } }),
    );
    expect(locked.message).toContain("is archived");
    await expect(harness.call("tracker.board.archive", { id: board.id })).rejects.toBeInstanceOf(
      ConflictError,
    );
    await harness.call("tracker.board.restore", { id: board.id });
    await harness.call("tracker.list.create", { data: { boardId: board.id, name: "Later" } });
  });
});

describe("policy and listAll", () => {
  it("applies delete policy and refuses truncated full reads", async () => {
    const { board, card } = await setup();
    expect(
      (await vetoOf(harness.call("tracker.board.delete", { id: board.id }))).message,
    ).toContain("humans with the owner role");
    for (const title of ["A", "B", "C"]) await card(title);
    expect(await harness.call("tracker.countCards", { max: 3 })).toBe(3);
    await expect(harness.call("tracker.countCards", { max: 2 })).rejects.toBeInstanceOf(
      ConflictError,
    );
  });
});

describe("manifest and boot", () => {
  it("describes generated actions and declarations", () => {
    const manifest = compileManifest([tracker]);
    expect(Object.keys(manifest.actions)).toEqual(
      expect.arrayContaining([
        "tracker.card.transition",
        "tracker.card.move",
        "tracker.board.archive",
        "tracker.board.restore",
      ]),
    );
    expect(manifest.actions["tracker.comment.update"]).toBeUndefined();
    expect(manifest.actions["tracker.comment.delete"]).toBeUndefined();
    expect(manifest.actions["tracker.card.transition"]?.description).toContain(
      "canceled requires cancellationReason",
    );
    expect(manifest.actions["tracker.board.delete"]?.description).toContain(
      "Only humans with the owner role",
    );
    expect(manifest.entities["tracker.card"]?.declarations).toMatchObject({
      concurrency: "revision",
      ordered: { within: "listId" },
      serverFields: ["revision", "position"],
      references: [
        { field: "listId", to: "list", many: false, onDelete: "restrict" },
        { field: "blockerIds", to: "card", many: true, onDelete: "nullify" },
      ],
    });
    expect(manifest.entities["tracker.card"]?.indexes).toEqual(["listId", "status"]);
    expect(manifest.entities["tracker.board"]?.declarations).not.toHaveProperty("references");
  });

  it("rejects invalid declarations", async () => {
    const entity = (definition: object) => () =>
      compileEntity("p", "e", {
        schema: z.object({ status: z.string(), revision: z.number() }),
        ...definition,
      });
    expect(entity({ concurrency: "revision" })).toThrow("server-owned");
    expect(entity({ states: { field: "status", transitions: {} } })).toThrow("string enum");
    const kernel = new Kernel({
      plugins: [
        {
          id: "p",
          version: "1.0.0",
          entities: { e: { schema: z.object({ other: ref("missing") }) } },
        },
      ],
      storage: { ensureSchema: () => Promise.resolve(), close: () => Promise.resolve() },
    });
    await expect(kernel.boot()).rejects.toThrow("references unknown entity missing");
  });
});

it("generated write actions return the record as stored after its hooks", async () => {
  const counted = definePlugin({
    id: "counted",
    version: "1.0.0",
    entities: {
      item: {
        schema: z.object({
          status: z.enum(["open", "closed"]).default("open"),
          touches: z.number().int().default(0),
        }),
        concurrency: "revision",
        states: { field: "status", transitions: { open: ["closed"], closed: ["open"] } },
      },
    },
    hooks: {
      // An after-hook that changes the same record again (like a counter).
      "counted.item.afterUpdate": async (payload, ctx) => {
        const { current, updated } = payload as {
          current: { data: { touches: number } };
          updated: { id: string; data: { touches: number } };
        };
        if (updated.data.touches !== current.data.touches) return;
        await (
          ctx.entities["item"] as unknown as {
            update(id: string, data: object): Promise<unknown>;
          }
        ).update(updated.id, { touches: updated.data.touches + 1 });
      },
    },
  });
  const harness = await createTestHarness({ plugins: [counted] });
  try {
    const item = (await harness.call("counted.item.create", { data: {} })) as {
      id: string;
      data: { revision: number };
    };
    const closed = (await harness.call("counted.item.transition", {
      id: item.id,
      to: "closed",
      expectedRevision: item.data.revision,
    })) as { data: { revision: number; touches: number } };
    expect(closed.data).toMatchObject({ revision: 2, touches: 1 });
    // The returned revision is current, so it can be used for the next write.
    await harness.call("counted.item.transition", {
      id: item.id,
      to: "open",
      expectedRevision: closed.data.revision,
    });
  } finally {
    await harness.close();
  }
});
