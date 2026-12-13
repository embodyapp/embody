/**
 * P15-07: OAuth sign-in for the hosted workspace gateway (ADR 0006 Amendment 3).
 * Plan: docs/implementation-plan/p15-07-oauth-gateway-plan.md
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScopedGrant } from "@embody/cloud-contracts";
import {
  DEFAULT_OAUTH_SCOPES,
  MemoryAuditLog,
  MemoryGatewayStore,
  MemorySourceObjectStore,
  createWorkspaceGateway,
  newCredential,
  newMember,
  oauthActorId,
  oauthClientLabel,
  protectedResourceMetadataUrl,
  workspaceResource,
  type GatewayStore,
  type WorkspaceOAuthOptions,
} from "../src/index.js";
import { signingIdentity } from "./signing-fixture.js";
import { appRecord, credentialInput } from "./store-conformance.js";
import {
  CIMD_CLIENT,
  ISSUER,
  PUBLIC_URL,
  USERINFO_URL,
  metadataUrlOf,
  parseChallenge,
  resourceOf,
  testIssuer,
} from "./oauth-fixture.js";

const APP = "app_kanban0001";
const PING_TOOL = "kanban__kanban_ping";
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
const terminal = (value: unknown) =>
  new Response(`event: result\ndata: ${JSON.stringify(value)}\n\n`);
const newWorkspace = () => `ws_${randomUUID().replaceAll("-", "")}`;
const callerGrant = (workspaceId: string, appId = APP): ScopedGrant => ({
  workspaceId,
  appId,
  role: "app-caller",
});

interface SetupOptions {
  readonly oauth?: boolean | Partial<WorkspaceOAuthOptions>;
  readonly app?: (workspace: string) => ReturnType<typeof appRecord>;
  readonly sources?: boolean;
}
async function setup(options: SetupOptions = {}) {
  const workspace = newWorkspace();
  const store = new MemoryGatewayStore();
  await store.createWorkspace(workspace);
  await store.putApp((options.app ?? appRecord)(workspace), null);
  const key = newCredential(credentialInput(workspace));
  await store.putCredential(key.credential, null);
  const issuer = testIssuer();
  const dispatch = vi.fn<typeof fetch>(() => Promise.resolve(terminal({ pong: true })));
  const audit = new MemoryAuditLog();
  const oauth: WorkspaceOAuthOptions | undefined =
    options.oauth === false
      ? undefined
      : {
          publicUrl: PUBLIC_URL,
          issuer: ISSUER,
          fetch: issuer.fetch,
          ...(typeof options.oauth === "object" ? options.oauth : {}),
        };
  const gateway = createWorkspaceGateway({
    store,
    token: signingIdentity,
    audit,
    fetch: dispatch,
    ...(oauth ? { oauth } : {}),
    ...(options.sources ? { sources: { objects: new MemorySourceObjectStore() } } : {}),
  });
  closers.push(
    () => store.close(),
    () => gateway.close(),
  );
  /** An invited (unlinked) member. */
  const invite = (email: string, grants: readonly ScopedGrant[] = [callerGrant(workspace)]) =>
    store.putMember(newMember({ workspaceId: workspace, issuer: ISSUER, email, grants }), null);
  /** A member already linked to `subject`. */
  const linked = async (
    subject = "user_alice",
    email = "alice@example.com",
    grants?: readonly ScopedGrant[],
  ) => {
    const member = await invite(email, grants);
    return store.putMember({ ...member, subject }, member.revision);
  };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const catalog = (token: string | undefined, ws = workspace) =>
    gateway.inject({
      method: "GET",
      url: `/w/${ws}/api/catalog`,
      ...(token === undefined ? {} : { headers: bearer(token) }),
    });
  const mcpClient = async (token: string, ws = workspace) => {
    const address = await gateway.listen({ host: "127.0.0.1", port: 0 });
    const client = new Client({ name: "p15-07-oauth", version: "1" });
    closers.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`/w/${ws}/mcp`, address), {
        requestInit: { headers: bearer(token) },
      }) as unknown as Transport,
    );
    return client;
  };
  return {
    workspace,
    store,
    key,
    issuer,
    dispatch,
    audit,
    gateway,
    invite,
    linked,
    bearer,
    catalog,
    mcpClient,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const catalogNames = (response: { json: <T>() => T }) =>
  response.json<Array<{ appId: string }>>().map((entry) => entry.appId);
const withoutRequestId = (body: string) =>
  JSON.stringify({
    ...(JSON.parse(body) as { error: object }),
    error: { ...(JSON.parse(body) as { error: object }).error, requestId: "x" },
  });

describe("P15-07 helpers", () => {
  it("builds the workspace resource and metadata URLs from the public URL", () => {
    expect(workspaceResource("https://gateway.example.test/", "ws_alpha00001")).toBe(
      "https://gateway.example.test/w/ws_alpha00001",
    );
    expect(protectedResourceMetadataUrl("https://gateway.example.test", "ws_alpha00001")).toBe(
      "https://gateway.example.test/.well-known/oauth-protected-resource/w/ws_alpha00001",
    );
  });
  it("derives a stable opaque actor id from issuer and subject", () => {
    const id = oauthActorId(ISSUER, "user_alice");
    expect(id).toMatch(/^usr_[a-f0-9]{32}$/);
    expect(oauthActorId(ISSUER, "user_alice")).toBe(id);
    expect(oauthActorId("https://other.example.test", "user_alice")).not.toBe(id);
    expect(oauthActorId(ISSUER, "user_bob")).not.toBe(id);
  });
  it.each([
    [{ client_id: CIMD_CLIENT }, "claude.ai"],
    [{ azp: "https://ChatGPT.com/connector/meta.json", client_id: "ignored" }, "chatgpt.com"],
    [{ client_id: "client_01JABCDEF.x-y" }, "client_01JABCDEF.x-y"],
    [{ client_id: "has space" }, undefined],
    [{ client_id: "has:colon" }, undefined],
    [{ client_id: "http://insecure.example.test/meta" }, undefined],
    [{ client_id: "x".repeat(201) }, undefined],
    [{ client_id: 42 }, undefined],
    [{}, undefined],
  ])("client label from %j is %s", (claims, expected) => {
    expect(oauthClientLabel(claims)).toBe(expected);
  });
});

describe("P15-07 protected resource metadata", () => {
  it.each(["", "/mcp"])("serves RFC 9728 metadata publicly at .../w/:workspace%s", async (tail) => {
    const f = await setup();
    const response = await f.gateway.inject({
      method: "GET",
      url: `/.well-known/oauth-protected-resource/w/${f.workspace}${tail}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/application\/json/);
    const body = response.json<Record<string, unknown>>();
    expect(body).toEqual({
      resource: resourceOf(f.workspace),
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: [...DEFAULT_OAUTH_SCOPES],
      resource_name: expect.any(String) as unknown,
    });
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });
  it("answers identically for a workspace that does not exist", async () => {
    const f = await setup();
    const ghost = newWorkspace();
    const known = await f.gateway.inject({
      method: "GET",
      url: `/.well-known/oauth-protected-resource/w/${f.workspace}`,
    });
    const unknown = await f.gateway.inject({
      method: "GET",
      url: `/.well-known/oauth-protected-resource/w/${ghost}`,
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.body.replaceAll(ghost, "WS")).toBe(known.body.replaceAll(f.workspace, "WS"));
  });
  it("advertises configured scopes", async () => {
    const f = await setup({ oauth: { scopes: ["openid", "email", "apps:read", "apps:call"] } });
    const body = (
      await f.gateway.inject({
        method: "GET",
        url: `/.well-known/oauth-protected-resource/w/${f.workspace}`,
      })
    ).json<{ scopes_supported: string[] }>();
    expect(body.scopes_supported).toEqual(["openid", "email", "apps:read", "apps:call"]);
  });
  it("rejects a syntactically invalid workspace id with 404", async () => {
    const f = await setup();
    const response = await f.gateway.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource/w/NOT_A_WORKSPACE",
    });
    expect(response.statusCode).toBe(404);
  });
  it("is not served when OAuth is not configured", async () => {
    const f = await setup({ oauth: false });
    const response = await f.gateway.inject({
      method: "GET",
      url: `/.well-known/oauth-protected-resource/w/${f.workspace}`,
    });
    expect(response.statusCode).toBe(404);
  });
});

describe("P15-07 401 challenges", () => {
  const expectChallenge = (
    response: { statusCode: number; headers: Record<string, unknown>; body: string },
    workspace: string,
    tokenSent: boolean,
  ) => {
    expect(response.statusCode).toBe(401);
    const { scheme, params } = parseChallenge(
      response.headers["www-authenticate"] as string | undefined,
    );
    expect(scheme).toBe("Bearer");
    expect(params["resource_metadata"]).toBe(metadataUrlOf(workspace));
    expect(params["scope"]).toBe(DEFAULT_OAUTH_SCOPES.join(" "));
    if (tokenSent) expect(params["error"]).toBe("invalid_token");
    else expect(params["error"]).toBeUndefined();
    // The existing JSON error body shape is kept.
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  };

  it("no token: challenge without error, on catalog, MCP and execute routes", async () => {
    const f = await setup();
    for (const [method, url] of [
      ["GET", `/w/${f.workspace}/api/catalog`],
      ["POST", `/w/${f.workspace}/mcp`],
      ["POST", `/w/${f.workspace}/api/execute/kanban/kanban.ping`],
    ] as const) {
      const response = await f.gateway.inject({ method, url, payload: {} });
      expectChallenge(response, f.workspace, false);
    }
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });

  it("malformed or unknown non-JWT bearer: invalid_token and no OAuth network call", async () => {
    const f = await setup();
    for (const token of ["not-a-key", "a.b.c", "x".repeat(43)]) {
      const response = await f.catalog(token);
      expectChallenge(response, f.workspace, true);
    }
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });

  const refused: Array<[string, (f: Setup) => Promise<string>]> = [
    ["wrong issuer", (f) => f.issuer.token({ workspace: f.workspace, iss: "https://evil.test" })],
    ["wrong audience", (f) => f.issuer.token({ workspace: f.workspace, aud: PUBLIC_URL })],
    [
      "another workspace's resource",
      (f) => f.issuer.token({ workspace: f.workspace, aud: resourceOf(newWorkspace()) }),
    ],
    ["expired", (f) => f.issuer.token({ workspace: f.workspace, expiresIn: -600 })],
    ["unpublished signing key", (f) => f.issuer.token({ workspace: f.workspace, key: "rogue" })],
    ["alg none", (f) => Promise.resolve(f.issuer.none(f.workspace))],
    ["HS256", (f) => f.issuer.hs256(f.workspace)],
    ["missing sub", (f) => f.issuer.token({ workspace: f.workspace, omitSub: true })],
  ];
  it.each(refused)("%s: 401 invalid_token, never reaches userinfo", async (_name, make) => {
    const f = await setup();
    await f.linked();
    const response = await f.catalog(await make(f));
    expectChallenge(response, f.workspace, true);
    expect(f.issuer.userinfoCalls()).toBe(0);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("accepts RS256 as well as ES256", async () => {
    const f = await setup();
    await f.linked();
    const response = await f.catalog(await f.issuer.token({ workspace: f.workspace, key: "rsa" }));
    expect(response.statusCode).toBe(200);
  });

  it("without OAuth configured: plain 401, no challenge header (unchanged)", async () => {
    const f = await setup({ oauth: false });
    for (const token of [
      undefined,
      "not-a-key",
      await f.issuer.token({ workspace: f.workspace }),
    ]) {
      const response = await f.catalog(token);
      expect(response.statusCode).toBe(401);
      expect(response.headers["www-authenticate"]).toBeUndefined();
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    }
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });
});

describe("P15-07 signed-in members", () => {
  it("a linked member lists the workspace's apps over HTTP without calling userinfo", async () => {
    const f = await setup();
    await f.linked();
    const response = await f.catalog(await f.issuer.token({ workspace: f.workspace }));
    expect(response.statusCode).toBe(200);
    expect(catalogNames(response)).toEqual(["kanban"]);
    expect(f.issuer.userinfoCalls()).toBe(0);
  });

  it("MCP initialize, tools/list and a call work; the call is a delegated agent labelled by client", async () => {
    const f = await setup();
    await f.linked();
    const client = await f.mcpClient(await f.issuer.token({ workspace: f.workspace }));
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain(PING_TOOL);
    const result = await client.callTool({ name: PING_TOOL, arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    const actor = oauthActorId(ISSUER, "user_alice");
    expect(f.audit.records).toContainEqual(
      expect.objectContaining({
        orgId: f.workspace,
        surface: "mcp",
        outcome: "success",
        actorId: `claude.ai:${actor}`,
        subjectId: actor,
        client: "claude.ai",
      }),
    );
  });

  it("an unsafe client id falls back to the generic mcp label", async () => {
    const f = await setup();
    await f.linked();
    const client = await f.mcpClient(
      await f.issuer.token({ workspace: f.workspace, claims: { client_id: "bad id:x" } }),
    );
    await client.callTool({ name: PING_TOOL, arguments: {} });
    const actor = oauthActorId(ISSUER, "user_alice");
    const record = f.audit.records.find((r) => r.surface === "mcp" && r.outcome === "success");
    expect(record).toMatchObject({ actorId: `mcp:${actor}`, subjectId: actor });
    expect(record?.client).toBeUndefined();
  });

  it("first sign-in links an invited, verified email via userinfo, once", async () => {
    const f = await setup();
    await f.invite("Alice@Example.com");
    f.issuer.users.set("user_alice", {
      sub: "user_alice",
      email: "ALICE@example.com",
      email_verified: true,
    });
    const token = await f.issuer.token({ workspace: f.workspace });
    const first = await f.catalog(token);
    expect(first.statusCode).toBe(200);
    expect(catalogNames(first)).toEqual(["kanban"]);
    expect(f.issuer.userinfoCalls()).toBe(1);
    // The userinfo request carries the caller's own bearer token.
    const call = f.issuer.fetch.mock.calls.find(
      ([url]) => (url instanceof URL ? url.href : url) === USERINFO_URL,
    );
    expect(new Headers(call?.[1]?.headers).get("authorization")).toBe(`Bearer ${token}`);
    const member = await f.store.memberBySubject(f.workspace, ISSUER, "user_alice");
    expect(member).toMatchObject({ email: "alice@example.com", subject: "user_alice" });
    const second = await f.catalog(token);
    expect(second.statusCode).toBe(200);
    expect(f.issuer.userinfoCalls()).toBe(1);
  });

  it("an unverified email is never linked: 403", async () => {
    const f = await setup();
    await f.invite("alice@example.com");
    f.issuer.users.set("user_alice", {
      sub: "user_alice",
      email: "alice@example.com",
      email_verified: false,
    });
    const response = await f.catalog(await f.issuer.token({ workspace: f.workspace }));
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await f.store.memberBySubject(f.workspace, ISSUER, "user_alice")).toBeNull();
  });

  it("a verified email with no invite: 403 telling the user whom to ask", async () => {
    const f = await setup();
    f.issuer.users.set("user_bob", {
      sub: "user_bob",
      email: "bob@example.com",
      email_verified: true,
    });
    const response = await f.catalog(
      await f.issuer.token({ workspace: f.workspace, sub: "user_bob" }),
    );
    expect(response.statusCode).toBe(403);
    const body = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("FORBIDDEN");
    expect(body.error.message).toContain("not a member of this workspace");
    expect(body.error.message).toContain("bob@example.com");
  });

  it("the non-member answer is the same whether or not the workspace exists", async () => {
    const f = await setup();
    const ghost = newWorkspace();
    f.issuer.users.set("user_bob", {
      sub: "user_bob",
      email: "bob@example.com",
      email_verified: true,
    });
    const real = await f.catalog(await f.issuer.token({ workspace: f.workspace, sub: "user_bob" }));
    const missing = await f.catalog(
      await f.issuer.token({ workspace: ghost, sub: "user_bob" }),
      ghost,
    );
    expect(real.statusCode).toBe(403);
    expect(missing.statusCode).toBe(403);
    expect(withoutRequestId(missing.body)).toBe(withoutRequestId(real.body));
  });

  it("a userinfo subject that differs from the token subject is not trusted", async () => {
    const f = await setup();
    await f.invite("alice@example.com");
    f.issuer.users.set("user_mallory", {
      sub: "user_alice",
      email: "alice@example.com",
      email_verified: true,
    });
    const response = await f.catalog(
      await f.issuer.token({ workspace: f.workspace, sub: "user_mallory" }),
    );
    expect(response.statusCode).toBe(403);
    expect(await f.store.memberBySubject(f.workspace, ISSUER, "user_mallory")).toBeNull();
  });

  it("an email already linked to another subject is not re-linked", async () => {
    const f = await setup();
    await f.linked("user_alice", "alice@example.com");
    f.issuer.users.set("user_imposter", {
      sub: "user_imposter",
      email: "alice@example.com",
      email_verified: true,
    });
    const response = await f.catalog(
      await f.issuer.token({ workspace: f.workspace, sub: "user_imposter" }),
    );
    expect(response.statusCode).toBe(403);
  });

  it("a revoked member is denied on the very next request", async () => {
    const f = await setup();
    const member = await f.linked();
    const token = await f.issuer.token({ workspace: f.workspace });
    expect((await f.catalog(token)).statusCode).toBe(200);
    await f.store.putMember({ ...member, revoked: true }, member.revision);
    const denied = await f.catalog(token);
    expect(denied.statusCode).toBe(403);
    expect(f.issuer.userinfoCalls()).toBe(0);
  });

  it("a revoked invite is never linked", async () => {
    const f = await setup();
    const invited = await f.invite("alice@example.com");
    await f.store.putMember({ ...invited, revoked: true }, invited.revision);
    f.issuer.users.set("user_alice", {
      sub: "user_alice",
      email: "alice@example.com",
      email_verified: true,
    });
    const response = await f.catalog(await f.issuer.token({ workspace: f.workspace }));
    expect(response.statusCode).toBe(403);
  });

  it("a member without an app:call grant for an app sees no app", async () => {
    const f = await setup();
    await f.linked("user_alice", "alice@example.com", [
      { workspaceId: f.workspace, appId: APP, role: "deployer" },
      { workspaceId: f.workspace, appId: "app_other0001", role: "app-caller" },
    ]);
    const token = await f.issuer.token({ workspace: f.workspace });
    const response = await f.catalog(token);
    expect(response.statusCode).toBe(200);
    expect(catalogNames(response)).toEqual([]);
    const client = await f.mcpClient(token);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).not.toContain(PING_TOOL);
    const call = await client.callTool({ name: PING_TOOL, arguments: {} });
    expect(call.isError).toBe(true);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("OAuth principals cannot use source/deployment routes, even with deployer grants", async () => {
    const f = await setup({ sources: true });
    await f.linked("user_alice", "alice@example.com", [
      { workspaceId: f.workspace, appId: APP, role: "operator" },
      callerGrant(f.workspace),
    ]);
    const response = await f.gateway.inject({
      method: "POST",
      url: `/v1/workspaces/${f.workspace}/apps/${APP}/sources`,
      headers: f.bearer(await f.issuer.token({ workspace: f.workspace })),
      payload: {
        version: 1,
        workspaceId: f.workspace,
        appId: APP,
        idempotencyKey: `sha256_${"a".repeat(64)}`,
        format: "embody-source-v1",
        digest: `sha256:${"a".repeat(64)}`,
        bytes: 10,
      },
    });
    expect(response.statusCode).toBe(401);
    // Keys-only routes never try OAuth, so the token goes nowhere.
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });

  it("a token for one workspace is refused on another workspace on the same gateway", async () => {
    const f = await setup();
    await f.linked();
    const other = newWorkspace();
    await f.store.createWorkspace(other);
    await f.store.putMember(
      {
        ...newMember({
          workspaceId: other,
          issuer: ISSUER,
          email: "alice@example.com",
          grants: [callerGrant(other)],
        }),
        subject: "user_alice",
      },
      null,
    );
    const response = await f.catalog(await f.issuer.token({ workspace: f.workspace }), other);
    expect(response.statusCode).toBe(401);
  });

  it("read-only connections (apps:read without apps:call) see only read-effect actions", async () => {
    const inputSchema = { type: "object", properties: {} } as const;
    const app = (workspace: string) => {
      const base = appRecord(workspace);
      return {
        ...base,
        registration: {
          ...base.registration,
          manifest: {
            ...base.registration.manifest,
            actions: {
              "kanban.ping": { generated: false, inputSchema, effect: "read" as const },
              "kanban.archive": { generated: false, inputSchema, effect: "destructive" as const },
              "kanban.touch": { generated: false, inputSchema },
            },
          },
        },
      };
    };
    const f = await setup({ app });
    await f.linked();
    const actions = async (scope: string) => {
      const response = await f.catalog(
        await f.issuer.token({ workspace: f.workspace, claims: { scope } }),
      );
      expect(response.statusCode).toBe(200);
      const [entry] = response.json<Array<{ manifest: { actions: object } }>>();
      return Object.keys(entry?.manifest.actions ?? {}).sort();
    };
    expect(await actions("openid apps:read")).toEqual(["kanban.ping"]);
    expect(await actions("openid apps:read apps:call")).toEqual([
      "kanban.archive",
      "kanban.ping",
      "kanban.touch",
    ]);
    // No apps:* scope at all (what WorkOS grants today) means the member's full app:call access.
    expect(await actions("openid profile email offline_access")).toEqual([
      "kanban.archive",
      "kanban.ping",
      "kanban.touch",
    ]);
  });
});

/** Principal metadata from the gateway-signed token on the n-th dispatch to an app. */
const forwardedMetadata = (dispatch: Setup["dispatch"], call = 0) => {
  const init = dispatch.mock.calls[call]![1]!;
  const bearer = new Headers(init.headers).get("x-gateway-auth")!.replace(/^Bearer /, "");
  return (
    JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString()) as {
      metadata?: Record<string, unknown>;
    }
  ).metadata;
};

describe("P15-07 workspace keys keep working", () => {
  it("a workspace key works with OAuth configured and triggers no OAuth network call", async () => {
    const f = await setup();
    const response = await f.catalog(f.key.token);
    expect(response.statusCode).toBe(200);
    expect(catalogNames(response)).toEqual(["kanban"]);
    const client = await f.mcpClient(f.key.token);
    const result = await client.callTool({ name: PING_TOOL, arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });

  it("MCP calls forward the workspace key's credential id; OAuth calls carry none", async () => {
    const f = await setup();
    const keyed = await f.mcpClient(f.key.token);
    await keyed.callTool({ name: PING_TOOL, arguments: {} });
    expect(forwardedMetadata(f.dispatch)?.["credentialId"]).toBe(f.key.credential.id);
    const g = await setup();
    await g.linked();
    const signedIn = await g.mcpClient(await g.issuer.token({ workspace: g.workspace }));
    await signedIn.callTool({ name: PING_TOOL, arguments: {} });
    expect(g.dispatch).toHaveBeenCalledTimes(1);
    expect(forwardedMetadata(g.dispatch)?.["credentialId"]).toBeUndefined();
  });

  it("a workspace key still works on source routes with OAuth configured", async () => {
    const f = await setup({ sources: true });
    const response = await f.gateway.inject({
      method: "GET",
      url: `/v1/workspaces/${f.workspace}/apps/${APP}/sources/upl_doesnotexist01`,
      headers: f.bearer(f.key.token),
    });
    // Authenticated (not 401); the key has no deployer grant so the route refuses on its own terms.
    expect(response.statusCode).not.toBe(401);
    expect(f.issuer.fetch).not.toHaveBeenCalled();
  });
});

describe("P15-07 configuration", () => {
  it("requires a member store when OAuth is configured", async () => {
    const memory = new MemoryGatewayStore();
    closers.push(() => memory.close());
    const bare: GatewayStore = {
      createWorkspace: (id) => memory.createWorkspace(id),
      snapshot: (id) => memory.snapshot(id),
      putApp: (value, expected) => memory.putApp(value, expected),
      putCredential: (value, expected) => memory.putCredential(value, expected),
      credential: (w, hash) => memory.credential(w, hash),
      listCredentials: (w) => memory.listCredentials(w),
      admit: (record) => memory.admit(record),
      complete: (record) => memory.complete(record),
      close: () => memory.close(),
    };
    expect(() =>
      createWorkspaceGateway({
        store: bare,
        token: signingIdentity,
        oauth: { publicUrl: PUBLIC_URL, issuer: ISSUER },
      }),
    ).toThrow(/member/i);
    // A wrapper store can pass members explicitly (downstream CachedGatewayStore case).
    const workspace = newWorkspace();
    await memory.createWorkspace(workspace);
    await memory.putApp(appRecord(workspace), null);
    const issuer = testIssuer();
    const member = await memory.putMember(
      newMember({
        workspaceId: workspace,
        issuer: ISSUER,
        email: "alice@example.com",
        grants: [callerGrant(workspace)],
      }),
      null,
    );
    await memory.putMember({ ...member, subject: "user_alice" }, member.revision);
    const gateway = createWorkspaceGateway({
      store: bare,
      members: memory,
      token: signingIdentity,
      oauth: { publicUrl: PUBLIC_URL, issuer: ISSUER, fetch: issuer.fetch },
    });
    closers.push(() => gateway.close());
    const response = await gateway.inject({
      method: "GET",
      url: `/w/${workspace}/api/catalog`,
      headers: { authorization: `Bearer ${await issuer.token({ workspace })}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it.each([
    ["relative public URL", { publicUrl: "/gateway" }],
    ["public URL with query", { publicUrl: "https://gateway.example.test/?x=1" }],
    ["non-https issuer", { issuer: "http://auth.example.test" }],
    ["issuer that is not a URL", { issuer: "workos" }],
  ])("rejects %s", (_name, override) => {
    const store = new MemoryGatewayStore();
    closers.push(() => store.close());
    expect(() =>
      createWorkspaceGateway({
        store,
        token: signingIdentity,
        oauth: { publicUrl: PUBLIC_URL, issuer: ISSUER, ...override },
      }),
    ).toThrow(TypeError);
  });
});

describe("P15-07 MCP robustness", () => {
  it("unknown JSON-RPC methods (claude.ai sends server/discover) get a clean JSON-RPC error", async () => {
    const f = await setup();
    const response = await f.gateway.inject({
      method: "POST",
      url: `/w/${f.workspace}/mcp`,
      headers: {
        ...f.bearer(f.key.token),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      payload: { jsonrpc: "2.0", id: 7, method: "server/discover", params: {} },
    });
    expect(response.statusCode).toBeLessThan(500);
    const text = response.body;
    const json = /\{.*\}/s.exec(text)?.[0];
    expect(json).toBeDefined();
    const message = JSON.parse(json!) as { id: number; error?: { code: number } };
    expect(message.id).toBe(7);
    expect(message.error?.code).toBe(-32601);
  });
});
