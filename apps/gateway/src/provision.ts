import pg from "pg";
import {
  missingPlatformTables,
  PLATFORM_SCHEMA,
  PostgresGatewayStore,
  RELEASES_MIGRATION,
  RELEASES_TABLE,
} from "@embody/gateway";
import { STORAGE_MIGRATIONS, STORAGE_RUNTIME_FUNCTIONS } from "@embody/storage";

// Operator provisioning, run with the database administrator's connection (never by the running
// gateway, whose platform role has table DML only): the platform schema and roles, per-app schemas
// and roles, and a one-off org-id move for data written before workspaces existed.

const OWNER = `${PLATFORM_SCHEMA}_owner`;
const RUNTIME = `${PLATFORM_SCHEMA}_runtime`;
// Provisioning migrates with private endpoints allowed; the runtime store sets its own policy.
const policy = { credentials: {}, allowPrivateEndpoints: true } as const;

const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const APP_NAME = /^[a-z][a-z0-9_]{0,40}$/;

/**
 * Admin-run, idempotent: each named app's schema (`embody_<app>`), NOLOGIN owner, LOGIN runtime
 * role (DML only) and storage migrations. `passwords` maps app name → runtime role password; an
 * existing role keeps its password.
 */
export async function provisionDatabase(
  admin: pg.PoolConfig,
  passwords: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const names = Object.keys(passwords).filter((name) => passwords[name]);
  for (const name of names)
    if (!APP_NAME.test(name)) throw new Error(`Invalid app name for a database schema: ${name}`);
  const pool = new pg.Pool({ ...admin, max: 1 });
  try {
    const client = await pool.connect();
    try {
      for (const name of names) {
        const schema = `embody_${name}`;
        const owner = `${schema}_owner`;
        const runtime = `${schema}_runtime`;
        await client.query("BEGIN");
        try {
          const administrator = (
            await client.query<{ name: string }>("SELECT current_user AS name")
          ).rows[0]!;
          for (const [role, attributes] of [
            [owner, "NOLOGIN"],
            [runtime, `LOGIN PASSWORD ${literal(passwords[name]!)}`],
          ] as const) {
            const found = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
            if (!found.rowCount)
              await client.query(
                `CREATE ROLE ${ident(role)} ${attributes} NOSUPERUSER NOBYPASSRLS NOINHERIT`,
              );
          }
          await client.query(`GRANT ${ident(owner)} TO ${ident(administrator.name)}`);
          const existing = await client.query<{ owner: string }>(
            "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1",
            [schema],
          );
          if (existing.rowCount && existing.rows[0]!.owner !== owner)
            throw new Error("Existing schema has an unexpected owner; refusing to change it");
          await client.query(
            `CREATE SCHEMA IF NOT EXISTS ${ident(schema)} AUTHORIZATION ${ident(owner)}`,
          );
          await client.query(`SET LOCAL ROLE ${ident(owner)}`);
          await client.query(`SET LOCAL search_path TO ${ident(schema)}, pg_catalog`);
          await client.query(
            "CREATE TABLE IF NOT EXISTS embody_schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)",
          );
          for (const migration of STORAGE_MIGRATIONS) {
            const found = await client.query(
              "SELECT 1 FROM embody_schema_migrations WHERE version = $1",
              [migration.version],
            );
            if (found.rowCount) continue;
            // The workflow functions (v5) name their tables `public.embody_*`; in a per-app schema
            // they must name this schema's tables.
            await client.query(
              migration.postgres.replaceAll("public.embody_", `${ident(schema)}.embody_`),
            );
            await client.query(
              "INSERT INTO embody_schema_migrations (version, applied_at) VALUES ($1, now())",
              [migration.version],
            );
          }
          await client.query(`REVOKE ALL ON SCHEMA ${ident(schema)} FROM PUBLIC`);
          await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${ident(schema)} FROM PUBLIC`);
          await client.query(`GRANT USAGE ON SCHEMA ${ident(schema)} TO ${ident(runtime)}`);
          await client.query(
            `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${ident(schema)} TO ${ident(runtime)}`,
          );
          // The workflow functions are SECURITY DEFINER and revoked from PUBLIC; the runtime role runs them.
          for (const fn of STORAGE_RUNTIME_FUNCTIONS)
            await client.query(
              `GRANT EXECUTE ON FUNCTION ${ident(schema)}.${fn} TO ${ident(runtime)}`,
            );
          await client.query(`RESET ROLE`);
          // Session pooling is required until these settings are verified for any
          // alternate pooler. Startup options reinforce this at the app boundary.
          await client.query(
            `ALTER ROLE ${ident(runtime)} SET search_path TO ${ident(schema)}, pg_catalog`,
          );
          await client.query(
            `ALTER ROLE ${ident(runtime)} SET default_transaction_isolation TO 'serializable'`,
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/**
 * Admin-run, idempotent: the platform schema, its NOLOGIN owner and LOGIN runtime role, the
 * platform tables (`PostgresGatewayStore.migrate`) and the release log, and table DML for the
 * runtime role only. Re-running it upgrades an existing schema additively.
 */
export async function provisionPlatform(
  admin: pg.PoolConfig,
  runtimePassword: string,
): Promise<void> {
  const pool = new pg.Pool({ ...admin, max: 1 });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const administrator = (await client.query<{ name: string }>("SELECT current_user AS name"))
        .rows[0]!;
      for (const [role, attributes] of [
        [OWNER, "NOLOGIN"],
        [RUNTIME, `LOGIN PASSWORD ${literal(runtimePassword)}`],
      ] as const) {
        const found = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
        if (!found.rowCount)
          await client.query(
            `CREATE ROLE ${ident(role)} ${attributes} NOSUPERUSER NOBYPASSRLS NOINHERIT`,
          );
      }
      await client.query(`GRANT ${ident(OWNER)} TO ${ident(administrator.name)}`);
      const existing = await client.query<{ owner: string }>(
        "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1",
        [PLATFORM_SCHEMA],
      );
      if (existing.rowCount && existing.rows[0]!.owner !== OWNER)
        throw new Error("Existing platform schema has an unexpected owner; refusing to change it");
      await client.query(
        `CREATE SCHEMA IF NOT EXISTS ${ident(PLATFORM_SCHEMA)} AUTHORIZATION ${ident(OWNER)}`,
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
  // Migrate into the platform schema as the admin, then hand the tables to the owner role.
  // Only search_path is passed as a startup option: some poolers drop a startup `role`.
  const searchPath = `-c search_path=${PLATFORM_SCHEMA},pg_catalog`;
  const store = new PostgresGatewayStore({ ...admin, max: 1, options: searchPath }, policy);
  try {
    await store.migrate();
  } finally {
    await store.close();
  }
  const releases = new pg.Pool({ ...admin, max: 1, options: searchPath });
  try {
    await releases.query(RELEASES_MIGRATION);
  } finally {
    await releases.end();
  }
  const grants = new pg.Pool({ ...admin, max: 1 });
  try {
    const tables = (
      await grants.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND (tablename LIKE 'embody_platform_%' OR tablename = $2) ORDER BY 1",
        [PLATFORM_SCHEMA, RELEASES_TABLE],
      )
    ).rows;
    const missing = missingPlatformTables(tables.map((row) => row.tablename));
    if (missing.length)
      throw new Error(`Missing platform tables in ${PLATFORM_SCHEMA}: ${missing.join(", ")}`);
    for (const { tablename } of tables)
      await grants.query(
        `ALTER TABLE ${ident(PLATFORM_SCHEMA)}.${ident(tablename)} OWNER TO ${ident(OWNER)}`,
      );
    await grants.query(`SET ROLE ${ident(OWNER)};
      REVOKE ALL ON SCHEMA ${ident(PLATFORM_SCHEMA)} FROM PUBLIC;
      REVOKE ALL ON ALL TABLES IN SCHEMA ${ident(PLATFORM_SCHEMA)} FROM PUBLIC;
      GRANT USAGE ON SCHEMA ${ident(PLATFORM_SCHEMA)} TO ${ident(RUNTIME)};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${ident(PLATFORM_SCHEMA)} TO ${ident(RUNTIME)};
      RESET ROLE;
      ALTER ROLE ${ident(RUNTIME)} SET search_path TO ${ident(PLATFORM_SCHEMA)}, pg_catalog;`);
    const owners = (
      await grants.query<{ tableowner: string }>(
        "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = $1",
        [PLATFORM_SCHEMA],
      )
    ).rows;
    if (owners.length !== 1 || owners[0]!.tableowner !== OWNER)
      throw new Error("Platform tables are not owned by the platform owner role");
  } finally {
    await grants.end();
  }
}

/**
 * Admin-run, one transaction per app schema: moves rows from a legacy org id to the workspace id
 * (hosted mode requires orgId === workspaceId). Refuses if the target id already has rows; running
 * it again after a completed move is a no-op.
 */
export async function renameOrg(
  admin: pg.PoolConfig,
  from: string,
  to: string,
  schemas: readonly string[],
): Promise<Record<string, Record<string, number>>> {
  const pool = new pg.Pool({ ...admin, max: 1 });
  const report: Record<string, Record<string, number>> = {};
  try {
    const client = await pool.connect();
    try {
      for (const schema of schemas) {
        await client.query("BEGIN");
        try {
          await client.query(`SET LOCAL ROLE ${ident(`${schema}_owner`)}`);
          const { rows: tables } = await client.query<{ table_name: string }>(
            `SELECT table_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'org_id' ORDER BY table_name`,
            [schema],
          );
          const moved: Record<string, number> = {};
          report[schema] = moved;
          for (const { table_name } of tables) {
            const qualified = `${ident(schema)}.${ident(table_name)}`;
            const count = async (org: string) =>
              (
                await client.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM ${qualified} WHERE org_id = $1`,
                  [org],
                )
              ).rows[0]!.n;
            const before = await count(from);
            // Merging two orgs' data is refused.
            if (before && (await count(to)))
              throw new Error(
                `${schema}.${table_name} already has rows for ${to}; refusing to merge`,
              );
            const updated = await client.query(
              `UPDATE ${qualified} SET org_id = $2 WHERE org_id = $1`,
              [from, to],
            );
            if (updated.rowCount !== before)
              throw new Error(`${schema}.${table_name} row count changed during rename`);
            moved[table_name] = updated.rowCount ?? 0;
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
  return report;
}
