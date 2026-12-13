import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MemoryGatewayStore,
  MemoryReleaseStore,
  PIPELINE_RUNNER,
  appendRelease,
  mirrorReleases,
  pipelineReleaseLog,
  releasePage,
  rollbackBlocked,
  syncCatalog,
  type AppControl,
  type BundledRegistration,
  type CatalogApp,
  type MirroredRelease,
  type Release,
  type ReleaseRecord,
} from "../src/index.js";
import { AT, baseRelease, releaseLogConformance } from "./release-log-conformance.js";

const ws = "ws_test0001";
const dirs: string[] = [];
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "release-log-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

releaseLogConformance("memory", async () => {
  const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
  await store.createWorkspace(ws);
  const releases = new MemoryReleaseStore();
  return { store, releases, workspace: ws, close: () => releases.close() };
});

describe("memory release log", () => {
  it("survives a restart when kept in a file", async () => {
    const file = join(await temp(), "releases.json");
    const first = new MemoryReleaseStore(file);
    await appendRelease(first, ws, "app_aaaa0001", baseRelease, AT);
    await first.close();
    expect((await new MemoryReleaseStore(file).latest(ws, "app_aaaa0001"))!.version).toBe(1);
  });
});

describe("rollbackBlocked", () => {
  const release = (patch: Partial<Release>): Release => ({
    ...baseRelease,
    workspaceId: ws,
    appId: "app_aaaa0001",
    releaseId: "rel_x0000000",
    version: 1,
    revision: 1,
    state: "kept",
    liveAt: AT,
    revisions: [],
    ...patch,
  });
  it("says why a rollback is not offered", () => {
    const live = release({ version: 3, state: "live" });
    expect(rollbackBlocked(release({}), live, [])).toBeNull();
    expect(
      rollbackBlocked(
        release({ source: "bundled", runner: { provider: "gateway-image" } }),
        live,
        [],
      ),
    ).toMatch(/gateway image/);
    expect(rollbackBlocked(release({ runner: { provider: "external" } }), live, [])).toMatch(
      /does not run/,
    );
    expect(rollbackBlocked(release({ runner: { provider: PIPELINE_RUNNER } }), live, [])).toMatch(
      /embody rollback/,
    );
    expect(rollbackBlocked(release({ state: "failed" }), live, [])).toMatch(/never ran/);
    expect(rollbackBlocked(release({ version: 4 }), live, [])).toMatch(/newer than the live v3/);
    const deleting = release({
      version: 2,
      migrations: { remap: [], clear: ["notes"], deleted: ["notes"] },
    });
    expect(rollbackBlocked(release({}), live, [deleting])).toMatch(
      /v2 deleted the data of "notes"/,
    );
    expect(rollbackBlocked(release({}), live, [deleting], new Set(["title"]))).toBeNull();
  });
});

describe("mirrorReleases", () => {
  const item = (
    releaseId: string,
    version: number,
    patch: Partial<MirroredRelease> = {},
  ): MirroredRelease => ({
    releaseId,
    version,
    state: "kept",
    liveAt: null,
    createdAt: AT,
    create: () => ({ ...baseRelease, ref: { deploymentId: "dep_1" } }),
    ...patch,
  });
  it("appends missing releases, aligns state and tracked fields, and retires a deleted app", async () => {
    const releases = new MemoryReleaseStore();
    let created = 0;
    const counted = (r: MirroredRelease): MirroredRelease => ({
      ...r,
      create: () => {
        created++;
        return r.create();
      },
    });
    await mirrorReleases(
      releases,
      ws,
      "app_mirror001",
      [
        counted(item("rel_mirror001", 1)),
        counted(item("rel_mirror002", 2, { state: "live", liveAt: AT })),
      ],
      { deleted: false },
    );
    const migrations = { remap: [], clear: ["notes"], deleted: ["notes"] };
    await mirrorReleases(
      releases,
      ws,
      "app_mirror001",
      [
        counted(item("rel_mirror001", 1)),
        counted(
          item("rel_mirror002", 2, {
            state: "live",
            liveAt: AT,
            track: { migrations, manifestHash: "sha256:abc" },
          }),
        ),
      ],
      { deleted: false },
    );
    expect(created).toBe(2); // the second sync appended nothing
    const v2 = (await releases.get(ws, "app_mirror001", "rel_mirror002"))!;
    expect(v2).toMatchObject({
      version: 2,
      state: "live",
      liveAt: AT,
      migrations,
      manifestHash: "sha256:abc",
    });
    const revision = v2.revision;
    await mirrorReleases(
      releases,
      ws,
      "app_mirror001",
      [
        item("rel_mirror002", 2, {
          state: "live",
          liveAt: AT,
          track: { migrations, manifestHash: "sha256:abc" },
        }),
      ],
      { deleted: false },
    );
    expect((await releases.get(ws, "app_mirror001", "rel_mirror002"))!.revision).toBe(revision);
    await mirrorReleases(releases, ws, "app_mirror001", [], { deleted: true });
    expect(
      (await releases.list(ws, "app_mirror001")).items.every((r) => r.state === "retired"),
    ).toBe(true);
  });
  it("keeps a publisher's numbering, or takes the next free version when asked", async () => {
    const releases = new MemoryReleaseStore();
    await mirrorReleases(releases, ws, "app_mirror002", [item("rel_first0001", 1)], {
      deleted: false,
    });
    // A replaced first attempt: the publisher numbers the new release 1 again.
    await expect(
      mirrorReleases(releases, ws, "app_mirror002", [item("rel_again0001", 1)], { deleted: false }),
    ).rejects.toThrow("Version 1 exists");
    await mirrorReleases(releases, ws, "app_mirror002", [item("rel_again0001", 1)], {
      deleted: false,
      onVersionTaken: "next",
    });
    expect((await releases.get(ws, "app_mirror002", "rel_again0001"))!.version).toBe(2);
  });
});

describe("pipelineReleaseLog", () => {
  const record = (id: string, appVersion: number | undefined, patch: Partial<ReleaseRecord> = {}) =>
    ({
      workspaceId: ws,
      appId: "app_pipe0001",
      releaseId: id,
      deploymentId: `dep_${id}`,
      artifactId: "art_1",
      imageReference: `registry.example.com/apps/kanban@sha256:${"b".repeat(64)}`,
      generation: appVersion ?? 0,
      manifest: {} as never,
      createdAt: AT,
      deployedBy: "dana",
      ...(appVersion ? { appVersion } : {}),
      registration: {
        protocolVersion: 1,
        appId: "kanban",
        version: "1.0.0",
        endpoint: "https://kanban.example.com",
        healthCheckUrl: "https://kanban.example.com/health",
        manifest: { app: { title: "Kanban" } } as never,
      },
      candidate: { service: `cand-${id}`, endpoint: "https://kanban.example.com" },
      ...patch,
    }) as ReleaseRecord;
  const records = [
    record("rel_pipe0003", 3, { rollbackOf: "rel_pipe0001" }),
    record("rel_pipe0002", 2),
    record("rel_pipe0001", 1),
    record("rel_pipeunpromoted", undefined),
  ];
  const fake = (status: AppControl | null) => ({
    release: (_ws: string, _app: string, id: string) =>
      Promise.resolve(records.find((r) => r.releaseId === id) ?? null),
    releaseHistory: (_ws: string, _app: string, limit: number) =>
      Promise.resolve(records.slice(0, limit)),
    appStatus: () => Promise.resolve(status),
  });
  const enabled: AppControl = {
    generation: 3,
    lifecycleFence: 0,
    status: "enabled",
    activeReleaseId: "rel_pipe0003",
  };
  it("reads promoted releases as release-log rows, newest first, with the live one marked", async () => {
    const log = pipelineReleaseLog(fake(enabled));
    const first = await log.list(ws, "app_pipe0001", { limit: 2 });
    expect(first.items.map((r) => [r.version, r.state])).toEqual([
      [3, "live"],
      [2, "kept"],
    ]);
    const rest = await log.list(ws, "app_pipe0001", { limit: 2, cursor: first.nextCursor! });
    expect(rest).toMatchObject({ items: [{ version: 1 }], nextCursor: null });
    expect(first.items[0]).toMatchObject({
      name: "kanban",
      title: "Kanban",
      source: "cli",
      createdBy: "dana",
      changes: ["Rollback to rel_pipe0001"],
      artifact: { kind: "image", digest: `sha256:${"b".repeat(64)}` },
      runner: { provider: PIPELINE_RUNNER, service: "cand-rel_pipe0003" },
      ref: { deploymentId: "dep_rel_pipe0003" },
    });
    expect((await log.latest(ws, "app_pipe0001"))!.releaseId).toBe("rel_pipe0003");
    expect(await log.get(ws, "app_pipe0001", "rel_pipeunpromoted")).toBeNull();
    expect((await log.liveOf(ws, ["app_pipe0001"])).get("app_pipe0001")!.version).toBe(3);
    // The catalog API's release page works over it unchanged.
    const app = { appId: "app_pipe0001", activeRelease: "rel_pipe0003" } as CatalogApp;
    const page = await releasePage(log, ws, app);
    expect(page.items.map((r) => [r.version, r.live, r.rollbackBlocked])).toEqual([
      [3, true, "This is the live version."],
      [2, false, expect.stringMatching(/embody rollback/)],
      [1, false, expect.stringMatching(/embody rollback/)],
    ]);
  });
  it("reports nothing live for a deleted app and retires its releases", async () => {
    const log = pipelineReleaseLog(fake({ ...enabled, status: "deleted" }));
    expect((await log.liveOf(ws, ["app_pipe0001"])).size).toBe(0);
    expect((await log.list(ws, "app_pipe0001")).items.every((r) => r.state === "retired")).toBe(
      true,
    );
  });
});

describe("syncCatalog", () => {
  const ids = { kanban: "app_kanban0001", crm: "app_crm00001" } as const;
  const registration = (
    appId: string,
    endpoint: string,
    actions = ["ping"],
  ): BundledRegistration => ({
    protocolVersion: 1,
    appId,
    version: "1.0.0",
    endpoint,
    healthCheckUrl: `${endpoint}/health`,
    manifest: {
      protocolVersion: 1,
      plugins: [{ id: appId, version: "1.0.0" }],
      entities: {},
      actions: Object.fromEntries(
        actions.map((a) => [
          `${appId}.${a}`,
          { generated: false, inputSchema: { type: "object", properties: {} } },
        ]),
      ),
      eventSubscriptions: [],
    },
  });
  const bundled = (r: BundledRegistration, digest?: string) => ({
    registration: r,
    source: "bundled" as const,
    ...(digest ? { digest } : {}),
  });
  const d = (c: string) => `sha256:${c.repeat(64)}`;

  it("adds bundled apps once, refreshes endpoints, and never re-enables or resurrects apps", async () => {
    const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
    const stores = { store, releases: new MemoryReleaseStore() };
    await expect(
      syncCatalog(stores, ws, [bundled(registration("kanban", "http://127.0.0.1:18081"))], ids),
    ).rejects.toThrow("not provisioned");
    await store.createWorkspace(ws);
    await syncCatalog(
      stores,
      ws,
      [
        bundled(registration("kanban", "http://127.0.0.1:18081")),
        bundled(registration("crm", "http://127.0.0.1:18082")),
      ],
      ids,
    );
    let apps = (await store.snapshot(ws))!.apps;
    expect(apps.map((a) => [a.appId, a.state, a.revision])).toEqual([
      [ids.crm, "ready", 1],
      [ids.kanban, "ready", 1],
    ]);

    // Unchanged registration: no catalog write. Changed endpoint: refreshed, disabled state kept.
    const kanban = apps.find((a) => a.appId === ids.kanban)!;
    await store.putApp(
      {
        workspaceId: ws,
        appId: kanban.appId,
        registration: kanban.registration,
        activeRelease: kanban.activeRelease,
        state: "disabled",
      },
      kanban.revision,
    );
    await syncCatalog(stores, ws, [bundled(registration("crm", "http://127.0.0.1:18082"))], ids);
    await syncCatalog(stores, ws, [bundled(registration("kanban", "http://127.0.0.1:19081"))], ids);
    apps = (await store.snapshot(ws))!.apps;
    expect(apps.find((a) => a.appId === ids.crm)!.revision).toBe(1);
    expect(apps.find((a) => a.appId === ids.kanban)).toMatchObject({
      state: "disabled",
      revision: 3,
      registration: { endpoint: "http://127.0.0.1:19081" },
    });

    const crm = apps.find((a) => a.appId === ids.crm)!;
    await store.putApp(
      {
        workspaceId: ws,
        appId: crm.appId,
        registration: crm.registration,
        activeRelease: crm.activeRelease,
        state: "deleted",
      },
      crm.revision,
    );
    await expect(
      syncCatalog(stores, ws, [bundled(registration("crm", "http://127.0.0.1:18082"))], ids),
    ).rejects.toThrow("deleted");
    await expect(
      syncCatalog(stores, ws, [bundled(registration("other", "http://127.0.0.1:1"))], ids),
    ).rejects.toThrow("No catalog identity");
    await expect(
      syncCatalog(stores, ws, [bundled(registration("constructor", "http://127.0.0.1:1"))], ids),
    ).rejects.toThrow("No catalog identity");
  });

  it("gives each bundled app its own releases: a new build digest is a new version, the same one a new revision", async () => {
    const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
    await store.createWorkspace(ws);
    const releases = new MemoryReleaseStore();
    // Before release tracking every bundled app pointed at one shared release id.
    await store.putApp(
      {
        workspaceId: ws,
        appId: ids.kanban,
        registration: registration("kanban", "http://127.0.0.1:18081"),
        activeRelease: "rel_shared000001",
        state: "ready",
      },
      null,
    );
    const stores = { store, releases };
    await syncCatalog(
      stores,
      ws,
      [
        bundled(registration("kanban", "http://127.0.0.1:18081"), d("a")),
        bundled(registration("crm", "http://127.0.0.1:18082"), d("a")),
      ],
      ids,
    );
    await syncCatalog(
      stores,
      ws,
      [bundled(registration("kanban", "http://127.0.0.1:18081"), d("a"))],
      ids,
    );
    await syncCatalog(
      stores,
      ws,
      [bundled(registration("kanban", "http://127.0.0.1:18081", ["ping", "pong"]), d("b"))],
      ids,
    );
    const kanban = (await releases.list(ws, ids.kanban)).items;
    expect(kanban.map((r) => [r.version, r.state, r.artifact.digest.slice(0, 8)])).toEqual([
      [3, "live", "sha256:b"],
      [2, "kept", "sha256:a"],
      [1, "kept", "unknown"],
    ]);
    expect(kanban[0]!.changes).toEqual(["Added kanban.pong"]);
    expect(kanban[1]!.revisions).toHaveLength(2);
    expect(kanban[2]).toMatchObject({
      releaseId: "rel_shared000001",
      changes: ["Before release tracking"],
    });
    const crm = (await releases.list(ws, ids.crm)).items;
    expect(crm.map((r) => r.version)).toEqual([1]);
    // Kanban and CRM no longer share a release id.
    const apps = (await store.snapshot(ws))!.apps;
    expect(new Set(apps.map((a) => a.activeRelease)).size).toBe(2);
    expect(apps.find((a) => a.appId === ids.kanban)!.activeRelease).toBe(kanban[0]!.releaseId);
  });

  it("records who published a code edit, what for, and the kept source on the new release", async () => {
    const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
    await store.createWorkspace(ws);
    const releases = new MemoryReleaseStore();
    const stores = { store, releases };
    await syncCatalog(
      stores,
      ws,
      [
        {
          ...bundled(registration("kanban", "http://127.0.0.1:18081"), d("a")),
          sourceDigest: d("5"),
        },
      ],
      ids,
    );
    expect((await releases.latest(ws, ids.kanban))!.ref).toEqual({ source: d("5") });
    await syncCatalog(
      stores,
      ws,
      [
        {
          ...bundled(registration("kanban", "http://127.0.0.1:18081", ["ping", "due"]), d("b")),
          sourceDigest: d("6"),
          note: { createdBy: "dana", changes: ["Add a due date to cards"] },
        },
      ],
      ids,
    );
    const v2 = (await releases.latest(ws, ids.kanban))!;
    expect(v2).toMatchObject({
      version: 2,
      createdBy: "dana",
      changes: ["Add a due date to cards", "Added kanban.due"],
      ref: { source: d("6") },
    });
  });
});
