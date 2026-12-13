// P15-07: the hosted gateway passes OAuth sign-in (`oauth`) and its member store (`members`)
// through to the framework's workspace gateway.
import { afterEach, describe, expect, it } from "vitest";
import { MemoryGatewayStore, newMember, type GatewayStore } from "@embody/gateway";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { startWorkspaceGateway } from "../src/runtime.js";
import { appService, catalog, issue, notesApp, TEST_ISSUER, type Cleanup } from "./fixtures.js";

const ws = "ws_oauth00001";
const key = Buffer.from("o".repeat(64));
const publicUrl = "https://gateway.example.test";
const issuer = "https://auth.example.test";
const resource = `${publicUrl}/w/${ws}`;
const metadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/w/${ws}`;
const cleanup: Cleanup = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const b64 = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");

/** A test authorization server: discovery, JWKS and userinfo served through `oauth.fetch`. */
async function testIssuer() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = "test-key";
  const users = new Map<string, { sub: string; email: string; email_verified: boolean }>();
  const calls: string[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const respond = (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url === `${issuer}/.well-known/openid-configuration`)
      return json({
        issuer,
        jwks_uri: `${issuer}/oauth2/jwks`,
        userinfo_endpoint: `${issuer}/oauth2/userinfo`,
        authorization_endpoint: `${issuer}/oauth2/authorize`,
        token_endpoint: `${issuer}/oauth2/token`,
      });
    if (url === `${issuer}/oauth2/jwks`)
      return json({ keys: [{ kty, crv, x, y, kid, alg: "ES256", use: "sig" }] });
    if (url === `${issuer}/oauth2/userinfo`) {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      const token = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? "";
      const sub = JSON.parse(
        Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8") || "{}",
      ).sub as string;
      const user = users.get(sub);
      return user ? json(user) : json({ error: "invalid_token" }, 401);
    }
    return new Response("not found", { status: 404 });
  };
  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(respond(input, init));
  /** An access token for this gateway's workspace resource, as WorkOS AuthKit would issue it. */
  const token = async (sub: string, claims: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64(JSON.stringify({ alg: "ES256", typ: "JWT", kid }));
    const payload = b64(
      JSON.stringify({
        iss: issuer,
        sub,
        aud: resource,
        iat: now,
        exp: now + 300,
        scope: "openid profile email offline_access",
        azp: "https://claude.ai/oauth/client",
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      Buffer.from(`${header}.${payload}`),
    );
    return `${header}.${payload}.${b64(new Uint8Array(signature))}`;
  };
  return { fetch, token, users, calls };
}

/** The notes fixture app, catalogued in `ws`, plus a workspace gateway with the given options. */
async function setup(
  options: { oauth?: boolean; members?: "default" | "explicit"; wrap?: boolean } = {},
) {
  const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
  await store.createWorkspace(ws);
  const server = await appService(cleanup, notesApp(), key);
  const appId = "app_notes00001";
  await catalog(store, ws, appId, server.registration());
  const authority = await testIssuer();
  // A wrapper that implements GatewayStore only (like the Postgres catalog cache): the members
  // must then come from the `members` option.
  const plain: GatewayStore = options.wrap
    ? {
        createWorkspace: (id) => store.createWorkspace(id),
        snapshot: (id) => store.snapshot(id),
        putApp: (value, expected) => store.putApp(value, expected),
        putCredential: (value, expected) => store.putCredential(value, expected),
        credential: (id, hash) => store.credential(id, hash),
        listCredentials: (id) => store.listCredentials(id),
        admit: (record) => store.admit(record),
        complete: (record) => store.complete(record),
        close: () => store.close(),
      }
    : store;
  const gateway = await startWorkspaceGateway({
    workspaceId: ws,
    issuer: TEST_ISSUER,
    store: plain,
    signingKey: key,
    port: 0,
    host: "127.0.0.1",
    remoteApps: "any",
    apps: [],
    ...(options.oauth ? { oauth: { publicUrl, issuer, fetch: authority.fetch } } : {}),
    ...(options.members === "explicit" ? { members: store } : {}),
  });
  cleanup.push(() => gateway.stop());
  const { token: key0 } = await issue(store, ws, { apps: [appId], scopes: ["notes:*"] });
  return { gateway, store, authority, appId, workspaceKey: key0 };
}

const mcpPost = (url: string, headers: Record<string, string> = {}) =>
  fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "oauth-test", version: "1.0.0" },
      },
    }),
  });

/** Parses `WWW-Authenticate: Bearer k="v", …` into its parameters. */
function challenge(header: string | null) {
  expect(header).toMatch(/^Bearer /);
  return Object.fromEntries(
    [...header!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1] ?? "", m[2] ?? ""] as const),
  );
}

async function tools(url: string, bearer: string) {
  const client = new Client({ name: "oauth-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    }) as unknown as Transport,
  );
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    const listed = await client.callTool({ name: "notes__notes_note_list", arguments: {} });
    return { names, listed };
  } finally {
    await client.close();
  }
}

describe("with OAuth configured", () => {
  it("serves protected-resource metadata for the workspace and its MCP endpoint without authentication", async () => {
    const { gateway } = await setup({ oauth: true });
    const origin = new URL(gateway.url).origin;
    for (const path of [
      `/.well-known/oauth-protected-resource/w/${ws}`,
      `/.well-known/oauth-protected-resource/w/${ws}/mcp`,
    ]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("cache-control")).toContain("max-age=300");
      expect(await response.json()).toMatchObject({
        resource,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
      });
    }
    // Same answer shape for any syntactically valid workspace (never reads the store); 404 otherwise.
    expect(
      (await fetch(`${origin}/.well-known/oauth-protected-resource/w/ws_other00001`)).status,
    ).toBe(200);
    expect((await fetch(`${origin}/.well-known/oauth-protected-resource/w/demo`)).status).toBe(404);
  });

  it("answers an unauthenticated MCP request with a 401 challenge that points at the metadata", async () => {
    const { gateway } = await setup({ oauth: true });
    const response = await mcpPost(gateway.workspaceUrl);
    expect(response.status).toBe(401);
    expect(challenge(response.headers.get("www-authenticate"))).toMatchObject({
      resource_metadata: metadataUrl,
    });
    const invalid = await mcpPost(gateway.workspaceUrl, { authorization: "Bearer not-a-key" });
    expect(invalid.status).toBe(401);
    expect(challenge(invalid.headers.get("www-authenticate"))).toMatchObject({
      error: "invalid_token",
      resource_metadata: metadataUrl,
    });
  });

  it("still challenges an unauthenticated GET on the MCP endpoint; an authenticated GET stays 405 (request-bound POST only)", async () => {
    const { gateway, workspaceKey } = await setup({ oauth: true });
    const anonymous = await fetch(`${gateway.workspaceUrl}/mcp`, {
      headers: { accept: "text/event-stream" },
    });
    expect(anonymous.status).toBe(401);
    expect(challenge(anonymous.headers.get("www-authenticate"))).toMatchObject({
      resource_metadata: metadataUrl,
    });
    const keyed = await fetch(`${gateway.workspaceUrl}/mcp`, {
      headers: { accept: "text/event-stream", authorization: `Bearer ${workspaceKey}` },
    });
    expect(keyed.status).toBe(405);
  });

  it("signs in an invited member (members from the raw store, not the catalog-cache wrappers) and serves their apps over MCP", async () => {
    const { gateway, store, authority, appId } = await setup({ oauth: true });
    await store.putMember(
      newMember({
        workspaceId: ws,
        issuer,
        email: "owner@example.test",
        grants: [{ workspaceId: ws, appId, role: "app-caller" }],
      }),
      null,
    );
    authority.users.set("user_01", {
      sub: "user_01",
      email: "owner@example.test",
      email_verified: true,
    });
    const { names, listed } = await tools(gateway.workspaceUrl, await authority.token("user_01"));
    expect(names).toContain("notes__notes_note_list");
    expect(listed.isError).not.toBe(true);
    // The first sign-in linked the member to the issuer's subject.
    expect((await store.memberByEmail(ws, issuer, "owner@example.test"))?.subject).toBe("user_01");
  });

  it("refuses a signed-in person who is not a member (403), and never sends a workspace key to the issuer", async () => {
    const { gateway, authority, workspaceKey } = await setup({ oauth: true });
    authority.users.set("user_02", {
      sub: "user_02",
      email: "stranger@example.test",
      email_verified: true,
    });
    const refused = await mcpPost(gateway.workspaceUrl, {
      authorization: `Bearer ${await authority.token("user_02")}`,
    });
    expect(refused.status).toBe(403);
    expect(JSON.stringify(await refused.json())).toContain("stranger@example.test");
    authority.calls.length = 0;
    const keyed = await tools(gateway.workspaceUrl, workspaceKey);
    expect(keyed.names).toContain("notes__notes_note_list");
    expect(authority.calls).toEqual([]);
  });

  it("takes the members from the `members` option when the store is a GatewayStore-only wrapper", async () => {
    const { gateway, store, authority, appId } = await setup({
      oauth: true,
      wrap: true,
      members: "explicit",
    });
    await store.putMember(
      newMember({
        workspaceId: ws,
        issuer,
        email: "owner@example.test",
        grants: [{ workspaceId: ws, appId, role: "app-caller" }],
      }),
      null,
    );
    authority.users.set("user_03", {
      sub: "user_03",
      email: "owner@example.test",
      email_verified: true,
    });
    expect((await tools(gateway.workspaceUrl, await authority.token("user_03"))).names).toContain(
      "notes__notes_note_list",
    );
  });

  it("refuses to start with OAuth but no member store", async () => {
    await expect(setup({ oauth: true, wrap: true })).rejects.toThrow(/member/i);
  });
});

describe("without OAuth", () => {
  it("has no metadata routes and sends no challenge; workspace keys work as before", async () => {
    const { gateway, workspaceKey } = await setup();
    const origin = new URL(gateway.url).origin;
    expect((await fetch(`${origin}/.well-known/oauth-protected-resource/w/${ws}`)).status).toBe(
      404,
    );
    const response = await mcpPost(gateway.workspaceUrl);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect((await tools(gateway.workspaceUrl, workspaceKey)).names).toContain(
      "notes__notes_note_list",
    );
  });
});
