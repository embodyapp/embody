import { afterEach, expect, it } from "vitest";
import { definePlugin, ref, z, type Principal } from "@embody/core";
import {
  collection,
  documentViewResource,
  parseGenUiEvent,
  type DocumentViewProps,
} from "@embody/genui";
import { resolveGenUiPayload } from "@embody/genui/payload";
import type { GenUiDocument, GenUiNode } from "@embody/genui/document";
import { createAppHost, defineApp, type AppHostRuntime } from "../src/index.js";

const tracker = definePlugin({
  id: "tracker",
  version: "1.0.0",
  entities: {
    list: { schema: z.object({ name: z.string().min(1) }), ordered: true },
    card: {
      schema: z.object({
        listId: ref("list"),
        title: z.string().min(1),
        status: z.enum(["todo", "doing", "canceled"]).default("todo"),
        reason: z.string().nullable().default(null),
      }),
      display: { title: "title" },
      concurrency: "revision",
      ordered: { within: "listId" },
      states: {
        field: "status",
        transitions: { todo: ["doing", "canceled"], doing: ["todo"], canceled: ["todo"] },
        requires: { canceled: ["reason"] },
      },
    },
    comment: {
      schema: z.object({ cardId: ref("card", { onDelete: "cascade" }), body: z.string().min(1) }),
      display: { title: "body" },
      history: { on: "cardId" },
    },
  },
});
const principal: Principal = {
  orgId: "org",
  actorId: "person",
  actorType: "human",
  roles: [],
  scopes: ["tracker:*", "views:*"],
};
const runtimes: AppHostRuntime[] = [];
afterEach(async () => Promise.all(runtimes.splice(0).map((runtime) => runtime.stop())));

async function start(): Promise<AppHostRuntime> {
  const runtime = await createAppHost(
    defineApp({
      appId: "boards",
      version: "1.0.0",
      plugins: [tracker],
      views: {
        board: collection({
          entity: "card",
          groupBy: "listId",
          layout: "columns",
          card: { badges: ["status"] },
        }),
        pipeline: collection({ entity: "tracker.card", groupBy: "status", layout: "columns" }),
      },
      theme: { accent: "#0055ff", radius: "6px" },
    }),
    {
      env: { NODE_ENV: "development", DATABASE_FILE: ":memory:" },
      developmentPrincipal: principal,
    },
  );
  runtimes.push(runtime);
  return runtime;
}
const call = (runtime: AppHostRuntime, target: string, input: unknown) =>
  runtime.kernel.execute(target, input, { principal });

function nodes(node: GenUiNode): GenUiNode[] {
  const children = "children" in node ? node.children : node.type === "list" ? node.items : [];
  return [node, ...children.flatMap(nodes)];
}
function find(document: GenUiDocument, test: (node: GenUiNode) => boolean): GenUiNode {
  const found = nodes(document.root).find(test);
  if (!found) throw new Error("Node not found");
  return found;
}
/** Submits a form or invokes a button exactly as the browser runtime does. */
async function submit(
  runtime: AppHostRuntime,
  view: DocumentViewProps,
  id: string,
  values: Record<string, string> = {},
): Promise<unknown> {
  const document = view.document as GenUiDocument;
  const payload = resolveGenUiPayload(view.bindings[id], values);
  const input = parseGenUiEvent(document, id, payload, { callableTargets: view.targets });
  const node = find(
    document,
    (item) =>
      (item.type === "form" && item.id === id) ||
      (item.type === "actions" && item.actions.some((action) => action.id === id)),
  );
  const target =
    node.type === "form"
      ? node.event.target
      : node.type === "actions"
        ? node.actions.find((action) => action.id === id)!.event.target
        : "";
  return call(runtime, target, input);
}

it("generates entity and collection views with inferred targets in the manifest", async () => {
  const runtime = await start();
  const views = runtime.manifest.views!;
  expect(Object.keys(views).sort()).toEqual([
    "board",
    "card-records",
    "comment-records",
    "list-records",
    "pipeline",
  ]);
  expect(runtime.manifest.actions["views.board"]?.presentation).toEqual({ view: "board" });
  expect(runtime.manifest.actions["views.cardDetail"]?.effect).toBe("read");
  expect(views["board"]!.callableTargets).toEqual(
    expect.arrayContaining([
      "views.board",
      "views.cardDetail",
      "tracker.card.move",
      "tracker.card.transition",
      "tracker.comment.create",
    ]),
  );
  expect(documentViewResource({ accent: "#0055ff" }).text).toContain(
    "main .genui-view button{background:#0055ff",
  );
  expect(() => documentViewResource({ accent: "red;}body{display:none" })).toThrow(/Theme/);
});

it("collection controls move cards between lists and through states", async () => {
  const runtime = await start();
  const listView = (await call(runtime, "views.listList", {})) as DocumentViewProps;
  const addList = find(listView.document as GenUiDocument, (node) => node.type === "form");
  const nameField = find(
    listView.document as GenUiDocument,
    (node) => node.type === "field" && node.label === "Name",
  );
  if (addList.type !== "form" || nameField.type !== "field") throw new Error("form expected");
  await submit(runtime, listView, addList.id, { [nameField.id]: "Todo" });
  const done = (await call(runtime, "tracker.list.create", { data: { name: "Done" } })) as {
    id: string;
  };
  const todo = ((await call(runtime, "tracker.list.list", {})) as { id: string }[]).find(
    (list) => list.id !== done.id,
  )!;
  const card = (await call(runtime, "tracker.card.create", {
    data: { listId: todo.id, title: "Write docs" },
  })) as { id: string };

  const board = (await call(runtime, "views.board", {})) as DocumentViewProps;
  expect(board.read).toEqual({ target: "views.board", input: {} });
  const move = find(
    board.document as GenUiDocument,
    (node) => node.type === "form" && node.label === "Move",
  );
  if (move.type !== "form") throw new Error("form expected");
  const select = move.children[0]!;
  if (select.type !== "select") throw new Error("select expected");
  await submit(runtime, board, move.id, { [select.id]: done.id });
  expect(await call(runtime, "tracker.card.get", { id: card.id })).toMatchObject({
    data: { listId: done.id },
  });

  const pipeline = (await call(runtime, "views.pipeline", {})) as DocumentViewProps;
  const cancel = find(
    pipeline.document as GenUiDocument,
    (node) => node.type === "form" && node.label === "Move to Canceled",
  );
  if (cancel.type !== "form") throw new Error("form expected");
  const reason = cancel.children[0]!;
  if (reason.type !== "field") throw new Error("field expected");
  // The state's required field is enforced by the declaration, not only by the form.
  await expect(submit(runtime, pipeline, cancel.id, { [reason.id]: "" })).rejects.toThrow(/reason/);
  await submit(runtime, pipeline, cancel.id, { [reason.id]: "Out of scope" });
  expect(await call(runtime, "tracker.card.get", { id: card.id })).toMatchObject({
    data: { status: "canceled", reason: "Out of scope" },
  });
});

it("the detail view shows related history and adds to it", async () => {
  const runtime = await start();
  const list = (await call(runtime, "tracker.list.create", { data: { name: "Todo" } })) as {
    id: string;
  };
  const card = (await call(runtime, "tracker.card.create", {
    data: { listId: list.id, title: "Write docs" },
  })) as { id: string };
  const detail = (await call(runtime, "views.cardDetail", {
    id: card.id,
    back: "views.board",
  })) as DocumentViewProps;
  expect(detail.read).toEqual({
    target: "views.cardDetail",
    input: { id: card.id, back: "views.board" },
  });
  const document = detail.document as GenUiDocument;
  expect(
    find(document, (node) => node.type === "keyValue" && node.label === "List Id"),
  ).toMatchObject({ value: "Todo" });
  const add = find(document, (node) => node.type === "form" && node.label === "Add comment");
  if (add.type !== "form") throw new Error("form expected");
  const body = add.children[0]!;
  if (body.type !== "field") throw new Error("field expected");
  await submit(runtime, detail, add.id, { [body.id]: "Looks good" });
  const refreshed = (await call(runtime, "views.cardDetail", { id: card.id })) as DocumentViewProps;
  expect(JSON.stringify(refreshed.document)).toContain("Looks good");
  const back = find(
    refreshed.document as GenUiDocument,
    (node) => node.type === "actions" && node.actions.some((action) => action.label === "Back"),
  );
  expect(back).toMatchObject({ actions: [{ event: { target: "views.cardList" } }] });
});
