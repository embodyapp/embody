// P15-07 live-check twins, run in CI against the real Kanban kernel behind a real workspace
// gateway with OAuth: (a) a removed member is refused on the very next request, (b) a connector
// that only has `apps:read` can list and get cards but is refused create, update and delete
// (and the refused writes never reach the app, so no card changes).
import { createWorkspaceGateway, MemoryGatewayStore, newMember } from "@embody/gateway";
import { hostedSigningIdentity } from "@embody/gateway";
import type { Principal } from "@embody/core";
import { createTestHarness, type TestHarness } from "@embody/testing";
import { SignJWT, exportJWK, exportPKCS8, generateKeyPair } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { kanbanPlugin } from "../src/plugin.js";

const ISSUER = "https://auth.example.test";
const PUBLIC_URL = "https://gateway.example.test";
const ENDPOINT = "https://kanban.example.test";
const WORKSPACE = "ws_kanbanoauth01";

const pair = await generateKeyPair("ES256", { extractable: true });
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "issuer-es", alg: "ES256", use: "sig" };
const gatewayKey = await generateKeyPair("ES256", { extractable: true });
const signingIdentity = await hostedSigningIdentity({
  issuer: "test",
  kid: "gw-key",
  privateKeyPem: await exportPKCS8(gatewayKey.privateKey),
  publicKeys: [
    { ...(await exportJWK(gatewayKey.publicKey)), kid: "gw-key", alg: "ES256", use: "sig" },
  ],
});

/** Serves the issuer's discovery document and keys; nothing else is reachable. */
const issuerFetch: typeof fetch = (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === `${ISSUER}/.well-known/openid-configuration`)
    return Promise.resolve(
      Response.json({
        issuer: ISSUER,
        jwks_uri: `${ISSUER}/jwks`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
      }),
    );
  if (url === `${ISSUER}/jwks`) return Promise.resolve(Response.json({ keys: [jwk] }));
  return Promise.reject(new Error(`Unexpected network call: ${url}`));
};
const token = (scope: string) =>
  new SignJWT({ scope, client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata" })
    .setProtectedHeader({ alg: "ES256", kid: "issuer-es", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(`${PUBLIC_URL}/w/${WORKSPACE}`)
    .setSubject("user_alice")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(pair.privateKey);

const open: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function setup() {
  const app: TestHarness = await createTestHarness({ plugins: [kanbanPlugin] });
  const store = new MemoryGatewayStore();
  await store.createWorkspace(WORKSPACE);
  await store.putApp(
    {
      workspaceId: WORKSPACE,
      appId: "app_kanban0001",
      activeRelease: "rel_release0001",
      state: "idle",
      registration: {
        protocolVersion: 1,
        appId: "kanban",
        version: "1.0.0",
        endpoint: ENDPOINT,
        healthCheckUrl: `${ENDPOINT}/health`,
        manifest: app.kernel.manifest,
      },
    },
    null,
  );
  const invited = await store.putMember(
    newMember({
      workspaceId: WORKSPACE,
      issuer: ISSUER,
      email: "alice@example.com",
      grants: [{ workspaceId: WORKSPACE, appId: "app_kanban0001", role: "app-caller" }],
    }),
    null,
  );
  const member = await store.putMember({ ...invited, subject: "user_alice" }, invited.revision);
  /** The app side: the real kernel runs the call as the principal the gateway forwarded. */
  const reached: string[] = [];
  const appFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const bearer = request.headers.get("x-gateway-auth")!.replace(/^Bearer /, "");
    const principal = JSON.parse(
      Buffer.from(bearer.split(".")[1]!, "base64url").toString(),
    ) as Principal;
    const body = (await request.json()) as { target: string; input: unknown };
    reached.push(body.target);
    const value = await app.kernel.execute(body.target, body.input, { principal });
    return Response.json(value);
  };
  const gateway = createWorkspaceGateway({
    store,
    token: signingIdentity,
    fetch: appFetch,
    oauth: { publicUrl: PUBLIC_URL, issuer: ISSUER, fetch: issuerFetch },
  });
  open.push(
    () => gateway.close(),
    () => store.close(),
    () => app.close(),
  );
  const call = async (target: string, input: unknown, scope: string) =>
    gateway.inject({
      method: "POST",
      url: `/w/${WORKSPACE}/api/execute/kanban/${target}`,
      headers: { authorization: `Bearer ${await token(scope)}` },
      payload: input as object,
    });
  return { app, store, member, call, reached };
}

const FULL = "openid profile email";
const READ_ONLY = "openid apps:read";

describe("Kanban over OAuth", () => {
  it("a removed member is refused on the very next request", async () => {
    const f = await setup();
    const created = await f.call("kanban.card.create", { data: { title: "Visible" } }, FULL);
    expect(created.statusCode, created.body).toBe(200);
    expect((await f.call("kanban.card.list", {}, FULL)).statusCode).toBe(200);

    // Remove the member; the same, still unexpired token is used again at once.
    await f.store.putMember({ ...f.member, revoked: true }, f.member.revision);
    f.reached.length = 0;
    const after = await f.call("kanban.card.list", {}, FULL);
    expect(after.statusCode).toBe(403);
    expect(f.reached).toEqual([]);
  });

  it("an apps:read connector can list and get but not create, update or delete", async () => {
    const f = await setup();
    const seeded = await f.call("kanban.card.create", { data: { title: "Seeded" } }, FULL);
    const card = seeded.json<{ id: string }>();

    const list = await f.call("kanban.card.list", {}, READ_ONLY);
    expect(list.statusCode, list.body).toBe(200);
    const got = await f.call("kanban.card.get", { id: card.id }, READ_ONLY);
    expect(got.statusCode, got.body).toBe(200);
    expect(got.body).toContain("Seeded");

    f.reached.length = 0;
    for (const [target, input] of [
      ["kanban.card.create", { data: { title: "Sneaky" } }],
      ["kanban.card.update", { id: card.id, data: { title: "Changed" } }],
      ["kanban.card.delete", { id: card.id }],
      ["kanban.bulkMove", { cardIds: [card.id], newStatus: "done" }],
    ] as const) {
      const refused = await f.call(target, input, READ_ONLY);
      expect(refused.statusCode, `${target}: ${refused.body}`).toBe(403);
    }
    // Refused at the gateway: the app never saw a write, and the board is unchanged.
    expect(f.reached).toEqual([]);
    const cards = (await f.call("kanban.card.list", {}, FULL)).json<
      Array<{ data: { title: string } }>
    >();
    expect(cards.map((c) => c.data.title)).toEqual(["Seeded"]);

    // The same member with a full connection can write.
    expect(
      (await f.call("kanban.card.update", { id: card.id, data: { title: "Changed" } }, FULL))
        .statusCode,
    ).toBe(200);
  });
});
