import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { ConflictError, NotFoundError, stableStringify } from "@embody/core";
import pg from "pg";
import type { Registration } from "./index.js";
import type { CatalogApp, GatewayStore } from "./store.js";
import { decodeCursor, encodeCursor, pageLimit, type Page } from "./paging.js";

/**
 * The workspace's release log: one row per version of every app, whatever deployed it (Admin's
 * Publish, the CLI, an app bundled in the gateway image, the M13 pipeline through an adapter). A
 * release is immutable except for its `state` and its `revisions` (infrastructure instances of
 * the same artifact). The catalog's `activeRelease` points at the live one and moves by
 * compare-and-swap.
 *
 * This is the read model every Versions list and the catalog API use. The M12/M13 deployment
 * pipeline keeps its own promotion records (`ReleaseRecord`, written inside the promotion
 * transaction); `pipelineReleaseLog` reads those through `ReleaseLogReader`.
 */
export const RELEASE_SOURCES = ["admin", "cli", "bundled", "hosted"] as const;
export type ReleaseSource = (typeof RELEASE_SOURCES)[number];
export const RELEASE_STATES = ["deploying", "live", "kept", "failed", "retired"] as const;
export type ReleaseState = (typeof RELEASE_STATES)[number];

export interface ReleaseArtifact {
  /** spec: a spec app's JSON; bundle: a built app tree; image: an OCI image; endpoint: self-hosted. */
  readonly kind: "spec" | "image" | "bundle" | "endpoint";
  /** `sha256:<hex>` of the artifact's bytes (or `unknown` for history recorded before tracking). */
  readonly digest: string;
  /** The runtime image a spec runs on, by digest or tag. */
  readonly runtime?: string;
  /** Where the bytes are kept, e.g. `blob://sha256/<hex>`. */
  readonly uri?: string;
}
export interface ReleaseRunner {
  /** A publish target that can start the release again (`local`, a cloud), or `gateway-image`. */
  readonly provider: string;
  readonly service?: string;
}
export interface ReleaseMigrations {
  readonly remap: readonly { field: string; from: string; to: string }[];
  readonly clear: readonly string[];
  /** Fields whose data this release did delete: a contract step, so rollback over it is refused. */
  readonly deleted: readonly string[];
}
export interface Release {
  readonly workspaceId: string;
  /** Catalog app id (`app_…`). */
  readonly appId: string;
  readonly releaseId: string;
  /** 1, 2, 3… per app. */
  readonly version: number;
  /** CAS counter of this row. */
  readonly revision: number;
  /** The app's name in the gateway when this release was made. */
  readonly name: string;
  readonly title: string | null;
  readonly source: ReleaseSource;
  readonly artifact: ReleaseArtifact;
  readonly manifestHash: string | null;
  readonly runner: ReleaseRunner | null;
  readonly migrations: ReleaseMigrations;
  readonly changes: readonly string[];
  readonly baseReleaseId: string | null;
  /** Actor id of whoever made it (from a verified credential), or `gateway` for boot. */
  readonly createdBy: string;
  readonly createdAt: string;
  readonly liveAt: string | null;
  readonly state: ReleaseState;
  /** Infrastructure instances of this release, newest last (capped). */
  readonly revisions: readonly { id: string; at: string; note?: string }[];
  /** What the source tracks it by, e.g. a publisher's deployment id. */
  readonly ref: {
    readonly deploymentId?: string;
    /** Digest of the source this release was built from, when kept (code apps edited in place). */
    readonly source?: string;
  };
  /** The registration it serves (endpoint, manifest), to switch back to it. */
  readonly registration: Registration | null;
}
export type ReleaseWrite = Omit<Release, "revision">;

/** The read side of the release log: what catalog pages and Versions lists need. */
export interface ReleaseLogReader {
  get(workspaceId: string, appId: string, releaseId: string): Promise<Release | null>;
  /** Newest version first. */
  list(
    workspaceId: string,
    appId: string,
    options?: { cursor?: string | undefined; limit?: number | undefined },
  ): Promise<Page<Release>>;
  latest(workspaceId: string, appId: string): Promise<Release | null>;
  /** The live release of each of these apps (one query; for catalog pages). */
  liveOf(workspaceId: string, appIds: readonly string[]): Promise<Map<string, Release>>;
}
/** The release log: memory (`MemoryReleaseStore`) or PostgreSQL (`PostgresReleaseStore`). */
export interface ReleaseStore extends ReleaseLogReader {
  /** Create (`expectedRevision` null) or replace by compare-and-swap. (appId, version) is unique. */
  put(release: ReleaseWrite, expectedRevision: number | null): Promise<Release>;
  close(): Promise<void>;
}

export const newReleaseId = (): string => `rel_${randomBytes(6).toString("hex")}`;
const MAX_REVISIONS = 20;
const key = (r: { workspaceId: string; appId: string; releaseId: string }) =>
  `${r.workspaceId}/${r.appId}/${r.releaseId}`;
function check(release: ReleaseWrite) {
  if (!/^rel_[a-z0-9]{8,64}$/.test(release.releaseId))
    throw new Error(`Invalid release id ${release.releaseId}`);
  if (!Number.isInteger(release.version) || release.version < 1)
    throw new Error("Release versions start at 1");
  if (!(RELEASE_SOURCES as readonly string[]).includes(release.source))
    throw new Error(`Unknown release source ${String(release.source)}`);
  if (!(RELEASE_STATES as readonly string[]).includes(release.state))
    throw new Error(`Unknown release state ${String(release.state)}`);
}
const finish = (release: ReleaseWrite, revision: number): Release =>
  structuredClone({ ...release, revisions: release.revisions.slice(-MAX_REVISIONS), revision });

/**
 * In memory, optionally saved to a JSON file after every write (a local stack, so its history
 * survives restarts). Hosted gateways use `PostgresReleaseStore`.
 */
export class MemoryReleaseStore implements ReleaseStore {
  private rows = new Map<string, Release>();
  private saving: Promise<void> = Promise.resolve();
  public constructor(private readonly file?: string) {
    if (!file) return;
    try {
      for (const row of JSON.parse(readFileSync(file, "utf8")) as Release[])
        this.rows.set(key(row), row);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  private persist() {
    const file = this.file;
    if (!file) return Promise.resolve();
    const body = JSON.stringify([...this.rows.values()]);
    this.saving = this.saving.then(async () => {
      await writeFile(`${file}.tmp`, body, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    return this.saving;
  }
  public async put(release: ReleaseWrite, expected: number | null): Promise<Release> {
    check(release);
    const prior = this.rows.get(key(release));
    if ((prior?.revision ?? null) !== expected)
      throw new ConflictError("Release changed; read it again");
    if (
      !prior &&
      [...this.rows.values()].some(
        (r) =>
          r.workspaceId === release.workspaceId &&
          r.appId === release.appId &&
          r.version === release.version,
      )
    )
      throw new ConflictError(`Version ${release.version} exists`);
    const next = finish(release, (prior?.revision ?? 0) + 1);
    this.rows.set(key(next), next);
    await this.persist();
    return structuredClone(next);
  }
  public get(workspaceId: string, appId: string, id: string): Promise<Release | null> {
    const row = this.rows.get(key({ workspaceId, appId, releaseId: id }));
    return Promise.resolve(row ? structuredClone(row) : null);
  }
  private of(workspaceId: string, appId: string) {
    return [...this.rows.values()]
      .filter((r) => r.workspaceId === workspaceId && r.appId === appId)
      .sort((a, b) => b.version - a.version);
  }
  public list(
    workspaceId: string,
    appId: string,
    options: { cursor?: string | undefined; limit?: number | undefined } = {},
  ): Promise<Page<Release>> {
    const limit = pageLimit(options.limit, 20);
    const after = options.cursor ? Number(decodeCursor(options.cursor)) : Infinity;
    const rows = this.of(workspaceId, appId).filter((r) => r.version < after);
    const items = rows.slice(0, limit).map((r) => structuredClone(r));
    return Promise.resolve({
      items,
      nextCursor: rows.length > limit ? encodeCursor(String(items.at(-1)!.version)) : null,
    });
  }
  public latest(workspaceId: string, appId: string): Promise<Release | null> {
    const row = this.of(workspaceId, appId)[0];
    return Promise.resolve(row ? structuredClone(row) : null);
  }
  public liveOf(workspaceId: string, appIds: readonly string[]): Promise<Map<string, Release>> {
    const wanted = new Set(appIds);
    const found = new Map<string, Release>();
    for (const row of this.rows.values())
      if (row.workspaceId === workspaceId && wanted.has(row.appId) && row.state === "live")
        found.set(row.appId, structuredClone(row));
    return Promise.resolve(found);
  }
  public async close(): Promise<void> {
    await this.saving;
  }
}

/**
 * Not named `embody_platform_*`: gateway images from before the release log count exactly three
 * such tables at boot, so they keep starting (and a gateway rollback keeps working) after this
 * table is added.
 */
export const RELEASES_TABLE = "embody_release_log";
/** Idempotent; run as the platform schema's owner. */
export const RELEASES_MIGRATION = `CREATE TABLE IF NOT EXISTS ${RELEASES_TABLE} (
  workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id),
  app_id text NOT NULL, id text NOT NULL, version integer NOT NULL CHECK (version > 0),
  state text NOT NULL, revision bigint NOT NULL CHECK (revision > 0), document jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, app_id, id), UNIQUE (workspace_id, app_id, version));
CREATE INDEX IF NOT EXISTS ${RELEASES_TABLE}_live ON ${RELEASES_TABLE} (workspace_id, app_id) WHERE state = 'live';`;

/** The platform database (schema `embody_platform`), as the platform runtime role. */
export class PostgresReleaseStore implements ReleaseStore {
  private readonly pool: pg.Pool;
  public constructor(config: pg.PoolConfig) {
    this.pool = new pg.Pool({ max: 2, ...config });
  }
  public async put(release: ReleaseWrite, expected: number | null): Promise<Release> {
    check(release);
    const next = finish(release, (expected ?? 0) + 1);
    try {
      const result =
        expected === null
          ? await this.pool.query(
              `INSERT INTO ${RELEASES_TABLE} (workspace_id, app_id, id, version, state, revision, document)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id, app_id, id) DO NOTHING`,
              [
                next.workspaceId,
                next.appId,
                next.releaseId,
                next.version,
                next.state,
                next.revision,
                next,
              ],
            )
          : await this.pool.query(
              `UPDATE ${RELEASES_TABLE} SET state=$5, revision=$6, document=$7
            WHERE workspace_id=$1 AND app_id=$2 AND id=$3 AND version=$4 AND revision=$8`,
              [
                next.workspaceId,
                next.appId,
                next.releaseId,
                next.version,
                next.state,
                next.revision,
                next,
                expected,
              ],
            );
      if (result.rowCount !== 1) throw new ConflictError("Release changed; read it again");
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError(`Version ${release.version} exists`);
      throw error;
    }
    return next;
  }
  public async get(workspaceId: string, appId: string, id: string): Promise<Release | null> {
    const { rows } = await this.pool.query<{ document: Release }>(
      `SELECT document FROM ${RELEASES_TABLE} WHERE workspace_id=$1 AND app_id=$2 AND id=$3`,
      [workspaceId, appId, id],
    );
    return rows[0]?.document ?? null;
  }
  public async list(
    workspaceId: string,
    appId: string,
    options: { cursor?: string | undefined; limit?: number | undefined } = {},
  ): Promise<Page<Release>> {
    const limit = pageLimit(options.limit, 20);
    const after = options.cursor ? Number(decodeCursor(options.cursor)) : 2_147_483_647;
    const { rows } = await this.pool.query<{ document: Release }>(
      `SELECT document FROM ${RELEASES_TABLE} WHERE workspace_id=$1 AND app_id=$2 AND version < $3
      ORDER BY version DESC LIMIT $4`,
      [workspaceId, appId, after, limit + 1],
    );
    const items = rows.slice(0, limit).map((r) => r.document);
    return {
      items,
      nextCursor: rows.length > limit ? encodeCursor(String(items.at(-1)!.version)) : null,
    };
  }
  public async latest(workspaceId: string, appId: string): Promise<Release | null> {
    const { rows } = await this.pool.query<{ document: Release }>(
      `SELECT document FROM ${RELEASES_TABLE} WHERE workspace_id=$1 AND app_id=$2 ORDER BY version DESC LIMIT 1`,
      [workspaceId, appId],
    );
    return rows[0]?.document ?? null;
  }
  public async liveOf(
    workspaceId: string,
    appIds: readonly string[],
  ): Promise<Map<string, Release>> {
    const { rows } = await this.pool.query<{ app_id: string; document: Release }>(
      `SELECT app_id, document FROM ${RELEASES_TABLE} WHERE workspace_id=$1 AND app_id = ANY($2) AND state='live'`,
      [workspaceId, [...appIds]],
    );
    return new Map(rows.map((r) => [r.app_id, r.document]));
  }
  public async close(): Promise<void> {
    await this.pool.end();
  }
}

/** Retries a read-modify-write on CAS conflicts. */
async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof ConflictError) || attempt >= attempts) throw error;
    }
  }
}

/** The catalog and the release log, switched together by `activateRelease`. */
export interface ReleaseLogStores {
  readonly store: GatewayStore;
  readonly releases: ReleaseStore;
}
export type NewRelease = Omit<
  ReleaseWrite,
  "version" | "revisions" | "liveAt" | "state" | "workspaceId" | "appId" | "releaseId"
> & { releaseId?: string; version?: number; state?: ReleaseState };

/**
 * Appends a release (idempotent on `releaseId`). The version is the next free one unless given
 * (a publisher may keep its own numbering). Nothing in the catalog changes; see `activateRelease`.
 */
export async function appendRelease(
  releases: ReleaseStore,
  workspaceId: string,
  appId: string,
  input: NewRelease,
  at: string,
): Promise<Release> {
  const id = input.releaseId ?? newReleaseId();
  return retry(async () => {
    const existing = await releases.get(workspaceId, appId, id);
    if (existing) return existing;
    const version =
      input.version ?? ((await releases.latest(workspaceId, appId))?.version ?? 0) + 1;
    return releases.put(
      {
        ...input,
        workspaceId,
        appId,
        releaseId: id,
        version,
        state: input.state ?? "deploying",
        liveAt: null,
        revisions: [{ id: `${id}.1`, at }],
      },
      null,
    );
  });
}

export type ReleasePatch = Partial<
  Pick<
    Release,
    | "state"
    | "liveAt"
    | "revisions"
    | "registration"
    | "runner"
    | "migrations"
    | "changes"
    | "ref"
    | "manifestHash"
  >
>;
/** Changes one release's state or revisions by CAS, re-reading on conflict. */
export async function updateRelease(
  releases: ReleaseStore,
  workspaceId: string,
  appId: string,
  id: string,
  change: (release: Release) => ReleasePatch | null,
): Promise<Release> {
  return retry(async () => {
    const current = await releases.get(workspaceId, appId, id);
    if (!current) throw new NotFoundError("Release not found");
    const patch = change(current);
    if (!patch) return current;
    const { revision, ...rest } = current;
    return releases.put({ ...rest, ...patch }, revision);
  });
}

/** Records another infrastructure instance of a release (a restart, a redeploy of the same digest). */
export const addRevision = (
  releases: ReleaseStore,
  workspaceId: string,
  appId: string,
  id: string,
  at: string,
  note?: string,
): Promise<Release> =>
  updateRelease(releases, workspaceId, appId, id, (r) => ({
    revisions: [
      ...r.revisions,
      { id: `${id}.${r.revisions.length + 1}`, at, ...(note ? { note } : {}) },
    ],
  }));

/**
 * Marks `id` live and every other live release of the app `kept`. Call it after the catalog
 * points at `id` (the catalog switch is the traffic switch).
 */
export async function markLive(
  releases: ReleaseStore,
  workspaceId: string,
  appId: string,
  id: string,
  at: string,
  registration?: Registration,
): Promise<Release> {
  const live = await releases.liveOf(workspaceId, [appId]);
  const old = live.get(appId);
  const next = await updateRelease(releases, workspaceId, appId, id, (r) =>
    r.state === "live" && !registration
      ? null
      : {
          state: "live",
          liveAt: r.state === "live" ? r.liveAt : at,
          ...(registration ? { registration } : {}),
        },
  );
  if (old && old.releaseId !== id)
    await updateRelease(releases, workspaceId, appId, old.releaseId, (r) =>
      r.state === "live" ? { state: "kept" } : null,
    );
  return next;
}

/**
 * The catalog switch: points the app at `release` (CAS on the catalog entry), then marks it live.
 * Creates the catalog entry when `app.current` is null.
 */
export async function activateRelease(
  stores: ReleaseLogStores,
  app: { workspaceId: string; appId: string; current: CatalogApp | null },
  release: Release,
  registration: Registration,
  at: string,
  state?: CatalogApp["state"],
): Promise<CatalogApp> {
  if (app.current?.state === "deleted") throw new ConflictError("This app was deleted");
  const entry = await stores.store.putApp(
    {
      workspaceId: app.workspaceId,
      appId: app.appId,
      registration,
      activeRelease: release.releaseId,
      state: state ?? (app.current?.state === "disabled" ? "disabled" : "ready"),
    },
    app.current?.revision ?? null,
  );
  await markLive(stores.releases, app.workspaceId, app.appId, release.releaseId, at, registration);
  return entry;
}

/** Retires every release of a deleted app (rows stay; their services are gone). */
export async function retireAll(
  releases: ReleaseStore,
  workspaceId: string,
  appId: string,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await releases.list(workspaceId, appId, { cursor, limit: 100 });
    for (const r of page.items)
      if (r.state !== "retired")
        await updateRelease(releases, workspaceId, appId, r.releaseId, () => ({
          state: "retired",
        }));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

/**
 * One release a publisher tracks in its own records, mirrored into the log by `mirrorReleases`.
 * `create` is read only when the log doesn't have the release yet; `track` fields are kept equal
 * to the publisher's on every sync (only the ones given are compared).
 */
export interface MirroredRelease {
  readonly releaseId: string;
  readonly version: number;
  readonly state: ReleaseState;
  readonly liveAt: string | null;
  readonly createdAt: string;
  readonly create: () =>
    | Promise<Omit<NewRelease, "releaseId" | "version" | "state">>
    | Omit<NewRelease, "releaseId" | "version" | "state">;
  readonly track?: {
    readonly registration?: Registration;
    readonly migrations?: ReleaseMigrations;
    readonly manifestHash?: string | null;
  };
}
const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);

/**
 * Keeps the release log in step with a publisher's own records of one app (Admin's deployments):
 * appends the releases the log lacks, then aligns state, `liveAt` and the tracked fields, and
 * retires every release when the app was deleted. Idempotent (a full sync each time), so a failed
 * mirror is repaired by the next one.
 *
 * `onVersionTaken: "next"` takes the next free version when a release's own number is already
 * used in the log by another release (a replaced first attempt); `"fail"` (default) refuses.
 */
export async function mirrorReleases(
  releases: ReleaseStore,
  workspaceId: string,
  appId: string,
  items: readonly MirroredRelease[],
  options: { deleted: boolean; onVersionTaken?: "next" | "fail" },
): Promise<void> {
  for (const item of items) {
    if (!(await releases.get(workspaceId, appId, item.releaseId))) {
      const fields = await item.create();
      const latest =
        options.onVersionTaken === "next" ? await releases.latest(workspaceId, appId) : null;
      const taken =
        !!latest &&
        latest.version >= item.version &&
        (await releases.list(workspaceId, appId, { limit: 100 })).items.some(
          (x) => x.version === item.version,
        );
      await appendRelease(
        releases,
        workspaceId,
        appId,
        {
          ...fields,
          releaseId: item.releaseId,
          ...(taken ? {} : { version: item.version }),
          state: item.state,
        },
        item.createdAt,
      );
    }
    await updateRelease(releases, workspaceId, appId, item.releaseId, (current) => {
      const patch: Record<string, unknown> = {};
      if (current.state !== item.state) patch["state"] = item.state;
      if (item.liveAt !== current.liveAt) patch["liveAt"] = item.liveAt;
      const track = item.track ?? {};
      if ("manifestHash" in track && track.manifestHash !== current.manifestHash)
        patch["manifestHash"] = track.manifestHash;
      if (track.registration && !same(track.registration, current.registration))
        patch["registration"] = track.registration;
      if (track.migrations && !same(track.migrations, current.migrations))
        patch["migrations"] = track.migrations;
      return Object.keys(patch).length ? patch : null;
    });
  }
  if (options.deleted) await retireAll(releases, workspaceId, appId);
}

/**
 * Why going back to `target` isn't offered, from the log alone; null when it may be tried
 * (the source may still refuse it after its live checks, e.g. records holding unknown values).
 */
export function rollbackBlocked(
  target: Release,
  live: Release | null,
  newer: readonly Release[],
  /** The stored fields `target` reads, when known (spec apps); unknown means any deleted data blocks. */
  fields?: ReadonlySet<string> | null,
): string | null {
  if (target.state === "live") return "This is the live version.";
  if (target.state === "failed") return "It failed and never ran.";
  if (target.state === "deploying") return "It is still being deployed.";
  if (target.state === "retired") return "It was retired and its service deleted.";
  // A control plane deployed as its own Cloud Run service isn't released by a publisher.
  if (target.runner?.provider === "cloud-run-revision")
    return `${target.title ?? target.name} runs as its own Cloud Run service. Roll back its revision to go back.`;
  if (
    target.source === "bundled" ||
    target.source === "hosted" ||
    target.runner?.provider === "gateway-image"
  )
    return `${target.title ?? target.name} ships inside the gateway image. Roll back the gateway's own deploy to go back.`;
  if (!target.runner || target.runner.provider === "external")
    return "The gateway does not run this app, so it cannot start this version again.";
  if (target.runner.provider === PIPELINE_RUNNER)
    return "Deployed by the gateway's release pipeline; roll back with `embody rollback`.";
  if (target.artifact.digest === "unknown")
    return "Recorded before release tracking; its code was not kept.";
  if (live && target.version > live.version)
    return `v${target.version} is newer than the live v${live.version}; publish a new version instead.`;
  for (const later of newer) {
    if (later.version <= target.version) continue;
    const lost = later.migrations.deleted.filter((f) => !fields || fields.has(f));
    if (lost.length)
      return `v${later.version} deleted the data of ${lost.map((f) => `"${f}"`).join(", ")}, which v${target.version} shows.`;
  }
  return null;
}

/** `runner.provider` of releases read from the M12/M13 deployment pipeline. */
export const PIPELINE_RUNNER = "embody-pipeline";
