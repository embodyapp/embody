import { afterEach, expect, it } from "vitest";
import { MemoryGatewayStore, type GatewayStore } from "@embody/gateway";
import { startWorkspaceGateway } from "../src/runtime.js";
import { appService, catalog, issue, notesApp, TEST_ISSUER, type Cleanup } from "./fixtures.js";

// A published app runs outside the gateway's process: here, an app server on loopback.
const ws = "ws_remote0001";
const key = Buffer.alloc(32, 5);
const cleanup: Cleanup = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function setup(remoteApps?: "https" | "any") {
  const store: GatewayStore = new MemoryGatewayStore({
    credentials: {},
    allowPrivateEndpoints: true,
  });
  await store.createWorkspace(ws);
  const server = await appService(cleanup, notesApp(), key);
  const gateway = await startWorkspaceGateway({
    workspaceId: ws,
    issuer: TEST_ISSUER,
    store,
    signingKey: key,
    port: 0,
    host: "127.0.0.1",
    apps: [],
    ...(remoteApps ? { remoteApps } : {}),
  });
  cleanup.push(() => gateway.stop());
  const appId = "app_remote00001";
  await catalog(store, ws, appId, server.registration());
  const { token } = await issue(store, ws, { apps: [appId], scopes: ["notes:*"] });
  const call = async (target: string, input: object = {}) => {
    const response = await fetch(`${gateway.workspaceUrl}/api/execute/notes/${target}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const body: unknown = await response.json();
    return { status: response.status, body };
  };
  return { call, store, appId, server };
}

it("reaches an app that runs elsewhere when its endpoint is in the catalog", async () => {
  const { call, store, appId } = await setup("any");
  expect((await call("notes.seed")).body).toEqual({ created: 3 });
  expect((await call("notes.note.list")).body).toHaveLength(3);
  // The app's outbox ran before the call returned: the published note has its receipt.
  const published = (await call("notes.publish", { title: "Remote" })).body as { id: string };
  expect(published).toMatchObject({ status: "published" });
  const receipts = (await call("notes.receipt.list")).body as { data: { noteId: string } }[];
  expect(receipts.map((r) => r.data.noteId)).toEqual([published.id]);
  // Once the catalog entry is deleted, the gateway no longer goes there.
  const app = (await store.snapshot(ws))!.apps.find((a) => a.appId === appId)!;
  await store.putApp({ ...app, state: "deleted" }, app.revision);
  expect((await call("notes.note.list")).status).toBeGreaterThanOrEqual(400);
});

it("reaches apps outside the process only over HTTPS by default", async () => {
  const { call } = await setup();
  expect((await call("notes.note.list")).status).toBeGreaterThanOrEqual(500);
});
