// PD2 switch-runbook drill (docs/mvp/DATABASE.md "Switch runbook", step 4–6) for one app
// database, between any two adapters: provision on the source with the platform's own
// provisioning, write tenant rows as the runtime, `pg_dump` as the provisioner under the owner
// role, provision the same names on the target, `pg_restore --no-owner --role=<owner>`, rotate the
// runtime credential on the target, then verify migrations, checksum, RLS and least privilege.
// Both sides are torn down afterwards. pg_dump/pg_restore 16 run from the `postgres:16` image;
// credentials reach them as environment variables, never as arguments.
//
// SOURCE_PROVISIONER_URL / TARGET_PROVISIONER_URL: provisioner (CREATEDB CREATEROLE) URLs.
// SOURCE_DATABASE_PROVIDER / TARGET_DATABASE_PROVIDER (+ the adapter's settings, prefixed
// SOURCE_/TARGET_, e.g. TARGET_NEON_HOST): the adapters, as in `databaseProviderFromConfig`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, URL } from "node:url";

const ROOT = new URL("../../../", import.meta.url).pathname;
const IMAGE = "postgres:16";
const CA_BUNDLE = process.env.EMBODY_DRILL_CA_BUNDLE ?? "/etc/ssl/cert.pem";
const CA_IN_CONTAINER = "/etc/drill-ca.pem";

/** The `EMBODY_*` adapter configuration for one side, from `SOURCE_*`/`TARGET_*` variables. */
export function sideConfig(prefix, env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env))
    if (key.startsWith(`${prefix}_`) && key !== `${prefix}_PROVISIONER_URL`) {
      out[`EMBODY_${key.slice(prefix.length + 1)}`] = value;
    }
  return out;
}

/** libpq environment for a URL, as seen from inside a container. */
export function libpqEnv(value) {
  const url = new URL(value);
  const host = ["127.0.0.1", "localhost"].includes(url.hostname)
    ? "host.docker.internal"
    : url.hostname;
  return {
    PGHOST: host,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.slice(1),
    PGSSLMODE: url.searchParams.get("sslmode") ?? "prefer",
    // libpq verifies against the system trust store only when told to (PostgreSQL 16+).
    // The postgres image has no CA bundle: the operator's is mounted read-only (see `tool`).
    ...(url.searchParams.get("sslmode") === "verify-full"
      ? { PGSSLROOTCERT: CA_IN_CONTAINER }
      : {}),
    PGCONNECT_TIMEOUT: "30",
  };
}

function tool(args, pgEnv, directory) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...pgEnv };
    const child = spawn(
      "docker",
      [
        "run",
        "--rm",
        ...Object.keys(pgEnv).flatMap((name) => ["-e", name]),
        "-v",
        `${directory}:/drill`,
        ...(pgEnv.PGSSLROOTCERT ? ["-v", `${CA_BUNDLE}:${CA_IN_CONTAINER}:ro`] : []),
        IMAGE,
        ...args,
      ],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `${args[0]} failed (${code}): ${stderr.replace(/postgres(?:ql)?:\/\/\S+/g, "[REDACTED]").slice(0, 400)}`,
            ),
          ),
    );
  });
}

export async function switchDrill(env = process.env) {
  const gateway = await import("../../../packages/gateway/dist/index.js");
  const storage = await import("../../../packages/storage/dist/index.js");
  const { Client } = createRequire(new URL("packages/storage/package.json", pathToFileURL(ROOT)))(
    "pg",
  );
  const migrations = storage.STORAGE_MIGRATIONS.map((m) => ({
    version: m.version,
    compatibility: m.compatibility,
    postgres: m.postgres,
    ...(m.readerFloor !== undefined ? { readerFloor: m.readerFloor } : {}),
  }));
  const side = (prefix) => {
    const provisionerUrl = env[`${prefix}_PROVISIONER_URL`];
    if (!provisionerUrl) throw new Error(`${prefix}_PROVISIONER_URL required`);
    const provider = gateway.databaseProviderFromConfig(sideConfig(prefix, env));
    return {
      provider,
      provisionerUrl,
      database: new gateway.PostgresAppDatabase({
        provisionerUrl,
        provider,
        migrations,
        runtimeFunctions: storage.STORAGE_RUNTIME_FUNCTIONS,
      }),
    };
  };
  const source = side("SOURCE");
  const target = side("TARGET");
  const names = gateway.appResourceNames(
    "emd",
    `ws_${randomBytes(6).toString("hex")}`,
    "app_drill0001",
  );
  const org = "org_drill";
  const rows = 25;
  const query = async (url, statements) => {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 30_000 });
    await client.connect();
    try {
      const out = [];
      for (const [sql, values] of statements) out.push((await client.query(sql, values)).rows);
      return out;
    } finally {
      await client.end().catch(() => undefined);
    }
  };
  const asTenant = (sql) => [
    ["BEGIN"],
    ["SELECT set_config('app.current_org', $1, true)", [org]],
    [sql],
    ["COMMIT"],
  ];
  const drop = async ({ provider, provisionerUrl }) => {
    await query(provider.connectionUrl(provisionerUrl, "migration"), [
      // A pooler may still hold idle server sessions as the runtime role (Neon/PgBouncer):
      // the provisioner, which created that role, joins it and ends them first.
      [`GRANT "${names.runtimeRole}" TO CURRENT_USER WITH INHERIT TRUE`],
      [
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND usename = $2",
        [names.database, names.runtimeRole],
      ],
      // The provisioner owns nothing itself: it drops the database as the app's owner role.
      [`SET ROLE "${names.ownerRole}"`],
      [`DROP DATABASE IF EXISTS "${names.database}" WITH (FORCE)`],
      ["RESET ROLE"],
      [`DROP ROLE IF EXISTS "${names.runtimeRole}"`],
      [`DROP ROLE IF EXISTS "${names.ownerRole}"`],
    ]);
  };
  const directory = await mkdtemp(join(tmpdir(), "embody-switch-drill-"));
  const result = { source: source.provider.kind, target: target.provider.kind, rows };
  try {
    // Source: the app as it runs today.
    await source.database.ensure(names);
    const sourcePassword = randomBytes(24).toString("base64url");
    await source.database.setCredential(names, sourcePassword, "drill-1");
    while ((await source.database.applyNextMigration(names, 6)) === "applied");
    const sourceRuntime = source.database.runtimeUrl(names, sourcePassword);
    await query(
      sourceRuntime,
      asTenant(
        `INSERT INTO public.embody_entities (id, org_id, entity_type, data, created_at, updated_at) SELECT gen_random_uuid(), '${org}', 'card', jsonb_build_object('n', n), now(), now() FROM generate_series(1, ${rows}) AS n`,
      ),
    );
    const before = {
      migrations: await source.database.appliedMigrations(names),
      checksum: await source.database.checksum(names),
    };
    // Step 4: dump as the provisioner under the owner role; provision; restore.
    const dumpUrl = new URL(source.provider.connectionUrl(source.provisionerUrl, "migration"));
    dumpUrl.pathname = `/${names.database}`;
    await tool(
      [
        "pg_dump",
        "--format=custom",
        "--no-owner",
        `--role=${names.ownerRole}`,
        "--file=/drill/app.dump",
      ],
      libpqEnv(dumpUrl.href),
      directory,
    );
    await target.database.ensure(names);
    const restoreUrl = new URL(target.provider.connectionUrl(target.provisionerUrl, "migration"));
    restoreUrl.pathname = `/${names.database}`;
    await tool(
      [
        "pg_restore",
        "--no-owner",
        `--role=${names.ownerRole}`,
        "--single-transaction",
        "--exit-on-error",
        "--dbname=" + names.database,
        "/drill/app.dump",
      ],
      libpqEnv(restoreUrl.href),
      directory,
    );
    // Step 5: rotate the runtime credential on the target.
    const targetPassword = randomBytes(24).toString("base64url");
    await target.database.setCredential(names, targetPassword, "drill-2");
    const targetRuntime = target.database.runtimeUrl(names, targetPassword);
    // Step 6: verify.
    const [[tenant]] = (
      await query(targetRuntime, asTenant("SELECT count(*)::int AS n FROM public.embody_entities"))
    ).slice(2, 3);
    const [[untenanted]] = await query(targetRuntime, [
      ["SELECT count(*)::int AS n FROM public.embody_entities"],
    ]);
    let ddlDenied = false;
    try {
      await query(targetRuntime, [["CREATE TABLE public.drill_forbidden (id int)"]]);
    } catch (error) {
      ddlDenied = error?.code === "42501";
    }
    const after = {
      migrations: await target.database.appliedMigrations(names),
      checksum: await target.database.checksum(names),
    };
    // The next deployment finds the schema current (no migration re-applied).
    const nextDeploy = await target.database.applyNextMigration(names, 6);
    let oldCredentialRejected = false;
    try {
      await query(target.provider.runtimeUrl(names.database, names.runtimeRole, sourcePassword), [
        ["SELECT 1"],
      ]);
    } catch (error) {
      oldCredentialRejected = error?.code === "28P01";
    }
    Object.assign(result, {
      migrationsMatch: JSON.stringify(before.migrations) === JSON.stringify(after.migrations),
      checksumMatch: before.checksum === after.checksum && before.checksum !== "empty",
      tenantRows: tenant.n,
      rowsWithoutTenantContext: untenanted.n,
      runtimeDdlDenied: ddlDenied,
      nextDeploy,
      oldCredentialRejected,
    });
    result.pass =
      result.migrationsMatch &&
      result.checksumMatch &&
      result.tenantRows === rows &&
      result.rowsWithoutTenantContext === 0 &&
      result.runtimeDdlDenied &&
      result.nextDeploy === "current" &&
      result.oldCredentialRejected;
  } finally {
    await rm(directory, { recursive: true, force: true });
    for (const each of [source, target])
      await drop(each).catch(() => (result.teardownFailed = true));
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  switchDrill()
    .then((report) => {
      console.log(JSON.stringify({ message: "embody.pd2.switchDrill", ...report }));
      if (!report.pass) process.exitCode = 1;
    })
    .catch((error) => {
      console.log(
        JSON.stringify({
          message: "embody.pd2.switchDrill",
          error: String(error?.code ?? error?.message).replace(
            /postgres(?:ql)?:\/\/\S+/g,
            "[REDACTED]",
          ),
        }),
      );
      process.exitCode = 1;
    });
}
