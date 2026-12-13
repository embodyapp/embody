import { afterEach, expect, it, vi } from "vitest";
import { gatewayJwtVerifier } from "@embody/auth";
import { appKey, MemoryGatewayStore, type GatewayStore } from "@embody/gateway";
import { startWorkspaceGateway } from "../src/runtime.js";
import { DEFAULT_GATEWAY_ISSUER, readConfig } from "../src/config.js";
import { appService, catalog, issue, notesApp, TEST_ISSUER, type Cleanup } from "./fixtures.js";

// Apps as their own services (one service per app), behind a gateway that runs no app itself
// (the hosted profile). The app server's own token, manifest and outbox cases are tested in
// @embody/host; these test the gateway side.
const ws = "ws_split00001";
const gatewayKey = Buffer.alloc(32, 7);
const cleanup: Cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const step of cleanup.splice(0).reverse()) await step();
});

it("reaches only catalogued HTTPS endpoints when it runs no app (the hosted gateway)", async () => {
  const store: GatewayStore = new MemoryGatewayStore({
    credentials: {},
    allowPrivateEndpoints: true,
  });
  await store.createWorkspace(ws);
  const { manifest } = await appService(cleanup, notesApp(), gatewayKey);
  const registration = (endpoint: string) => ({
    protocolVersion: 1 as const,
    appId: "notes",
    version: "0.1.0",
    endpoint,
    healthCheckUrl: `${endpoint}/health`,
    manifest,
  });
  const remote = "https://notes.example.test";
  await catalog(store, ws, "app_notes00001", registration(remote));
  const real = globalThis.fetch;
  const outbound: { url: string; headers: Headers }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://")) {
      outbound.push({
        url,
        headers: new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        ),
      });
      return new Response(JSON.stringify({ rows: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return real(input, init);
  });
  const gateway = await startWorkspaceGateway({
    workspaceId: ws,
    issuer: TEST_ISSUER,
    store,
    signingKey: gatewayKey,
    port: 0,
    host: "127.0.0.1",
    apps: [],
    remoteApps: "https",
    identityToken: (audience) => Promise.resolve(audience === remote ? "platform-id-token" : null),
  });
  cleanup.push(() => gateway.stop());
  const { token: bearer } = await issue(store, ws, {
    apps: ["app_notes00001"],
    scopes: ["notes:*"],
  });
  const list = () =>
    real(`${gateway.workspaceUrl}/api/execute/notes/notes.note.list`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: "{}",
    });
  expect((await list()).status).toBe(200);
  expect(outbound).toHaveLength(1);
  expect(new URL(outbound[0]!.url).origin).toBe(remote);
  // The platform's IAM gets the gateway's identity; the app gets a token only its own key verifies.
  expect(outbound[0]!.headers.get("authorization")).toBe("Bearer platform-id-token");
  const appToken = /^Bearer (.+)$/.exec(outbound[0]!.headers.get("x-gateway-auth") ?? "")![1]!;
  await expect(
    gatewayJwtVerifier({
      issuer: TEST_ISSUER,
      audience: "notes",
      key: Buffer.from(appKey(gatewayKey, "notes")),
      algorithms: ["HS256"],
    }).verify(appToken),
  ).resolves.toMatchObject({ orgId: ws });
  await expect(
    gatewayJwtVerifier({
      issuer: TEST_ISSUER,
      audience: "notes",
      key: gatewayKey,
      algorithms: ["HS256"],
    }).verify(appToken),
  ).rejects.toThrow();

  // A plain-HTTP (loopback) endpoint is never called, even when catalogued.
  const app = (await store.snapshot(ws))!.apps[0]!;
  await store.putApp(
    { ...app, registration: registration("http://127.0.0.1:18082") },
    app.revision,
  );
  expect((await list()).status).toBeGreaterThanOrEqual(500);
  expect(outbound).toHaveLength(1);
});

it("finds a remote app in the calling workspace's catalog, not only the gateway's configured one", async () => {
  const server = await appService(cleanup, notesApp(), gatewayKey);
  const store: GatewayStore = new MemoryGatewayStore({
    credentials: {},
    allowPrivateEndpoints: true,
  });
  const other = "ws_other00001";
  await store.createWorkspace(ws);
  await store.createWorkspace(other);
  await catalog(store, other, "app_notes00001", server.registration());
  const gateway = await startWorkspaceGateway({
    workspaceId: ws,
    issuer: TEST_ISSUER,
    store,
    signingKey: gatewayKey,
    port: 0,
    host: "127.0.0.1",
    apps: [],
    remoteApps: "any",
  });
  cleanup.push(() => gateway.stop());
  const { token: bearer } = await issue(store, other, {
    apps: ["app_notes00001"],
    scopes: ["notes:*"],
  });
  const response = await fetch(`${gateway.url}/w/${other}/api/execute/notes/notes.note.list`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(200);
});

it("needs no app database settings for the gateway-only hosted profile", () => {
  const config = readConfig({
    GATEWAY_JWT_SECRET: "a".repeat(32),
    DEMO_WORKSPACE_ID: "ws_test0001",
    PLATFORM_DATABASE_URL: "postgresql://localhost/p",
  });
  expect(config).toMatchObject({
    workspaceId: "ws_test0001",
    platformUrl: "postgresql://localhost/p",
  });
  expect(config).not.toHaveProperty("kanbanUrl");
});

it("takes the token issuer from GATEWAY_JWT_ISSUER, with a generic default for local runs", () => {
  const base = {
    GATEWAY_JWT_SECRET: "a".repeat(32),
    DEMO_WORKSPACE_ID: "ws_test0001",
    PLATFORM_DATABASE_URL: "postgresql://localhost/p",
  };
  expect(readConfig(base).issuer).toBe(DEFAULT_GATEWAY_ISSUER);
  expect(readConfig({ ...base, GATEWAY_JWT_ISSUER: "test-gateway" }).issuer).toBe("test-gateway");
});
