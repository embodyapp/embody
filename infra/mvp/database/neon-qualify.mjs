// PD2 live qualification of the Neon adapter (docs/mvp/DATABASE.md). Runs from the operator's
// machine against a DEDICATED Neon project the owner created; never against customer data.
//
//   node infra/mvp/database/neon-qualify.mjs [--cold=N]
//
// Reads the project owner's direct connection string from a mode-0600 env file
// (`EMBODY_NEON_ENV_FILE`, default ~/.config/embody/neon-p2.env, key NEON_DIRECT_URL or DATABASE_URL) and never
// prints it. It creates the M03 fixture roles/databases plus the M13 provisioner role with fresh
// random passwords (kept in memory only), then runs, with zero skips required:
//   1. direct endpoint: storage/RLS/role suite (test:postgres), gateway-store suite and the M13
//      per-app database/role/migration suite (release.postgres) through the Neon adapter;
//   2. pooled endpoint for runtimes (migrations stay direct): storage and gateway-store again;
// then samples warm connection latency (direct and pooled) and N cold-start connections (the
// compute suspends after ~5 minutes idle; a cold start is evidenced by `pg_postmaster_start_time`).
// It refuses a project that is not dedicated and empty (fail closed, before creating or
// dropping anything); everything it created is dropped in `finally`, and an empty inventory is
// verified.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect as tcp } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { pathToFileURL, URL } from "node:url";
import {
  bootstrapStatements,
  latencySummary,
  percentile,
  releaseStatements,
  schemaStatements,
  SQL_LIMITS,
} from "../m09/sql.mjs";
import { redact } from "../../../scripts/verification.mjs";

const ROOT = new URL("../../../", import.meta.url).pathname;
const ROLES = [
  "embody_migrator",
  "embody_runtime",
  "embody_other",
  "embody_platform_migrator",
  "embody_platform_runtime",
];
const PROVISIONER = "embody_provisioner";
const FIXTURE_DATABASES = ["embody_test", "embody_other", "embody_platform"];
const MARKER = "embody-pd2-qualification";
/**
 * Teardown scope: fixture databases and roles carrying the qualification marker, and the
 * per-app databases/roles the test fixtures create under their test-only resource prefixes
 * (`emt`: M13 fixtures; `emd`: switch drill). A production platform's objects match neither
 * (its prefix is not a test prefix, and nothing marks them), even under the same names.
 * Per-app runtime roles carry credential markers, not this one, so they match by prefix only.
 */
export const qualificationObject = (name, note) =>
  /^embody_(?:emt|emd)_a[a-z0-9]+(?:_[or])?$/u.test(name) ||
  ([
    ...FIXTURE_DATABASES,
    "embody_migrator",
    "embody_runtime",
    "embody_platform_migrator",
    "embody_platform_runtime",
    PROVISIONER,
  ].includes(name) &&
    note === MARKER);

export async function ownerUrl(env = process.env) {
  // In-region job (neon-job.mjs): the URL arrives as a Secret Manager env reference.
  if (env.EMBODY_NEON_OWNER_URL) return env.EMBODY_NEON_OWNER_URL;
  const file = env.EMBODY_NEON_ENV_FILE ?? join(homedir(), ".config/embody/neon-p2.env");
  const info = await stat(file);
  if (info.mode & 0o077)
    throw new Error("Neon env file must not be readable by others (chmod 600)");
  const values = Object.fromEntries(
    (await readFile(file, "utf8"))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line.includes("="))
      .map((line) => [
        line.slice(0, line.indexOf("=")).trim(),
        line
          .slice(line.indexOf("=") + 1)
          .trim()
          .replace(/^['"]|['"]$/g, ""),
      ]),
  );
  // NEON_DIRECT_URL, or DATABASE_URL as in the .env file Neon's console offers (direct form).
  const value = values.NEON_DIRECT_URL ?? values.DATABASE_URL;
  if (!value) throw new Error("NEON_DIRECT_URL (or DATABASE_URL) missing from the Neon env file");
  return value;
}

function run(program, args, env) {
  return new Promise((resolve) => {
    // Child output is redacted again here (fixture URLs and passwords), whatever the child does.
    const child = spawn(program, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    // Redact whole lines only, so a secret split across two chunks is still caught.
    const lines = (stream, out) => {
      let pending = "";
      stream.on("data", (chunk) => {
        pending += chunk;
        const end = pending.lastIndexOf("\n");
        if (end < 0) return;
        out.write(redact(pending.slice(0, end + 1), env));
        pending = pending.slice(end + 1);
      });
      stream.on("end", () => pending && out.write(redact(pending, env)));
    };
    lines(child.stdout, process.stdout);
    lines(child.stderr, process.stderr);
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}
async function vitestCounts(file) {
  try {
    const report = JSON.parse(await readFile(file, "utf8"));
    const counts = { passed: 0, failed: 0, skipped: 0 };
    for (const suite of report.testResults ?? [])
      for (const test of suite.assertionResults ?? [])
        counts[
          test.status === "passed" ? "passed" : test.status === "failed" ? "failed" : "skipped"
        ]++;
    return counts;
  } catch {
    return null;
  }
}

/**
 * `rehearsal`: dry-run the whole flow (bootstrap, suites, teardown) against a local PostgreSQL 16
 * whose `ownerUrl` role is a non-superuser with CREATEDB CREATEROLE, like Neon's project owner,
 * through the plain adapter and without TLS. Used before spending on, or touching, a project.
 */
export async function qualifyNeon({ cold = 0, evidenceDir, rehearsal, teardownOnly } = {}) {
  const gateway = await import("../../../packages/gateway/dist/index.js");
  const { Client } = createRequire(new URL("packages/storage/package.json", pathToFileURL(ROOT)))(
    "pg",
  );
  const owner = new URL(rehearsal?.ownerUrl ?? (await ownerUrl()));
  const { direct, pooled } = rehearsal
    ? { direct: owner.host, pooled: owner.host }
    : gateway.neonEndpoints(owner.hostname);
  const endpointId = rehearsal ? "ep-local-rehearsal" : direct.split(".")[0];
  const neon = rehearsal
    ? gateway.postgresDatabase({ runtimeHost: direct })
    : gateway.neonDatabase({ host: direct });
  const adapterEnv = rehearsal
    ? { EMBODY_DATABASE_PROVIDER: "postgres", EMBODY_DATABASE_RUNTIME_HOST: direct }
    : {
        EMBODY_DATABASE_PROVIDER: "neon",
        EMBODY_NEON_HOST: direct,
        // Every pg connection (fixtures building URLs from a host only) negotiates verified TLS.
        PGSSLMODE: "verify-full",
      };
  const maintenance = owner.pathname.slice(1) || "neondb";
  const ownerDirect = neon.connectionUrl(owner.href, "migration");
  const passwords = Object.fromEntries(
    [...ROLES, PROVISIONER].map((role) => [role, randomBytes(24).toString("base64url")]),
  );
  const url = (role, database, use = "migration") =>
    neon.connectionUrl(
      `postgresql://${role}:${encodeURIComponent(passwords[role])}@${direct}/${database}`,
      use,
    );
  const asOwner = async (database, work) => {
    const target = new URL(ownerDirect);
    target.pathname = `/${database}`;
    const client = new Client({ connectionString: target.href, connectionTimeoutMillis: 30_000 });
    // A reset on an idle connection must not crash the run (live run 3).
    client.on("error", () => undefined);
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  };
  const inventory = () =>
    asOwner(maintenance, async (client) => ({
      databases: (
        await client.query(
          "SELECT datname FROM pg_database WHERE datname LIKE 'embody%' ORDER BY 1",
        )
      ).rows.map((r) => r.datname),
      roles: (
        await client.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'embody%' ORDER BY 1")
      ).rows.map((r) => r.rolname),
    }));
  /**
   * Drops every `embody%` database and role in the dedicated project. Databases are dropped as
   * their owner role (nobody here is a superuser): the per-app ones through the provisioner,
   * which may `SET ROLE` to the owners it created, the fixture ones through the project owner,
   * which may grant itself the fixture roles it created. Errors on one object do not stop the rest.
   */
  const teardown = async () => {
    const quote = (name) => `"${name.replaceAll('"', '""')}"`;
    const sweep = async (client) => {
      const databases = (
        await client.query(
          "SELECT datname, pg_get_userbyid(datdba) AS owner, shobj_description(oid, 'pg_database') AS note FROM pg_database WHERE datname LIKE 'embody%'",
        )
      ).rows.filter(({ datname, note }) => qualificationObject(datname, note));
      for (const { datname, owner } of databases) {
        await client.query(`GRANT ${quote(owner)} TO CURRENT_USER`).catch(() => undefined);
        // A pooler keeps idle server sessions (live run 4: PgBouncer as the runtime role) that
        // `DROP ... WITH (FORCE)` may only end for roles we act for: join each qualification
        // role still connected here, with INHERIT (the provisioner is NOINHERIT), and end them.
        const sessions = (
          await client.query(
            "SELECT pid, usename FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
            [datname],
          )
        ).rows.filter(({ usename }) => qualificationObject(usename, MARKER));
        for (const usename of new Set(sessions.map((row) => row.usename)))
          await client
            .query(`GRANT ${quote(usename)} TO CURRENT_USER WITH INHERIT TRUE`)
            .catch(() => undefined);
        for (const { pid } of sessions)
          await client.query("SELECT pg_terminate_backend($1)", [pid]).catch(() => undefined);
        try {
          await client.query(`SET ROLE ${quote(owner)}`);
          await client.query(`DROP DATABASE IF EXISTS ${quote(datname)} WITH (FORCE)`);
        } catch {
          // Not this identity's to drop; the other pass handles it.
        } finally {
          await client.query("RESET ROLE").catch(() => undefined);
        }
      }
      const roles = (
        await client.query(
          "SELECT rolname, shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname LIKE 'embody%' AND rolname <> current_user ORDER BY rolname = $1, rolname",
          [PROVISIONER],
        )
      ).rows.filter(({ rolname, note }) => qualificationObject(rolname, note));
      for (const { rolname } of roles)
        await client.query(`DROP ROLE IF EXISTS ${quote(rolname)}`).catch(() => undefined);
    };
    const exists = await asOwner(maintenance, async (client) => {
      const found =
        (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [PROVISIONER])).rowCount >
        0;
      // A leftover provisioner from an interrupted run gets this run's password.
      if (found)
        await client.query(`ALTER ROLE ${PROVISIONER} PASSWORD '${passwords[PROVISIONER]}'`);
      return found;
    });
    if (exists) {
      const client = new Client({
        connectionString: url(PROVISIONER, maintenance),
        connectionTimeoutMillis: 30_000,
      });
      // A reset on an idle connection must not crash the run (live run 3).
      client.on("error", () => undefined);
      await client.connect();
      try {
        await sweep(client);
      } finally {
        await client.end().catch(() => undefined);
      }
    }
    await asOwner(maintenance, sweep);
    return inventory();
  };

  // Recovery after an interrupted run: drops only marked or test-prefixed objects.
  if (teardownOnly)
    return { teardownOnly: true, inventoryAfterTeardown: await teardown(), pass: true };
  // Fail closed: only a DEDICATED, empty project is qualified, because teardown drops every
  // `embody%` database and role. A project holding a switched production platform (same
  // names) or any other user database is refused before anything is created or dropped.
  const found = await inventory();
  const others = await asOwner(maintenance, async (client) =>
    (
      await client.query(
        "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> ALL($1::text[])",
        [[maintenance, "postgres"]],
      )
    ).rows.map((row) => row.datname),
  );
  if (found.databases.length || found.roles.length || others.length)
    throw new Error(
      "Refusing: the Neon project is not a dedicated empty qualification project (it has databases or embody roles)",
    );
  const results = {
    endpoint: endpointId,
    region: rehearsal ? "local" : direct.split(".").slice(1, -2).join("."),
  };
  // Job images own /workspace as root (only its contents are the runtime user's): use /tmp there.
  const evidence =
    evidenceDir ?? process.env.EMBODY_NEON_EVIDENCE_DIR ?? join(ROOT, ".artifacts/neon");
  // The suites' default 5 s test timeout assumes a local server; from the operator to a remote
  // region every query pays a round trip, so remote runs allow more time per test.
  const timeoutMs = rehearsal ? 5_000 : Number(process.env.EMBODY_NEON_TEST_TIMEOUT_MS ?? 120_000);
  const timeouts = [`--testTimeout=${timeoutMs}`, `--hookTimeout=${timeoutMs}`];
  results.testTimeoutMs = timeoutMs;
  const suite = async (env, prepare, pkg, files, report, extra) => {
    for (const script of prepare)
      if ((await run(process.execPath, [script], env)) !== 0)
        return { exit: 1, status: "failed", counts: null, failedAt: script };
    const exit = await run(
      "pnpm",
      [
        "--filter",
        pkg,
        "exec",
        "vitest",
        "run",
        ...files,
        ...timeouts,
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${report}`,
      ],
      { ...env, ...extra },
    );
    const counts = await vitestCounts(report);
    const passed = exit === 0 && counts?.passed > 0 && !counts.failed && !counts.skipped;
    return { exit, status: passed ? "passed" : "failed", counts };
  };
  try {
    results.ownerRole = await asOwner(maintenance, async (client) => ({
      ...(
        await client.query(
          "SELECT rolcreaterole, rolcreatedb, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user",
        )
      ).rows[0],
      serverVersionNum: Number(
        (await client.query("SELECT current_setting('server_version_num') AS v")).rows[0].v,
      ),
    }));
    // Fixture: the M03 layout (as on Cloud SQL in M09) without connection limits while suites
    // run, plus the M13 provisioner (CREATEDB CREATEROLE, no BYPASSRLS, no data access).
    await asOwner(maintenance, async (client) => {
      // Every object is marked right after it is created (a role by its creator; a database
      // by its owner, which the bootstrap switches to next), so even an aborted bootstrap
      // leaves only marked objects for teardown.
      let created = null;
      for (const statement of bootstrapStatements(passwords, {
        ...SQL_LIMITS,
        runtimeConnectionLimit: -1,
        migratorConnectionLimit: -1,
      })) {
        await client.query(statement);
        const role = /^CREATE ROLE "([a-z_]+)"/u.exec(statement)?.[1];
        if (role) await client.query(`COMMENT ON ROLE "${role}" IS '${MARKER}'`);
        const database = /^CREATE DATABASE "([a-z_]+)"/u.exec(statement)?.[1];
        if (database) created = database;
        else if (created && /^SET ROLE /u.test(statement)) {
          await client.query(`COMMENT ON DATABASE "${created}" IS '${MARKER}'`);
          created = null;
        }
      }
      await client.query(
        `CREATE ROLE ${PROVISIONER} LOGIN PASSWORD '${passwords[PROVISIONER]}' NOSUPERUSER CREATEDB CREATEROLE NOINHERIT NOBYPASSRLS`,
      );
      await client.query(`COMMENT ON ROLE ${PROVISIONER} IS '${MARKER}'`);
    });
    for (const [database, statements] of Object.entries(schemaStatements()))
      await asOwner(database, async (client) => {
        for (const statement of statements) await client.query(statement);
      });
    await asOwner(maintenance, async (client) => {
      for (const statement of releaseStatements()) await client.query(statement);
    });

    const base = {
      ...process.env,
      EMBODY_POSTGRES_PROVIDER: "neon",
      EMBODY_POSTGRES_PROVIDER_INSTANCE: endpointId,
      ...adapterEnv,
      EMBODY_POSTGRES_MIGRATION_URL: url("embody_migrator", "embody_test"),
      EMBODY_POSTGRES_OTHER_URL: url("embody_other", "embody_other"),
      EMBODY_PLATFORM_MIGRATION_URL: url("embody_platform_migrator", "embody_platform"),
      EMBODY_PROVISIONER_URL: url(PROVISIONER, maintenance),
    };
    delete base.EMBODY_POSTGRES_TEST_CONTAINER;
    if (rehearsal) {
      // A local server is identified by its container, never as a Neon endpoint.
      delete base.EMBODY_POSTGRES_PROVIDER;
      delete base.EMBODY_POSTGRES_PROVIDER_INSTANCE;
      base.EMBODY_POSTGRES_TEST_CONTAINER = rehearsal.container;
    }
    delete base.EMBODY_NEON_ENV_FILE;
    delete base.EMBODY_NEON_OWNER_URL; // never handed to child processes
    const modes = {
      direct: {
        EMBODY_POSTGRES_URL: url("embody_runtime", "embody_test"),
        EMBODY_PLATFORM_URL: url("embody_platform_runtime", "embody_platform"),
        EMBODY_NEON_POOLED: "false",
      },
      pooled: {
        EMBODY_POSTGRES_URL: url("embody_runtime", "embody_test", "runtime"),
        EMBODY_PLATFORM_URL: url("embody_platform_runtime", "embody_platform", "runtime"),
        EMBODY_POSTGRES_HOST_ALIASES: `${pooled.split(":")[0]}=${direct.split(":")[0]}`,
        EMBODY_NEON_POOLED: "true",
      },
    };
    for (const [mode, extra] of Object.entries(modes)) {
      const directory = join(evidence, mode);
      await mkdir(directory, { recursive: true });
      const env = { ...base, ...extra, EMBODY_TEST_EVIDENCE_DIR: directory };
      results[mode] = {
        // Same prerequisites, fixture preparation and test files as `test:postgres` and
        // `test:gateway-store`, with timeouts sized for a remote server (`timeouts`).
        storage: await suite(
          env,
          ["scripts/postgres-prerequisites.mjs", "scripts/prepare-postgres.mjs"],
          "@embody/storage",
          [
            "test/postgres.test.ts",
            "test/kernel-adapters.test.ts",
            "test/request-only.postgres.test.ts",
          ],
          join(directory, "storage.json"),
          { EMBODY_POSTGRES_REQUIRED: "true", EMBODY_POSTGRES_SKIP_SCHEMA: "true" },
        ),
        gatewayStore: await suite(
          env,
          ["scripts/platform-prerequisites.mjs", "scripts/prepare-platform.mjs"],
          "@embody/gateway",
          ["test/postgres-store.test.ts"],
          join(directory, "gateway-store.json"),
          { EMBODY_PLATFORM_REQUIRED: "true" },
        ),
      };
      // The hosted app runtime's own pool (hosted profile: startup timeouts, max 5) booting
      // 20 times concurrently on this endpoint, as `createAppHost` does in Cloud Run.
      const hostReport = join(directory, "hosted.json");
      const hosted = await run(
        "pnpm",
        [
          "--filter",
          "@embody/host",
          "exec",
          "vitest",
          "run",
          "test/request-only-postgres.test.ts",
          ...timeouts,
          "--reporter=default",
          "--reporter=json",
          `--outputFile=${hostReport}`,
        ],
        { ...env, EMBODY_POSTGRES_REQUIRED: "true" },
      );
      results[mode].hostedApps = { exit: hosted, counts: await vitestCounts(hostReport) };
      if (mode === "direct") {
        // M13 per-app databases, roles, credentials and migrations through the Neon adapter
        // (provisioning on the direct endpoint, app runtimes on the pooled one).
        const report = join(directory, "release.json");
        const exit = await run(
          "pnpm",
          [
            "--filter",
            "@embody/gateway",
            "exec",
            "vitest",
            "run",
            "test/release.postgres.test.ts",
            ...timeouts,
            "--reporter=default",
            "--reporter=json",
            `--outputFile=${report}`,
          ],
          { ...env, EMBODY_NEON_POOLED: "true", EMBODY_PLATFORM_REQUIRED: "true" },
        );
        results[mode].appDatabases = { exit, counts: await vitestCounts(report) };
      }
    }

    // Latency from the operator (record where it was measured: not in-region).
    const sample = async (connectionString) => {
      const started = performance.now();
      const client = new Client({ connectionString, connectionTimeoutMillis: 30_000 });
      // A reset on an idle connection must not crash the run (live run 3).
      client.on("error", () => undefined);
      try {
        await client.connect();
        const row = (
          await client.query(
            "SELECT now() - pg_postmaster_start_time() AS up, extract(epoch FROM now() - pg_postmaster_start_time())::float AS s",
          )
        ).rows[0];
        return { ms: performance.now() - started, uptimeS: row.s };
      } finally {
        await client.end().catch(() => undefined);
      }
    };
    const rtt = [];
    for (let index = 0; index < 10; index++) {
      const started = performance.now();
      await new Promise((resolve, reject) => {
        const socket = tcp(
          { host: direct.split(":")[0], port: Number(direct.split(":")[1] ?? 5432) },
          () => {
            socket.end();
            resolve();
          },
        );
        socket.on("error", reject);
      });
      rtt.push(performance.now() - started);
    }
    results.tcpRttMs = {
      p50: Math.round(percentile(rtt, 50)),
      p95: Math.round(percentile(rtt, 95)),
    };
    for (const [mode, use] of [
      ["direct", "migration"],
      ["pooled", "runtime"],
    ]) {
      const samples = [];
      for (let index = 0; index < 20; index++)
        samples.push((await sample(url("embody_runtime", "embody_test", use))).ms);
      results[`warm-${mode}`] = latencySummary(samples);
    }
    results.cold = [];
    for (let index = 0; index < cold; index++) {
      // Free-tier computes suspend after 5 minutes without connections.
      await delay(6 * 60_000);
      const cold = await sample(url("embody_runtime", "embody_test", "runtime"));
      results.cold.push({
        ms: Math.round(cold.ms),
        computeUptimeS: Math.round(cold.uptimeS),
        coldStart: cold.uptimeS < 60,
      });
    }
  } finally {
    results.inventoryAfterTeardown = await teardown().catch(() => ({ error: "teardown failed" }));
  }
  const ok = (gateResult) =>
    gateResult?.exit === 0 && gateResult?.status === "passed" && gateResult?.counts?.skipped === 0;
  results.pass =
    ok(results.direct?.storage) &&
    ok(results.direct?.gatewayStore) &&
    results.direct?.appDatabases?.exit === 0 &&
    results.direct?.appDatabases?.counts?.skipped === 0 &&
    ok(results.pooled?.storage) &&
    ok(results.pooled?.gatewayStore) &&
    ["direct", "pooled"].every(
      (mode) =>
        results[mode]?.hostedApps?.exit === 0 &&
        results[mode]?.hostedApps?.counts?.passed > 0 &&
        results[mode]?.hostedApps?.counts?.skipped === 0,
    ) &&
    results.inventoryAfterTeardown?.databases?.length === 0 &&
    results.inventoryAfterTeardown?.roles?.length === 0;
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cold = Number(/^--cold=(\d+)$/.exec(process.argv[2] ?? "")?.[1] ?? 0);
  const rehearsal = process.env.EMBODY_NEON_REHEARSAL_OWNER_URL
    ? {
        ownerUrl: process.env.EMBODY_NEON_REHEARSAL_OWNER_URL,
        container: process.env.EMBODY_NEON_REHEARSAL_CONTAINER,
      }
    : undefined;
  qualifyNeon({ cold, rehearsal, teardownOnly: process.argv.includes("--teardown") })
    .then((report) => {
      // One log line in a job (Cloud Logging splits multi-line output), indented otherwise.
      const compact = process.env.EMBODY_NEON_COMPACT === "1";
      console.log(
        JSON.stringify(
          { message: "embody.pd2.neonQualification", ...report },
          null,
          compact ? 0 : 2,
        ),
      );
      if (!report.pass) process.exitCode = 1;
    })
    .catch((error) => {
      // Messages from pg never include passwords; URLs are never thrown by this script.
      console.log(
        JSON.stringify({
          message: "embody.pd2.neonQualification",
          error: error?.code ?? error?.message?.replace(/postgres(?:ql)?:\/\/\S+/g, "[REDACTED]"),
        }),
      );
      process.exitCode = 1;
    });
}
