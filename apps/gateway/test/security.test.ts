import { afterEach, expect, it } from "vitest";
import {
  appKeyBytes,
  issueGatewayToken,
  MemoryGatewayStore,
  MemoryReleaseStore,
  type CatalogSource,
  type GatewayStore,
} from "@embody/gateway";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { startWorkspaceGateway } from "../src/runtime.js";
import { DEFAULT_CATALOG_IDS } from "../src/catalog.js";
import {
  appService,
  catalog,
  directoryApp,
  issue,
  notesApp,
  sqliteStorage,
  TEST_ISSUER,
  type Cleanup,
} from "./fixtures.js";

const ws = "ws_secure0001";
const key = Buffer.from("s".repeat(64));
const directoryId = DEFAULT_CATALOG_IDS["admin"]!;
const cleanup: Cleanup = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** The catalog cache's source over the memory store, counting what it reads. */
function memorySource(store: GatewayStore) {
  const reads = { probes: 0, documents: 0 };
  const source: CatalogSource = {
    async revision(id) {
      reads.probes++;
      return (await store.snapshot(id))?.workspace.revision ?? null;
    },
    async index(id) {
      return (await store.snapshot(id))!.apps.map((a) => ({ id: a.appId, revision: a.revision }));
    },
    async apps(id, ids) {
      reads.documents += ids.length;
      return (await store.snapshot(id))!.apps.filter((a) => ids.includes(a.appId));
    },
  };
  return { source, reads };
}

/**
 * Two remote apps (`notes`, `tasks`) and, bundled in the gateway's process, the directory app
 * (`admin`), plus optional filler apps that are catalogued but never called.
 */
async function setup(options: { cached?: boolean; apps?: number } = {}) {
  const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
  await store.createWorkspace(ws);
  const servers = [];
  for (const name of ["notes", "tasks"])
    servers.push(await appService(cleanup, notesApp(name), key));
  const memory = memorySource(store);
  const releases = new MemoryReleaseStore();
  const gateway = await startWorkspaceGateway({
    workspaceId: ws,
    issuer: TEST_ISSUER,
    store,
    signingKey: key,
    port: 0,
    host: "127.0.0.1",
    remoteApps: "any",
    releases,
    ...(options.cached ? { catalogSource: memory.source } : {}),
    apps: [{ definition: directoryApp(), storage: await sqliteStorage(cleanup, "admin") }],
  });
  cleanup.push(() => gateway.stop());
  const ids: string[] = [];
  for (const [index, server] of servers.entries()) {
    const appId = `app_secure${String(index).padStart(5, "0")}`;
    ids.push(appId);
    await catalog(store, ws, appId, server.registration());
  }
  // Extra catalogued apps (never called), for directory mode and paging.
  for (let i = 0; i < (options.apps ?? 0); i++) {
    const appId = `app_filler${String(i).padStart(5, "0")}`;
    ids.push(appId);
    const endpoint = `http://127.0.0.1:${20000 + i}`;
    await catalog(store, ws, appId, {
      protocolVersion: 1,
      appId: `filler-${String(i).padStart(3, "0")}`,
      version: "0.1.0",
      endpoint,
      healthCheckUrl: `${endpoint}/health`,
      manifest: {
        protocolVersion: 1,
        plugins: [{ id: "filler", version: "0.1.0" }],
        entities: {},
        eventSubscriptions: [],
        actions: {
          [`filler.ping${i}`]: {
            generated: false,
            effect: "read",
            inputSchema: { type: "object", properties: {} },
          },
        },
      },
    });
  }
  const credential = (pinned: string[] = []) =>
    issue(store, ws, {
      apps: [directoryId, ...ids],
      roles: ["app-caller", "operator"],
      scopes: ["*", "notes:*", "tasks:*", "filler:*", "admin:*", "catalog:*"],
      ...(pinned.length ? { metadata: { pinnedApps: pinned } } : {}),
    });
  const { token, credential: record } = await credential();
  const call = async (app: string, target: string, input: object = {}, bearer = token) => {
    const response = await fetch(`${gateway.workspaceUrl}/api/execute/${app}/${target}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json().catch((): unknown => null) };
  };
  return { gateway, store, servers, token, record, call, memory, credential, ids };
}

it("signs every call with the target app's own key, so one app's key opens no other app", async () => {
  const { call, servers } = await setup();
  expect((await call("notes", "notes.seed")).body).toEqual({ created: 3 });
  const [notes, tasks] = servers;
  const principal = {
    orgId: ws,
    actorId: "attacker",
    actorType: "system" as const,
    roles: [],
    scopes: [],
  };
  const execute = async (signingKey: Uint8Array) =>
    fetch(`${notes!.url}/execute`, {
      method: "POST",
      headers: {
        "x-gateway-auth": `Bearer ${await issueGatewayToken(principal, "notes", "r2", { issuer: TEST_ISSUER, key: signingKey })}`,
        "x-request-id": "req-attack",
        "content-type": "application/json",
      },
      body: JSON.stringify({ protocolVersion: 1, target: "notes.note.list", input: {} }),
    });
  // The gateway's own key and another app's key are refused; only the app's own key works.
  expect((await execute(key)).status).toBe(401);
  expect((await execute(appKeyBytes(key, "tasks"))).status).toBe(401);
  // Its own key authenticates (403 only because this test principal holds no scopes).
  expect((await execute(appKeyBytes(key, "notes"))).status).toBe(403);
  // And tasks, reached through the gateway, works with its own token.
  expect(tasks).toBeTruthy();
  expect((await call("tasks", "tasks.note.list")).status).toBe(200);
});

it("sees a revoked credential and a disabled app on the very next request through the catalog cache, reading only changed rows", async () => {
  const { call, store, record, memory, ids, token } = await setup({ cached: true, apps: 20 });
  expect((await call("notes", "notes.note.list")).status).toBe(200);
  const before = memory.reads.documents;
  expect((await call("notes", "notes.note.list")).status).toBe(200);
  expect(memory.reads.documents).toBe(before); // unchanged workspace: a probe, no documents
  const app = (await store.snapshot(ws))!.apps.find((a) => a.appId === ids[0])!;
  await store.putApp({ ...app, state: "disabled" }, app.revision);
  expect((await call("notes", "notes.note.list")).status).toBeGreaterThanOrEqual(400);
  expect(memory.reads.documents - before).toBe(1); // only the changed app was read again
  const current = (await store.listCredentials(ws)).find((c) => c.id === record.id)!;
  await store.putCredential({ ...current, revoked: true }, current.revision);
  expect((await call("tasks", "tasks.note.list", {}, token)).status).toBe(401);
});

it("answers the workspace MCP endpoint with a directory when a credential can call many apps; each app keeps its own endpoint", async () => {
  const { gateway, credential } = await setup({ apps: 60 });
  const { token } = await credential(["tasks"]);
  const tools = async (path: string) => {
    const client = new Client({ name: "directory-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${gateway.workspaceUrl}/${path}`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }) as unknown as Transport,
    );
    try {
      return (await client.listTools()).tools.map((t) => t.name);
    } finally {
      await client.close();
    }
  };
  const workspace = await tools("mcp");
  expect(workspace).toContain("admin__catalog_search");
  expect(workspace.some((n) => n.startsWith("tasks__"))).toBe(true); // pinned
  expect(workspace.some((n) => n.startsWith("filler-") || n.startsWith("notes__"))).toBe(false);
  expect(await tools("mcp/notes")).toContain("notes_note_list");
});

it("pages and searches the catalog and an app's releases through the gateway API", async () => {
  const { gateway, token } = await setup({ apps: 45 });
  interface Page<T> {
    items: T[];
    nextCursor: string | null;
  }
  const get = async <T = { name: string }>(path: string) =>
    (await fetch(`${gateway.workspaceUrl}/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json())) as Page<T>;
  const first = await get("api/apps?limit=20");
  const second = await get(`api/apps?limit=20&cursor=${first.nextCursor}`);
  const third = await get(`api/apps?limit=20&cursor=${second.nextCursor}`);
  const names = [...first.items, ...second.items, ...third.items].map((a) => a.name);
  expect(names).toHaveLength(48); // admin, notes, tasks and 45 fillers
  expect(new Set(names).size).toBe(48);
  expect(third.nextCursor).toBeNull();
  expect((await get("api/apps?q=task")).items.map((a) => a.name)).toEqual(["tasks"]);
  const directoryReleases = await get<{ rollbackBlocked: string }>("api/apps/admin/releases");
  expect(directoryReleases.items[0]).toMatchObject({ version: 1, source: "bundled", live: true });
  expect(directoryReleases.items[0]!.rollbackBlocked).toMatch(/live version/);
  expect((await fetch(`${gateway.workspaceUrl}/api/apps`)).status).toBe(401);
});
