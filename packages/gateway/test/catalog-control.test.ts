import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelContext } from "@embody/core";
import {
  Breakers,
  CachedGatewayStore,
  McpDirectoryStore,
  MemoryGatewayStore,
  MemoryReleaseStore,
  appendRelease,
  activateRelease,
  callerCredential,
  createWorkspaceGateway,
  fileContentStore,
  findCatalogApp,
  newCredential,
  pageOf,
  platformConfig,
  registerCatalogRoutes,
  requestScope,
  requireHuman,
  treeDigest,
  visibleCatalogApps,
  type AuditRecord,
  type CatalogSource,
  type CatalogWrite,
  type GatewayStore,
} from "../src/index.js";
import { signingIdentity } from "./signing-fixture.js";
import { AT, baseRelease } from "./release-log-conformance.js";

const ws = "ws_test0001";
type CatalogBody = { items: Record<string, unknown>[]; nextCursor: string | null };
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const app = (i: number, name = `filler-${String(i).padStart(3, "0")}`): CatalogWrite => ({
  workspaceId: ws,
  appId: `app_filler${String(i).padStart(5, "0")}`,
  activeRelease: `rel_filler${String(i).padStart(5, "0")}`,
  state: "ready",
  registration: {
    protocolVersion: 1,
    appId: name,
    version: "0.1.0",
    endpoint: `http://127.0.0.1:${20000 + i}`,
    healthCheckUrl: `http://127.0.0.1:${20000 + i}/health`,
    manifest: {
      protocolVersion: 1,
      plugins: [{ id: name, version: "0.1.0" }],
      entities: {},
      eventSubscriptions: [],
      actions: {
        [`${name}.ping`]: {
          generated: false,
          inputSchema: { type: "object", properties: {} },
        },
      },
    },
  },
});

async function workspace(apps: number) {
  const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
  await store.createWorkspace(ws);
  const ids: string[] = [];
  for (let i = 0; i < apps; i++) ids.push((await store.putApp(app(i), null)).appId);
  const issue = async (
    options: { pinned?: string[]; roles?: ("app-caller" | "operator")[] } = {},
  ) => {
    const { token, credential } = newCredential({
      workspaceId: ws,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      grants: ids.flatMap((appId) =>
        (options.roles ?? ["app-caller", "operator"]).map((role) => ({
          workspaceId: ws,
          appId,
          role,
        })),
      ),
      principal: {
        orgId: ws,
        actorId: "owner",
        actorType: "human",
        roles: [],
        scopes: ["*"],
        ...(options.pinned ? { metadata: { pinnedApps: options.pinned } } : {}),
      },
    });
    return { token, credential: await store.putCredential(credential, null) };
  };
  return { store, ids, issue };
}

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

describe("catalog cache", () => {
  it("sees a disabled app on the next read, reading only the changed rows", async () => {
    const { store, ids } = await workspace(20);
    const { source, reads } = memorySource(store);
    const cached = new CachedGatewayStore(store, source);
    expect((await cached.snapshot(ws))!.apps).toHaveLength(20);
    expect(reads.documents).toBe(20);
    expect(await cached.snapshot(ws)).toBe(await cached.snapshot(ws));
    expect(reads.documents).toBe(20); // unchanged workspace: a probe, no documents
    const first = (await store.snapshot(ws))!.apps.find((a) => a.appId === ids[0])!;
    await cached.putApp({ ...first, state: "disabled" }, first.revision);
    const next = await cached.snapshot(ws);
    expect(next!.apps.find((a) => a.appId === ids[0])!.state).toBe("disabled");
    expect(reads.documents).toBe(21); // only the changed app was read again
    expect(cached.stats).toMatchObject({ reloads: 2, rowsRead: 21 });
    expect(await cached.snapshot("ws_missing0001")).toBeNull();
  });

  it("propagates workspace emergency stops through CachedGatewayStore and McpDirectoryStore immediately", async () => {
    const { store, issue } = await workspace(8);
    await store.putApp(app(100, "admin"), null);
    const all = (await store.snapshot(ws))!.apps.map((a) => a.appId);
    const { credential: base } = await issue();
    const owner = await store.putCredential(
      {
        ...base,
        grants: all.map((appId) => ({ workspaceId: ws, appId, role: "app-caller" as const })),
      },
      base.revision,
    );
    const { source } = memorySource(store);
    let stopped = false;
    const cached = new CachedGatewayStore(store, {
      ...source,
      suspended: () => Promise.resolve(stopped),
    });
    const directory = new McpDirectoryStore(cached, { limit: 5, directory: ["admin"] });
    const read = () =>
      requestScope.run({ path: `/w/${ws}/mcp` }, async () => {
        await directory.credential(ws, owner.hash);
        return directory.snapshot(ws);
      });
    expect((await read())?.suspended).toBeUndefined();
    expect(cached.stats).toMatchObject({ probes: 1, reloads: 1 });
    // Stopping never bumps workspace revision: the next snapshot must see suspended without reloading.
    stopped = true;
    const whileStopped = await read();
    expect(whileStopped?.suspended).toBe(true);
    expect(whileStopped?.apps.map((a) => a.registration!.appId)).toEqual(["admin"]);
    expect(cached.stats).toMatchObject({ probes: 2, reloads: 1 });
    // Lifting the stop clears suspended on the cached snapshot right away.
    stopped = false;
    expect((await read())?.suspended).toBeUndefined();
    expect(cached.stats).toMatchObject({ probes: 3, reloads: 1 });
  });

  // The wrappers must pass every GatewayStore method the gateway calls through to the inner store,
  // including durable dispatch admission (`admit`/`complete`) and credential listing.
  const recordingStore = () => {
    const calls: [string, unknown[]][] = [];
    const store = new Proxy(
      {},
      {
        get: (_target, name) =>
          typeof name === "string"
            ? (...args: unknown[]) => {
                calls.push([name, args]);
                return Promise.resolve(`${name}-result`);
              }
            : undefined,
      },
    ) as unknown as GatewayStore;
    return { store, calls };
  };
  const empty: CatalogSource = {
    revision: () => Promise.resolve(null),
    index: () => Promise.resolve([]),
    apps: () => Promise.resolve([]),
  };
  const record: AuditRecord = {
    requestId: "req-1",
    orgId: ws,
    appId: "bookings",
    target: "bookings.booking.list",
    actorId: "owner",
    outcome: "unknown",
    durationMs: 0,
  };
  for (const [label, wrap] of [
    ["CachedGatewayStore", (inner: GatewayStore) => new CachedGatewayStore(inner, empty)],
    [
      "McpDirectoryStore",
      (inner: GatewayStore) => new McpDirectoryStore(inner, { limit: 50, directory: ["admin"] }),
    ],
  ] as const) {
    it(`${label} delegates admission, credentials and writes to the inner store`, async () => {
      const { store, calls } = recordingStore();
      const wrapped = wrap(store) as GatewayStore;
      await expect(wrapped.admit(record)).resolves.toBe("admit-result");
      await expect(
        wrapped.complete({ ...record, outcome: "success", durationMs: 12 }),
      ).resolves.toBe("complete-result");
      await expect(wrapped.listCredentials(ws)).resolves.toBe("listCredentials-result");
      await expect(wrapped.credential(ws, "h")).resolves.toBe("credential-result");
      await wrapped.putCredential({} as never, null);
      await wrapped.putApp({} as never, 3);
      await wrapped.createWorkspace(ws);
      await wrapped.close();
      expect(calls.map(([name]) => name)).toEqual([
        "admit",
        "complete",
        "listCredentials",
        "credential",
        "putCredential",
        "putApp",
        "createWorkspace",
        "close",
      ]);
      expect(calls[0]![1]).toEqual([record]);
      expect(calls[5]![1]).toEqual([{}, 3]);
    });
  }
});

describe("MCP directory mode", () => {
  it("lists only directory and pinned apps on the workspace endpoint when a credential can call many", async () => {
    const { store, issue } = await workspace(8);
    await store.putApp(app(100, "admin"), null);
    const { credential } = await issue({ pinned: ["filler-003"] });
    // The credential above was issued before admin existed: grant it admin too.
    const { credential: owner } = await (async () => {
      const all = (await store.snapshot(ws))!.apps.map((a) => a.appId);
      const next = await store.putCredential(
        {
          ...credential,
          grants: all.map((appId) => ({ workspaceId: ws, appId, role: "app-caller" as const })),
        },
        credential.revision,
      );
      return { credential: next };
    })();
    const directory = new McpDirectoryStore(store, { limit: 5, directory: ["admin"] });
    const names = (path: string) =>
      requestScope.run({ path }, async () => {
        await directory.credential(ws, owner.hash);
        return (await directory.snapshot(ws))!.apps.map((a) => a.registration!.appId).sort();
      });
    expect(await names(`/w/${ws}/mcp`)).toEqual(["admin", "filler-003"]);
    expect(await names(`/w/${ws}/mcp/filler-001`)).toHaveLength(9);
    expect(await names(`/w/${ws}/api/apps`)).toHaveLength(9);
    // Outside a request scope nothing is filtered.
    expect((await directory.snapshot(ws))!.apps).toHaveLength(9);
  });
});

describe("circuit breakers", () => {
  it("opens after consecutive failures and lets one call through after the pause", () => {
    let now = 0;
    const breakers = new Breakers({ failures: 2, openMs: 1000, now: () => now });
    breakers.failure("a");
    expect(() => breakers.check("a")).not.toThrow();
    breakers.failure("a");
    expect(breakers.isOpen("a")).toBe(true);
    expect(() => breakers.check("a")).toThrow("not answering");
    now = 1001;
    expect(() => breakers.check("a")).not.toThrow();
    breakers.failure("a"); // the trial call failed: open again at once
    expect(breakers.isOpen("a")).toBe(true);
    breakers.success("a");
    expect(breakers.isOpen("a")).toBe(false);
  });
});

describe("catalog routes", () => {
  it("pages and searches the catalog and an app's releases, for valid credentials only", async () => {
    const { store, ids, issue } = await workspace(45);
    const releases = new MemoryReleaseStore();
    const first = (await store.snapshot(ws))!.apps.find((a) => a.appId === ids[0])!;
    const v1 = await appendRelease(releases, ws, first.appId, baseRelease, AT);
    await activateRelease(
      { store, releases },
      { workspaceId: ws, appId: first.appId, current: first },
      v1,
      first.registration!,
      AT,
    );
    const { token, credential } = await issue();
    const gateway = createWorkspaceGateway({ store, token: signingIdentity });
    registerCatalogRoutes(gateway, { store, releases });
    const get = async (url: string, bearer = token) => {
      const response = await gateway.inject({
        method: "GET",
        url: `/w/${ws}/${url}`,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      });
      return { status: response.statusCode, body: response.json<CatalogBody>() };
    };
    const one = await get("api/apps?limit=20");
    const two = await get(`api/apps?limit=20&cursor=${one.body.nextCursor}`);
    const three = await get(`api/apps?limit=20&cursor=${two.body.nextCursor}`);
    const names = [...one.body.items, ...two.body.items, ...three.body.items].map((a) => a["name"]);
    expect(names).toHaveLength(45);
    expect(new Set(names).size).toBe(45);
    expect(three.body.nextCursor).toBeNull();
    expect(one.body.items[0]).toMatchObject({
      name: "filler-000",
      toolCount: 1,
      live: { version: 1, source: "cli", createdBy: "person" },
    });
    expect((await get("api/apps?q=filler-04")).body.items).toHaveLength(5);
    const listed = await get("api/apps/filler-000/releases");
    expect(listed.body.items[0]).toMatchObject({
      version: 1,
      live: true,
      endpoint: "http://127.0.0.1:20000",
    });
    expect(listed.body.items[0]!["rollbackBlocked"]).toMatch(/live version/);
    expect((await get(`api/apps/${ids[0]}/releases`)).body.items).toHaveLength(1);
    expect((await get("api/apps/nothing/releases")).status).toBe(404);
    expect((await get("api/apps?limit=1000")).status).toBe(400);
    expect((await get("api/apps", "")).status).toBe(401);
    expect((await get("api/apps", "not-a-token")).status).toBe(401);
    await store.putCredential({ ...credential, revoked: true }, credential.revision);
    expect((await get("api/apps")).status).toBe(401);
    await gateway.close();
  });
});

describe("control-plane authorization", () => {
  const ctx = (credentialId: unknown, patch: Partial<KernelContext["principal"]> = {}) =>
    ({
      orgId: ws,
      principal: {
        orgId: ws,
        actorId: "owner",
        actorType: "human",
        roles: [],
        scopes: [],
        metadata: { credentialId },
        ...patch,
      },
    }) as unknown as KernelContext;
  it("re-reads the forwarded credential and checks its grants per app", async () => {
    const { store, ids, issue } = await workspace(3);
    const { credential } = await issue({ roles: ["app-caller"] });
    const plane = { store };
    expect((await callerCredential(plane, ctx(credential.id))).id).toBe(credential.id);
    await expect(callerCredential(plane, ctx(undefined))).rejects.toThrow("workspace gateway");
    await expect(callerCredential(plane, ctx("unknown"))).rejects.toThrow();
    await expect(
      callerCredential(
        { store, now: () => new Date(Date.now() + 2 * 86_400_000) },
        ctx(credential.id),
      ),
    ).rejects.toThrow();
    expect((await visibleCatalogApps(plane, ctx(credential.id))).apps).toHaveLength(3);
    await expect(
      findCatalogApp(plane, ctx(credential.id), ids[0]!, "app:read"),
    ).resolves.toMatchObject({
      app: { appId: ids[0] },
    });
    await expect(findCatalogApp(plane, ctx(credential.id), ids[0]!, "app:disable")).rejects.toThrow(
      "You do not manage this app",
    );
    await expect(
      findCatalogApp(plane, ctx(credential.id), "app_nothing01", "app:read"),
    ).rejects.toThrow("App not found");
    expect(() => requireHuman(ctx(credential.id))).not.toThrow();
    expect(() => requireHuman(ctx(credential.id, { actorType: "agent" }))).toThrow("Only a person");
  });
});

describe("content store, paging and platform config", () => {
  it("stores by content, digests trees and sweeps unreferenced blobs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "content-"));
    dirs.push(dir);
    const store = fileContentStore(join(dir, "blobs"));
    const a = await store.put('{"a":1}');
    const b = await store.put('{"b":2}');
    expect((await store.put('{"a":1}')).digest).toBe(a.digest);
    expect(a.uri).toBe(`blob://${a.digest.replace(":", "/")}`);
    expect((await store.get(a.digest))!.toString()).toBe('{"a":1}');
    await expect(store.get("sha256:nothex")).resolves.toBeNull();
    const old = new Date(Date.now() - 86_400_000);
    const h = b.digest.slice(7);
    await utimes(join(dir, "blobs", "sha256", h.slice(0, 2), h), old, old);
    expect(await store.sweep(new Set([a.digest]), 3_600_000)).toEqual([b.digest]);
    expect(await store.get(b.digest)).toBeNull();
    const tree = await treeDigest(join(dir, "blobs"));
    expect(tree).toMatch(/^sha256:/);
    expect(await treeDigest(join(dir, "blobs"))).toBe(tree);
  });
  it("pages and searches in memory", () => {
    const names = Array.from({ length: 120 }, (_, i) => `app-${String(i).padStart(3, "0")}`);
    const first = pageOf(names, { sortKey: (n) => n, limit: 50 });
    const second = pageOf(names, { sortKey: (n) => n, limit: 50, cursor: first.nextCursor! });
    expect(second.items[0]).toBe("app-050");
    expect(pageOf(names, { sortKey: (n) => n, q: "11" }).items).toEqual([
      "app-011",
      "app-110",
      "app-111",
      "app-112",
      "app-113",
      "app-114",
      "app-115",
      "app-116",
      "app-117",
      "app-118",
      "app-119",
    ]);
    expect(() => pageOf(names, { sortKey: (n) => n, cursor: "not a cursor!" })).toThrow(
      "Invalid cursor",
    );
  });
  it("pins the search path to the platform schema and verifies TLS off loopback", () => {
    const local = platformConfig(
      "postgresql://runtime:secret@127.0.0.1:5432/platform?sslmode=disable&options=-c%20role%3Dx",
    );
    expect(local).toMatchObject({
      ssl: false,
      options: "-c search_path=embody_platform,pg_catalog",
    });
    expect(local.connectionString).not.toMatch(/sslmode|options/);
    const remote = platformConfig("postgresql://runtime:secret@db.example.com:5432/platform");
    expect(remote.ssl).toEqual({ rejectUnauthorized: true });
  });
});
