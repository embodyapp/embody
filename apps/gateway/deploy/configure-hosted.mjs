// Hosted-profile provisioning, run by the operator from the repository root after building the
// gateway app (pnpm --filter "@embody/app-gateway..." build). Each step is separate so it can be
// reviewed and run on its own; none prints a secret value, and each can be re-run.
//
//   node apps/gateway/deploy/configure-hosted.mjs platform               # schema, roles, tables, grants
//   node apps/gateway/deploy/configure-hosted.mjs credentials            # workspace + owner/agent tokens
//   node apps/gateway/deploy/configure-hosted.mjs app-database <app>     # embody_<app> schema and roles for one app
//   node apps/gateway/deploy/configure-hosted.mjs app-schemas <app> ...  # upgrade app schemas to the current storage migrations
//   node apps/gateway/deploy/configure-hosted.mjs rename-org <from> <schema> ...  # move rows from a legacy org id to the workspace id
//   node apps/gateway/deploy/configure-hosted.mjs smoke-workspace <app>=<url> ... [--local]
//       # SMOKE_WORKSPACE_ID: owner/agent tokens like the workspace's, and the named apps pointing at
//       # the given services (staged releases), to smoke a gateway revision that has no traffic yet
//
// The database administrator connection comes from PLATFORM_ADMIN_DATABASE_URL (environment), or
// from ROOT_ENV_FILE (DATABASE_URL, or host/port/database/user/SUPABASE_PASSWORD). It is never
// written to the deploy env file. Generated values go to the deploy env file (mode 0600).
// DATABASE_CA_FILE (a PEM path, or `system`) verifies a non-local database.
import { randomBytes } from "node:crypto";
import { readFile, writeFile, chmod } from "node:fs/promises";
import { URL } from "node:url";
import { TextEncoder } from "node:util";
import { parseEnv } from "node:util";
import {
  appKeyBytes,
  credentialHash,
  issueGatewayToken,
  newCredential,
  openPlatformStore,
} from "@embody/gateway";
import {
  databaseCaFile,
  DEFAULT_CATALOG_IDS,
  googleIdentityTokens,
  provisionDatabase,
  provisionPlatform,
  renameOrg,
} from "../dist/src/service.js";
import { AGENT_SCOPES, CREDENTIAL_APPS, OWNER_SCOPES } from "./demo-catalog.mjs";
import { envFile, isLoopback, readEnvFile, settings, writeEnvFile } from "./deploy-target.mjs";

const STEPS = [
  "platform",
  "credentials",
  "app-database",
  "app-schemas",
  "rename-org",
  "smoke-workspace",
];
const [step, ...args] = process.argv.slice(2);
if (!STEPS.includes(step ?? "")) {
  console.error(`Usage: configure-hosted.mjs ${STEPS.join(" | ")} (see the header of this file)`);
  process.exit(2);
}
let env = await readEnvFile();
const setting = settings(env);
const save = async (changes, remove = []) => {
  env = { ...env, ...changes };
  for (const key of remove) delete env[key];
  await writeEnvFile(env);
};
const caSetting = () => ({
  DATABASE_CA_FILE: process.env.DATABASE_CA_FILE ?? env.DATABASE_CA_FILE,
});
// The hosted workspace: from the environment, else the deploy env file (saved there by `platform`).
const workspaceId = process.env.DEMO_WORKSPACE_ID ?? env.DEMO_WORKSPACE_ID;
if (!/^ws_[a-z0-9]{8,64}$/.test(workspaceId ?? ""))
  throw new Error(
    "Set DEMO_WORKSPACE_ID (like ws_xxxxxxxx) in the environment or the deploy env file",
  );

async function adminUrl() {
  if (process.env.PLATFORM_ADMIN_DATABASE_URL)
    return new URL(process.env.PLATFORM_ADMIN_DATABASE_URL);
  if (!process.env.ROOT_ENV_FILE)
    throw new Error(
      "Set PLATFORM_ADMIN_DATABASE_URL, or ROOT_ENV_FILE to the file holding the admin connection",
    );
  const root = parseEnv(await readFile(process.env.ROOT_ENV_FILE, "utf8"));
  if (root.DATABASE_URL) return new URL(root.DATABASE_URL);
  const url = new URL("postgresql://localhost/postgres");
  for (const key of ["host", "port", "database", "user", "SUPABASE_PASSWORD"])
    if (!root[key]) throw new Error(`ROOT_ENV_FILE requires ${key}`);
  url.hostname = root.host;
  url.port = root.port;
  url.pathname = "/" + root.database;
  url.username = root.user;
  url.password = root.SUPABASE_PASSWORD;
  return url;
}
async function adminConnection() {
  const url = await adminUrl();
  const caFile = databaseCaFile(caSetting(), url.toString());
  return {
    connectionString: url.toString(),
    connectionTimeoutMillis: 15_000,
    ssl: isLoopback(url.toString())
      ? false
      : { rejectUnauthorized: true, ...(caFile ? { ca: await readFile(caFile, "utf8") } : {}) },
  };
}
/** A runtime role's URL on the admin connection's server (pooler logins keep the tenant suffix). */
async function runtimeUrl(role, password) {
  const base = await adminUrl();
  const url = new URL(base);
  const original = decodeURIComponent(base.username);
  const suffix = original.includes(".") ? "." + original.split(".").slice(1).join(".") : "";
  url.username = `${role}${suffix}`;
  url.password = password;
  return url.toString();
}
const platformStore = (options) => {
  const url = setting("PLATFORM_DATABASE_URL");
  return openPlatformStore(url, databaseCaFile(caSetting(), url), options);
};

if (step === "platform") {
  const password = env.PLATFORM_DATABASE_PASSWORD ?? randomBytes(32).toString("hex");
  // Persist before provisioning so an interrupted run can resume with the same password.
  await save({
    PLATFORM_DATABASE_URL: await runtimeUrl("embody_platform_runtime", password),
    PLATFORM_DATABASE_PASSWORD: password,
    DEMO_WORKSPACE_ID: workspaceId,
  });
  await provisionPlatform(await adminConnection(), password);
  console.log(
    "Platform schema embody_platform ready; runtime role has table DML only. No secret values printed.",
  );
}

/** Issues each [envKey, actorId, actorType, grants, scopes] whose current token is not valid. */
async function issueTokens(store, workspace, wanted, expiresAt) {
  const issued = {};
  for (const [key, actorId, actorType, grants, scopes] of wanted) {
    const existing = env[key] && (await store.credential(workspace, credentialHash(env[key])));
    if (existing && !existing.revoked && Date.parse(existing.expiresAt) > Date.now()) continue;
    const { token, credential } = newCredential({
      workspaceId: workspace,
      expiresAt,
      grants,
      principal: {
        orgId: workspace,
        actorId,
        actorType,
        roles: actorType === "human" ? ["owner"] : [],
        scopes,
      },
    });
    await store.putCredential(credential, null);
    issued[key] = token;
  }
  return issued;
}

if (step === "credentials") {
  const store = await platformStore();
  try {
    if (!(await store.snapshot(workspaceId))) await store.createWorkspace(workspaceId);
    const grants = (...roles) =>
      CREDENTIAL_APPS.flatMap((appId) => roles.map((role) => ({ workspaceId, appId, role })));
    const issued = await issueTokens(
      store,
      workspaceId,
      [
        ["DEMO_OWNER_TOKEN", "demo-owner", "human", grants("app-caller", "operator"), OWNER_SCOPES],
        ["DEMO_AGENT_TOKEN", "codex-demo", "agent", grants("app-caller"), AGENT_SCOPES],
      ],
      new Date(Date.now() + 30 * 86_400_000).toISOString(),
    );
    await save(issued);
    console.log(
      `Workspace ${workspaceId}: ${Object.keys(issued).length ? `issued ${Object.keys(issued).join(", ")}` : "all credentials still valid"}. Tokens saved to the deploy env file; none printed.`,
    );
  } finally {
    await store.close();
  }
}

if (step === "app-database") {
  // One app's own entities in their own schema and roles (embody_<app>, owner and runtime roles).
  const [name] = args;
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name ?? "")) throw new Error("Usage: app-database <app>");
  const key = name.toUpperCase();
  const password = env[`${key}_DATABASE_PASSWORD`] ?? randomBytes(32).toString("hex");
  await save({
    [`${key}_DATABASE_URL`]: await runtimeUrl(`embody_${name}_runtime`, password),
    [`${key}_DATABASE_PASSWORD`]: password,
  });
  await provisionDatabase(await adminConnection(), { [name]: password });
  console.log(
    `Schema embody_${name} ready; runtime role has table DML only. No secret values printed.`,
  );
}

if (step === "app-schemas") {
  // Upgrade: apply storage migrations added since the schemas were provisioned. The roles exist,
  // so their passwords are only read from the env file (never changed); a missing one stops the step.
  if (!args.length) throw new Error("Usage: app-schemas <app> ...");
  const passwords = Object.fromEntries(
    args.map((name) => [name, env[`${name.toUpperCase()}_DATABASE_PASSWORD`]]),
  );
  for (const [name, password] of Object.entries(passwords))
    if (!password)
      throw new Error(`Missing ${name.toUpperCase()}_DATABASE_PASSWORD in the env file`);
  await provisionDatabase(await adminConnection(), passwords);
  console.log(
    `Schemas ${args.map((n) => `embody_${n}`).join(", ")} are at the current storage version. No secret values printed.`,
  );
}

if (step === "rename-org") {
  const [from, ...schemas] = args;
  if (!from || !schemas.length) throw new Error("Usage: rename-org <from> <schema> ...");
  const report = await renameOrg(await adminConnection(), from, workspaceId, schemas);
  console.log(`Moved rows from org '${from}' to '${workspaceId}':`);
  for (const [schema, tables] of Object.entries(report))
    for (const [table, count] of Object.entries(tables))
      console.log(`  ${schema}.${table}: ${count}`);
}

if (step === "smoke-workspace") {
  const local = args.includes("--local");
  const targets = args
    .filter((a) => a !== "--local")
    .map((pair) => {
      const [name, url] = pair.split(/=(.*)/s);
      const catalogId = DEFAULT_CATALOG_IDS[name ?? ""];
      if (!catalogId)
        throw new Error(
          `No catalog id for app "${name}" (known: ${Object.keys(DEFAULT_CATALOG_IDS).join(", ")})`,
        );
      const endpoint = new URL(url ?? "");
      const loopbackHttp = local && endpoint.protocol === "http:" && isLoopback(endpoint.href);
      if (
        (endpoint.protocol !== "https:" && !loopbackHttp) ||
        endpoint.pathname !== "/" ||
        endpoint.search
      )
        throw new Error(
          "Pass each app as <app>=https://<service origin> (http://127.0.0.1 only with --local)",
        );
      return { name, catalogId, endpoint: endpoint.origin };
    });
  if (!targets.length) throw new Error("Usage: smoke-workspace <app>=<url> ... [--local]");
  const smokeWorkspace = setting("SMOKE_WORKSPACE_ID");
  if (smokeWorkspace === workspaceId)
    throw new Error("SMOKE_WORKSPACE_ID must differ from DEMO_WORKSPACE_ID");
  const issuer = setting("GATEWAY_JWT_ISSUER");
  const gatewayKey = new TextEncoder().encode(setting("GATEWAY_JWT_SECRET"));
  // Each service serves the registration of what it runs (gateway-signed manifest route). Cloud Run
  // services admit only their invokers: the ID token impersonates the gateway's service account.
  const identityToken = local
    ? async () => null
    : googleIdentityTokens({ serviceAccount: setting("GATEWAY_SERVICE_ACCOUNT") });
  const principal = {
    orgId: smokeWorkspace,
    actorId: "deployer",
    actorType: "system",
    roles: [],
    scopes: [],
  };
  const store = await platformStore({ allowPrivateEndpoints: local });
  try {
    if (!(await store.snapshot(smokeWorkspace))) await store.createWorkspace(smokeWorkspace);
    for (const { name, catalogId, endpoint } of targets) {
      const token = await issueGatewayToken(principal, `${name}#manifest`, `smoke-${name}`, {
        issuer,
        key: appKeyBytes(gatewayKey, name),
      });
      const id = await identityToken(endpoint);
      const response = await globalThis.fetch(`${endpoint}/embody/manifest`, {
        headers: {
          "x-gateway-auth": `Bearer ${token}`,
          ...(id ? { authorization: `Bearer ${id}` } : {}),
        },
      });
      if (!response.ok) throw new Error(`${name}: the manifest route answered ${response.status}`);
      const { appId, version, manifest } = await response.json();
      if (appId !== name) throw new Error(`${endpoint} serves ${appId}, not ${name}`);
      const current =
        (await store.snapshot(smokeWorkspace)).apps.find((a) => a.appId === catalogId) ?? null;
      await store.putApp(
        {
          workspaceId: smokeWorkspace,
          appId: catalogId,
          activeRelease: "rel_smoke000001",
          state: "ready",
          registration: {
            protocolVersion: 1,
            appId: name,
            version,
            endpoint,
            healthCheckUrl: `${endpoint}/health`,
            manifest,
          },
        },
        current?.revision ?? null,
      );
    }
    const grants = (...roles) =>
      targets.flatMap(({ catalogId }) =>
        roles.map((role) => ({ workspaceId: smokeWorkspace, appId: catalogId, role })),
      );
    const saved = env;
    env = {};
    const issued = await issueTokens(
      store,
      smokeWorkspace,
      [
        [
          "DEMO_OWNER_TOKEN",
          "smoke-owner",
          "human",
          grants("app-caller", "operator"),
          OWNER_SCOPES,
        ],
        ["DEMO_AGENT_TOKEN", "smoke-agent", "agent", grants("app-caller"), AGENT_SCOPES],
      ],
      new Date(Date.now() + 2 * 86_400_000).toISOString(),
    );
    env = saved;
    // A separate env file smoke.mjs can read (GATEWAY_ENV_FILE), so the workspace's tokens stay untouched.
    const smokeFile = `${envFile}.smoke`;
    await writeFile(
      smokeFile,
      `DEMO_OWNER_TOKEN='${issued.DEMO_OWNER_TOKEN}'\nDEMO_AGENT_TOKEN='${issued.DEMO_AGENT_TOKEN}'\nDEMO_WORKSPACE_ID='${smokeWorkspace}'\n`,
      { mode: 0o600 },
    );
    await chmod(smokeFile, 0o600);
    console.log(
      `Workspace ${smokeWorkspace}: ${targets.map((t) => t.name).join(", ")} registered at the given services; smoke tokens (2 days) in ${smokeFile}; none printed.`,
    );
  } finally {
    await store.close();
  }
}
