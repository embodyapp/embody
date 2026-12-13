import { AsyncLocalStorage } from "node:async_hooks";
import { UnauthenticatedError, ForbiddenError, NotFoundError, type Principal } from "@embody/core";
import { hasPermission, type ScopedGrant } from "@embody/cloud-contracts";
import { AuthChain, createGateway, type GatewayOptions, type RegisteredApp } from "./index.js";
import {
  credentialHash,
  type GatewayStore,
  type WorkspaceCredential,
  type WorkspaceMember,
  type WorkspaceMemberStore,
} from "./store.js";
import {
  createOAuthVerifier,
  looksLikeJwt,
  normalizeOAuthOptions,
  oauthActorId,
  oauthClientLabel,
  protectedResourceMetadataUrl,
  workspaceResource,
  DEFAULT_OAUTH_SCOPES,
  type WorkspaceOAuthOptions,
} from "./oauth.js";
import { publicSigningKeys } from "./identity.js";
import { publicEndpointFetch } from "./safe-fetch.js";
import { jsonLineAuditSink } from "./dispatch.js";
import type { CatalogApp } from "./store.js";
import {
  registerSourceRoutes,
  type SourceAdmissionOptions,
  type SourceStore,
} from "./source-admission.js";
import { registerDeploymentRoutes, type DeploymentRouteOptions } from "./deployment-routes.js";
import type { DeploymentStore } from "./deployment.js";
import type { ManagementStore } from "./management.js";

interface RequestContext {
  credential?: WorkspaceCredential;
  member?: WorkspaceMember;
  principal: Principal;
  apps: readonly RegisteredApp[];
  catalog: readonly CatalogApp[];
  /** M15 operator emergency stop: nothing is dispatched, management mutations are refused. */
  suspended: boolean;
}
export interface WorkspaceGatewayOptions extends Omit<
  GatewayOptions,
  "registry" | "auth" | "routePrefix" | "registrationRoutes" | "sessionIdentity"
> {
  readonly store: GatewayStore;
  readonly clock?: { now(): Date };
  /** M10 authenticated source admission routes; absent means not served. */
  readonly sources?: SourceAdmissionOptions;
  /** M12 deployment submission/status/cancel and app status routes; absent means not served. */
  readonly deployments?: DeploymentRouteOptions;
  /**
   * P15-07 OAuth sign-in for `/w/:workspace/*` routes; absent means keys only and no challenge.
   * Requires a member store (`members`, or a `store` that implements `WorkspaceMemberStore`).
   */
  readonly oauth?: WorkspaceOAuthOptions;
  /** Member records for OAuth callers; defaults to `store` when it implements them. */
  readonly members?: WorkspaceMemberStore;
}
const WORKSPACE_ID = /^ws_[a-z0-9]{8,64}$/;
const MAX_PRINCIPAL_SCOPES = 500;
/** Catalog entries a set of grants may call, in the registered-app form the gateway serves. */
function visibleApps(
  catalog: readonly CatalogApp[],
  grants: readonly ScopedGrant[],
  workspaceId: string,
  suspended = false,
): RegisteredApp[] {
  return catalog
    .filter(
      (app): app is CatalogApp & { registration: NonNullable<CatalogApp["registration"]> } =>
        app.state !== "deleted" &&
        // Reserved before its first release (M13): nothing to discover or dispatch yet.
        app.registration !== null &&
        grants.some((grant) => hasPermission(grant, app, "app:call")),
    )
    .map((app) => ({
      ...app.registration,
      workspaceId,
      catalogAppId: app.appId,
      revision: app.revision,
      promotionGeneration: app.generation,
      activeRelease: app.activeRelease,
      state: app.state,
      generation: String(app.generation),
      // Disabled apps and an emergency stop refuse dispatch on the very next request: the
      // catalog is read per request, never cached (M15 revocation bound).
      status:
        !suspended && (app.state === "idle" || app.state === "ready")
          ? ("healthy" as const)
          : ("unhealthy" as const),
    }));
}
/** Namespace wildcards for a full connection; read-effect actions only for a read-only one. */
/**
 * Scopes both checks accept, like workspace keys carry: the gateway authorizes `<appId>:<target>`
 * and the app's kernel authorizes the target itself (`<plugin>.<action>`) or its plugin namespace
 * (`<plugin>:*`). An app's plugin ids need not equal its app id (Kanban: app "kanban", plugins
 * "tracker", "workspace"), so the app id alone is not enough for the kernel.
 */
function oauthPrincipalScopes(apps: readonly RegisteredApp[], readOnly: boolean): string[] {
  const scopes: string[] = [];
  for (const app of apps) {
    if (!readOnly) scopes.push(`${app.appId}:*`);
    for (const [target, action] of Object.entries(app.manifest.actions)) {
      if (!readOnly) {
        const plugin = target.split(".")[0];
        if (plugin) scopes.push(`${plugin}:*`);
      } else if (action.effect === "read") scopes.push(`${app.appId}:${target}`, target);
    }
  }
  if (!readOnly) return [...new Set(scopes)];
  // principalSchema caps scopes; keep a deterministic prefix (follow-up in the P15-07 plan).
  return [...new Set(scopes)].sort().slice(0, MAX_PRINCIPAL_SCOPES);
}

/** No positive cache: every new request authenticates and reads the authoritative catalog.
 * ALS snapshots are private to the request, not mutable shared per-workspace registry state.
 */
export function createWorkspaceGateway(options: WorkspaceGatewayOptions) {
  if (
    options.token.algorithm !== "ES256" ||
    options.token.key instanceof Uint8Array ||
    options.token.key.type !== "private" ||
    !options.token.kid ||
    !options.token.publicJwks
  )
    throw new TypeError("Hosted gateway requires asymmetric signing identity and public JWKS");
  const publicJwks = publicSigningKeys(options.token.publicJwks.keys);
  if (!publicJwks.keys.some((key) => key.kid === options.token.kid))
    throw new TypeError("Hosted active signing kid must be published");
  const clock = options.clock ?? { now: () => new Date() };
  const oauth = options.oauth ? normalizeOAuthOptions(options.oauth) : undefined;
  const members =
    options.members ??
    ("putMember" in options.store ? (options.store as unknown as WorkspaceMemberStore) : undefined);
  if (oauth && !members)
    throw new TypeError("OAuth sign-in requires a WorkspaceMemberStore (members option)");
  const verifier = oauth && members ? createOAuthVerifier(oauth, members, clock) : undefined;
  const scopes = oauth?.scopes ?? DEFAULT_OAUTH_SCOPES;
  const context = new AsyncLocalStorage<RequestContext>();
  const current = () => {
    const value = context.getStore();
    if (!value) throw new UnauthenticatedError();
    return value;
  };
  /** Source and deployment routes need a workspace key; OAuth principals never reach them. */
  const credentialed = () => {
    const { credential, principal, catalog, suspended } = current();
    if (!credential) throw new UnauthenticatedError();
    return { credential, principal, catalog, suspended };
  };
  const gateway = createGateway({
    ...options,
    admission: options.store,
    fetch: options.fetch ?? publicEndpointFetch,
    audit: options.audit ?? jsonLineAuditSink(),
    // Callers may choose the MCP session mode (GenUI resources need "stateful"); attribution stays agent-on-behalf.
    mcp: { ...options.mcp, actor: "agent-on-behalf" },
    environment: "production",
    catalogMaxAgeSeconds: 0,
    discoverUnavailable: true,
    routePrefix: "/w/:workspace",
    registrationRoutes: false,
    registry: {
      snapshot: () => current().apps,
      get: (appId) => current().apps.find((app) => app.appId === appId),
      register: () => {
        throw new ForbiddenError("Hosted registration is control-plane only");
      },
      heartbeat: () => {
        throw new ForbiddenError("Hosted catalogs do not use heartbeats");
      },
    },
    auth: new AuthChain([
      { id: "workspace-store", authenticate: () => Promise.resolve(current().principal) },
    ]),
    sessionIdentity: () => {
      const { credential, member } = current();
      if (credential) return `${credential.workspaceId}:${credential.id}:${credential.revision}`;
      if (!member) throw new UnauthenticatedError();
      return `${member.workspaceId}:member:${member.id}:${member.revision}`;
    },
  });
  gateway.get("/health", () => ({ live: true }));
  gateway.get("/.well-known/jwks.json", (_request, reply) => {
    reply.header("cache-control", "public, max-age=60");
    return publicJwks;
  });
  // Always routed so the answer is a plain 404 (not a 401) when OAuth is not configured.
  const metadata = (
    request: { params: unknown },
    reply: { header: (name: string, value: string) => unknown },
  ) => {
    const workspaceId = (request.params as { workspace?: string }).workspace;
    if (!oauth || !workspaceId || !WORKSPACE_ID.test(workspaceId))
      throw new NotFoundError("Not found");
    reply.header("cache-control", "public, max-age=300");
    return {
      resource: workspaceResource(oauth.publicUrl, workspaceId),
      authorization_servers: [oauth.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [...scopes],
      resource_name: `Embody workspace ${workspaceId}`,
    };
  };
  gateway.get("/.well-known/oauth-protected-resource/w/:workspace", metadata);
  gateway.get("/.well-known/oauth-protected-resource/w/:workspace/mcp", metadata);
  const publicRoutes = new Set([
    "/health",
    "/.well-known/jwks.json",
    "/.well-known/oauth-protected-resource/w/:workspace",
    "/.well-known/oauth-protected-resource/w/:workspace/mcp",
  ]);
  gateway.addHook("onRequest", (request, reply, done) => {
    if (
      request.method === "GET" &&
      request.routeOptions.url !== undefined &&
      publicRoutes.has(request.routeOptions.url)
    ) {
      done();
      return;
    }
    reply.header("cache-control", "no-store");
    const workspaceRoute = request.routeOptions.url?.startsWith("/w/:workspace") === true;
    const authenticate = async (): Promise<RequestContext> => {
      const workspaceId = (request.params as { workspace?: string }).workspace;
      const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];
      if (!workspaceId || !WORKSPACE_ID.test(workspaceId) || !token || token.length > 4096)
        throw new UnauthenticatedError();
      if (verifier && workspaceRoute && looksLikeJwt(token)) {
        const { member, claims } = await verifier.authenticate(token, workspaceId);
        const snapshot = await options.store.snapshot(workspaceId);
        if (!snapshot) throw new UnauthenticatedError();
        const suspended = snapshot.suspended === true;
        // OAuth never carries deployer or operator authority.
        const grants = member.grants.filter(
          (grant) => grant.workspaceId === workspaceId && grant.role === "app-caller",
        );
        const apps = visibleApps(snapshot.apps, grants, workspaceId, suspended);
        const scopeClaim = claims["scope"];
        const granted = typeof scopeClaim === "string" ? scopeClaim.split(" ") : [];
        const readOnly = granted.includes("apps:read") && !granted.includes("apps:call");
        const label = oauthClientLabel(claims as { azp?: unknown; client_id?: unknown });
        const principal: Principal = {
          orgId: workspaceId,
          actorId: oauthActorId(oauth!.issuer, claims.sub!),
          actorType: "human",
          roles: [],
          scopes: oauthPrincipalScopes(apps, readOnly),
          ...(label ? { metadata: { client: label } } : {}),
        };
        return { member, principal, apps, catalog: snapshot.apps, suspended };
      }
      const credential = await options.store.credential(workspaceId, credentialHash(token));
      const now = clock.now().getTime();
      if (
        !credential ||
        credential.revoked ||
        !Number.isFinite(Date.parse(credential.expiresAt)) ||
        Date.parse(credential.expiresAt) <= now ||
        credential.principal.orgId !== workspaceId
      )
        throw new UnauthenticatedError();
      const snapshot = await options.store.snapshot(workspaceId);
      if (!snapshot) throw new UnauthenticatedError();
      const suspended = snapshot.suspended === true;
      const apps = visibleApps(snapshot.apps, credential.grants, workspaceId, suspended);
      // Apps receive the verified credential id so control-plane actions can check its grants.
      const principal: Principal = {
        ...credential.principal,
        metadata: { ...credential.principal.metadata, credentialId: credential.id },
      };
      return { credential, principal, apps, catalog: snapshot.apps, suspended };
    };
    void authenticate().then(
      (value) => context.run(value, done),
      (error) => {
        const workspaceId = (request.params as { workspace?: string }).workspace;
        if (
          oauth &&
          workspaceRoute &&
          error instanceof UnauthenticatedError &&
          workspaceId !== undefined &&
          WORKSPACE_ID.test(workspaceId)
        ) {
          const resourceMetadata = `resource_metadata="${protectedResourceMetadataUrl(oauth.publicUrl, workspaceId)}", scope="${scopes.join(" ")}"`;
          reply.header(
            "www-authenticate",
            /^Bearer\s+\S/i.test(request.headers.authorization ?? "")
              ? `Bearer error="invalid_token", ${resourceMetadata}`
              : `Bearer ${resourceMetadata}`,
          );
        }
        done(error as Error);
      },
    );
  });
  if (options.sources) {
    const store =
      options.sources.store ??
      ("admitSource" in options.store ? (options.store as unknown as SourceStore) : undefined);
    if (!store) throw new TypeError("Source admission requires a SourceStore");
    registerSourceRoutes(gateway, {
      current: credentialed,
      admission: options.store,
      store,
      objects: options.sources.objects,
      clock,
      ...(options.sources.storageTimeoutMs === undefined
        ? {}
        : { storageTimeoutMs: options.sources.storageTimeoutMs }),
    });
  }
  if (options.deployments) {
    const store =
      options.deployments.store ??
      ("submitDeployment" in options.store
        ? (options.store as unknown as DeploymentStore &
            ManagementStore &
            Pick<SourceStore, "source">)
        : undefined);
    if (!store) throw new TypeError("Deployment routes require a DeploymentStore");
    registerDeploymentRoutes(gateway, {
      current: credentialed,
      admission: options.store,
      store,
      queue: options.deployments.queue,
      ...(options.deployments.secrets ? { secrets: options.deployments.secrets } : {}),
      ...(options.deployments.buildLogs ? { buildLogs: options.deployments.buildLogs } : {}),
      ...(options.deployments.logs ? { logs: options.deployments.logs } : {}),
      clock,
      ...(options.deployments.storageTimeoutMs === undefined
        ? {}
        : { storageTimeoutMs: options.deployments.storageTimeoutMs }),
    });
  }
  return gateway;
}
