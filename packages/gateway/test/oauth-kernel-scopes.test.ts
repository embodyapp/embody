// P15-07 regression: OAuth principals must carry scopes the app's own kernel accepts.
// The gateway authorizes `<appId>:<target>`, but the app kernel authorizes the target's plugin
// namespace (`tracker:*`, or the exact target). Apps whose plugin ids differ from their app id
// (the real Kanban app: appId "kanban", plugins "tracker", "workspace") used to get "Permission
// denied" from the kernel for every OAuth call while workspace keys worked.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError, Kernel, z, type Principal } from "@embody/core";
import { createWorkspaceGateway, MemoryGatewayStore, newMember } from "../src/index.js";
import { signingIdentity } from "./signing-fixture.js";
import { appRecord } from "./store-conformance.js";
import { ISSUER, PUBLIC_URL, testIssuer } from "./oauth-fixture.js";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const inputSchema = { type: "object", properties: {} } as const;
const TARGETS = {
  "tracker.getBoard": { generated: false, inputSchema, effect: "read" as const },
  "tracker.archive": { generated: false, inputSchema, effect: "destructive" as const },
  "workspace.settings": { generated: false, inputSchema },
};

/** A real kernel with the same targets, so its own scope rules decide. */
async function appKernel() {
  const action = { input: z.object({}), handler: () => ({ ok: true }) };
  const kernel = new Kernel({
    storage: {
      ensureSchema: () => Promise.resolve(),
      close: () => Promise.resolve(),
      transaction: async <T>(_orgId: string, callback: (tx: never) => Promise<T>) =>
        callback({} as never),
    },
    plugins: [
      { id: "tracker", version: "1.0.0", actions: { getBoard: action, archive: action } },
      { id: "workspace", version: "1.0.0", actions: { settings: action } },
    ],
  });
  await kernel.boot();
  return kernel;
}

async function setup() {
  const workspace = `ws_${Math.random().toString(36).slice(2, 12)}`;
  const store = new MemoryGatewayStore();
  await store.createWorkspace(workspace);
  const base = appRecord(workspace);
  await store.putApp(
    {
      ...base,
      registration: {
        ...base.registration,
        manifest: { ...base.registration.manifest, actions: TARGETS },
      },
    },
    null,
  );
  const member = await store.putMember(
    newMember({
      workspaceId: workspace,
      issuer: ISSUER,
      email: "alice@example.com",
      grants: [{ workspaceId: workspace, appId: base.appId, role: "app-caller" }],
    }),
    null,
  );
  await store.putMember({ ...member, subject: "user_alice" }, member.revision);
  const issuer = testIssuer();
  const dispatch = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ ok: true }, { headers: { "x-embody-terminal": "1" } })),
  );
  const gateway = createWorkspaceGateway({
    store,
    token: signingIdentity,
    fetch: dispatch,
    oauth: { publicUrl: PUBLIC_URL, issuer: ISSUER, fetch: issuer.fetch },
  });
  closers.push(
    () => gateway.close(),
    () => store.close(),
  );
  /** The principal the gateway forwards to the app for one call. */
  const forwarded = async (target: string, scope: string): Promise<Principal> => {
    dispatch.mockClear();
    const token = await issuer.token({ workspace, claims: { scope } });
    const response = await gateway.inject({
      method: "POST",
      url: `/w/${workspace}/api/execute/kanban/${target}`,
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(response.statusCode, response.body).toBeLessThan(500);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const init = dispatch.mock.calls[0]![1]!;
    const bearer = new Headers(init.headers).get("x-gateway-auth")!.replace(/^Bearer /, "");
    return JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString()) as Principal;
  };
  return { forwarded };
}

const asPrincipal = (claims: Principal): Principal => ({
  orgId: claims.orgId,
  actorId: claims.actorId,
  actorType: claims.actorType,
  roles: claims.roles,
  scopes: claims.scopes,
});

describe("P15-07 OAuth principals satisfy the app kernel", () => {
  it("a full connection can run every action of an app whose plugins differ from its app id", async () => {
    const f = await setup();
    const kernel = await appKernel();
    for (const target of Object.keys(TARGETS)) {
      const principal = asPrincipal(await f.forwarded(target, "openid profile email"));
      await expect(kernel.execute(target, {}, { principal })).resolves.toEqual({ ok: true });
    }
  });

  it("a read-only connection runs read actions in the kernel and nothing else", async () => {
    const f = await setup();
    const kernel = await appKernel();
    const principal = asPrincipal(await f.forwarded("tracker.getBoard", "openid apps:read"));
    await expect(kernel.execute("tracker.getBoard", {}, { principal })).resolves.toEqual({
      ok: true,
    });
    await expect(kernel.execute("tracker.archive", {}, { principal })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(kernel.execute("workspace.settings", {}, { principal })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});
