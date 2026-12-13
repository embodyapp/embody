import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CachedGatewayStore,
  PLATFORM_SCHEMA,
  PostgresGatewayStore,
  PostgresReleaseStore,
  RELEASES_MIGRATION,
  RELEASES_TABLE,
  appendRelease,
  openPlatformExtras,
  openPlatformStore,
  postgresCatalogSource,
} from "../src/index.js";
import {
  AT,
  baseRelease,
  notesRegistration,
  releaseLogConformance,
} from "./release-log-conformance.js";

const url = process.env["EMBODY_PLATFORM_URL"];
const migrationUrl = process.env["EMBODY_PLATFORM_MIGRATION_URL"];
if (process.env["EMBODY_PLATFORM_REQUIRED"] === "true" && (!url || !migrationUrl))
  throw new Error("Required platform PostgreSQL configuration missing");
const policy = { credentials: {}, allowPrivateEndpoints: true };
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const runtimeRole = () => decodeURIComponent(new URL(url!).username);
const workspaceId = () => `ws_${randomBytes(8).toString("hex")}`;

// The release log lives next to the gateway store's tables. These cases run its migration (as
// the platform maintenance role, the tables' owner) and use it as the runtime role, as a hosted
// gateway does.
describe.skipIf(!url || !migrationUrl)("release log on PostgreSQL", () => {
  beforeAll(async () => {
    const owner = new pg.Pool({ connectionString: migrationUrl, max: 1 });
    try {
      // The gateway store's own tables (prepared by `scripts/prepare-platform.mjs`) come first:
      // the log references `embody_platform_workspaces`.
      await new PostgresGatewayStore(migrationUrl!).migrate();
      await owner.query(RELEASES_MIGRATION);
      await owner.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ${RELEASES_TABLE} TO ${quote(runtimeRole())}`,
      );
    } finally {
      await owner.end();
    }
  });

  releaseLogConformance("postgres", async () => {
    const store = new PostgresGatewayStore(url!, policy);
    const workspace = workspaceId();
    await store.createWorkspace(workspace);
    const releases = new PostgresReleaseStore({ connectionString: url! });
    return {
      store,
      releases,
      workspace,
      close: async () => {
        await releases.close();
        await store.close();
      },
    };
  });

  it("keeps the migration idempotent and refuses releases of unknown workspaces", async () => {
    const owner = new pg.Pool({ connectionString: migrationUrl, max: 1 });
    const releases = new PostgresReleaseStore({ connectionString: url! });
    try {
      await owner.query(RELEASES_MIGRATION);
      await expect(
        appendRelease(releases, "ws_test0001missing", "app_aaaa0001", baseRelease, AT),
      ).rejects.toThrow();
    } finally {
      await releases.close();
      await owner.end();
    }
  });

  it("serves the catalog cache from the store's tables, reading only changed apps", async () => {
    const store = new PostgresGatewayStore(url!, policy);
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    const ws = workspaceId();
    try {
      await store.createWorkspace(ws);
      const ids = [
        `app_${randomBytes(5).toString("hex")}`,
        `app_${randomBytes(5).toString("hex")}`,
      ];
      for (const [i, appId] of ids.entries())
        await store.putApp(
          {
            workspaceId: ws,
            appId,
            registration: { ...notesRegistration, appId: `notes-${i}` },
            activeRelease: "rel_cache00001",
            state: "ready",
          },
          null,
        );
      const source = postgresCatalogSource(pool);
      expect(await source.revision("ws_test0001missing")).toBeNull();
      expect((await source.index(ws)).map((r) => r.id).sort()).toEqual([...ids].sort());
      const cached = new CachedGatewayStore(store, source);
      expect((await cached.snapshot(ws))!.apps).toHaveLength(2);
      const first = (await store.snapshot(ws))!.apps.find((a) => a.appId === ids[0])!;
      await store.putApp({ ...first, state: "disabled" }, first.revision);
      const after = await cached.snapshot(ws);
      expect(after!.apps.find((a) => a.appId === ids[0])!.state).toBe("disabled");
      expect(cached.stats.rowsRead).toBe(3);
    } finally {
      await pool.end();
      await store.close();
    }
  });
});

// A dedicated platform schema, laid out as a hosted gateway's operator provisions it: tables owned
// by the maintenance role, the runtime role with DML only. `openPlatformStore` must accept exactly
// that and fail closed otherwise. The schema is created and dropped here, in the disposable test
// database only.
describe.skipIf(!url || !migrationUrl)("platform schema checks on PostgreSQL", () => {
  const owner = () => new pg.Pool({ connectionString: migrationUrl, max: 1 });
  const schema = quote(PLATFORM_SCHEMA);
  const reset = async () => {
    const pool = owner();
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  };
  beforeAll(reset);
  afterAll(reset);

  it("opens the platform store only on a complete schema the runtime role does not own", async () => {
    const pool = owner();
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      const scoped = {
        connectionString: migrationUrl!,
        options: `-c search_path=${PLATFORM_SCHEMA},pg_catalog`,
      };
      const store = new PostgresGatewayStore(scoped, policy);
      try {
        await store.migrate();
      } finally {
        await store.close();
      }
      await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${quote(runtimeRole())}`);
      await pool.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${quote(runtimeRole())}`,
      );
      // Without the release log the schema is incomplete.
      await expect(openPlatformStore(url!)).rejects.toThrow("Run the platform migration");
      const migrator = new pg.Pool({ ...scoped, max: 1 });
      try {
        await migrator.query(RELEASES_MIGRATION);
        await migrator.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ${RELEASES_TABLE} TO ${quote(runtimeRole())}`,
        );
      } finally {
        await migrator.end();
      }
      const opened = await openPlatformStore(url!);
      const extras = openPlatformExtras(url!);
      try {
        const ws = workspaceId();
        await opened.createWorkspace(ws);
        const release = await appendRelease(extras.releases, ws, "app_schema0001", baseRelease, AT);
        expect((await extras.releases.get(ws, "app_schema0001", release.releaseId))!.version).toBe(
          1,
        );
        // Written into the platform schema, not the default one.
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${schema}.${RELEASES_TABLE} WHERE workspace_id=$1`,
          [ws],
        );
        expect(rows[0]!.n).toBe(1);
        expect((await extras.probe.query("SELECT current_schema() AS s")).rows[0]).toEqual({
          s: PLATFORM_SCHEMA,
        });
      } finally {
        await extras.releases.close();
        await extras.probe.end();
        await opened.close();
      }
      // The maintenance role owns the tables, so it is refused as a runtime.
      await expect(openPlatformStore(migrationUrl!)).rejects.toThrow("must not own");
    } finally {
      await pool.end();
    }
  });
});
