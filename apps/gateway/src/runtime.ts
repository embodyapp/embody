import { randomBytes, type webcrypto } from "node:crypto";
import { createServer } from "node:http";
import { Kernel } from "@embody/core";
import { gatewayJwtVerifier } from "@embody/auth";
import {
  compileHostPresentation,
  createHost,
  resolveAppDefinition,
  type AppDefinition,
} from "@embody/host";
import {
  appKeyBytes,
  Breakers,
  CachedGatewayStore,
  createWorkspaceGateway,
  FixedWindowRateLimiter,
  gatewayTokenOrg,
  jsonLineAuditSink,
  McpDirectoryStore,
  MemoryReleaseStore,
  registerCatalogRoutes,
  requestScope,
  resignHeaders,
  syncCatalog,
  type BundledRegistration,
  type CatalogSource,
  type GatewayStore,
  type GatewayTokenOptions,
  type ReleaseSource,
  type ReleaseStore,
  type StructuredLogger,
  type WorkspaceMemberStore,
  type WorkspaceOAuthOptions,
} from "@embody/gateway";
import { queueTransactions } from "@embody/host/app-server";
import type { StorageConnection } from "@embody/storage";
import { DEFAULT_CATALOG_IDS } from "./catalog.js";
import { DEFAULT_GATEWAY_ISSUER } from "./config.js";

/** An app the gateway process hosts itself on loopback (local stacks and tests). */
export interface BundledAppSpec {
  definition: AppDefinition;
  storage: StorageConnection;
  port?: number;
  /** `sha256:` of the app's built code (`treeDigest(dist)`); a new digest is a new release. */
  digest?: string;
  /** Kept source digest and publish note, for code apps edited in place (see BundledApp). */
  source?: string;
  note?: { createdBy: string; changes: string[] };
}

/**
 * The signing identity the workspace gateway requires (ES256, a private key and its public JWKS).
 * It is made once per process and never leaves it: `appFetch` verifies the gateway's call token
 * with `publicKey` and signs it again with the app's own derived HS256 key, so no new secret is
 * shared with any app. `/.well-known/jwks.json` therefore changes on every cold start.
 */
export async function ephemeralGatewayIdentity(
  issuer: string,
): Promise<{ token: GatewayTokenOptions; publicKey: webcrypto.CryptoKey }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = `eph-${randomBytes(4).toString("hex")}`;
  const publicJwks = {
    keys: [{ kty, crv, x, y, kid, alg: "ES256", use: "sig" }],
  } as NonNullable<GatewayTokenOptions["publicJwks"]>;
  return {
    publicKey: pair.publicKey,
    token: {
      issuer,
      key: pair.privateKey,
      kid,
      algorithm: "ES256",
      publicJwks,
      ttlSeconds: 60,
    },
  };
}

/** Deadline for one call to an app (the hosted profile's request deadline). */
export const APP_CALL_TIMEOUT_MS = 60_000;

/** Options of {@link startWorkspaceGateway}. */
export interface WorkspaceGatewayOptions {
  /** Apps this process hosts itself on loopback; the hosted profile has none. */
  apps: BundledAppSpec[];
  store: GatewayStore;
  workspaceId: string;
  signingKey: Uint8Array;
  issuer?: string;
  port?: number;
  host?: string;
  /**
   * Apps that run elsewhere (their own services) are reached only when their endpoint is in the
   * calling workspace's catalog, and only over HTTPS unless this is `'any'` (local tests).
   */
  remoteApps?: "https" | "any";
  /** The release log; in memory when omitted. */
  releases?: ReleaseStore;
  /** `bundled` (local stack) or `hosted` (the gateway image). */
  source?: Extract<ReleaseSource, "bundled" | "hosted">;
  /** The gateway image digest, recorded on bundled releases. */
  image?: string;
  /** Caches the catalog with a revision probe (the Postgres platform store). */
  catalogSource?: CatalogSource;
  /** Catalog app ids of the bundled apps, by app name (default DEFAULT_CATALOG_IDS). */
  catalogIds?: Readonly<Record<string, string>>;
  /** An identity token for calling a remote app (Cloud Run IAM), by audience; null for none. */
  identityToken?: (audience: string) => Promise<string | null>;
  /** Directory mode for the workspace MCP endpoint above this many callable apps (default 50). */
  mcpAppLimit?: number;
  /** Calls per app per minute through this gateway instance (default 600). */
  appRateLimit?: number;
  /**
   * P15-07 OAuth sign-in for chat clients; absent means workspace keys only and no challenge.
   * Needs a member store (`members`, or a `store` that has the member methods).
   */
  oauth?: WorkspaceOAuthOptions;
  /**
   * Member records for OAuth callers. Defaults to `store` when it implements them; the hosted
   * profile passes the raw Postgres store, since the catalog cache wraps it.
   */
  members?: WorkspaceMemberStore;
  /** Structured request, error and audit lines for Cloud Logging. Absent: none. */
  log?: StructuredLogger;
}

/**
 * The workspace gateway service: credentials and the app catalog (including enabled/disabled
 * state) live in the platform store, and routes are prefixed with /w/<workspaceId>. Org id ==
 * workspace id for every request.
 *
 * Every call to an app goes through `appFetch`: the gateway's token is checked and signed again
 * with that app's own key (apps never hold the gateway's key), remote apps are reached only when
 * catalogued, with a Google ID token when `identityToken` is set, a deadline, a per-app circuit
 * breaker and a per-app rate limit. Bundled apps (local stacks) get a release in the release log
 * whenever their code digest changes.
 */
export async function startWorkspaceGateway(options: WorkspaceGatewayOptions) {
  const issuer = options.issuer ?? DEFAULT_GATEWAY_ISSUER;
  const releases = options.releases ?? new MemoryReleaseStore();
  const cached = options.catalogSource
    ? new CachedGatewayStore(options.store, options.catalogSource)
    : options.store;
  const store = new McpDirectoryStore(cached, {
    limit: options.mcpAppLimit ?? 50,
    directory: ["admin"],
  });
  // The raw store, not the catalog-cache wrappers, is what holds members. They are never cached.
  const members =
    options.members ??
    ("putMember" in options.store ? (options.store as unknown as WorkspaceMemberStore) : undefined);
  const identity = await ephemeralGatewayIdentity(issuer);
  const hosts: {
    kernel: Kernel;
    host: ReturnType<typeof createHost>;
    storage: StorageConnection;
    endpoint: string;
    name: string;
  }[] = [];
  let gateway: ReturnType<typeof createWorkspaceGateway> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    const listening = server;
    if (listening)
      await new Promise<void>((resolve) => {
        listening.close(() => resolve());
        listening.closeAllConnections();
      });
    await gateway?.close();
    for (const item of [...hosts].reverse()) {
      try {
        await item.host.stop();
      } finally {
        await item.kernel.stop();
      }
    }
  }
  // Run durable local events during requests, never on an idle CPU timer. A bundled app serves
  // one organization (the workspace); PostgreSQL RLS remains enabled for every operation.
  async function drain(item: (typeof hosts)[number]) {
    await item.storage.transaction(options.workspaceId, async (tx) => {
      const pending = await tx.outbox.list({ status: "pending", limit: 100 });
      for (const event of pending) {
        if (Date.parse(event.scheduledAt) > Date.now()) continue;
        await item.kernel.handleEvent(
          {
            id: event.id,
            name: event.eventName,
            orgId: event.orgId,
            payload: event.payload,
            occurredAt: event.occurredAt,
          },
          tx,
        );
        await tx.outbox.complete(event.id);
      }
    });
  }
  /** Boots one app host behind the gateway's fetch and returns its registration. */
  async function boot(input: BundledAppSpec): Promise<BundledRegistration> {
    if (stopped) throw new Error("The gateway runtime is stopped");
    const spec = { ...input, definition: resolveAppDefinition(input.definition) };
    const storage = queueTransactions(spec.storage);
    const kernel = new Kernel({ plugins: spec.definition.plugins, storage });
    await kernel.boot();
    const presentation = compileHostPresentation(spec.definition, kernel.manifest);
    if (Object.keys(kernel.manifest.workflows ?? {}).length) {
      await kernel.stop();
      throw new Error(
        "Bundled apps require a request-bound workflow runner before enabling workflows",
      );
    }
    const name = spec.definition.appId;
    // The host accepts only tokens signed with its own derived key, which only the gateway can make.
    const host = createHost({
      kernel,
      appId: name,
      version: spec.definition.version,
      environment: "production",
      presentation,
      verifier: gatewayJwtVerifier({
        issuer,
        audience: name,
        key: appKeyBytes(options.signingKey, name),
        algorithms: ["HS256"],
        maxTokenAgeSeconds: 60,
      }),
    });
    const item = { kernel, host, storage, endpoint: "", name };
    hosts.push(item);
    await host.start();
    item.endpoint = await host.app.listen({ host: "127.0.0.1", port: spec.port ?? 0 });
    return {
      protocolVersion: 1,
      appId: name,
      version: spec.definition.version,
      endpoint: item.endpoint,
      healthCheckUrl: `${item.endpoint}/health`,
      manifest: presentation.manifest,
    };
  }
  try {
    const booted: { registration: BundledRegistration; spec: BundledAppSpec }[] = [];
    for (const spec of options.apps) booted.push({ registration: await boot(spec), spec });
    // Registration belongs to this deployment: refresh endpoints/manifests, never app state, and
    // record a release for every bundled app whose code changed.
    await syncCatalog(
      { store: options.store, releases },
      options.workspaceId,
      booted.map((b) => ({
        registration: b.registration,
        source: options.source ?? "bundled",
        ...(b.spec.digest ? { digest: b.spec.digest } : {}),
        ...(options.image ? { image: options.image } : {}),
        ...(b.spec.source ? { sourceDigest: b.spec.source } : {}),
        ...(b.spec.note ? { note: b.spec.note } : {}),
      })),
      options.catalogIds ?? DEFAULT_CATALOG_IDS,
    );
    /**
     * The catalogued app at this origin in the calling workspace (only the control plane writes
     * the catalog). The workspace is the org of the gateway's own call token for this request.
     */
    const remoteApp = async (url: URL, workspaceId: string) => {
      if (url.protocol !== "https:" && (options.remoteApps !== "any" || url.protocol !== "http:"))
        return null;
      const snapshot = await store.snapshot(workspaceId);
      return (
        snapshot?.apps.find(
          (app) =>
            app.state !== "deleted" &&
            app.registration !== null &&
            new URL(app.registration.endpoint).origin === url.origin,
        ) ?? null
      );
    };
    const breakers = new Breakers();
    const limiter = new FixedWindowRateLimiter(options.appRateLimit ?? 600, 60_000);
    const appFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const item = hosts.find((candidate) => candidate.endpoint === url.origin);
      const headersIn = input instanceof Request ? input.headers : init?.headers;
      const app = item
        ? null
        : await remoteApp(
            url,
            (await gatewayTokenOrg(headersIn, {
              issuer,
              gatewayKey: options.signingKey,
              publicKey: identity.publicKey,
            })) ?? options.workspaceId,
          );
      const name = item?.name ?? app?.registration?.appId;
      if (!name) throw new Error("Gateway target is not a bundled or catalogued application");
      if (limiter.check(`app:${name}`) !== undefined)
        throw new Error("This app is receiving too many calls; try again in a minute");
      const headers = await resignHeaders(headersIn, {
        issuer,
        gatewayKey: options.signingKey,
        appName: name,
        publicKey: identity.publicKey,
      });
      const signal = AbortSignal.any([
        AbortSignal.timeout(APP_CALL_TIMEOUT_MS),
        ...(init?.signal ? [init.signal] : []),
      ]);
      if (!item) {
        const token = await options.identityToken?.(url.origin);
        if (token) headers.set("authorization", `Bearer ${token}`);
        breakers.check(name);
        try {
          const response = await fetch(input instanceof Request ? input : url, {
            ...init,
            headers,
            signal,
          });
          if (response.status >= 500) breakers.failure(name);
          else breakers.success(name);
          return response;
        } catch (error) {
          breakers.failure(name);
          throw error;
        }
      }
      const executing = url.pathname === "/execute" || url.pathname === "/execute/stream";
      if (executing) await drain(item);
      const response = await fetch(input instanceof Request ? input : url, {
        ...init,
        headers,
        signal,
      });
      if (!executing) return response;
      // Buffer a bundled app's finite action stream so local outbox work finishes before the
      // gateway returns its terminal result to MCP/CLI clients.
      const body = await response.arrayBuffer();
      if (body.byteLength > 2_097_152) throw new Error("App action response is too large");
      await drain(item);
      return new Response(body, { status: response.status, headers: response.headers });
    };
    const workspaceGateway = createWorkspaceGateway({
      store,
      token: identity.token,
      limiter: new FixedWindowRateLimiter(120, 60_000),
      audit: jsonLineAuditSink((line) => process.stdout.write(line)),
      fetch: appFetch,
      // GenUI views and resources need MCP sessions (stateful: one instance, session affinity).
      mcp: { sessionMode: "stateful" },
      ...(options.log ? { log: options.log } : {}),
      ...(options.oauth ? { oauth: options.oauth } : {}),
      ...(members ? { members } : {}),
    });
    gateway = workspaceGateway;
    // MCP POST responses still stream finite tool results. Reject standalone GET
    // event streams so an idle client cannot pin a billed instance.
    workspaceGateway.addHook("onRequest", async (request, reply) => {
      if (request.method === "GET" && /^\/w\/[^/]+\/mcp(?:[/?]|$)/.test(request.url)) {
        reply.header("allow", "POST, DELETE");
        return reply.code(405).send({ error: "Use request-bound MCP POST transport" });
      }
    });
    registerCatalogRoutes(workspaceGateway, { store, releases });
    await workspaceGateway.ready();
    // Our own HTTP server, so each request carries its path into the store (MCP directory mode).
    const listening = createServer((request, response) =>
      requestScope.run({ path: request.url ?? "" }, () =>
        workspaceGateway.routing(request, response),
      ),
    );
    server = listening;
    await new Promise<void>((resolve, reject) => {
      listening.once("error", reject);
      listening.listen(options.port ?? 8080, options.host ?? "0.0.0.0", () => resolve());
    });
    const address = listening.address();
    const port = typeof address === "object" && address ? address.port : (options.port ?? 8080);
    const url = `http://${options.host === "0.0.0.0" || !options.host ? "127.0.0.1" : options.host}:${port}`;
    /**
     * Apps added while the gateway runs (published apps in local stacks). The caller registers the
     * returned registration in the catalog; the gateway reaches the host as soon as this resolves.
     */
    const addApp = (app: BundledAppSpec) => boot(app);
    /** Stops a host added with `addApp` (or a bundled one); the gateway can no longer reach it. */
    async function removeApp(endpoint: string) {
      const index = hosts.findIndex((item) => item.endpoint === endpoint);
      if (index < 0) return false;
      const [item] = hosts.splice(index, 1);
      try {
        await item!.host.stop();
      } finally {
        await item!.kernel.stop();
      }
      return true;
    }
    return {
      url,
      workspaceUrl: `${url}/w/${options.workspaceId}`,
      stop,
      hosts,
      addApp,
      removeApp,
      releases,
      store,
      breakers,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** A running workspace gateway. */
export type WorkspaceGateway = Awaited<ReturnType<typeof startWorkspaceGateway>>;
