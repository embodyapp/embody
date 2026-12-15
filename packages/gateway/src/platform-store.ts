import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { ConflictError, stableStringify } from "@embody/core";
import { PostgresGatewayStore, type CatalogApp } from "./store.js";
import { sha256Digest } from "./content-store.js";
import {
  activateRelease,
  addRevision,
  appendRelease,
  markLive,
  updateRelease,
  PostgresReleaseStore,
  RELEASES_TABLE,
  type ReleaseLogStores,
  type ReleaseSource,
} from "./release-log.js";

/**
 * A hosted gateway's control-plane database: the gateway store's `embody_platform_*` tables and
 * the release log, in one dedicated schema, used by a restricted runtime role. Provisioning (the
 * schema, its owner and runtime roles, migrations and grants) is an operator step run with
 * administrator credentials; these helpers only open and check it.
 */
export const PLATFORM_SCHEMA = "embody_platform";
/** Loopback app endpoints are allowed only where the gateway's fetch is restricted to its own hosts. */
const policy = { credentials: {}, allowPrivateEndpoints: true } as const;

/**
 * Every table the platform store may use, plus the release log. The runtime check requires these
 * and accepts extra `embody_platform_*` tables, so a newer framework never stops an older gateway
 * image from booting again.
 */
export const PLATFORM_TABLES = [
  "embody_platform_workspaces",
  "embody_platform_apps",
  "embody_platform_credentials",
  "embody_platform_quotas",
  "embody_platform_audit",
  "embody_platform_sources",
  "embody_platform_artifacts",
  "embody_platform_deployments",
  "embody_platform_releases",
  "embody_platform_members",
  "embody_platform_secrets",
  "embody_platform_app_deletions",
  "embody_platform_stops",
] as const;
export const missingPlatformTables = (present: readonly string[]): string[] =>
  [...PLATFORM_TABLES, RELEASES_TABLE].filter((name) => !present.includes(name));

/**
 * Pool settings for the platform schema from a connection URL: the search path is the platform
 * schema only, and TLS is verified for any non-loopback host (`caFile`: a CA bundle path).
 */
export function platformConfig(connectionString: string, caFile?: string): pg.PoolConfig {
  const url = new URL(connectionString);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  for (const key of ["sslmode", "sslcert", "sslkey", "sslrootcert", "options"])
    url.searchParams.delete(key);
  return {
    connectionString: url.toString(),
    max: 2,
    options: `-c search_path=${PLATFORM_SCHEMA},pg_catalog`,
    ssl: local
      ? false
      : { rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, "utf8") } : {}) },
  };
}

/** Runtime store. Fails closed unless the role is a restricted, non-owning platform runtime. */
export async function openPlatformStore(
  connectionString: string,
  caFile?: string,
  /** Without bundled apps: catalog writes accept public endpoints only (HTTPS services). */
  endpoints: { allowPrivateEndpoints: boolean; callsPerMinute?: number } = policy,
): Promise<PostgresGatewayStore> {
  const config = platformConfig(connectionString, caFile);
  const check = new pg.Pool({ ...config, max: 1 });
  try {
    const {
      rows: [role],
    } = await check.query<{ schema: string | null; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT current_schema() AS schema, rolsuper, rolbypassrls
      FROM pg_roles WHERE rolname = current_user`,
    );
    if (!role || role.schema !== PLATFORM_SCHEMA || role.rolsuper || role.rolbypassrls)
      throw new Error("Platform runtime role/schema is unsafe");
    const owned = await check.query(
      "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tableowner = current_user",
      [PLATFORM_SCHEMA],
    );
    if (owned.rowCount) throw new Error("Platform runtime role must not own platform tables");
    const tables = await check.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = $1",
      [PLATFORM_SCHEMA],
    );
    if (missingPlatformTables(tables.rows.map((row) => row.tablename)).length)
      throw new Error("Run the platform migration (configure-hosted.mjs platform) before starting");
  } finally {
    await check.end();
  }
  return new PostgresGatewayStore(config, {
    credentials: {},
    allowPrivateEndpoints: endpoints.allowPrivateEndpoints,
    ...(endpoints.callsPerMinute === undefined ? {} : { callsPerMinute: endpoints.callsPerMinute }),
  });
}
/** The release log and the catalog cache's probe pool, on the same platform connection. */
export function openPlatformExtras(
  connectionString: string,
  caFile?: string,
): { releases: PostgresReleaseStore; probe: pg.Pool } {
  const config = platformConfig(connectionString, caFile);
  return { releases: new PostgresReleaseStore(config), probe: new pg.Pool({ ...config, max: 2 }) };
}

export interface BundledRegistration {
  protocolVersion: 1;
  appId: string;
  version: string;
  endpoint: string;
  healthCheckUrl: string;
  manifest: NonNullable<CatalogApp["registration"]>["manifest"];
}
export interface BundledApp {
  registration: BundledRegistration;
  /** `sha256:` of the app's built code; without it the manifest's hash stands in. */
  digest?: string;
  source: Extract<ReleaseSource, "bundled" | "hosted">;
  /** The gateway image digest, when known (hosted). */
  image?: string;
  /** Digest of the app's kept source (code apps editable in place), stored on its release. */
  sourceDigest?: string;
  /** Who published this build and why (a code edit or rollback); used for a new release. */
  note?: { createdBy: string; changes: string[] };
}
const manifestHash = (manifest: unknown) => sha256Digest(stableStringify(manifest));
/** A bundled build's release id is derived from its digest, so every instance booting it agrees. */
const bundledReleaseId = (catalogId: string, digest: string) =>
  `rel_${createHash("sha256").update(`${catalogId}:${digest}`).digest("hex").slice(0, 16)}`;
/** Actions added and removed between two manifests, in words. */
function manifestChanges(
  before: BundledRegistration["manifest"] | undefined,
  after: BundledRegistration["manifest"],
) {
  if (!before) return ["First tracked version"];
  const was = new Set(Object.keys(before.actions)),
    now = new Set(Object.keys(after.actions));
  const added = [...now].filter((a) => !was.has(a)),
    removed = [...was].filter((a) => !now.has(a));
  const changes = [...added.map((a) => `Added ${a}`), ...removed.map((a) => `Removed ${a}`)].slice(
    0,
    50,
  );
  return changes.length ? changes : ["New build"];
}

/**
 * Called on every boot of a gateway that runs apps bundled in its image. `catalogIds` maps each
 * bundled app's name to its stable catalog id (`app_…`). Adds a bundled app to the catalog the
 * first time (enabled), otherwise refreshes its registration (endpoint + manifest) and keeps its
 * state, so a disabled app stays disabled. A deleted app is never brought back.
 *
 * Releases: a build digest the log hasn't seen is a new release (vN+1) and becomes the active one;
 * the same digest again is another revision of its release. A catalog entry that predates the log
 * keeps its active release id in the log as v1, "before release tracking".
 */
export async function syncCatalog(
  stores: ReleaseLogStores,
  workspaceId: string,
  apps: readonly BundledApp[],
  catalogIds: Readonly<Record<string, string>>,
  at: string = new Date().toISOString(),
): Promise<void> {
  const { store, releases } = stores;
  for (const app of apps) {
    const { registration } = app;
    const catalogId = Object.hasOwn(catalogIds, registration.appId)
      ? catalogIds[registration.appId]
      : undefined;
    if (!catalogId) throw new Error(`No catalog identity for bundled app ${registration.appId}`);
    const digest = app.digest ?? manifestHash(registration.manifest);
    for (let attempt = 0; ; attempt++) {
      const snapshot = await store.snapshot(workspaceId);
      if (!snapshot) throw new Error(`Workspace ${workspaceId} is not provisioned`);
      const current = snapshot.apps.find((a) => a.appId === catalogId) ?? null;
      if (current?.state === "deleted")
        throw new Error(`App ${catalogId} was deleted; refusing to re-register it`);
      const latest = await releases.latest(workspaceId, catalogId);
      if (!latest && current?.activeRelease && current.registration) {
        await appendRelease(
          releases,
          workspaceId,
          catalogId,
          {
            releaseId: current.activeRelease,
            version: 1,
            state: "kept",
            name: registration.appId,
            title: null,
            source: app.source,
            artifact: { kind: "bundle", digest: "unknown" },
            manifestHash: manifestHash(current.registration.manifest),
            runner: { provider: "gateway-image" },
            migrations: { remap: [], clear: [], deleted: [] },
            changes: ["Before release tracking"],
            baseReleaseId: null,
            createdBy: "gateway",
            createdAt: at,
            ref: {},
            registration: current.registration,
          },
          at,
        );
      }
      const id = bundledReleaseId(catalogId, digest);
      const known = await releases.get(workspaceId, catalogId, id);
      const previous = known ? null : await releases.latest(workspaceId, catalogId);
      const release = known
        ? await addRevision(
            releases,
            workspaceId,
            catalogId,
            id,
            at,
            app.note
              ? `${app.note.changes[0] ?? "boot"} (${app.note.createdBy})`
              : app.image
                ? `image ${app.image}`
                : "boot",
          ).then((r) =>
            app.sourceDigest && !r.ref.source
              ? updateRelease(releases, workspaceId, catalogId, id, () => ({
                  ref: { ...r.ref, source: app.sourceDigest! },
                }))
              : r,
          )
        : await appendRelease(
            releases,
            workspaceId,
            catalogId,
            {
              releaseId: id,
              name: registration.appId,
              title: (registration.manifest as { app?: { title?: string } }).app?.title ?? null,
              source: app.source,
              artifact: { kind: "bundle", digest, ...(app.image ? { runtime: app.image } : {}) },
              manifestHash: manifestHash(registration.manifest),
              runner: { provider: "gateway-image" },
              migrations: { remap: [], clear: [], deleted: [] },
              changes: [
                ...(app.note?.changes ?? []),
                ...manifestChanges(previous?.registration?.manifest, registration.manifest).filter(
                  (c) => !(app.note && c === "New build"),
                ),
              ].slice(0, 60),
              baseReleaseId: previous?.releaseId ?? null,
              createdBy: app.note?.createdBy ?? "gateway",
              createdAt: at,
              ref: app.sourceDigest ? { source: app.sourceDigest } : {},
              registration,
            },
            at,
          );
      // Key order can change in a JSON column, so compare canonical JSON.
      if (
        current &&
        current.activeRelease === release.releaseId &&
        stableStringify(current.registration) === stableStringify(registration)
      ) {
        await markLive(releases, workspaceId, catalogId, release.releaseId, at, registration);
        break;
      }
      try {
        await activateRelease(
          stores,
          { workspaceId, appId: catalogId, current },
          release,
          registration,
          at,
          current?.state ?? "ready",
        );
        break;
      } catch (error) {
        if (!(error instanceof ConflictError) || attempt >= 2) throw error;
      }
    }
  }
}
