export {
  MemoryGatewayStore,
  PostgresGatewayStore,
  credentialHash,
  newCredential,
  type GatewayStore,
  type Workspace,
  type WorkspaceSnapshot,
  type CatalogApp,
  type CatalogWrite,
  type WorkspaceCredential,
  type CredentialWrite,
  newMember,
  type WorkspaceMember,
  type MemberWrite,
  type WorkspaceMemberStore,
} from "./store.js";
export {
  DEFAULT_OAUTH_SCOPES,
  oauthActorId,
  oauthClientLabel,
  protectedResourceMetadataUrl,
  workspaceResource,
  type WorkspaceOAuthOptions,
} from "./oauth.js";
export { createWorkspaceGateway, type WorkspaceGatewayOptions } from "./workspace.js";
export {
  SourceAdmissionError,
  decideSourceAdmission,
  purgeExpiredSources,
  sourceStatus,
  verifySubmissionSource,
  type SourceAdmissionOptions,
  type SourceAdmitInput,
  type SourceRecord,
  type SourceStore,
  type SourceUsage,
} from "./source-admission.js";
export {
  GcsSourceObjectStore,
  MemorySourceObjectStore,
  SourceStorageError,
  metadataAccessToken,
  sourceObjectKey,
  type GcsSourceObjectStoreOptions,
  type SourceObjectInfo,
  type SourceObjectStore,
  type SourceReadAccessRequest,
  type SourceUploadAccessRequest,
} from "./source-storage.js";
export {
  BUILD_DEADLINE_MS,
  BuildAdmission,
  BuildAdmissionError,
  BuildOutputTooLargeError,
  BuildProviderError,
  ORPHAN_AGE_MS,
  SOURCE_READ_SECONDS,
  artifactStatus,
  artifactTransitionAllowed,
  assembleScript,
  assertRecipeConfig,
  buildConfigDigest,
  cleanupOrphanedImages,
  decideAdmission,
  planBuild,
  purgeArtifacts,
  sandboxScript,
  type AdmissionDecision,
  type ArtifactCursor,
  type ArtifactRecord,
  type ArtifactStore,
  type ArtifactWrite,
  type BuildAdmissionOptions,
  type BuildConfig,
  type BuildPlan,
  type BuildPlanInput,
  type BuildProvider,
  type BuildRecipeConfig,
  type BuildStep,
  type ProviderBuild,
  type ProviderBuildStatus,
  type SourceReadAccess,
} from "./build-admission.js";
export {
  CloudBuildProvider,
  toProviderBuild,
  type CloudBuildProviderOptions,
} from "./cloud-build.js";
export { MemoryBuildProvider, type SimulatedBuildResult } from "./memory-build.js";
export {
  DEPLOYMENT_LIMITS,
  DEPLOYMENT_TASK_REASONS,
  DeploymentError,
  MAX_DEPLOYMENT_TASK_BYTES,
  StaleDeploymentError,
  appControl,
  decideCancel,
  decideClaim,
  decideCleanup,
  decideComplete,
  decideRollback,
  decideSubmit,
  deploymentStatus,
  promotedCatalog,
  promotedRelease,
  recipeSchemaVersion,
  releasedPin,
  replacedRelease,
  rollbackKey,
  rollbackRefusal,
  ROLLBACK_KEY_PREFIX,
  deploymentTaskName,
  deploymentTaskSchema,
  followUpTaskName,
  isOverdue,
  releaseManifest,
  wakeFor,
  type AppControl,
  type ClaimDecision,
  type CompleteDecision,
  type CompletionFence,
  type DeploymentRecord,
  type DeploymentStore,
  type DeploymentTaskBody,
  type DeploymentWake,
  type DeploymentWakeHook,
  type PublicErrorCode,
  type CandidateRef,
  type ReleaseRecord,
  type RollbackInput,
  type StageOutcome,
  type SubmitInput,
} from "./deployment.js";
export {
  DeploymentController,
  createDeploymentWorker,
  deploymentWakeHook,
  errorTag,
  reconcileDeployments,
  type DeploymentControllerOptions,
  type DeploymentLogRecord,
  type DeploymentStageContext,
  type CandidateSweeper,
  type DeploymentStages,
  type DeploymentWorkerOptions,
  type PromoteResult,
  type StageResult,
  type TaskResult,
} from "./deployment-controller.js";
export {
  CANDIDATE_ANNOTATIONS,
  CANDIDATE_LABELS,
  CandidateSweep,
  ReleaseStages,
  appResourceNames,
  candidateName,
  candidateOwner,
  decideSweep,
  migrationRefusal,
  provisionAppIdentity,
  releaseRegistration,
  workflowRefusal,
  type AppDatabase,
  type AppIdentityAdmin,
  type AppIdentityProvider,
  type AppResourceNames,
  type CandidateEnv,
  type CandidateProvider,
  type CandidateSpec,
  type CandidateState,
  type CandidateSweepOptions,
  type ConversionDriver,
  type HealthProbe,
  type MigrationPolicyEntry,
  type ReleasePlatform,
  type ReleaseStagesOptions,
  type SweepDecision,
  type WorkflowVersionInUse,
} from "./release-stages.js";
export {
  MemoryAppDatabase,
  MemoryAppIdentityProvider,
  MemoryCandidateProvider,
  MemoryHealthProbe,
} from "./memory-release.js";
export {
  MigrationRefusedError,
  PostgresAppDatabase,
  type MigrationStep,
  type PostgresAppDatabaseOptions,
} from "./app-database.js";
export {
  MAX_WAKE_BYTES,
  WAKE_ROUTE,
  registerWakeRoute,
  wakeUrl,
  type WakeRouteOptions,
} from "./wake-forwarder.js";
export {
  GoogleReleaseProvider,
  ReleaseProviderError,
  cloudRunConversionDriver,
  cloudRunHealthProbe,
  type GoogleReleaseProviderOptions,
} from "./cloud-release.js";
export { registerDeploymentRoutes, type DeploymentRouteOptions } from "./deployment-routes.js";
export {
  MemorySecretVault,
  customerSecretName,
  currentReferences,
  resolveReferences,
  secretManagerVault,
  type LifecycleInput,
  type LifecycleOperation,
  type LifecycleResult,
  type ManagementStore,
  type SecretNaming,
  type SecretRecord,
  type SecretVault,
  type StopScope,
  type AppService,
  type AuditQuery,
  type LogQuery,
} from "./management.js";
export {
  type BuildLogReader,
  type LogRouteOptions,
  type SecretRouteOptions,
} from "./management-routes.js";
/** Re-exported so gateway entry points need no direct host dependency. */
export { structuredLogger, type StructuredLogger } from "@embody/host";
export {
  MemoryLogProvider,
  cloudLoggingFilter,
  cloudLoggingProvider,
  runtimeEntry,
  type CloudLoggingProviderOptions,
  type LogProvider,
  type MemoryLogLine,
  type RuntimeLogQuery,
} from "./runtime-logs.js";
export {
  CONVERSION_FAILED_REASON,
  FIELD_CHANGE_REASON,
  conversionRefusal,
  fieldChangeDetail,
  pendingConversions,
  rollbackSpan,
  type PendingConversion,
  type RollbackSpan,
} from "./conversion-policy.js";
export { hostedSigningIdentity } from "./identity.js";
export { cloudRunInvocationToken, type CloudRunInvocationOptions } from "./cloud-run.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { boundedFetch } from "./safe-fetch.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  SignJWT,
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type CryptoKey,
  type JWK,
} from "jose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
  UnavailableError,
  actionEffectSchema,
  appMetadataSchema,
  stableStringify,
  toErrorEnvelope,
  type AppManifest,
  type Principal,
} from "@embody/core";
import {
  DirectEventTransport,
  GENUI_RESOURCE_READ_SCOPE,
  errorDetail,
  severityFor,
  type EventDestination,
  type EventDirectory,
  type StructuredLogger,
} from "@embody/host";
import { GENUI_MIME_TYPE, genUiResourceIntegrity, parseGenUiResourceJson } from "@embody/genui";
import {
  DispatchRateLimitedError,
  MemoryAuditLog,
  parseErrorEnvelope,
  parseExecutionStream,
  prepareDispatch,
  publicErrorFrom,
  internalError,
  type AuditOutcome,
  type AuditSink,
  type DispatchDeps,
  type DispatchAdmission,
  type DispatchSurface,
  type PublicError,
} from "./dispatch.js";
import {
  createMcpCatalog,
  McpHttpHandler,
  type McpCatalogEntry,
  type McpExecutionEvent,
  type McpHttpOptions,
} from "@embody/mcp";

export {
  DispatchRateLimitedError,
  MemoryAuditLog,
  jsonLineAuditSink,
  parseErrorEnvelope,
  sanitizeText,
  type AuditOutcome,
  type AuditRecord,
  type AuditSink,
  type DispatchAdmission,
  type DispatchSurface,
  type PublicError,
} from "./dispatch.js";

export interface Clock {
  now(): Date;
}
export interface Registration {
  readonly protocolVersion: 1;
  readonly appId: string;
  readonly version: string;
  readonly endpoint: string;
  readonly healthCheckUrl: string;
  readonly manifest: AppManifest;
  readonly manifestHash?: string;
}
export interface RegisteredApp extends Registration {
  /** Hosted catalogs persist independently of instance health/heartbeat. */
  readonly workspaceId?: string;
  readonly catalogAppId?: string;
  readonly revision?: number;
  readonly promotionGeneration?: number;
  readonly activeRelease?: string | null;
  readonly state?: "idle" | "ready" | "unavailable" | "disabled" | "deleted";
  readonly generation: string;
  readonly lastSeen?: string;
  readonly status: "unknown" | "healthy" | "unhealthy";
}
export interface GatewayRegistryOptions {
  readonly clock?: Clock;
  readonly ttlMs?: number;
  /** Explicitly opt in for local/private deployment targets. */
  readonly allowPrivateEndpoints?: boolean;
  readonly allowedOrigins?: readonly string[];
  readonly credentials: Readonly<Record<string, string>>;
  readonly initial?: readonly RegisteredApp[];
  /**
   * Calls a workspace may admit per minute, across every caller and app (durable admission
   * quota). A positive integer; default {@link DEFAULT_CALLS_PER_MINUTE}.
   */
  readonly callsPerMinute?: number;
}

/** The workspace call quota when `callsPerMinute` is not set. */
export const DEFAULT_CALLS_PER_MINUTE = 60;

/** Validates `GatewayRegistryOptions.callsPerMinute`; returns the effective limit. */
export function resolveCallsPerMinute(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CALLS_PER_MINUTE;
  if (!Number.isInteger(value) || value < 1)
    throw new RangeError("callsPerMinute must be a positive integer");
  return value;
}

function immutable<T>(value: T): T {
  return Object.freeze(value);
}
function appId(value: string): boolean {
  return /^[a-z][a-z0-9-]{0,62}$/.test(value);
}
function blockedHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "metadata.google.internal" ||
    /^127\./.test(lower) ||
    lower === "::1" ||
    /^169\.254\./.test(lower) ||
    /^10\./.test(lower) ||
    /^192\.168\./.test(lower) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(lower)
  );
}
function validEndpoint(value: string, options: GatewayRegistryOptions, allowPath = false): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestError("Endpoint URL is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new BadRequestError("Endpoint must be HTTP(S)");
  if (
    url.username ||
    url.password ||
    (!allowPath && url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  )
    throw new BadRequestError("Endpoint URL must be an origin");
  if (!options.allowPrivateEndpoints && blockedHost(url.hostname))
    throw new ForbiddenError("Endpoint host is not allowed");
  if (options.allowedOrigins?.length && !options.allowedOrigins.includes(url.origin))
    throw new ForbiddenError("Endpoint origin is not allowed");
  return url;
}
/** App IDs that would collide with gateway-provided MCP tools. */
const RESERVED_APP_IDS: ReadonlySet<string> = new Set(["embody"]);
const actionTitleSchema = appMetadataSchema.shape.title.unwrap();

export function validateRegistration(value: Registration, options: GatewayRegistryOptions): string {
  if (
    value.protocolVersion !== 1 ||
    !appId(value.appId) ||
    !/^\d+\.\d+\.\d+([+-][\w.-]+)?$/.test(value.version)
  )
    throw new BadRequestError("Registration protocol, app ID, or version is invalid");
  const serialized = stableStringify(value.manifest);
  if (Buffer.byteLength(serialized) > 256 * 1024)
    throw new BadRequestError("Manifest exceeds 256 KiB");
  if (value.manifest.protocolVersion !== 1)
    throw new BadRequestError("Manifest protocol is unsupported");
  if (RESERVED_APP_IDS.has(value.appId)) throw new BadRequestError("App ID is reserved");
  // Metadata is shown to people and models; reject malformed values without echoing them.
  if (value.manifest.app !== undefined && !appMetadataSchema.safeParse(value.manifest.app).success)
    throw new BadRequestError("App metadata is invalid");
  for (const action of Object.values(value.manifest.actions))
    if (
      (action.title !== undefined && !actionTitleSchema.safeParse(action.title).success) ||
      (action.effect !== undefined && !actionEffectSchema.safeParse(action.effect).success) ||
      (action.idempotent !== undefined && typeof action.idempotent !== "boolean")
    )
      throw new BadRequestError("Action metadata is invalid");
  validEndpoint(value.endpoint, options);
  const health = validEndpoint(value.healthCheckUrl, options, true);
  if (health.origin !== new URL(value.endpoint).origin)
    throw new BadRequestError("Health URL must share endpoint origin");
  const names = [...Object.keys(value.manifest.actions), ...Object.keys(value.manifest.entities)];
  if (new Set(names).size !== names.length) throw new ConflictError("Manifest target collision");
  // Registration is the earliest safe point to reject lossy MCP name mappings.
  try {
    createMcpCatalog([{ appId: value.appId, manifest: value.manifest }], value.appId);
  } catch {
    throw new ConflictError("Manifest MCP tool name collision");
  }
  return createHash("sha256").update(serialized).digest("hex");
}
/** Atomic copy-on-write registry; snapshots can safely be read concurrently. */
export class GatewayRegistry implements EventDirectory {
  private readonly values: Required<Pick<GatewayRegistryOptions, "ttlMs">> & GatewayRegistryOptions;
  private apps: ReadonlyMap<string, RegisteredApp>;
  public constructor(options: GatewayRegistryOptions) {
    this.values = { ...options, ttlMs: options.ttlMs ?? 90_000 };
    this.apps = new Map(
      (options.initial ?? []).map((app) => [app.appId, immutable({ ...app, status: "unknown" })]),
    );
  }
  public register(value: Registration, secret: string): RegisteredApp {
    const expected = this.values.credentials[value.appId];
    if (!expected || !safeEqual(secret, expected))
      throw new UnauthenticatedError("App registration credentials are invalid");
    const generation = validateRegistration(value, this.values);
    const prior = this.apps.get(value.appId);
    if (prior && prior.generation !== generation && prior.endpoint !== value.endpoint)
      throw new ConflictError("Endpoint changes require an ownership policy approval");
    const registered = immutable({
      ...value,
      generation,
      status: "healthy" as const,
      lastSeen: this.now(),
    });
    this.apps = new Map(this.apps).set(value.appId, registered);
    return registered;
  }
  public heartbeat(app: string, generation: string, secret: string): RegisteredApp {
    const entry = this.apps.get(app);
    if (!entry || !safeEqual(secret, this.values.credentials[app] ?? ""))
      throw new NotFoundError("App is not registered");
    if (entry.generation !== generation)
      throw new ConflictError("Registration generation is stale");
    const updated = immutable({ ...entry, status: "healthy" as const, lastSeen: this.now() });
    this.apps = new Map(this.apps).set(app, updated);
    return updated;
  }
  public expire(): void {
    const cutoff =
      (this.values.clock ?? { now: () => new Date() }).now().getTime() - this.values.ttlMs;
    const next = new Map(this.apps);
    for (const [id, value] of next)
      if (!value.lastSeen || Date.parse(value.lastSeen) <= cutoff)
        next.set(id, immutable({ ...value, status: "unhealthy" }));
    this.apps = next;
  }
  public snapshot(): readonly RegisteredApp[] {
    this.expire();
    return immutable([...this.apps.values()]);
  }
  public get(app: string): RegisteredApp | undefined {
    this.expire();
    return this.apps.get(app);
  }
  public destinations(event: { name: string }): Promise<readonly EventDestination[]> {
    return Promise.resolve(
      this.snapshot()
        .filter((item) => item.manifest.eventSubscriptions.includes(event.name))
        .map((item) => ({ appId: item.appId, endpoint: item.endpoint })),
    );
  }
  private now(): string {
    return (this.values.clock ?? { now: () => new Date() }).now().toISOString();
  }
}

export interface GatewayAuthProvider {
  readonly id: string;
  authenticate(token: string): Promise<Principal | null>;
}
export interface ApiKeyRecord {
  readonly id: string;
  readonly hash: string;
  readonly principal: Principal;
  readonly expiresAt?: string;
  readonly revoked?: boolean;
}
/** SHA-256 is a lookup hash only; production stores should use a slow KDF before constructing records. */
export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}
export function apiKeyProvider(
  records: readonly ApiKeyRecord[],
  clock: Clock = { now: () => new Date() },
): GatewayAuthProvider {
  return {
    id: "api-key",
    authenticate(token) {
      const hash = hashApiKey(token);
      const record = records.find((item) => safeEqual(item.hash, hash));
      return Promise.resolve(
        !record ||
          record.revoked ||
          (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= clock.now().getTime())
          ? null
          : record.principal,
      );
    },
  };
}
export interface OidcProviderOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly jwksUrl?: string;
  readonly algorithms?: readonly string[];
  readonly mapClaims?: (claims: JWTPayload) => Principal | null;
}
export function oidcProvider(options: OidcProviderOptions): GatewayAuthProvider {
  const keys = createRemoteJWKSet(
    new URL(options.jwksUrl ?? `${options.issuer.replace(/\/$/, "")}/.well-known/jwks.json`),
  );
  return {
    id: "oidc",
    async authenticate(token) {
      try {
        const { payload } = await jwtVerify(token, keys, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: options.algorithms ? [...options.algorithms] : ["RS256", "ES256"],
        });
        return options.mapClaims?.(payload) ?? principalClaims(payload);
      } catch {
        return null;
      }
    },
  };
}
function principalClaims(claims: JWTPayload): Principal | null {
  const { orgId, actorId, actorType, roles, scopes } = claims;
  // Default OIDC mapping does not accept caller-supplied delegation. A trusted custom mapper
  // must explicitly authorize any upstream delegation contract.
  if (claims["delegation"] !== undefined) return null;
  // `azp` (OIDC) or `client_id` (OAuth token exchange/introspection style) identify the client app.
  const client = typeof claims["azp"] === "string" ? claims["azp"] : claims["client_id"];
  return typeof orgId === "string" &&
    orgId.length > 0 &&
    typeof actorId === "string" &&
    actorId.length > 0 &&
    (actorType === "agent" || actorType === "human" || actorType === "system") &&
    Array.isArray(roles) &&
    roles.every((x) => typeof x === "string") &&
    Array.isArray(scopes) &&
    scopes.every((x) => typeof x === "string")
    ? {
        orgId,
        actorId,
        actorType,
        roles,
        scopes,
        ...(typeof client === "string" && client.length > 0 && client.length <= 200
          ? { metadata: { client } }
          : {}),
      }
    : null;
}

/** How MCP calls are attributed. See ADR 0006, decision 7. */
export type McpActorMode = "agent-on-behalf" | "token";

/**
 * MCP calls are chosen by a model, so a human or system credential used over MCP becomes an agent
 * acting on that subject's behalf. Agent credentials are returned unchanged. The client label comes
 * only from verified credential data (`principal.metadata.client`), never from the MCP client.
 */
export function delegatedAgentPrincipal(principal: Principal): Principal {
  if (principal.actorType === "agent") return principal;
  const raw = principal.metadata?.["client"];
  const client =
    typeof raw === "string" && raw.length > 0 && raw.length <= 200 && !/[\s:]/.test(raw)
      ? raw
      : undefined;
  const actorId = `${client ?? "mcp"}:${principal.actorId}`.slice(0, 500);
  return {
    ...principal,
    actorType: "agent",
    actorId,
    delegation: {
      subjectId: principal.actorId.slice(0, 200),
      subjectType: principal.actorType,
      ...(client === undefined ? {} : { client }),
    },
  };
}
export class AuthChain {
  public constructor(private readonly providers: readonly GatewayAuthProvider[]) {}
  public async authenticate(token: string): Promise<Principal> {
    for (const provider of this.providers) {
      const principal = await provider.authenticate(token);
      if (principal) return principal;
    }
    throw new UnauthenticatedError();
  }
}
export function scopeAllows(principal: Principal, app: string, target: string): boolean {
  const required = `${app}:${target}`;
  return principal.scopes.some(
    (scope) =>
      scope === "*" ||
      scope === `${app}:*` ||
      scope === required ||
      (scope.endsWith("*") && required.startsWith(scope.slice(0, -1))),
  );
}
export interface GatewayTokenOptions {
  readonly ttlSeconds?: number;
  readonly issuer: string;
  readonly key: Uint8Array | CryptoKey;
  /** ES256 is mandatory for the hosted profile; HS256 remains reference-only. */
  readonly algorithm?: "HS256" | "ES256";
  readonly kid?: string;
  readonly publicJwks?: { keys: readonly JWK[] };
  readonly clock?: Clock;
}
export async function issueGatewayToken(
  principal: Principal,
  app: string,
  requestId: string,
  options: GatewayTokenOptions,
): Promise<string> {
  if (
    options.algorithm === "ES256" &&
    (options.key instanceof Uint8Array || options.key.type !== "private" || !options.kid)
  )
    throw new TypeError("ES256 requires a private signing key and kid");
  const ttl = options.ttlSeconds ?? 300;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 300)
    throw new Error("Gateway token lifetime is invalid");
  const now = Math.floor((options.clock ?? { now: () => new Date() }).now().getTime() / 1000);
  return new SignJWT({ ...principal, requestId })
    .setProtectedHeader({
      alg: options.algorithm ?? "HS256",
      ...(options.kid ? { kid: options.kid } : {}),
    })
    .setIssuer(options.issuer)
    .setAudience(app)
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(options.key);
}
export class FixedWindowRateLimiter {
  private readonly entries = new Map<string, { count: number; reset: number }>();
  public constructor(
    private readonly limit = 60,
    private readonly windowMs = 60_000,
    private readonly clock: Clock = { now: () => new Date() },
  ) {}
  public check(key: string): number | undefined {
    const now = this.clock.now().getTime();
    const entry = this.entries.get(key);
    if (!entry || entry.reset <= now) {
      this.entries.set(key, { count: 1, reset: now + this.windowMs });
      return undefined;
    }
    if (++entry.count > this.limit) return Math.ceil((entry.reset - now) / 1000);
    return undefined;
  }
}

export interface GatewayOptions {
  readonly registry: Pick<GatewayRegistry, "snapshot" | "get" | "register" | "heartbeat">;
  readonly routePrefix?: string;
  readonly registrationRoutes?: boolean;
  readonly catalogMaxAgeSeconds?: 0 | 30;
  readonly discoverUnavailable?: boolean;
  readonly sessionIdentity?: (principal: Principal) => string;
  /** Bounded static-resource fetch deadline; default 10 seconds, maximum 30 seconds. */
  readonly resourceTimeoutMs?: number;
  readonly auth: AuthChain;
  readonly token: GatewayTokenOptions;
  readonly fetch?: typeof fetch;
  readonly admission?: DispatchAdmission;
  readonly actionTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly auditCompletionTimeoutMs?: number;
  /** Trusted platform invocation identity. Never derived from caller credentials. */
  readonly invocationToken?: (origin: string) => Promise<string>;
  /** Defaults to an in-memory log; use `jsonLineAuditSink()` or a durable sink in production. */
  readonly audit?: AuditSink;
  /**
   * Structured request, error and audit lines (Cloud Logging shape, `structuredLogger` from
   * `@embody/host`), labelled with the request ID, workspace and app. Absent: none.
   */
  readonly log?: StructuredLogger;
  readonly limiter?: FixedWindowRateLimiter;
  readonly environment?: "development" | "production";
  readonly mcp?: {
    /**
     * `agent-on-behalf` (default) treats human/system credentials used over MCP as an agent acting
     * for that subject, so agent guardrails apply. `token` keeps the credential's actor type and
     * is deprecated; it will be removed in a future release.
     */
    readonly actor?: McpActorMode;
    /**
     * `stateless` (default) serves every MCP request on a fresh server with no replica-local
     * session, as the hosted profile requires (scale to zero, no sticky sessions). It advertises
     * tools only. `stateful` keeps SDK sessions so a client's MCP Apps capability, negotiated at
     * `initialize`, applies to later calls; it enables GenUI views and resources and needs
     * session affinity behind more than one replica.
     */
    readonly sessionMode?: "stateless" | "stateful";
  };
}
function bearer(value: string | undefined): string {
  const match = /^Bearer\s+(.+)$/i.exec(value ?? "");
  if (!match?.[1]) throw new UnauthenticatedError();
  return match[1];
}
async function boundedResourceText(response: Response, signal: AbortSignal): Promise<string> {
  const maximum = 8 * 1024 * 1024;
  if (!response.body) throw new UnavailableError();
  if (Number(response.headers.get("content-length")) > maximum) {
    await response.body.cancel();
    throw new UnavailableError();
  }
  const reader = response.body.getReader();
  // A fetch implementation may resolve headers before a stalled body. Keep the deadline
  // and client cancellation active for the entire read, not only the initial fetch.
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      const chunk: unknown = part.value;
      if (!(chunk instanceof Uint8Array)) throw new UnavailableError();
      bytes += chunk.byteLength;
      if (bytes > maximum) throw new UnavailableError();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
/** Fastify gateway control-plane server. */
export function createGateway(options: GatewayOptions): FastifyInstance {
  if (
    options.actionTimeoutMs !== undefined &&
    (!Number.isInteger(options.actionTimeoutMs) ||
      options.actionTimeoutMs < 1 ||
      options.actionTimeoutMs > 30_000)
  )
    throw new TypeError("Action deadline must be between 1 and 30000 milliseconds");
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 60_000)
    throw new TypeError("Whole request deadline must be between 1 and 60000 milliseconds");
  const auditCompletionTimeoutMs = options.auditCompletionTimeoutMs ?? 5_000;
  if (
    !Number.isInteger(auditCompletionTimeoutMs) ||
    auditCompletionTimeoutMs < 1 ||
    auditCompletionTimeoutMs > 5_000
  )
    throw new TypeError("Audit completion deadline must be between 1 and 5000 milliseconds");
  const resourceTimeoutMs = options.resourceTimeoutMs ?? 10_000;
  if (!Number.isInteger(resourceTimeoutMs) || resourceTimeoutMs < 1 || resourceTimeoutMs > 30_000)
    throw new Error("Gateway resource timeout is invalid");
  const mcpSessionMode = options.mcp?.sessionMode ?? "stateless";
  const app = Fastify({
    bodyLimit: 1_048_576,
    requestTimeout: requestTimeoutMs,
    connectionTimeout: requestTimeoutMs,
    // Stateful MCP sessions hold SSE streams that no request controller owns, so shutdown must
    // force-close them. Stateless mode keeps the default so in-flight dispatches can drain.
    ...(mcpSessionMode === "stateful" ? { forceCloseConnections: true } : {}),
  });
  const log = options.log;
  const baseAudit = options.audit ?? new MemoryAuditLog();
  // Every dispatch audit record is also a log line, so one request ID finds who called what.
  const audit: AuditSink = log
    ? {
        append(record) {
          baseAudit.append(record);
          log.write(
            record.outcome === "success"
              ? "INFO"
              : record.outcome === "unknown"
                ? "ERROR"
                : "WARNING",
            {
              event: "audit",
              requestId: record.requestId,
              ...(record.orgId ? { workspaceId: record.orgId } : {}),
              ...(record.appId ? { appId: record.appId } : {}),
              ...(record.target ? { target: record.target } : {}),
              outcome: record.outcome,
              ...(record.errorCode ? { errorCode: record.errorCode } : {}),
              durationMs: record.durationMs,
              ...(record.actorId ? { actorId: record.actorId } : {}),
              ...(record.subjectId ? { subjectId: record.subjectId } : {}),
              ...(record.client ? { client: record.client } : {}),
              ...(record.surface ? { surface: record.surface } : {}),
            },
          );
        },
      }
    : baseAudit;
  const failures = new WeakMap<FastifyRequest, unknown>();
  const started = new WeakMap<FastifyRequest, number>();
  if (log)
    app.addHook("onResponse", async (request, reply) => {
      const route = request.routeOptions.url;
      if (!route || route === "/health" || route.endsWith("/.well-known/jwks.json")) return;
      const params = request.params as Record<string, unknown>;
      const word = (value: unknown) => (typeof value === "string" ? value : undefined);
      const workspaceId = word(params["workspace"]);
      const appId = word(params["app"]) ?? word(params["appId"]);
      const target = word(params["target"]);
      const error = failures.get(request);
      const code =
        error === undefined ? undefined : toErrorEnvelope(error, "-", "production").body.error.code;
      log.write(severityFor(reply.statusCode), {
        event: "http.request",
        requestId: String(reply.getHeader("x-request-id") ?? ""),
        ...(workspaceId ? { workspaceId } : {}),
        ...(appId ? { appId } : {}),
        ...(target ? { target } : {}),
        method: request.method,
        route,
        status: reply.statusCode,
        durationMs: Date.now() - (started.get(request) ?? Date.now()),
        ...(code ? { errorCode: code } : {}),
        // Server faults only, and never for errors the platform raised on purpose.
        ...(reply.statusCode >= 500 && code === "INTERNAL_ERROR" ? errorDetail(error) : {}),
      });
    });
  const fetcher = boundedFetch(options.fetch ?? fetch, options.actionTimeoutMs);
  const inFlight = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const controllers = new Set<AbortController>();
  const requestSignals = new WeakMap<FastifyRequest, AbortSignal>();
  app.setErrorHandler((error, request, reply) => {
    const requestId = String(reply.getHeader("x-request-id") ?? request.id);
    failures.set(request, error);
    const result = toErrorEnvelope(error, requestId, options.environment ?? "production");
    if (error instanceof DispatchRateLimitedError)
      reply.header("retry-after", String(error.retryAfterSeconds));
    void reply.status(result.status).send(result.body);
  });
  app.addHook("onRequest", async (request, reply) => {
    started.set(request, Date.now());
    const requestId = randomUUID();
    reply.header("x-request-id", requestId);
    const controller = new AbortController();
    controllers.add(controller);
    requestSignals.set(request, controller.signal);
    const timer = setTimeout(() => {
      controller.abort();
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        if (!reply.raw.headersSent) {
          reply.header("connection", "close");
          reply.raw.once("finish", () => request.raw.destroy());
          void reply.status(503).send({
            error: {
              code: "UNAVAILABLE",
              message: "Request deadline exceeded; outcome unknown; do not replay",
              requestId,
            },
          });
        } else reply.raw.destroy();
      }
    }, requestTimeoutMs);
    timer.unref();
    const aborted = () => controller.abort();
    const closed = () => {
      if (!reply.raw.writableEnded) controller.abort();
      clearTimeout(timer);
      controllers.delete(controller);
      request.raw.off("aborted", aborted);
      reply.raw.off("finish", closed);
      reply.raw.off("close", closed);
    };
    request.raw.once("aborted", aborted);
    reply.raw.once("finish", closed);
    reply.raw.once("close", closed);
    if (request.raw.aborted || reply.raw.destroyed) controller.abort();
  });
  const registration = (request: { headers: Record<string, string | string[] | undefined> }) =>
    bearer(
      typeof request.headers["authorization"] === "string"
        ? request.headers["authorization"]
        : undefined,
    );
  const register = (request: {
    body: unknown;
    headers: Record<string, string | string[] | undefined>;
  }) => options.registry.register(request.body as Registration, registration(request));
  const heartbeat = (request: {
    body: unknown;
    headers: Record<string, string | string[] | undefined>;
  }) => {
    const body = request.body as { appId: string; generation: string };
    return options.registry.heartbeat(body.appId, body.generation, registration(request));
  };
  const route = (path: string) => `${options.routePrefix ?? ""}${path}`;
  for (const prefix of options.registrationRoutes === false ? [] : ["", "/api/registry"]) {
    app.post(route(`${prefix}/register`), register);
    app.post(route(`${prefix}/heartbeat`), heartbeat);
  }
  app.get(route("/api/catalog"), async (request, reply) => {
    const principal = await options.auth.authenticate(
      bearer(
        typeof request.headers["authorization"] === "string"
          ? request.headers["authorization"]
          : undefined,
      ),
    );
    const catalog = options.registry
      .snapshot()
      .filter((entry) => options.discoverUnavailable === true || entry.status === "healthy")
      .map((entry) => {
        const actions = Object.fromEntries(
          Object.entries(entry.manifest.actions).filter(([target]) =>
            scopeAllows(principal, entry.appId, target),
          ),
        );
        const visibleViews = new Set(
          Object.values(actions).flatMap((action) =>
            action.presentation ? [action.presentation.view] : [],
          ),
        );
        const views =
          entry.manifest.views === undefined
            ? undefined
            : Object.fromEntries(
                Object.entries(entry.manifest.views)
                  .filter(([id]) => visibleViews.has(id))
                  .map(([id, view]) => [
                    id,
                    {
                      ...view,
                      callableTargets: view.callableTargets.filter((target) => target in actions),
                    },
                  ]),
              );
        return {
          ...entry,
          manifest: { ...entry.manifest, actions, ...(views === undefined ? {} : { views }) },
        };
      })
      .filter((entry) => Object.keys(entry.manifest.actions).length > 0);
    const etag = `"${createHash("sha256").update(stableStringify(catalog)).digest("hex")}"`;
    reply
      .header("etag", etag)
      .header("vary", "authorization")
      .header(
        "cache-control",
        `private, max-age=${options.catalogMaxAgeSeconds ?? 30}, must-revalidate`,
      );
    if (request.headers["if-none-match"] === etag) return reply.status(304).send();
    return catalog;
  });
  const catalogFor = (principal: Principal, scoped?: string): readonly McpCatalogEntry[] =>
    createMcpCatalog(
      options.registry
        .snapshot()
        .filter((entry) => options.discoverUnavailable === true || entry.status === "healthy")
        .filter((entry) => scoped === undefined || entry.appId === scoped)
        .map((entry) => ({
          appId: entry.appId,
          manifest: entry.manifest,
          generation: entry.generation,
        })),
      scoped,
    ).filter((entry) => scopeAllows(principal, entry.appId, entry.target));
  const dispatchDeps: DispatchDeps = {
    timeoutMs: options.actionTimeoutMs ?? 30_000,
    completionTimeoutMs: auditCompletionTimeoutMs,
    ...(options.admission
      ? {
          admission: {
            async admit(record) {
              let resolve!: () => void;
              const promise = new Promise<void>((done) => {
                resolve = done;
              });
              inFlight.set(record.requestId, { promise, resolve });
              try {
                await options.admission!.admit(record);
              } catch (error) {
                resolve();
                inFlight.delete(record.requestId);
                throw error;
              }
            },
            async complete(record) {
              try {
                await options.admission!.complete(record);
              } finally {
                inFlight.get(record.requestId)?.resolve();
                inFlight.delete(record.requestId);
              }
            },
          },
        }
      : {}),
    ...(options.invocationToken ? { invocationToken: options.invocationToken } : {}),
    lookup: (appId) => {
      const registered = options.registry.get(appId);
      return registered
        ? {
            endpoint: registered.endpoint,
            status: registered.status,
            actions: registered.manifest.actions,
            generation: registered.generation,
            ...(registered.manifest.views === undefined
              ? {}
              : { views: registered.manifest.views }),
          }
        : undefined;
    },
    scopeAllows,
    ...(options.limiter ? { limit: (key: string) => options.limiter!.check(key) } : {}),
    issueToken: (principal, appId, requestId) =>
      issueGatewayToken(principal, appId, requestId, options.token),
    audit,
  };
  const hostError = (body: unknown, requestId: string): PublicError => {
    const error = parseErrorEnvelope(body, requestId);
    return options.admission && (error.code === "INTERNAL_ERROR" || error.code === "UNAVAILABLE")
      ? { ...error, message: "Action outcome unknown; do not replay; inspect using request ID" }
      : error;
  };
  const mcpError = (error: PublicError): McpExecutionEvent => ({
    type: "error",
    message:
      options.admission && (error.code === "INTERNAL_ERROR" || error.code === "UNAVAILABLE")
        ? "Action outcome unknown; do not replay; inspect using request ID"
        : error.message,
    code: error.code,
    requestId: error.requestId,
    ...(error.details === undefined ? {} : { details: error.details }),
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.retryAfterSeconds }),
  });
  const remoteEvents = async function* (
    principal: Principal,
    entry: McpCatalogEntry,
    input: unknown,
    signal: AbortSignal,
  ): AsyncGenerator<McpExecutionEvent> {
    const requestId = randomUUID();
    let prepared;
    try {
      prepared = await prepareDispatch(
        { principal, appId: entry.appId, target: entry.target, requestId, surface: "mcp", signal },
        dispatchDeps,
      );
    } catch (error) {
      yield mcpError(publicErrorFrom(error, requestId));
      return;
    }
    let outcome: AuditOutcome = "failure";
    let errorCode: PublicError["code"] | undefined = "INTERNAL_ERROR";
    try {
      const response = await fetcher(new URL("/execute/stream", prepared.endpoint), {
        method: "POST",
        signal: AbortSignal.any([signal, prepared.signal]),
        redirect: "error",
        headers: prepared.headers,
        body: JSON.stringify({ protocolVersion: 1, target: entry.target, input }),
      });
      if (!response.ok || !response.body) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          body = undefined;
        }
        const error = hostError(body, requestId);
        errorCode = error.code;
        yield mcpError(error);
        return;
      }
      for await (const event of parseExecutionStream(response.body, requestId)) {
        if (prepared.signal.aborted || signal.aborted)
          throw new UnavailableError("Action deadline exceeded; outcome unknown; do not replay");
        if (event.type === "progress") yield event;
        else if (event.type === "result") {
          outcome = "success";
          errorCode = undefined;
          yield { ...event, requestId };
        } else {
          errorCode = event.error.code;
          yield mcpError(event.error);
        }
      }
    } catch (error) {
      if (signal.aborted) {
        outcome = "cancelled";
        errorCode = undefined;
        throw error;
      }
      if (options.admission) outcome = "unknown";
      const publicError = publicErrorFrom(
        options.admission
          ? new UnavailableError("Action outcome unknown; do not replay; inspect using request ID")
          : error,
        requestId,
      );
      errorCode = publicError.code;
      yield mcpError(publicError);
    } finally {
      if (signal.aborted && outcome !== "success") {
        outcome = "cancelled";
        errorCode = undefined;
      }
      await prepared.finish({ outcome, ...(errorCode === undefined ? {} : { errorCode }) });
    }
  };
  const mcpActor = options.mcp?.actor ?? "agent-on-behalf";
  if (mcpActor === "token")
    app.log.warn(
      "mcp.actor 'token' is deprecated: MCP calls keep the credential's actor type, so agent-only guardrails do not apply to human credentials",
    );
  const readResource: McpHttpOptions<Principal>["readResource"] = async (
    principal,
    entry,
    signal,
  ) => {
    const view = entry.view;
    if (!view || !entry.generation) throw new NotFoundError();
    const authorize = () => {
      const registered = options.registry.get(entry.appId);
      const current = catalogFor(principal, entry.appId).find(
        (candidate) =>
          candidate.target === entry.target &&
          candidate.generation === entry.generation &&
          candidate.view?.resourceUri === view.resourceUri &&
          candidate.view.integrity === view.integrity,
      );
      if (
        !registered ||
        registered.status !== "healthy" ||
        registered.generation !== entry.generation ||
        !current
      )
        throw new NotFoundError();
      return registered;
    };
    const registered = authorize();
    // Hosted promotion generations are counters; the app pins resources to its manifest hash.
    const resourceGeneration = createHash("sha256")
      .update(stableStringify(registered.manifest))
      .digest("hex");
    const token = await issueGatewayToken(
      {
        ...principal,
        roles: [],
        scopes: [GENUI_RESOURCE_READ_SCOPE],
        metadata: { genuiResource: { uri: view.resourceUri, generation: resourceGeneration } },
      },
      entry.appId,
      randomUUID(),
      { ...options.token, ttlSeconds: Math.min(options.token.ttlSeconds ?? 60, 60) },
    );
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(resourceTimeoutMs)]);
    const response = await fetcher(new URL("/genui/resources/read", registered.endpoint), {
      method: "POST",
      redirect: "error",
      signal: readSignal,
      headers: {
        "x-gateway-auth": `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        protocolVersion: 1,
        uri: view.resourceUri,
        generation: resourceGeneration,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new UnavailableError();
    }
    const value: unknown = JSON.parse(await boundedResourceText(response, readSignal));
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !("uri" in value) ||
      !("mimeType" in value) ||
      value.mimeType !== GENUI_MIME_TYPE
    )
      throw new UnavailableError();
    const { uri, ...artifact } = value;
    if (uri !== view.resourceUri) throw new UnavailableError();
    const resource = parseGenUiResourceJson(JSON.stringify(artifact));
    if (readSignal.aborted || genUiResourceIntegrity(resource) !== view.integrity)
      throw new UnavailableError();
    authorize();
    return resource;
  };
  const mcp = new McpHttpHandler<Principal>({
    sessionMode: mcpSessionMode,
    catalog: catalogFor,
    execute: remoteEvents,
    // Apps capability is negotiated per session, so GenUI resources need stateful MCP.
    ...(mcpSessionMode === "stateful" ? { readResource } : {}),
    rejectTool: (principal, name, scopedAppId) => {
      const requestId = randomUUID();
      const entry = createMcpCatalog(
        options.registry.snapshot().map((app) => ({ appId: app.appId, manifest: app.manifest })),
        scopedAppId,
      ).find((candidate) => candidate.tool.name === name);
      audit.append({
        requestId,
        orgId: principal.orgId,
        actorId: principal.actorId,
        ...(entry ? { appId: entry.appId, target: entry.target } : {}),
        ...(principal.delegation
          ? {
              subjectId: principal.delegation.subjectId,
              ...(principal.delegation.client ? { client: principal.delegation.client } : {}),
            }
          : {}),
        surface: "mcp",
        outcome: "failure",
        errorCode: "FORBIDDEN",
        durationMs: 0,
      });
      // Identical public response for nonexistent and unauthorized tools: no catalog oracle.
      return { code: "FORBIDDEN", message: "Tool not found or no longer authorized", requestId };
    },
  });
  const authenticateSurface = async (
    request: FastifyRequest,
    reply: FastifyReply,
    surface: DispatchSurface,
  ): Promise<Principal> => {
    const started = Date.now();
    try {
      return await options.auth.authenticate(bearer(request.headers.authorization));
    } catch (error) {
      const params = request.params as { appId?: string; target?: string };
      audit.append({
        requestId: String(reply.getHeader("x-request-id")),
        ...(params.appId === undefined ? {} : { appId: params.appId }),
        ...(params.target === undefined ? {} : { target: params.target }),
        surface,
        outcome: "failure",
        errorCode: publicErrorFrom(error, request.id).code,
        durationMs: Date.now() - started,
      });
      throw error;
    }
  };
  const mcpRoute = async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = await authenticateSurface(request, reply, "mcp");
    const scoped = (request.params as { appId?: string }).appId;
    if (requestSignals.get(request)?.aborted) throw new UnavailableError("Request cancelled");
    reply.hijack();
    await mcp.handle({
      request: request.raw,
      response: reply.raw,
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(scoped === undefined ? {} : { scopedAppId: scoped }),
      // Sessions stay pinned to the authenticated credential, not the derived agent identity.
      identity:
        options.sessionIdentity?.(principal) ??
        stableStringify({
          orgId: principal.orgId,
          actorId: principal.actorId,
          actorType: principal.actorType,
        }),
      context: mcpActor === "token" ? principal : delegatedAgentPrincipal(principal),
    });
  };
  for (const url of ["/mcp", "/mcp/:appId"])
    app.route({ method: ["GET", "POST", "DELETE"], url: route(url), handler: mcpRoute });
  // Fastify onClose runs after outstanding connections drain. Request-owned MCP
  // streams must close before that drain, otherwise shutdown can wait indefinitely.
  app.addHook("preClose", async () => {
    for (const controller of controllers) controller.abort();
    await mcp.close();
  });
  app.addHook("onClose", async () => {
    await mcp.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...inFlight.values()].map((entry) => entry.promise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 35_000);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
  function presentationContext(request: FastifyRequest) {
    const generation = request.headers["x-embody-genui-generation"];
    const viewId = request.headers["x-embody-genui-view"];
    return generation === undefined && viewId === undefined
      ? {}
      : { presentation: { generation, viewId } };
  }

  app.post(route("/api/execute/stream/:appId/:target"), async (request, reply) => {
    const principal = await authenticateSurface(request, reply, "stream");
    const { appId, target } = request.params as { appId: string; target: string };
    const requestId = String(reply.getHeader("x-request-id"));
    const prepared = await prepareDispatch(
      {
        principal,
        appId,
        target,
        requestId,
        surface: "stream",
        signal: requestSignals.get(request)!,
        ...presentationContext(request),
      },
      dispatchDeps,
    );
    const controller = new AbortController();
    controllers.add(controller);
    const clientClosed = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once("close", clientClosed);
    request.raw.once("aborted", () => controller.abort());
    let outcome: AuditOutcome = "failure";
    let errorCode: PublicError["code"] | undefined = "INTERNAL_ERROR";
    let hijacked = false;
    try {
      const response = await fetcher(new URL("/execute/stream", prepared.endpoint), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([controller.signal, prepared.signal]),
        headers: prepared.headers,
        body: JSON.stringify({ protocolVersion: 1, target, input: request.body }),
      });
      if (!response.ok || !response.body) {
        const body: unknown = await response.json().catch(() => undefined);
        const error = hostError(body, requestId);
        errorCode = error.code;
        reply.status(response.ok ? 502 : response.status);
        return { error };
      }
      reply.hijack();
      hijacked = true;
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-request-id": requestId,
      });
      // Use the same bounded parser and public errors as MCP; never relay raw host errors.
      for await (const remoteEvent of parseExecutionStream(response.body, requestId)) {
        const event =
          remoteEvent.type === "error" &&
          options.admission &&
          (remoteEvent.error.code === "INTERNAL_ERROR" || remoteEvent.error.code === "UNAVAILABLE")
            ? {
                ...remoteEvent,
                error: {
                  ...remoteEvent.error,
                  message: "Action outcome unknown; do not replay; inspect using request ID",
                },
              }
            : remoteEvent;
        if (event.type === "result") {
          outcome = "success";
          errorCode = undefined;
        } else if (event.type === "error") errorCode = event.error.code;
        const data =
          event.type === "progress"
            ? event.update
            : event.type === "result"
              ? event.value
              : { error: event.error };
        if (!reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`))
          await new Promise<void>((resolve) => {
            const done = () => {
              reply.raw.off("drain", done);
              reply.raw.off("close", done);
              prepared.signal.removeEventListener("abort", timedOut);
              controller.signal.removeEventListener("abort", timedOut);
              resolve();
            };
            const timedOut = () => {
              reply.raw.destroy();
              done();
            };
            reply.raw.once("drain", done);
            reply.raw.once("close", done);
            prepared.signal.addEventListener("abort", timedOut, { once: true });
            controller.signal.addEventListener("abort", timedOut, { once: true });
            if (prepared.signal.aborted || controller.signal.aborted) timedOut();
          });
        if (controller.signal.aborted || prepared.signal.aborted) break;
      }
      return undefined;
    } catch (error) {
      if (controller.signal.aborted && outcome !== "success") {
        outcome = "cancelled";
        errorCode = undefined;
      } else errorCode = publicErrorFrom(error, requestId).code;
      if (options.admission && !controller.signal.aborted) outcome = "unknown";
      const transportError = options.admission
        ? new UnavailableError("Action outcome unknown; do not replay; inspect using request ID")
        : error;
      if (hijacked) {
        if (!controller.signal.aborted && !reply.raw.destroyed)
          reply.raw.write(
            `event: error\ndata: ${JSON.stringify({ error: publicErrorFrom(transportError, requestId) })}\n\n`,
          );
        return undefined;
      }
      throw transportError;
    } finally {
      if (controller.signal.aborted && outcome !== "success") {
        outcome = "cancelled";
        errorCode = undefined;
      }
      reply.raw.off("close", clientClosed);
      controllers.delete(controller);
      if (hijacked) reply.raw.end();
      // Cleanup abort must not change failure into a client cancellation.
      controller.abort();
      await prepared.finish({ outcome, ...(errorCode === undefined ? {} : { errorCode }) });
    }
  });
  app.post(route("/api/execute/:appId/:target"), async (request, reply) => {
    const requestId = String(reply.getHeader("x-request-id"));
    const { appId, target } = request.params as { appId: string; target: string };
    const principal = await authenticateSurface(request, reply, "http");
    const prepared = await prepareDispatch(
      {
        principal,
        appId,
        target,
        requestId,
        surface: "http",
        signal: requestSignals.get(request)!,
        ...presentationContext(request),
      },
      dispatchDeps,
    );
    let outcome: AuditOutcome = "failure";
    let errorCode: PublicError["code"] | undefined = "INTERNAL_ERROR";
    const controller = new AbortController();
    controllers.add(controller);
    const clientClosed = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once("close", clientClosed);
    request.raw.once("aborted", () => controller.abort());
    try {
      const response = await fetcher(new URL("/execute", prepared.endpoint), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([controller.signal, prepared.signal]),
        headers: prepared.headers,
        body: JSON.stringify({ protocolVersion: 1, target, input: request.body }),
      });
      // Malformed successful JSON is a transport failure, never an audited success.
      const body: unknown = response.ok
        ? await response.json()
        : await response.json().catch(() => undefined);
      reply.status(response.status);
      if (response.ok) {
        outcome = "success";
        errorCode = undefined;
      } else {
        const error = hostError(body, requestId);
        errorCode = error.code;
        return { error };
      }
      return body;
    } catch (error) {
      if (controller.signal.aborted) {
        outcome = "cancelled";
        errorCode = undefined;
      } else errorCode = internalError(requestId).code;
      if (options.admission)
        throw new UnavailableError(
          "Action outcome unknown; do not replay; inspect using request ID",
        );
      throw error;
    } finally {
      controllers.delete(controller);
      reply.raw.off("close", clientClosed);
      controller.abort();
      await prepared.finish({ outcome, ...(errorCode === undefined ? {} : { errorCode }) });
    }
  });
  return app;
}
/** Gateway directory can be injected into DirectEventTransport without domain-plugin changes. */
export function gatewayEventTransport(
  registry: GatewayRegistry,
  secret: string,
): DirectEventTransport {
  return new DirectEventTransport({ directory: registry, secret });
}
function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** Deployment helper for DNS-rebinding-aware dispatch policies. */
export async function assertPublicDns(url: URL): Promise<void> {
  for (const row of await lookup(url.hostname, { all: true }))
    if (blockedHost(row.address))
      throw new ForbiddenError("Resolved endpoint address is not allowed");
}
export { SNAPSHOT_RETENTION_DAYS, snapshotIdFor } from "./release-stages.js";
export { MAX_PAGE, decodeCursor, encodeCursor, pageLimit, pageOf, type Page } from "./paging.js";
export { fileContentStore, sha256Digest, treeDigest, type ContentStore } from "./content-store.js";
export {
  MemoryReleaseStore,
  PIPELINE_RUNNER,
  PostgresReleaseStore,
  RELEASES_MIGRATION,
  RELEASES_TABLE,
  RELEASE_SOURCES,
  RELEASE_STATES,
  activateRelease,
  addRevision,
  appendRelease,
  markLive,
  mirrorReleases,
  newReleaseId,
  retireAll,
  rollbackBlocked,
  updateRelease,
  type MirroredRelease,
  type NewRelease,
  type Release,
  type ReleaseArtifact,
  type ReleaseLogReader,
  type ReleaseLogStores,
  type ReleaseMigrations,
  type ReleasePatch,
  type ReleaseRunner,
  type ReleaseSource,
  type ReleaseState,
  type ReleaseStore,
  type ReleaseWrite,
} from "./release-log.js";
export { pipelineRelease, pipelineReleaseLog } from "./pipeline-release-log.js";
export {
  APP_KEY_VERSION,
  appKey,
  appKeyBytes,
  gatewayTokenOrg,
  resignHeaders,
  resignToken,
  signAppToken,
  type HeaderInit,
  type ResignOptions,
} from "./app-keys.js";
export {
  catalogPage,
  credentialCan,
  grantIndex,
  isRegistered,
  releasePage,
  type CatalogEntry,
  type RegisteredCatalogApp,
  type ReleaseView,
} from "./catalog-view.js";
export {
  Breakers,
  CachedGatewayStore,
  McpDirectoryStore,
  WORKSPACE_MCP,
  postgresCatalogSource,
  requestScope,
  type CacheStats,
  type CatalogSource,
} from "./catalog-cache.js";
export { registerCatalogRoutes } from "./catalog-routes.js";
export {
  PLATFORM_SCHEMA,
  PLATFORM_TABLES,
  missingPlatformTables,
  openPlatformExtras,
  openPlatformStore,
  platformConfig,
  syncCatalog,
  type BundledApp,
  type BundledRegistration,
} from "./platform-store.js";
export {
  callerCredential,
  controlPlaneNow,
  findCatalogApp,
  requireHuman,
  requireRegistered,
  visibleCatalogApps,
  type ControlPlane,
} from "./control-plane.js";
