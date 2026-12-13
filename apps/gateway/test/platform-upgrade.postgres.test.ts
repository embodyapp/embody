// P15-07 upgrade: an existing platform schema made by the previous gateway (framework d0f2454:
// three embody_platform_* tables plus embody_release_log) is brought up to the new framework by
// re-running the admin `platform` step (`provisionPlatform`). Disposable loopback PostgreSQL only:
//   EMBODY_GATEWAY_TEST_DATABASE_URL=postgresql://postgres:…@127.0.0.1:<port>/<db> pnpm --filter @embody/app-gateway test:postgres
import { expect, it } from "vitest";
import pg from "pg";
import { newMember, openPlatformStore, type WorkspaceMemberStore } from "@embody/gateway";
import { STORAGE_MIGRATIONS } from "@embody/storage";
import { openRuntimeStorage } from "@embody/host/app-server";
import { provisionDatabase, provisionPlatform } from "../src/provision.js";
import { requirePostgres } from "./postgres.js";

const adminUrl = requirePostgres();
const ws = "ws_test00001";
const issuer = "https://example-tenant.authkit.app";

/** The platform schema exactly as the d0f2454 gateway's `provisionPlatform` left it, with data. */
const LEGACY_PLATFORM = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'embody_platform_owner') THEN CREATE ROLE embody_platform_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'embody_platform_runtime') THEN CREATE ROLE embody_platform_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT; END IF;
END $$;
ALTER ROLE embody_platform_runtime PASSWORD 'platform-disposable';
GRANT embody_platform_owner TO CURRENT_USER;
CREATE SCHEMA embody_platform AUTHORIZATION embody_platform_owner;
SET search_path = embody_platform, pg_catalog;
CREATE TABLE embody_platform_workspaces (id text PRIMARY KEY, revision bigint NOT NULL CHECK (revision > 0));
CREATE TABLE embody_platform_apps (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), id text NOT NULL, name text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,name));
CREATE TABLE embody_platform_credentials (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), id text NOT NULL, hash text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,hash));
CREATE TABLE embody_release_log (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id),
  app_id text NOT NULL, id text NOT NULL, version integer NOT NULL CHECK (version > 0),
  state text NOT NULL, revision bigint NOT NULL CHECK (revision > 0), document jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (workspace_id, app_id, id), UNIQUE (workspace_id, app_id, version));
CREATE INDEX embody_release_log_live ON embody_release_log (workspace_id, app_id) WHERE state = 'live';
ALTER TABLE embody_platform_workspaces OWNER TO embody_platform_owner;
ALTER TABLE embody_platform_apps OWNER TO embody_platform_owner;
ALTER TABLE embody_platform_credentials OWNER TO embody_platform_owner;
ALTER TABLE embody_release_log OWNER TO embody_platform_owner;
SET ROLE embody_platform_owner;
REVOKE ALL ON SCHEMA embody_platform FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA embody_platform FROM PUBLIC;
GRANT USAGE ON SCHEMA embody_platform TO embody_platform_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA embody_platform TO embody_platform_runtime;
RESET ROLE;
ALTER ROLE embody_platform_runtime SET search_path TO embody_platform, pg_catalog;
INSERT INTO embody_platform_workspaces VALUES ('${ws}', 7);
INSERT INTO embody_platform_apps VALUES ('${ws}', 'app_kanban0001', 'kanban', '{"workspaceId":"${ws}","appId":"app_kanban0001","activeRelease":"rel_demo000001","state":"ready","revision":3,"generation":2,"registration":{"protocolVersion":1,"appId":"kanban","version":"0.1.0","endpoint":"https://kanban.example","healthCheckUrl":"https://kanban.example/health","manifest":{"protocolVersion":1,"plugins":[],"actions":{},"entities":{},"eventSubscriptions":[]}}}');
INSERT INTO embody_platform_credentials VALUES ('${ws}', 'cred0001', '${"a".repeat(64)}', '{"workspaceId":"${ws}","id":"cred0001","hash":"${"a".repeat(64)}","revoked":false,"revision":1,"expiresAt":"2099-01-01T00:00:00.000Z","grants":[],"principal":{"orgId":"${ws}","actorId":"demo-owner","actorType":"human","roles":[],"scopes":[]}}');
RESET search_path;`;

const NEW_TABLES = [
  "embody_platform_app_deletions",
  "embody_platform_artifacts",
  "embody_platform_audit",
  "embody_platform_deployments",
  "embody_platform_members",
  "embody_platform_quotas",
  "embody_platform_releases",
  "embody_platform_secrets",
  "embody_platform_sources",
  "embody_platform_stops",
];
const OLD_TABLES = [
  "embody_platform_apps",
  "embody_platform_credentials",
  "embody_platform_workspaces",
  "embody_release_log",
];

it.skipIf(!adminUrl)(
  "upgrades a d0f2454 platform schema additively and idempotently; the runtime role can use members and admission",
  async () => {
    const admin = { connectionString: adminUrl, ssl: false as const };
    const pool = new pg.Pool(admin);
    try {
      await pool.query("DROP SCHEMA IF EXISTS embody_platform CASCADE");
      await pool.query(LEGACY_PLATFORM);
      await provisionPlatform(admin, "platform-disposable");
      await provisionPlatform(admin, "platform-disposable"); // idempotent
      const tables = (
        await pool.query<{ tablename: string; tableowner: string }>(
          "SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'embody_platform' ORDER BY 1",
        )
      ).rows;
      expect(tables.map((t) => t.tablename)).toEqual([...OLD_TABLES, ...NEW_TABLES].sort());
      expect(new Set(tables.map((t) => t.tableowner))).toEqual(new Set(["embody_platform_owner"]));
      const grants = (
        await pool.query<{
          table_name: string;
          privileges: string;
        }>(`SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
      FROM information_schema.role_table_grants WHERE grantee = 'embody_platform_runtime' AND table_schema = 'embody_platform' GROUP BY 1 ORDER BY 1`)
      ).rows;
      expect(grants).toEqual(
        tables.map((t) => ({ table_name: t.tablename, privileges: "DELETE,INSERT,SELECT,UPDATE" })),
      );
      const indexes = (
        await pool.query<{ indexdef: string }>(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = 'embody_platform' AND tablename = 'embody_platform_members'",
        )
      ).rows.map((r) => r.indexdef);
      expect(indexes.some((d) => /UNIQUE.*\(workspace_id, issuer, email\)/.test(d))).toBe(true);
      expect(
        indexes.some((d) =>
          /UNIQUE.*\(workspace_id, issuer, subject\).*WHERE \(subject IS NOT NULL\)/.test(d),
        ),
      ).toBe(true);
      // Existing data is untouched.
      expect(
        (await pool.query("SELECT id, revision FROM embody_platform.embody_platform_workspaces"))
          .rows,
      ).toEqual([{ id: ws, revision: "7" }]);
    } finally {
      await pool.end();
    }

    const runtime = new URL(adminUrl!);
    runtime.username = "embody_platform_runtime";
    runtime.password = "platform-disposable";
    const store = await openPlatformStore(runtime.toString());
    try {
      const snapshot = await store.snapshot(ws);
      expect(snapshot?.apps.map((a) => a.appId)).toEqual(["app_kanban0001"]);
      expect((await store.listCredentials(ws)).map((c) => c.id)).toEqual(["cred0001"]);
      // Durable dispatch admission (quotas + audit), as the new workspace gateway calls it.
      const record = {
        requestId: "req-upgrade-1",
        orgId: ws,
        appId: "kanban",
        target: "tracker.getBoard",
        outcome: "unknown",
        durationMs: 0,
      };
      await store.admit(record);
      await store.complete({ ...record, outcome: "success", durationMs: 5 });
      // OAuth members, with the runtime role (the operator path, §4).
      const members = store as unknown as WorkspaceMemberStore; // openPlatformStore returns the Postgres store
      await members.putMember(
        newMember({
          workspaceId: ws,
          issuer,
          email: "owner@example.test",
          grants: [{ workspaceId: ws, appId: "app_kanban0001", role: "app-caller" }],
        }),
        null,
      );
      expect((await members.listMembers(ws)).map((m) => m.email)).toEqual(["owner@example.test"]);
    } finally {
      await store.close();
    }
  },
);

// App schemas were migrated to storage version 4 by the d0f2454 images. The new @embody/storage
// adds 5 (workflow claim functions, written against `public.` tables) and 6 (outbox retention
// column). New app images refuse to boot until both are applied, and they must work in a per-app
// schema.
it.skipIf(!adminUrl)(
  "upgrades a storage-v4 app schema to the new migrations inside its own schema",
  async () => {
    const admin = { connectionString: adminUrl, ssl: false as const };
    const pool = new pg.Pool(admin);
    try {
      await pool.query("DROP SCHEMA IF EXISTS embody_kanban CASCADE");
      // The schema as the previous provisionDatabase left it: migrations 1-4 only.
      await pool.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'embody_kanban_owner') THEN CREATE ROLE embody_kanban_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'embody_kanban_runtime') THEN CREATE ROLE embody_kanban_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT; END IF;
      END $$;
      ALTER ROLE embody_kanban_runtime PASSWORD 'kanban-disposable';
      GRANT embody_kanban_owner TO CURRENT_USER;
      CREATE SCHEMA embody_kanban AUTHORIZATION embody_kanban_owner;`);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE embody_kanban_owner");
        await client.query("SET LOCAL search_path TO embody_kanban, pg_catalog");
        await client.query(
          "CREATE TABLE embody_schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)",
        );
        for (const migration of STORAGE_MIGRATIONS.filter((m) => m.version <= 4)) {
          await client.query(migration.postgres);
          await client.query(
            "INSERT INTO embody_schema_migrations (version, applied_at) VALUES ($1, now())",
            [migration.version],
          );
        }
        await client.query(
          "INSERT INTO embody_outbox (id, org_id, event_name, payload, status, occurred_at, scheduled_at) VALUES (gen_random_uuid(), 'ws_test00001', 'demo.done', '{}', 'completed', now(), now())",
        );
        await client.query("GRANT USAGE ON SCHEMA embody_kanban TO embody_kanban_runtime");
        await client.query(
          "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA embody_kanban TO embody_kanban_runtime",
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      await pool.query(`ALTER ROLE embody_kanban_runtime SET search_path TO embody_kanban, pg_catalog;
      ALTER ROLE embody_kanban_runtime SET default_transaction_isolation TO 'serializable'`);

      await provisionDatabase(admin, { kanban: "kanban-disposable" });
      await provisionDatabase(admin, { kanban: "kanban-disposable" }); // idempotent
      const versions = (
        await pool.query<{ version: number }>(
          "SELECT version FROM embody_kanban.embody_schema_migrations ORDER BY 1",
        )
      ).rows.map((r) => r.version);
      expect(versions).toEqual(STORAGE_MIGRATIONS.map((m) => m.version));
      // Nothing was created in public; the existing completed outbox row got its retention time.
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 'embody_%'",
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM embody_kanban.embody_outbox WHERE status = 'completed' AND completed_at IS NOT NULL",
          )
        ).rows[0].n,
      ).toBe(1);
    } finally {
      await pool.end();
    }

    const runtime = new URL(adminUrl!);
    runtime.username = "embody_kanban_runtime";
    runtime.password = "kanban-disposable";
    // The new framework's storage boots (all migrations present) and its workflow functions run in the app schema.
    const storage = await openRuntimeStorage(runtime.toString(), "embody_kanban");
    await storage.close();
    const check = new pg.Pool({ connectionString: runtime.toString(), ssl: false });
    try {
      expect(
        (await check.query("SELECT * FROM embody_kanban.embody_active_workflow_versions()")).rows,
      ).toEqual([]);
    } finally {
      await check.end();
    }
  },
);
