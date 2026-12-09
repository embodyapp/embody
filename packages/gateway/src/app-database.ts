import { createHash } from "node:crypto";
import { Client } from "pg";
import {
  migrationRefusal,
  type AppDatabase,
  type AppResourceNames,
  type MigrationPolicyEntry,
  type WorkflowVersionInUse,
} from "./release-stages.js";

/**
 * M13 per-app database on the shared PostgreSQL instance (MD05: one Cloud SQL instance, one
 * database and least-privilege roles per app). The controller connects as a **provisioner** role
 * with `CREATEDB` and `CREATEROLE` and nothing else (no superuser, no `BYPASSRLS`): it creates the
 * app's owner role (no login; owns the schema; migrations run as it through `SET ROLE`) and its
 * runtime role (login, `CONNECTION LIMIT`, DML and the storage runtime functions only), and runs
 * only the platform's framework migrations, never customer SQL. Every connection is short-lived
 * and every statement bounded. See docs/mvp/RELEASES.md.
 */
export interface MigrationStep extends MigrationPolicyEntry {
  readonly postgres: string;
}
export interface PostgresAppDatabaseOptions {
  /** Provisioner connection to the instance's maintenance database (`postgres`). */
  readonly provisionerUrl: string;
  /**
   * Where the runtime connects: a Cloud SQL socket directory (`/cloudsql/<connection>`) or
   * `host:port` for local fixtures.
   */
  readonly runtimeHost: string;
  readonly migrations: readonly MigrationStep[];
  /** Function signatures the runtime may execute (`STORAGE_RUNTIME_FUNCTIONS`). */
  readonly runtimeFunctions: readonly string[];
  /** Concurrent runtime connections: 3 instances × pool 5 (RUNTIME). */
  readonly runtimeConnectionLimit?: number;
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
}
export class MigrationRefusedError extends Error {
  public constructor(public readonly reason: string) {
    super(`Migration refused: ${reason}`);
    this.name = "MigrationRefusedError";
  }
}

const IDENT = /^embody_[a-z0-9_]{1,48}$/;
const ident = (name: string): string => {
  if (!IDENT.test(name)) throw new TypeError("Unsafe SQL identifier");
  return `"${name}"`;
};
const PASSWORD = /^[A-Za-z0-9_-]{24,128}$/;
const SNAPSHOT_MARK = "embody-snapshot:";
/** A column name of a framework table (never customer input), quoted. */
const ident2 = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new TypeError("Unsafe SQL identifier");
  return `"${name}"`;
};
const MARKER = "embody-secret-version:";

export class PostgresAppDatabase implements AppDatabase {
  private readonly statementTimeoutMs: number;
  private readonly lockTimeoutMs: number;
  public constructor(private readonly options: PostgresAppDatabaseOptions) {
    this.statementTimeoutMs = options.statementTimeoutMs ?? 30_000;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
  }

  private async connect<T>(
    database: string | null,
    work: (client: Client) => Promise<T>,
  ): Promise<T> {
    const url = new URL(this.options.provisionerUrl);
    if (database !== null) url.pathname = `/${database}`;
    const client = new Client({
      connectionString: url.toString(),
      connectionTimeoutMillis: 5_000,
      statement_timeout: this.statementTimeoutMs,
      query_timeout: this.statementTimeoutMs + 5_000,
    });
    client.on("error", () => undefined);
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  public async ensure(names: AppResourceNames): Promise<void> {
    const owner = ident(names.ownerRole);
    const runtime = ident(names.runtimeRole);
    const database = ident(names.database);
    const limit = Number(this.options.runtimeConnectionLimit ?? 15);
    await this.connect(null, async (client) => {
      const self = ident(
        (await client.query<{ name: string }>("SELECT current_user AS name")).rows[0]!.name,
      );
      const roles = new Set(
        (
          await client.query<{ rolname: string }>(
            "SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])",
            [[names.ownerRole, names.runtimeRole]],
          )
        ).rows.map((row) => row.rolname),
      );
      if (!roles.has(names.ownerRole))
        await client.query(
          `CREATE ROLE ${owner} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
        );
      // The provisioner may act as the owner (DDL as it) but does not inherit its privileges.
      await client.query(`GRANT ${owner} TO ${self} WITH INHERIT FALSE, SET TRUE`);
      if (!roles.has(names.runtimeRole))
        await client.query(
          `CREATE ROLE ${runtime} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS CONNECTION LIMIT ${limit}`,
        );
      await client.query(
        `ALTER ROLE ${runtime} SET statement_timeout = ${Number(this.statementTimeoutMs)}`,
      );
      await client.query(
        `ALTER ROLE ${runtime} SET idle_in_transaction_session_timeout = ${Number(this.statementTimeoutMs)}`,
      );
      const exists = await client.query("SELECT 1 FROM pg_database WHERE datname=$1", [
        names.database,
      ]);
      if (!exists.rowCount) await client.query(`CREATE DATABASE ${database} OWNER ${owner}`);
      await client.query(`SET ROLE ${owner}`);
      await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${runtime}, ${self}`);
      await client.query("RESET ROLE");
    });
    await this.connect(names.database, async (client) => {
      await client.query(`SET ROLE ${owner}`);
      await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
      await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${owner}`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${runtime}`);
      await client.query("RESET ROLE");
    });
  }

  public async credentialMarker(names: AppResourceNames): Promise<string | null> {
    return this.connect(null, async (client) => {
      const comment = (
        await client.query<{ comment: string | null }>(
          "SELECT shobj_description(oid,'pg_authid') AS comment FROM pg_roles WHERE rolname=$1",
          [names.runtimeRole],
        )
      ).rows[0]?.comment;
      return comment?.startsWith(MARKER) ? comment.slice(MARKER.length) : null;
    });
  }

  public async setCredential(
    names: AppResourceNames,
    password: string,
    marker: string,
  ): Promise<void> {
    if (!PASSWORD.test(password) || !/^[A-Za-z0-9._/-]{1,200}$/.test(marker))
      throw new TypeError("Invalid credential");
    const runtime = ident(names.runtimeRole);
    await this.connect(null, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`ALTER ROLE ${runtime} PASSWORD '${password}'`);
        await client.query(`COMMENT ON ROLE ${runtime} IS '${MARKER}${marker}'`);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * A session advisory lock per app database, held on its own connection for the whole of
   * `work` (which includes a provider call), released on every path.
   */
  public async withCredentialLock<T>(names: AppResourceNames, work: () => Promise<T>): Promise<T> {
    return this.connect(null, async (client) => {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [`credential:${names.database}`]);
      try {
        return await work();
      } finally {
        await client
          .query("SELECT pg_advisory_unlock(hashtext($1))", [`credential:${names.database}`])
          .catch(() => undefined);
      }
    });
  }
  public runtimeUrl(names: AppResourceNames, password: string): string {
    const user = encodeURIComponent(names.runtimeRole);
    const secret = encodeURIComponent(password);
    const host = this.options.runtimeHost;
    return host.startsWith("/")
      ? // A URL needs a host (the hosted app validates it): `localhost` names the socket directory
        // given by `host`, which the driver uses instead (as the M12 worker's URL does).
        `postgresql://${user}:${secret}@localhost/${names.database}?host=${encodeURIComponent(host)}`
      : `postgresql://${user}:${secret}@${host}/${names.database}`;
  }

  private async applied(client: Client): Promise<number[]> {
    const ledger = await client.query<{ exists: string | null }>(
      "SELECT to_regclass('public.embody_schema_migrations')::text AS exists",
    );
    if (!ledger.rows[0]?.exists) return [];
    return (
      await client.query<{ version: number }>(
        "SELECT version FROM public.embody_schema_migrations ORDER BY version",
      )
    ).rows.map((row) => Number(row.version));
  }

  public async appliedMigrations(names: AppResourceNames): Promise<readonly number[]> {
    return this.connect(names.database, async (client) => {
      await client.query(`SET ROLE ${ident(names.ownerRole)}`);
      return this.applied(client);
    });
  }

  /**
   * One migration per call, in its own transaction as the owner, with statement and lock
   * timeouts (a migration that would block serving traffic for long fails and rolls back). The
   * plan is re-checked under a per-database advisory lock, so concurrent deployments of one app
   * never apply a version twice, and a refused plan executes nothing.
   */
  public async applyNextMigration(
    names: AppResourceNames,
    target: number,
  ): Promise<"applied" | "current"> {
    const owner = ident(names.ownerRole);
    const runtime = ident(names.runtimeRole);
    return this.connect(names.database, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${owner}`);
        await client.query(`SET LOCAL lock_timeout = ${Number(this.lockTimeoutMs)}`);
        await client.query(`SET LOCAL statement_timeout = ${Number(this.statementTimeoutMs)}`);
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [names.database]);
        const applied = await this.applied(client);
        const refusal = migrationRefusal(applied, target, this.options.migrations);
        if (refusal) throw new MigrationRefusedError(refusal);
        const next = this.options.migrations.find(
          (migration) => migration.version <= target && !applied.includes(migration.version),
        );
        if (!next) {
          await client.query("COMMIT");
          return "current" as const;
        }
        await client.query(
          "CREATE TABLE IF NOT EXISTS public.embody_schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)",
        );
        await client.query(next.postgres);
        await client.query(
          "INSERT INTO public.embody_schema_migrations (version, applied_at) VALUES ($1, now())",
          [next.version],
        );
        // Runtime grants: DML on data tables, read-only ledger, the narrow runtime functions.
        const tables = (
          await client.query<{ tablename: string }>(
            "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
          )
        ).rows.map((row) => row.tablename);
        for (const table of tables)
          await client.query(
            `GRANT ${table === "embody_schema_migrations" ? "SELECT" : "SELECT, INSERT, UPDATE, DELETE"} ON TABLE public.${ident(table)} TO ${runtime}`,
          );
        for (const signature of this.options.runtimeFunctions) {
          const exists = await client.query<{ fn: string | null }>(
            "SELECT to_regprocedure($1)::text AS fn",
            [`public.${signature}`],
          );
          if (exists.rows[0]?.fn)
            await client.query(`GRANT EXECUTE ON FUNCTION public.${signature} TO ${runtime}`);
        }
        await client.query("COMMIT");
        return "applied" as const;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  public async activeWorkflowVersions(
    names: AppResourceNames,
  ): Promise<readonly WorkflowVersionInUse[]> {
    return this.connect(names.database, async (client) => {
      await client.query(`SET ROLE ${ident(names.ownerRole)}`);
      const fn = await client.query<{ fn: string | null }>(
        "SELECT to_regprocedure('public.embody_active_workflow_versions()')::text AS fn",
      );
      if (!fn.rows[0]?.fn) return [];
      return (
        await client.query<{
          workflow_definition: string;
          workflow_version: string;
          running_instances: string;
        }>("SELECT * FROM public.embody_active_workflow_versions()")
      ).rows.map((row) => ({
        definition: row.workflow_definition,
        version: row.workflow_version,
        instances: Number(row.running_instances),
      }));
    });
  }

  private snapshotSchema(snapshotId: string): string {
    if (!/^snap_[A-Za-z0-9_-]{1,100}$/.test(snapshotId)) throw new TypeError("Invalid snapshot ID");
    return ident(
      `embody_snap_${createHash("sha256").update(snapshotId).digest("hex").slice(0, 24)}`,
    );
  }
  private async dataTables(client: Client, schema: string): Promise<string[]> {
    return (
      await client.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'embody_schema_migrations' ORDER BY tablename",
        [schema],
      )
    ).rows.map((row) => row.tablename);
  }

  /**
   * A consistent (repeatable-read) copy of every data table of this app's database into a
   * snapshot schema of the same database, in one transaction as the owner: it never touches the
   * shared instance or another app, and writers are not blocked while it runs. The schema
   * carries its time, so retention needs no table of its own. Existing snapshots are kept.
   */
  public async snapshot(names: AppResourceNames, snapshotId: string, now: Date): Promise<void> {
    const schema = this.snapshotSchema(snapshotId);
    await this.connect(names.database, async (client) => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try {
        await client.query(`SET LOCAL ROLE ${ident(names.ownerRole)}`);
        await client.query(`SET LOCAL lock_timeout = ${Number(this.lockTimeoutMs)}`);
        await client.query("SET LOCAL statement_timeout = '600s'");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [names.database]);
        const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [
          schema.slice(1, -1),
        ]);
        if (exists.rowCount) {
          await client.query("COMMIT");
          return;
        }
        await client.query(`CREATE SCHEMA ${schema}`);
        for (const table of await this.dataTables(client, "public")) {
          await client.query(
            `CREATE TABLE ${schema}.${ident(table)} (LIKE public.${ident(table)} INCLUDING DEFAULTS)`,
          );
          await client.query(
            `INSERT INTO ${schema}.${ident(table)} SELECT * FROM public.${ident(table)}`,
          );
        }
        // COMMENT takes no parameters; an ISO timestamp holds nothing but digits and `-:.TZ`.
        await client.query(`COMMENT ON SCHEMA ${schema} IS '${SNAPSHOT_MARK}${now.toISOString()}'`);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * Replaces the contents of every table the snapshot holds, in one transaction under exclusive
   * locks (everything written since is lost): parents first, so foreign keys hold.
   */
  public async restoreSnapshot(
    names: AppResourceNames,
    snapshotId: string,
  ): Promise<"restored" | "missing"> {
    const schema = this.snapshotSchema(snapshotId);
    return this.connect(names.database, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${ident(names.ownerRole)}`);
        await client.query(`SET LOCAL lock_timeout = '15s'`);
        await client.query("SET LOCAL statement_timeout = '600s'");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [names.database]);
        const present = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [
          schema.slice(1, -1),
        ]);
        if (!present.rowCount) {
          await client.query("ROLLBACK");
          return "missing" as const;
        }
        const saved = new Set(await this.dataTables(client, schema.slice(1, -1)));
        const live = (await this.dataTables(client, "public")).filter((table) => saved.has(table));
        for (const table of live)
          await client.query(`LOCK TABLE public.${ident(table)} IN ACCESS EXCLUSIVE MODE`);
        const references = (
          await client.query<{ child: string; parent: string }>(
            `SELECT c.relname AS child, p.relname AS parent FROM pg_constraint k
             JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE k.contype = 'f' AND n.nspname = 'public'`,
          )
        ).rows;
        const ordered: string[] = [];
        const placed = new Set<string>();
        while (ordered.length < live.length) {
          const next = live.find(
            (table) =>
              !placed.has(table) &&
              references
                .filter((r) => r.child === table && r.parent !== table && saved.has(r.parent))
                .every((r) => placed.has(r.parent)),
          );
          if (!next) throw new Error("Snapshot tables have a foreign key cycle");
          ordered.push(next);
          placed.add(next);
        }
        await client.query(`TRUNCATE ${live.map((table) => `public.${ident(table)}`).join(", ")}`);
        for (const table of ordered) {
          const columns = (
            await client.query<{ column_name: string }>(
              "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
              [schema.slice(1, -1), table],
            )
          ).rows
            .map((row) => ident2(row.column_name))
            .join(", ");
          await client.query(
            `INSERT INTO public.${ident(table)} (${columns}) SELECT ${columns} FROM ${schema}.${ident(table)}`,
          );
        }
        await client.query("COMMIT");
        return "restored" as const;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  public async pruneSnapshots(names: AppResourceNames, before: Date): Promise<number> {
    return this.connect(names.database, async (client) => {
      await client.query(`SET ROLE ${ident(names.ownerRole)}`);
      const old = (
        await client.query<{ nspname: string; comment: string }>(
          `SELECT n.nspname, obj_description(n.oid, 'pg_namespace') AS comment FROM pg_namespace n
           WHERE starts_with(n.nspname, 'embody_snap_')`,
        )
      ).rows.filter(
        (row) =>
          row.comment?.startsWith(SNAPSHOT_MARK) &&
          Date.parse(row.comment.slice(SNAPSHOT_MARK.length)) < before.getTime(),
      );
      for (const row of old) await client.query(`DROP SCHEMA ${ident(row.nspname)} CASCADE`);
      return old.length;
    });
  }

  /**
   * Evidence only: a checksum of the app's entity rows (id, type, data), computed as the owner,
   * so tests and the live suite can show a migration or rollback left the data unchanged.
   */
  public async checksum(names: AppResourceNames): Promise<string> {
    return this.connect(names.database, async (client) => {
      await client.query(`SET ROLE ${ident(names.ownerRole)}`);
      const exists = await client.query<{ t: string | null }>(
        "SELECT to_regclass('public.embody_entities')::text AS t",
      );
      if (!exists.rows[0]?.t) return "empty";
      return (
        await client.query<{ sum: string | null }>(
          "SELECT md5(coalesce(string_agg(id::text || ':' || entity_type || ':' || data::text, ',' ORDER BY id), '')) AS sum FROM public.embody_entities",
        )
      ).rows[0]!.sum!;
    });
  }
}
