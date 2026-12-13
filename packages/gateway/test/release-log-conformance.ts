import { randomBytes } from "node:crypto";
import { ConflictError } from "@embody/core";
import { describe, expect, it } from "vitest";
import {
  activateRelease,
  appendRelease,
  markLive,
  retireAll,
  updateRelease,
  type GatewayStore,
  type NewRelease,
  type Registration,
  type ReleaseStore,
} from "../src/index.js";

export const AT = "2026-12-06T10:00:00.000Z";
export const baseRelease: NewRelease = {
  name: "notes",
  title: "Notes",
  source: "cli",
  artifact: { kind: "spec", digest: `sha256:${"a".repeat(64)}` },
  manifestHash: null,
  runner: { provider: "local", service: "s1" },
  migrations: { remap: [], clear: [], deleted: [] },
  changes: ["First version"],
  baseReleaseId: null,
  createdBy: "person",
  createdAt: AT,
  ref: {},
  registration: null,
};
export const notesRegistration: Registration = {
  protocolVersion: 1,
  appId: "notes",
  version: "0.1.0",
  endpoint: "http://127.0.0.1:9",
  healthCheckUrl: "http://127.0.0.1:9/health",
  manifest: {
    protocolVersion: 1,
    plugins: [{ id: "notes", version: "0.1.0" }],
    entities: {},
    actions: {
      "notes.ping": { generated: false, inputSchema: { type: "object", properties: {} } },
    },
    eventSubscriptions: [],
  },
};

export interface ReleaseLogFixture {
  readonly store: GatewayStore;
  readonly releases: ReleaseStore;
  /** A provisioned workspace no other case uses. */
  readonly workspace: string;
  close(): Promise<void>;
}

/**
 * The release log's contract, run against every `ReleaseStore` (memory and PostgreSQL), so the
 * two implementations cannot drift: CAS writes, per-app version uniqueness, keyset paging, the
 * live marker and the catalog switch.
 */
export function releaseLogConformance(name: string, open: () => Promise<ReleaseLogFixture>) {
  const app = () => `app_${randomBytes(5).toString("hex")}`;
  const withLog = (fn: (f: ReleaseLogFixture) => Promise<void>) => async () => {
    const fixture = await open();
    try {
      await fn(fixture);
    } finally {
      await fixture.close();
    }
  };
  describe(`${name}: release log`, () => {
    it(
      "numbers versions per app, is idempotent on the release id and refuses stale writes",
      withLog(async ({ releases, workspace: ws }) => {
        const [a, b] = [app(), app()];
        const v1 = await appendRelease(
          releases,
          ws,
          a,
          { ...baseRelease, releaseId: "rel_one11111" },
          AT,
        );
        const again = await appendRelease(
          releases,
          ws,
          a,
          { ...baseRelease, releaseId: "rel_one11111" },
          AT,
        );
        const v2 = await appendRelease(releases, ws, a, baseRelease, AT);
        const other = await appendRelease(releases, ws, b, baseRelease, AT);
        expect([v1.version, again.version, v2.version, other.version]).toEqual([1, 1, 2, 1]);
        expect(v1).toMatchObject({ revision: 1, state: "deploying", liveAt: null });
        const { revision, ...rest } = v1;
        const kept = await releases.put({ ...rest, state: "kept" }, revision);
        expect(kept.revision).toBe(2);
        await expect(releases.put({ ...rest, state: "failed" }, revision)).rejects.toBeInstanceOf(
          ConflictError,
        );
        await expect(releases.put({ ...rest, state: "failed" }, null)).rejects.toBeInstanceOf(
          ConflictError,
        );
        await expect(releases.put({ ...rest, releaseId: "rel_dupe2222" }, null)).rejects.toThrow(
          "Version 1 exists",
        );
        expect((await releases.get(ws, a, v1.releaseId))!.state).toBe("kept");
        expect(await releases.get(ws, b, v1.releaseId)).toBeNull();
      }),
    );

    it(
      "validates ids, versions, sources and states before writing",
      withLog(async ({ releases, workspace: ws }) => {
        const row = {
          ...baseRelease,
          workspaceId: ws,
          appId: app(),
          releaseId: "rel_valid0001",
          version: 1,
          state: "kept" as const,
          liveAt: null,
          revisions: [],
        };
        await expect(releases.put({ ...row, releaseId: "nope" }, null)).rejects.toThrow(
          "Invalid release id",
        );
        await expect(releases.put({ ...row, version: 0 }, null)).rejects.toThrow("start at 1");
        await expect(releases.put({ ...row, source: "other" as never }, null)).rejects.toThrow(
          "Unknown release source",
        );
        await expect(releases.put({ ...row, state: "gone" as never }, null)).rejects.toThrow(
          "Unknown release state",
        );
      }),
    );

    it(
      "pages newest first with cursors and caps revisions",
      withLog(async ({ releases, workspace: ws }) => {
        const a = app();
        for (let i = 0; i < 45; i++) await appendRelease(releases, ws, a, baseRelease, AT);
        const first = await releases.list(ws, a, { limit: 20 });
        const second = await releases.list(ws, a, { limit: 20, cursor: first.nextCursor! });
        const third = await releases.list(ws, a, { limit: 20, cursor: second.nextCursor! });
        expect(first.items.map((r) => r.version).slice(0, 2)).toEqual([45, 44]);
        expect(second.items[0]!.version).toBe(25);
        expect(third.items.map((r) => r.version)).toEqual([5, 4, 3, 2, 1]);
        expect(third.nextCursor).toBeNull();
        expect((await releases.list(ws, a, { limit: 500 })).items).toHaveLength(45);
        expect((await releases.latest(ws, a))!.version).toBe(45);
        expect(await releases.latest(ws, app())).toBeNull();
        const v1 = third.items.at(-1)!;
        const many = await updateRelease(releases, ws, a, v1.releaseId, (r) => ({
          revisions: [
            ...r.revisions,
            ...Array.from({ length: 30 }, (_, i) => ({ id: `${r.releaseId}.${i + 2}`, at: AT })),
          ],
        }));
        expect(many.revisions).toHaveLength(20);
        expect(many.revisions.at(-1)!.id).toBe(`${v1.releaseId}.31`);
      }),
    );

    it(
      "switches the catalog and the live marker together, and keeps the old release",
      withLog(async ({ store, releases, workspace: ws }) => {
        const a = app();
        const v1 = await appendRelease(releases, ws, a, baseRelease, AT);
        const entry = await activateRelease(
          { store, releases },
          { workspaceId: ws, appId: a, current: null },
          v1,
          notesRegistration,
          AT,
        );
        const v2 = await appendRelease(releases, ws, a, baseRelease, AT);
        await activateRelease(
          { store, releases },
          { workspaceId: ws, appId: a, current: entry },
          v2,
          notesRegistration,
          AT,
        );
        // A second writer that read the catalog before the switch loses.
        await expect(
          activateRelease(
            { store, releases },
            { workspaceId: ws, appId: a, current: entry },
            v1,
            notesRegistration,
            AT,
          ),
        ).rejects.toBeInstanceOf(ConflictError);
        expect((await store.snapshot(ws))!.apps.find((x) => x.appId === a)!.activeRelease).toBe(
          v2.releaseId,
        );
        expect((await releases.get(ws, a, v1.releaseId))!.state).toBe("kept");
        const live = await releases.liveOf(ws, [a, app()]);
        expect([...live.keys()]).toEqual([a]);
        expect(live.get(a)).toMatchObject({
          releaseId: v2.releaseId,
          liveAt: AT,
          registration: { endpoint: "http://127.0.0.1:9" },
        });
        await markLive(releases, ws, a, v1.releaseId, "2026-12-07T10:00:00.000Z");
        expect((await releases.get(ws, a, v2.releaseId))!.state).toBe("kept");
        expect((await releases.get(ws, a, v1.releaseId))!.liveAt).toBe("2026-12-07T10:00:00.000Z");
        await retireAll(releases, ws, a);
        expect((await releases.list(ws, a)).items.every((r) => r.state === "retired")).toBe(true);
        expect((await releases.liveOf(ws, [a])).size).toBe(0);
      }),
    );
  });
}
