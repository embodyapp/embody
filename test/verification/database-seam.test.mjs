// PD2 guard (docs/mvp/DATABASE.md): database-provider specifics live only in the adapters, and
// application SQL uses standard PostgreSQL 16 only. Fails on:
// 1. provider coupling (Cloud SQL connector socket/volume/client role/Auth Proxy, Neon endpoint
//    hosts) in product sources, harnesses or scripts outside the adapter files;
// 2. provider-specific SQL, roles, settings or extensions anywhere in product sources (adapters
//    included: they speak only transport, never SQL);
// 3. drift between the product Cloud SQL adapter and the harnesses' dependency-free twin.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { URL } from "node:url";
import * as infra from "../../infra/mvp/database/cloud-sql.mjs";
import * as gateway from "../../packages/gateway/dist/index.js";
import { STORAGE_MIGRATIONS } from "../../packages/storage/dist/index.js";

const ROOT = new URL("../../", import.meta.url).pathname;
const SKIP = new Set(["node_modules", "dist", ".terraform", "coverage", ".artifacts"]);
async function files(directory, accept) {
  const out = [];
  for (const entry of await readdir(join(ROOT, directory), { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path, accept)));
    else if (accept(entry.name)) out.push(path);
  }
  return out;
}
const source = (name) => /\.(?:ts|mts|mjs|js|tf|sh)$/.test(name) && !/\.d\.ts$/.test(name);
async function scanned() {
  const names = await readdir(join(ROOT, "packages"));
  // Product sources, plus the test fixtures the live harnesses import (m12/m13 workers).
  const packages = names.flatMap((name) => [
    `packages/${name}/src`,
    `packages/${name}/test/fixtures`,
  ]);
  const roots = [...packages, "infra/mvp", "scripts"];
  const all = [];
  for (const directory of roots)
    try {
      all.push(...(await files(directory, source)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  return all.map((path) => relative(ROOT, join(ROOT, path)));
}

/** Provider coupling tokens and the only files allowed to contain them. */
const COUPLING = [
  {
    provider: "Cloud SQL",
    pattern: /\/cloudsql\b|cloudSqlInstance\s*:|roles\/cloudsql\.client|cloud-sql-proxy/u,
    allowed: new Set([
      "packages/gateway/src/database-cloud-sql.ts",
      "infra/mvp/database/cloud-sql.mjs",
    ]),
  },
  {
    provider: "Neon",
    pattern: /\.neon\.tech\b|-pooler\b|neon_superuser|neondb_owner/u,
    allowed: new Set([
      "packages/gateway/src/database-neon.ts",
      // The configuration selector documents each adapter's settings.
      "packages/gateway/src/database-config.ts",
      "infra/mvp/database/neon-qualify.mjs",
    ]),
  },
  {
    // Instance provisioning is per provider by definition: only the Cloud SQL harnesses that
    // create, operate or probe the instance (M05/M09/M12) may call the Admin API.
    provider: "Cloud SQL Admin API",
    pattern: /sqladmin\.googleapis\.com/u,
    allowed: new Set([
      "infra/mvp/fixture/bootstrap.mjs",
      "infra/mvp/m05/main.tf",
      "infra/mvp/m09/main.tf",
      "infra/mvp/m09/gcp.mjs",
      "infra/mvp/m09/queue-probe.mjs",
      "infra/mvp/m12/gcp.mjs",
    ]),
  },
];

test("PD2: provider coupling appears only in the database adapters", async () => {
  const violations = [];
  for (const path of await scanned()) {
    const text = await readFile(join(ROOT, path), "utf8");
    for (const { provider, pattern, allowed } of COUPLING)
      if (!allowed.has(path) && pattern.test(text)) violations.push(`${provider}: ${path}`);
  }
  assert.deepEqual(violations, []);
});

/** Not standard PostgreSQL 16: provider roles, settings, schemas, admin functions, extensions. */
const PROVIDER_SQL = [
  /\bCREATE\s+EXTENSION\b/iu,
  /\bcloudsql(?:superuser|admin|iamuser)?\b|\bcloudsql\.[a-z_]+/iu,
  /\bneon_superuser\b|\bneon\.[a-z_]+\b|\bneon_utils\b/iu,
  /\brds_superuser\b|\brdsadmin\b|\brds\.[a-z_]+\b/iu,
  /\balloydb\b|\bgoogle_(?:columnar|ml)\w*\b|\bazure_\w+\b|\bpgaadauth\b/iu,
  /\bpg_cron\b|\bcron\.schedule\b|\bpg_stat_statements\b|\bpgaudit\b|\bpg_partman\b/iu,
  /\bsupabase_\w+\b|\bauth\.uid\(\)/iu,
];
const isSql = (text) =>
  /\b(?:SELECT|CREATE|ALTER|GRANT|REVOKE|INSERT|UPDATE|DELETE|SET|DROP)\b/iu.test(text);

test("PD2: application SQL is standard PostgreSQL 16 (no provider SQL or extensions)", async () => {
  // Product sources and their harness fixtures, plus the bootstrap SQL every provider runs.
  const product = (await scanned()).filter(
    (path) => path.startsWith("packages/") || path === "infra/mvp/m09/sql.mjs",
  );
  assert.ok(product.length > 20, "product sources found");
  const violations = [];
  for (const path of product) {
    const text = await readFile(join(ROOT, path), "utf8");
    // String literals and template literals only: comments may name providers.
    const literals =
      text.match(/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/gu) ?? [];
    for (const literal of literals)
      if (isSql(literal) || /EXTENSION/iu.test(literal))
        for (const pattern of PROVIDER_SQL)
          if (pattern.test(literal)) violations.push(`${path}: ${pattern}`);
  }
  for (const migration of STORAGE_MIGRATIONS)
    for (const pattern of PROVIDER_SQL)
      if (pattern.test(migration.postgres))
        violations.push(`storage migration ${migration.version}: ${pattern}`);
  assert.deepEqual(violations, []);
});

test("PD2: the guard catches what it is meant to catch", () => {
  const caught = (sql) => PROVIDER_SQL.some((pattern) => pattern.test(sql));
  for (const sql of [
    "CREATE EXTENSION IF NOT EXISTS pg_trgm",
    "GRANT cloudsqlsuperuser TO x",
    "ALTER ROLE x SET cloudsql.iam_authentication = on",
    "GRANT neon_superuser TO x",
    "SELECT cron.schedule('x', '* * * * *', 'SELECT 1')",
    "GRANT rds_superuser TO x",
    "grant cloudsqlsuperuser to x",
  ])
    assert.ok(caught(sql), sql);
  for (const sql of [
    "CREATE ROLE embody_x LOGIN NOSUPERUSER NOBYPASSRLS",
    "SELECT pg_advisory_xact_lock(hashtext($1))",
    "SELECT shobj_description(oid,'pg_authid') FROM pg_roles",
  ])
    assert.ok(!caught(sql), sql);
  const cloud = COUPLING[0].pattern;
  assert.ok(cloud.test('{ name: "x", cloudSqlInstance: { instances: [c] } }'));
  assert.ok(cloud.test("host=/cloudsql/p:r:i"));
  assert.ok(COUPLING[1].pattern.test("ep-a-1-pooler.us-east-2.aws.neon.tech"));
  const literalSql = (text) => isSql(text) && PROVIDER_SQL.some((p) => p.test(text));
  assert.ok(literalSql("grant cloudsqlsuperuser to x"));
});

test("PD2: the harness Cloud SQL twin matches the product adapter exactly", async () => {
  const connection = "embody-cloud:us-central1:embody-test-abc";
  const product = gateway.cloudSqlDatabase({ connection });
  assert.equal(infra.CLOUD_SQL_CLIENT_ROLE, gateway.CLOUD_SQL_CLIENT_ROLE);
  assert.equal(infra.cloudSqlSocket(connection), gateway.cloudSqlSocket(connection));
  assert.deepEqual(infra.cloudSqlAttachment(connection), product.runtimeAttachment());
  assert.equal(
    infra.cloudSqlInstanceCondition("embody-cloud", "embody-test-abc"),
    gateway.cloudSqlInstanceCondition("embody-cloud", "embody-test-abc"),
  );
  const dsn = "postgresql://embody_platform_runtime:x@localhost/embody_platform";
  assert.equal(infra.viaCloudSqlSocket(dsn, connection), product.connectionUrl(dsn, "runtime"));
  const grants = [];
  await product.authorizeRuntime(
    "rt@embody-cloud.iam.gserviceaccount.com",
    { addConditionedProjectMember: (grant) => grants.push(grant) && Promise.resolve() },
    undefined,
  );
  assert.equal(grants[0].role, infra.CLOUD_SQL_CLIENT_ROLE);
  assert.equal(
    grants[0].condition.expression,
    infra.cloudSqlInstanceCondition("embody-cloud", "embody-test-abc"),
  );
});

test("PD2: verification gates accept a Neon endpoint and a declared pooled alias only", async () => {
  const { databaseServiceIdentity, postgresConfiguration } =
    await import("../../scripts/verification.mjs");
  assert.deepEqual(
    databaseServiceIdentity({
      EMBODY_POSTGRES_PROVIDER: "neon",
      EMBODY_POSTGRES_PROVIDER_INSTANCE: "ep-cool-river-123456",
    }),
    { name: "postgres-service", provider: "neon", instance: "ep-cool-river-123456" },
  );
  assert.throws(
    () =>
      databaseServiceIdentity({
        EMBODY_POSTGRES_PROVIDER: "neon",
        EMBODY_POSTGRES_PROVIDER_INSTANCE: "ep-cool-river-123456",
        EMBODY_POSTGRES_URL: "postgresql://u:p@ep-other-1.us-east-2.aws.neon.tech/d",
      }),
    /must target the named endpoint/,
  );
  for (const instance of [
    "postgresql://u:p@h/d",
    "ep-x.us-east-2.aws.neon.tech",
    "prod",
    "ep-cool-river-123456-pooler",
  ])
    assert.throws(
      () =>
        databaseServiceIdentity({
          EMBODY_POSTGRES_PROVIDER: "neon",
          EMBODY_POSTGRES_PROVIDER_INSTANCE: instance,
        }),
      /Neon endpoint ID/,
    );
  const env = {
    EMBODY_POSTGRES_URL: "postgresql://rt:p@pool.example:5432/embody_test",
    EMBODY_POSTGRES_MIGRATION_URL: "postgresql://mg:p@direct.example:5432/embody_test",
    EMBODY_POSTGRES_OTHER_URL: "postgresql://ot:p@direct.example:5432/embody_other",
  };
  assert.throws(() => postgresConfiguration(env), /must differ on the same test database/);
  assert.equal(
    postgresConfiguration({
      ...env,
      EMBODY_POSTGRES_HOST_ALIASES: "pool.example=direct.example",
    }).runtime.hostname,
    "pool.example",
  );
  assert.throws(
    () =>
      postgresConfiguration({
        ...env,
        EMBODY_POSTGRES_URL: "postgresql://rt:p@pool.example:6543/embody_test",
        EMBODY_POSTGRES_HOST_ALIASES: "pool.example=direct.example",
      }),
    /must differ on the same test database/,
  );
  assert.throws(
    () => postgresConfiguration({ ...env, EMBODY_POSTGRES_HOST_ALIASES: "pool.example=elsewhere" }),
    /must point at the migration URL's host/,
  );
});
