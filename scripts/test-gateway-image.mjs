#!/usr/bin/env node
// Container smoke for the gateway image (apps/gateway/Dockerfile), against a throwaway PostgreSQL:
//   pnpm test:gateway-image [--image <tag>]   (builds embody-gateway:smoke unless --image is given)
// 1. Starts postgres:16 (loopback port, made-up credentials) and runs the image's migration entry.
// 2. Provisions a test workspace and a credential through the platform runtime role.
// 3. Boots the image in the hosted profile and checks /health, the unauthenticated 401, an
//    authenticated catalog call and that the process does not run as root.
// Everything it starts is removed afterwards. Needs Docker and a built workspace (pnpm build).
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";

// The built workspace package (root scripts do not resolve workspace packages by name).
const { newCredential, openPlatformStore } = await import(
  new URL("../packages/gateway/dist/index.js", import.meta.url).href
);

const argv = process.argv.slice(2);
const given = argv.includes("--image") ? argv[argv.indexOf("--image") + 1] : undefined;
const image = given ?? "embody-gateway:smoke";
const suffix = randomBytes(4).toString("hex");
const database = `embody-gateway-smoke-db-${suffix}`;
const gateway = `embody-gateway-smoke-${suffix}`;
const adminPassword = randomBytes(16).toString("hex");
const runtimePassword = randomBytes(16).toString("hex");
const workspaceId = "ws_smoke0001";

function docker(args, { check = true } = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (check && result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

async function until(label, check, seconds = 60) {
  for (let i = 0; i < seconds * 2; i++) {
    try {
      if (await check()) return;
    } catch {
      // Not ready yet.
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let failed = false;
const started = Date.now();
try {
  if (!given) {
    const build = spawnSync(
      "docker",
      ["build", "-f", "apps/gateway/Dockerfile", "-t", image, "."],
      { stdio: "inherit", cwd: new URL("..", import.meta.url).pathname },
    );
    if (build.status !== 0) throw new Error("Gateway image build failed");
  }
  // The gateway joins the database container's network namespace, so the database is on its
  // loopback (no TLS, no CA needed) and the gateway's port is published by the database container.
  docker([
    "run",
    "-d",
    "--name",
    database,
    "-e",
    `POSTGRES_PASSWORD=${adminPassword}`,
    "-p",
    "127.0.0.1::5432",
    "-p",
    "127.0.0.1::8080",
    "postgres:16",
  ]);
  const port = (inner) =>
    docker(["port", database, `${inner}/tcp`])
      .split("\n")[0]
      .split(":")
      .at(-1);
  const dbPort = port(5432);
  const gatewayPort = port(8080);
  await until("PostgreSQL", () =>
    docker(["exec", database, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], {
      check: false,
    }).includes("accepting"),
  );

  // Migrate with the image's maintenance entry, as an operator job would.
  docker([
    "run",
    "--rm",
    "--network",
    `container:${database}`,
    "-e",
    `PLATFORM_ADMIN_DATABASE_URL=postgresql://postgres:${adminPassword}@127.0.0.1:5432/postgres`,
    "-e",
    `PLATFORM_RUNTIME_PASSWORD=${runtimePassword}`,
    image,
    "node",
    "dist/src/migrate.js",
  ]);

  // A workspace and a credential, written with the platform runtime role (no admin rights).
  const store = await openPlatformStore(
    `postgresql://embody_platform_runtime:${runtimePassword}@127.0.0.1:${dbPort}/postgres`,
  );
  let token;
  try {
    await store.createWorkspace(workspaceId);
    const issued = newCredential({
      workspaceId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      grants: [],
      principal: {
        orgId: workspaceId,
        actorId: "smoke",
        actorType: "agent",
        roles: [],
        scopes: [],
      },
    });
    await store.putCredential(issued.credential, null);
    token = issued.token;
  } finally {
    await store.close();
  }

  docker([
    "run",
    "-d",
    "--name",
    gateway,
    "--network",
    `container:${database}`,
    "-e",
    `DEMO_WORKSPACE_ID=${workspaceId}`,
    "-e",
    `PLATFORM_DATABASE_URL=postgresql://embody_platform_runtime:${runtimePassword}@127.0.0.1:5432/postgres`,
    "-e",
    `GATEWAY_JWT_SECRET=${randomBytes(32).toString("hex")}`,
    "-e",
    "GATEWAY_JWT_ISSUER=test-gateway",
    image,
  ]);
  const base = `http://127.0.0.1:${gatewayPort}`;
  await until("the gateway's /health", async () => (await globalThis.fetch(`${base}/health`)).ok);
  const health = await (await globalThis.fetch(`${base}/health`)).json();
  if (health.live !== true) throw new Error(`Unexpected /health body: ${JSON.stringify(health)}`);
  const workspace = `${base}/w/${workspaceId}`;
  const anonymous = await globalThis.fetch(`${workspace}/api/catalog`);
  if (anonymous.status !== 401)
    throw new Error(`Unauthenticated catalog answered ${anonymous.status}`);
  const catalog = await globalThis.fetch(`${workspace}/api/catalog`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (catalog.status !== 200) throw new Error(`Authenticated catalog answered ${catalog.status}`);
  const body = await catalog.json();
  const user = docker(["exec", gateway, "id", "-u"]);
  if (user === "0") throw new Error("The gateway runs as root");
  const logs = docker(["logs", gateway]);
  if (!logs.includes(`Workspace gateway listening on`)) throw new Error("Missing startup log line");
  console.log(
    `Gateway image smoke passed in ${Math.round((Date.now() - started) / 1000)} s: /health live, ` +
      `catalog 401 without and 200 with a credential (${JSON.stringify(body).length} bytes), uid ${user}.`,
  );
} catch (error) {
  failed = true;
  console.error(`Gateway image smoke failed: ${error instanceof Error ? error.message : error}`);
  const logs = spawnSync("docker", ["logs", gateway], { encoding: "utf8" });
  if (logs.status === 0) console.error(`Gateway logs:\n${logs.stdout}${logs.stderr}`);
} finally {
  docker(["rm", "-f", gateway, database], { check: false });
  if (failed) process.exitCode = 1;
}
