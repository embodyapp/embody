import { randomBytes, createHash } from "node:crypto";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  principalSchema,
  type Principal,
} from "@embody/core";
import {
  ScopedGrantSchema,
  SecretReferenceSchema,
  WorkspaceIdSchema,
  AppIdSchema,
  ReleaseIdSchema,
  DeploymentSubmissionSchema,
  HOSTED_PROFILE,
  type ScopedGrant,
} from "@embody/cloud-contracts";
import {
  resolveCallsPerMinute,
  validateRegistration,
  type Registration,
  type GatewayRegistryOptions,
} from "./index.js";
import { DispatchRateLimitedError, type AuditRecord, type DispatchAdmission } from "./dispatch.js";
import {
  decideSourceAdmission,
  type SourceAdmitInput,
  type SourceRecord,
  type SourceStore,
  type SourceUsage,
} from "./source-admission.js";
import {
  artifactTransitionAllowed,
  type ArtifactCursor,
  type ArtifactRecord,
  type ArtifactStore,
  type ArtifactWrite,
} from "./build-admission.js";
import {
  DEPLOYMENT_LIMITS,
  DeploymentError,
  StaleDeploymentError,
  TERMINAL,
  appControl,
  decideCancel,
  decideCleanup,
  decideClaim,
  decideComplete,
  decideRollback,
  decideSubmit,
  isOverdue,
  newDeploymentId,
  promotableArtifact,
  promotedCatalog,
  promotedRelease,
  recipeSchemaVersion,
  registrationRefusal,
  releasedPin,
  releaseSourceUsable,
  replacedRelease,
  redeployKey,
  wakeFor,
  type AppControl,
  type ClaimDecision,
  type CompletionFence,
  type DeploymentRecord,
  type DeploymentStore,
  type DeploymentWakeHook,
  type ReleaseRecord,
  type RollbackInput,
  type StageOutcome,
  type SubmitInput,
} from "./deployment.js";
import {
  MAX_APP_SERVICES,
  auditEntry,
  auditFilter,
  logFilter,
  decideLifecycle,
  decideRevoke,
  decideSecretWrite,
  deletedRelease,
  deletionCleanup,
  deletionReceipt,
  deploymentEntry,
  fencedDeployment,
  lifecycleCatalog,
  markDisabled,
  olderThan,
  newestFirst,
  referencedVersions,
  releasedForDeletion,
  requestEntry,
  revokedForDeletion,
  type AppService,
  type AuditQuery,
  type LifecycleInput,
  type LifecycleResult,
  type LogQuery,
  type ManagementStore,
  type SecretRecord,
  type StopScope,
} from "./management.js";
import type { AppDeletionReceipt, AuditEntry, LogEntry } from "@embody/cloud-contracts";

export interface Workspace {
  readonly id: string;
  readonly revision: number;
}
export interface CatalogApp {
  readonly workspaceId: string;
  readonly appId: string;
  /**
   * Route and manifest of the active release. Null for an app reserved before its first release
   * (M13): it is not discoverable or dispatchable, and the first promotion registers it.
   */
  readonly registration: Registration | null;
  /**
   * The app's command/MCP namespace. Required while `registration` is null; otherwise it equals
   * `registration.appId`. Promotions keep it: a build's own app name is a claim, not identity.
   */
  readonly name?: string;
  readonly activeRelease: string | null;
  readonly state: "idle" | "ready" | "unavailable" | "disabled" | "deleted";
  readonly revision: number;
  readonly generation: number;
  /**
   * Advanced when the app becomes disabled or deleted (M02 lifecycle fence). Deployments capture
   * it at submission and cannot advance or promote once it moves. Absent on records written
   * before M12, which reads that as 0.
   */
  readonly lifecycleFence?: number;
}
export type CatalogWrite = Omit<CatalogApp, "revision" | "generation" | "lifecycleFence">;
export interface WorkspaceCredential {
  readonly workspaceId: string;
  readonly id: string;
  readonly hash: string;
  readonly principal: Principal;
  readonly grants: readonly ScopedGrant[];
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly revision: number;
}
export type CredentialWrite = Omit<WorkspaceCredential, "revision">;
/**
 * P15-07: a person allowed to use a workspace through OAuth sign-in. Invited by email
 * (`subject: null`), linked to the issuer's stable subject on first sign-in with a verified
 * email. Read on every request; no positive cache.
 */
export interface WorkspaceMember {
  readonly workspaceId: string;
  /** `mem_[a-z0-9]{8,64}`. */
  readonly id: string;
  /** The OAuth issuer the member signs in with (the gateway's configured issuer). */
  readonly issuer: string;
  /** The issuer's `sub`; null until the first verified sign-in links it. Immutable once set. */
  readonly subject: string | null;
  /** Lowercased email the member was invited with. */
  readonly email: string;
  readonly grants: readonly ScopedGrant[];
  readonly revoked: boolean;
  readonly revision: number;
}
export type MemberWrite = Omit<WorkspaceMember, "revision">;
/**
 * Member records, kept apart from `GatewayStore` so store wrappers delegate only when they serve
 * OAuth. All writes are CAS (`null` = create only) and advance the workspace revision.
 */
export interface WorkspaceMemberStore {
  putMember(value: MemberWrite, expectedRevision: number | null): Promise<WorkspaceMember>;
  memberBySubject(
    workspaceId: string,
    issuer: string,
    subject: string,
  ): Promise<WorkspaceMember | null>;
  memberByEmail(
    workspaceId: string,
    issuer: string,
    email: string,
  ): Promise<WorkspaceMember | null>;
  listMembers(workspaceId: string): Promise<readonly WorkspaceMember[]>;
}
/** Builds an unlinked, unrevoked invite with a fresh id and a lowercased, trimmed email. */
export function newMember(input: {
  workspaceId: string;
  issuer: string;
  email: string;
  grants: readonly ScopedGrant[];
}): MemberWrite {
  return {
    workspaceId: input.workspaceId,
    id: `mem_${randomBytes(12).toString("hex")}`,
    issuer: input.issuer,
    subject: null,
    email: input.email.trim().toLowerCase(),
    grants: input.grants,
    revoked: false,
  };
}
export interface WorkspaceSnapshot {
  readonly workspace: Workspace;
  readonly apps: readonly CatalogApp[];
  /** M15: an operator emergency stop covers this workspace (global or its own). */
  readonly suspended?: boolean;
}
/** Trusted control-plane interface. All mutations are CAS; null means create only. */
export interface GatewayStore extends DispatchAdmission {
  createWorkspace(id: string): Promise<Workspace>;
  snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null>;
  putApp(value: CatalogWrite, expectedRevision: number | null): Promise<CatalogApp>;
  putCredential(
    value: CredentialWrite,
    expectedRevision: number | null,
  ): Promise<WorkspaceCredential>;
  credential(workspaceId: string, hash: string): Promise<WorkspaceCredential | null>;
  /** All credential records of a workspace, including revoked ones, ordered by id. */
  listCredentials(workspaceId: string): Promise<WorkspaceCredential[]>;
  close(): Promise<void>;
}
export function credentialHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
/** Plaintext is returned once to provisioning, never passed to or persisted by the store. */
export function newCredential(input: Omit<CredentialWrite, "id" | "hash" | "revoked">): {
  token: string;
  credential: CredentialWrite;
} {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    credential: {
      ...input,
      id: randomBytes(16).toString("hex"),
      hash: credentialHash(token),
      revoked: false,
    },
  };
}
const clone = <T>(value: T): T => structuredClone(value);
function id(value: string): void {
  if (!WorkspaceIdSchema.safeParse(value).success)
    throw new BadRequestError("Invalid workspace ID");
}
function cas(prior: { revision: number } | undefined, expected: number | null): void {
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 1))
    throw new BadRequestError("Invalid revision");
  if ((prior?.revision ?? null) !== expected) throw new ConflictError("Revision conflict");
}
const APP_NAME = /^[a-z][a-z0-9-]{0,62}$/;
function validateApp(value: CatalogWrite, policy: GatewayRegistryOptions): CatalogWrite {
  id(value.workspaceId);
  const name = value.name ?? value.registration?.appId;
  if (
    !AppIdSchema.safeParse(value.appId).success ||
    !["idle", "ready", "unavailable", "disabled", "deleted"].includes(value.state) ||
    ((value.state === "ready" || value.state === "idle") && value.activeRelease === null) ||
    (value.activeRelease !== null && !ReleaseIdSchema.safeParse(value.activeRelease).success) ||
    // A reserved app has a namespace and nothing to route to yet.
    (value.registration === null && (value.activeRelease !== null || value.name === undefined)) ||
    name === undefined ||
    !APP_NAME.test(name) ||
    (value.registration !== null &&
      value.name !== undefined &&
      value.name !== value.registration.appId)
  )
    throw new BadRequestError("Invalid catalog record");
  if (value.registration !== null) validateRegistration(value.registration, policy);
  return clone({
    workspaceId: value.workspaceId,
    appId: value.appId,
    registration: value.registration,
    ...(value.name !== undefined ? { name: value.name } : {}),
    activeRelease: value.activeRelease,
    state: value.state,
  });
}
function validateCredential(value: CredentialWrite): CredentialWrite {
  id(value.workspaceId);
  if (
    !/^[a-zA-Z0-9_-]{1,128}$/.test(value.id) ||
    !/^[a-f0-9]{64}$/.test(value.hash) ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    typeof value.revoked !== "boolean"
  )
    throw new BadRequestError("Invalid credential record");
  const principal = principalSchema.parse(value.principal);
  if (principal.delegation && principal.actorType !== "agent")
    throw new BadRequestError("Only agent credentials may carry delegation");
  if (principal.orgId !== value.workspaceId)
    throw new BadRequestError("Credential workspace mismatch");
  for (const grant of value.grants) {
    ScopedGrantSchema.parse({ version: 1, ...grant });
    if (grant.workspaceId !== value.workspaceId)
      throw new BadRequestError("Grant workspace mismatch");
  }
  return clone({
    workspaceId: value.workspaceId,
    id: value.id,
    hash: value.hash,
    principal: principal as Principal,
    grants: value.grants,
    expiresAt: value.expiresAt,
    revoked: value.revoked,
  });
}
function validateMember(value: MemberWrite): MemberWrite {
  id(value.workspaceId);
  let issuerUrl: URL | undefined;
  try {
    issuerUrl = new URL(value.issuer);
  } catch {
    issuerUrl = undefined;
  }
  if (
    typeof value.id !== "string" ||
    !/^mem_[a-z0-9]{8,64}$/.test(value.id) ||
    !issuerUrl ||
    !(
      issuerUrl.protocol === "https:" ||
      (issuerUrl.protocol === "http:" &&
        (issuerUrl.hostname === "localhost" || issuerUrl.hostname === "127.0.0.1"))
    ) ||
    (value.subject !== null &&
      (typeof value.subject !== "string" ||
        value.subject.length < 1 ||
        value.subject.length > 255 ||
        // eslint-disable-next-line no-control-regex -- control characters are exactly what is rejected.
        /[\u0000-\u001f\u007f]/.test(value.subject))) ||
    typeof value.email !== "string" ||
    value.email.length > 254 ||
    value.email !== value.email.trim().toLowerCase() ||
    !/^[^\s@]+@[^\s@]+$/.test(value.email) ||
    typeof value.revoked !== "boolean"
  )
    throw new BadRequestError("Invalid member record");
  for (const grant of value.grants) {
    ScopedGrantSchema.parse({ version: 1, ...grant });
    if (grant.workspaceId !== value.workspaceId)
      throw new BadRequestError("Grant workspace mismatch");
  }
  return clone({
    workspaceId: value.workspaceId,
    id: value.id,
    issuer: value.issuer,
    subject: value.subject,
    email: value.email,
    grants: value.grants,
    revoked: value.revoked,
  });
}
/** Identity fields never change; the subject may be linked once and then never changes. */
function checkMemberIdentity(prior: WorkspaceMember | undefined, value: MemberWrite): void {
  if (!prior) return;
  if (
    prior.issuer !== value.issuer ||
    prior.email !== value.email ||
    (prior.subject !== null && prior.subject !== value.subject)
  )
    throw new BadRequestError("Member identity is immutable");
}
const defaultPolicy: GatewayRegistryOptions = { credentials: {} };
/** Disabling or deleting an app advances its lifecycle fence; other writes keep it. */
function nextLifecycleFence(prior: CatalogApp | undefined, value: CatalogWrite): number {
  const fence = prior?.lifecycleFence ?? 0;
  const stopped = value.state === "disabled" || value.state === "deleted";
  return stopped && prior?.state !== value.state ? fence + 1 : fence;
}
function validateArtifact(record: ArtifactWrite): void {
  id(record.workspaceId);
  if (
    !AppIdSchema.safeParse(record.appId).success ||
    !/^dep_[a-z0-9]{8,64}$/.test(record.deploymentId) ||
    !/^art_[a-z0-9]{8,64}$/.test(record.artifactId) ||
    !Number.isSafeInteger(record.attempt) ||
    record.attempt < 1 ||
    !["building", "admitted", "rejected"].includes(record.state) ||
    !Number.isFinite(Date.parse(record.retainUntil))
  )
    throw new BadRequestError("Invalid artifact record");
}
function validateSubmission(input: SubmitInput): void {
  // The route parsed it already; stores re-check identity shape so no caller can write a record
  // keyed by an arbitrary string.
  DeploymentSubmissionSchema.parse(input.submission);
  if (
    !/^sha256:[a-f0-9]{64}$/.test(input.fingerprint) ||
    typeof input.actorId !== "string" ||
    !input.actorId ||
    !Number.isFinite(input.now.getTime())
  )
    throw new BadRequestError("Invalid deployment submission");
}
function validateRollback(input: RollbackInput): void {
  id(input.workspaceId);
  if (
    !AppIdSchema.safeParse(input.appId).success ||
    !ReleaseIdSchema.safeParse(input.releaseId).success ||
    !Number.isSafeInteger(input.expectedGeneration) ||
    input.expectedGeneration < 0 ||
    typeof input.actorId !== "string" ||
    !input.actorId ||
    !Number.isFinite(input.now.getTime()) ||
    (input.secretReferences !== undefined &&
      !input.secretReferences.every(
        (ref) =>
          SecretReferenceSchema.safeParse(ref).success &&
          ref.workspaceId === input.workspaceId &&
          ref.appId === input.appId,
      ))
  )
    throw new BadRequestError("Invalid rollback request");
}
function validateLifecycle(input: LifecycleInput): void {
  id(input.workspaceId);
  if (
    !AppIdSchema.safeParse(input.appId).success ||
    !["disable", "enable", "delete"].includes(input.operation) ||
    !Number.isSafeInteger(input.expectedGeneration) ||
    input.expectedGeneration < 0 ||
    typeof input.actorId !== "string" ||
    !input.actorId ||
    !Number.isFinite(input.now.getTime())
  )
    throw new BadRequestError("Invalid lifecycle request");
}
function validateStopScope(scope: StopScope): void {
  if (scope !== "global") id(scope);
}
const LOG_LIMIT = (limit: number) => Math.max(1, Math.min(200, Math.trunc(limit)));
const newLeaseToken = () => randomBytes(16).toString("hex");
function validateSourceInput(input: SourceAdmitInput): void {
  id(input.workspaceId);
  if (!AppIdSchema.safeParse(input.appId).success || !Number.isFinite(input.now.getTime()))
    throw new BadRequestError("Invalid source request");
}
/** Identity, digest and size of a source record are immutable after admission. */
function sameSourceIdentity(a: SourceRecord, b: SourceRecord): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.appId === b.appId &&
    a.uploadId === b.uploadId &&
    a.idempotencyKey === b.idempotencyKey &&
    a.objectKey === b.objectKey &&
    a.digest === b.digest &&
    a.bytes === b.bytes
  );
}
/* eslint-disable @typescript-eslint/require-await -- Atomic memory operations contain no await; async converts validation/CAS errors to rejections. */
export class MemoryGatewayStore
  implements
    GatewayStore,
    WorkspaceMemberStore,
    SourceStore,
    ArtifactStore,
    DeploymentStore,
    ManagementStore
{
  private members = new Map<string, WorkspaceMember>();
  private secretRecords = new Map<string, SecretRecord>();
  private deletions = new Map<string, AppDeletionReceipt>();
  private stops = new Map<string, { actor: string; at: string }>();
  private sources = new Map<string, SourceRecord>();
  private artifacts = new Map<string, ArtifactRecord>();
  private workspaces = new Map<string, Workspace>();
  private apps = new Map<string, CatalogApp>();
  private credentials = new Map<string, WorkspaceCredential>();
  private admissions = new Map<
    string,
    { record: AuditRecord; expires: number; completed: boolean; admittedAt: string }
  >();
  private quotas = new Map<string, { count: number; reset: number }>();
  public async admit(record: AuditRecord): Promise<void> {
    const workspace = record.orgId!;
    if (!this.workspaces.has(workspace)) throw new NotFoundError("Workspace not found");
    const key = `${workspace}/${record.requestId}`;
    if (this.admissions.has(key)) throw new ConflictError("Request already admitted");
    const now = this.clock.now().getTime();
    const prior = this.quotas.get(workspace);
    const quota = prior && prior.reset > now ? prior : { count: 0, reset: now + 60_000 };
    const active = [...this.admissions.values()].filter(
      (a) => a.record.orgId === workspace && a.expires > now,
    ).length;
    if (quota.count >= this.callsPerMinute || active >= 20)
      throw new DispatchRateLimitedError(Math.max(1, Math.ceil((quota.reset - now) / 1000)));
    quota.count++;
    this.quotas.set(workspace, quota);
    this.admissions.set(key, {
      record: clone(record),
      expires: now + 60_000,
      completed: false,
      admittedAt: new Date(now).toISOString(),
    });
  }
  public async complete(record: AuditRecord): Promise<void> {
    const key = `${record.orgId}/${record.requestId}`;
    const prior = this.admissions.get(key);
    if (prior && !prior.completed)
      this.admissions.set(key, {
        record: clone(record),
        expires: 0,
        completed: true,
        admittedAt: prior.admittedAt,
      });
  }
  /**
   * @param clock stamps admissions and quota windows (tests pass the same clock as the
   *   controller so audit and deployment times agree; PostgreSQL uses the database clock).
   */
  public constructor(
    private readonly policy: GatewayRegistryOptions = defaultPolicy,
    private readonly clock: { now(): Date } = { now: () => new Date() },
  ) {
    this.callsPerMinute = resolveCallsPerMinute(policy.callsPerMinute);
  }
  private readonly callsPerMinute: number;
  public async createWorkspace(workspaceId: string): Promise<Workspace> {
    id(workspaceId);
    if (this.workspaces.has(workspaceId)) throw new ConflictError("Workspace exists");
    const workspace = { id: workspaceId, revision: 1 };
    this.workspaces.set(workspaceId, workspace);
    return clone(workspace);
  }
  public async snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return null;
    return clone({
      workspace,
      apps: [...this.apps.values()]
        .filter((a) => a.workspaceId === workspaceId)
        .sort((a, b) => a.appId.localeCompare(b.appId)),
      ...(this.isStopped(workspaceId) ? { suspended: true } : {}),
    });
  }
  private bump(workspaceId: string): void {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found");
    this.workspaces.set(workspaceId, { ...workspace, revision: workspace.revision + 1 });
  }
  public async putApp(input: CatalogWrite, expected: number | null): Promise<CatalogApp> {
    const value = validateApp(input, this.policy);
    const key = `${value.workspaceId}/${value.appId}`;
    const prior = this.apps.get(key);
    cas(prior, expected);
    if (
      [...this.apps.values()].some(
        (app) =>
          app.workspaceId === value.workspaceId &&
          app.appId !== value.appId &&
          (app.name ?? app.registration?.appId) === (value.name ?? value.registration?.appId),
      )
    )
      throw new ConflictError("App name exists");
    this.bump(value.workspaceId);
    const next = {
      ...value,
      revision: (prior?.revision ?? 0) + 1,
      generation: (prior?.generation ?? 0) + 1,
      lifecycleFence: nextLifecycleFence(prior, value),
    };
    this.apps.set(key, next);
    return clone(next);
  }
  public async putCredential(
    input: CredentialWrite,
    expected: number | null,
  ): Promise<WorkspaceCredential> {
    const value = validateCredential(input);
    const key = `${value.workspaceId}/${value.id}`;
    const prior = this.credentials.get(key);
    cas(prior, expected);
    if (
      [...this.credentials.values()].some(
        (c) => c.workspaceId === value.workspaceId && c.id !== value.id && c.hash === value.hash,
      )
    )
      throw new ConflictError("Credential exists");
    this.bump(value.workspaceId);
    const next = { ...value, revision: (prior?.revision ?? 0) + 1 };
    this.credentials.set(key, next);
    return clone(next);
  }
  public async credential(workspaceId: string, hash: string): Promise<WorkspaceCredential | null> {
    return clone(
      [...this.credentials.values()].find(
        (c) => c.workspaceId === workspaceId && c.hash === hash,
      ) ?? null,
    );
  }
  public async listCredentials(workspaceId: string): Promise<WorkspaceCredential[]> {
    return clone(
      [...this.credentials.values()]
        .filter((c) => c.workspaceId === workspaceId)
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  }
  public async putMember(input: MemberWrite, expected: number | null): Promise<WorkspaceMember> {
    const value = validateMember(input);
    const key = `${value.workspaceId}/${value.id}`;
    const prior = this.members.get(key);
    cas(prior, expected);
    checkMemberIdentity(prior, value);
    for (const other of this.members.values()) {
      if (other.workspaceId !== value.workspaceId || other.id === value.id) continue;
      if (
        other.issuer === value.issuer &&
        (other.email === value.email || (value.subject !== null && other.subject === value.subject))
      )
        throw new ConflictError("Member exists");
    }
    this.bump(value.workspaceId);
    const next = { ...value, revision: (prior?.revision ?? 0) + 1 };
    this.members.set(key, next);
    return clone(next);
  }
  public async memberBySubject(
    workspaceId: string,
    issuer: string,
    subject: string,
  ): Promise<WorkspaceMember | null> {
    return clone(
      [...this.members.values()].find(
        (m) => m.workspaceId === workspaceId && m.issuer === issuer && m.subject === subject,
      ) ?? null,
    );
  }
  public async memberByEmail(
    workspaceId: string,
    issuer: string,
    email: string,
  ): Promise<WorkspaceMember | null> {
    const wanted = email.trim().toLowerCase();
    return clone(
      [...this.members.values()].find(
        (m) => m.workspaceId === workspaceId && m.issuer === issuer && m.email === wanted,
      ) ?? null,
    );
  }
  public async listMembers(workspaceId: string): Promise<readonly WorkspaceMember[]> {
    return clone(
      [...this.members.values()]
        .filter((m) => m.workspaceId === workspaceId)
        .sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0)),
    );
  }
  public async admitSource(
    input: SourceAdmitInput,
  ): Promise<{ record: SourceRecord; replay: boolean }> {
    validateSourceInput(input);
    if (!this.workspaces.has(input.workspaceId)) throw new NotFoundError("Workspace not found");
    const existing = [...this.sources.values()].find(
      (r) =>
        r.workspaceId === input.workspaceId &&
        r.appId === input.appId &&
        r.idempotencyKey === input.idempotencyKey &&
        !r.purging,
    );
    const now = input.now.getTime();
    const others = [...this.sources.values()].filter(
      (r) => r.workspaceId === input.workspaceId && r !== existing && !r.purging,
    );
    const usage: SourceUsage = {
      pendingForApp: others.filter(
        (r) =>
          r.appId === input.appId && r.state === "pending" && Date.parse(r.accessExpiresAt) > now,
      ).length,
      retainedBytes: others
        .filter((r) => Date.parse(r.retainUntil) > now || r.pinnedBy)
        .reduce((total, r) => total + r.bytes, 0),
    };
    const decision = decideSourceAdmission(existing, input, usage);
    if (!decision.write) return { record: clone(existing!), replay: decision.replay };
    const next = { ...decision.record, revision: (existing?.revision ?? 0) + 1 };
    this.sources.set(`${next.workspaceId}/${next.uploadId}`, next);
    return { record: clone(next), replay: decision.replay };
  }
  public async source(
    workspaceId: string,
    appId: string,
    uploadId: string,
  ): Promise<SourceRecord | null> {
    const record = this.sources.get(`${workspaceId}/${uploadId}`);
    return record && record.appId === appId && !record.purging ? clone(record) : null;
  }
  public async updateSource(next: SourceRecord, expected: number): Promise<SourceRecord> {
    const key = `${next.workspaceId}/${next.uploadId}`;
    const prior = this.sources.get(key);
    if (!prior || prior.revision !== expected || prior.purging)
      throw new ConflictError("Revision conflict");
    if (!sameSourceIdentity(prior, next)) throw new BadRequestError("Source identity is immutable");
    const value = { ...clone(next), revision: expected + 1 };
    this.sources.set(key, value);
    return clone(value);
  }
  public async expiredSources(now: Date, limit: number): Promise<SourceRecord[]> {
    return [...this.sources.values()]
      .filter((r) => Date.parse(r.retainUntil) <= now.getTime() && !r.pinnedBy)
      .sort((a, b) => a.retainUntil.localeCompare(b.retainUntil))
      .slice(0, limit)
      .map(clone);
  }
  public async deleteSource(record: SourceRecord): Promise<boolean> {
    const key = `${record.workspaceId}/${record.uploadId}`;
    if (this.sources.get(key)?.revision !== record.revision) return false;
    return this.sources.delete(key);
  }
  public async createArtifact(record: ArtifactWrite): Promise<ArtifactRecord> {
    validateArtifact(record);
    if (!this.workspaces.has(record.workspaceId)) throw new NotFoundError("Workspace not found");
    const duplicate = [...this.artifacts.values()].some(
      (a) =>
        a.workspaceId === record.workspaceId &&
        (a.artifactId === record.artifactId ||
          (a.appId === record.appId &&
            a.deploymentId === record.deploymentId &&
            a.attempt === record.attempt)),
    );
    if (duplicate) throw new ConflictError("Artifact exists");
    const value = { ...clone(record), revision: 1 };
    this.artifacts.set(`${record.workspaceId}/${record.artifactId}`, value);
    return clone(value);
  }
  public async artifact(
    workspaceId: string,
    appId: string,
    artifactId: string,
  ): Promise<ArtifactRecord | null> {
    const record = this.artifacts.get(`${workspaceId}/${artifactId}`);
    return record && record.appId === appId && !record.purging ? clone(record) : null;
  }
  public async artifactForAttempt(
    workspaceId: string,
    appId: string,
    deploymentId: string,
    attempt: number,
  ): Promise<ArtifactRecord | null> {
    const record = [...this.artifacts.values()].find(
      (a) =>
        a.workspaceId === workspaceId &&
        a.appId === appId &&
        a.deploymentId === deploymentId &&
        a.attempt === attempt &&
        !a.purging,
    );
    return record ? clone(record) : null;
  }
  public async updateArtifact(next: ArtifactRecord, expected: number): Promise<ArtifactRecord> {
    validateArtifact(next);
    const key = `${next.workspaceId}/${next.artifactId}`;
    const prior = this.artifacts.get(key);
    if (!prior || prior.revision !== expected || prior.purging)
      throw new ConflictError("Revision conflict");
    if (!artifactTransitionAllowed(prior, next))
      throw new BadRequestError("Artifact identity and decision are immutable");
    const value = { ...clone(next), revision: expected + 1 };
    this.artifacts.set(key, value);
    return clone(value);
  }
  public async expiredArtifacts(
    now: Date,
    limit: number,
    after?: ArtifactCursor,
  ): Promise<ArtifactRecord[]> {
    const key = (a: ArtifactCursor) =>
      [new Date(a.retainUntil).toISOString(), a.workspaceId, a.artifactId] as const;
    const compare = (a: ArtifactCursor, b: ArtifactCursor) => {
      const [x, y] = [key(a), key(b)];
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
      return 0;
    };
    return [...this.artifacts.values()]
      .filter((a) => Date.parse(a.retainUntil) <= now.getTime() && !a.pinnedBy)
      .filter((a) => !after || compare(a, after) > 0)
      .sort(compare)
      .slice(0, limit)
      .map(clone);
  }
  public async artifactKeys(
    workspaceId: string,
    appId: string,
  ): Promise<{ digests: ReadonlySet<string>; artifactIds: ReadonlySet<string> }> {
    const records = [...this.artifacts.values()].filter(
      (a) => a.workspaceId === workspaceId && a.appId === appId,
    );
    return {
      digests: new Set(records.flatMap((a) => (a.imageDigest ? [a.imageDigest] : []))),
      artifactIds: new Set(records.map((a) => a.artifactId)),
    };
  }
  public async deleteArtifact(record: ArtifactRecord): Promise<boolean> {
    const key = `${record.workspaceId}/${record.artifactId}`;
    const prior = this.artifacts.get(key);
    if (prior?.revision !== record.revision || prior.pinnedBy) return false;
    return this.artifacts.delete(key);
  }
  // M12 deployments. Every operation runs under one lock so a wake hook awaited "inside the
  // transaction" cannot interleave with another writer, and a failed hook writes nothing.
  private deployments = new Map<string, DeploymentRecord>();
  private releases = new Map<string, ReleaseRecord>();
  private txids = new Map<string, "in-progress" | "committed" | "aborted">();
  private txSequence = 1000;
  private serial: Promise<unknown> = Promise.resolve();
  private transaction<T>(work: (txid: string) => Promise<T>): Promise<T> {
    const run = this.serial.then(async () => {
      const txid = String((this.txSequence += 1));
      this.txids.set(txid, "in-progress");
      try {
        const result = await work(txid);
        this.txids.set(txid, "committed");
        return result;
      } catch (error) {
        this.txids.set(txid, "aborted");
        throw error;
      }
    });
    this.serial = run.catch(() => undefined);
    return run;
  }
  private deploymentKey(workspaceId: string, deploymentId: string): string {
    return `${workspaceId}/${deploymentId}`;
  }
  private catalogApp(workspaceId: string, appId: string): CatalogApp | undefined {
    return this.apps.get(`${workspaceId}/${appId}`);
  }
  public async submitDeployment(
    input: SubmitInput,
    wake: DeploymentWakeHook,
  ): Promise<{ record: DeploymentRecord; replay: boolean }> {
    validateSubmission(input);
    const { submission } = input;
    return this.transaction(async (txid) => {
      if (!this.workspaces.has(submission.workspaceId)) throw new DeploymentError("NOT_FOUND");
      const existing =
        [...this.deployments.values()].find(
          (d) =>
            d.workspaceId === submission.workspaceId &&
            d.appId === submission.appId &&
            d.idempotencyKey === submission.idempotencyKey,
        ) ?? null;
      const active = [...this.deployments.values()].filter(
        (d) => d.workspaceId === submission.workspaceId && !TERMINAL.has(d.state),
      );
      const sourceKey = `${submission.workspaceId}/${submission.source.uploadId}`;
      const decision = decideSubmit({
        existing: existing ? clone(existing) : null,
        request: input,
        app: appControl(this.catalogApp(submission.workspaceId, submission.appId)),
        source: clone(this.sources.get(sourceKey) ?? null),
        usage: {
          activeForApp: active.filter((d) => d.appId === submission.appId).length,
          activeForWorkspace: active.length,
        },
        deploymentId: newDeploymentId(),
      });
      if (decision.replay) return { record: clone(decision.record), replay: true };
      const record: DeploymentRecord = { ...decision.record, revision: 1 };
      const priorSource = this.sources.get(sourceKey)!;
      await wake([wakeFor(record, "submit")!], txid);
      this.sources.set(sourceKey, {
        ...clone(decision.source),
        revision: priorSource.revision + 1,
      });
      this.deployments.set(this.deploymentKey(record.workspaceId, record.deploymentId), record);
      return { record: clone(record), replay: false };
    });
  }
  public async submitRollback(
    input: RollbackInput,
    wake: DeploymentWakeHook,
  ): Promise<{ record: DeploymentRecord; replay: boolean }> {
    validateRollback(input);
    return this.transaction(async (txid) => {
      const ws = input.workspaceId;
      if (!this.workspaces.has(ws)) throw new DeploymentError("NOT_FOUND");
      const target = this.releases.get(`${ws}/${input.releaseId}`) ?? null;
      const origin = target
        ? (this.deployments.get(this.deploymentKey(ws, target.deploymentId)) ?? null)
        : null;
      const key = redeployKey(input);
      const existing =
        [...this.deployments.values()].find(
          (d) => d.workspaceId === ws && d.appId === input.appId && d.idempotencyKey === key,
        ) ?? null;
      const active = [...this.deployments.values()].filter(
        (d) => d.workspaceId === ws && !TERMINAL.has(d.state),
      );
      const upload = target?.sourceUploadId;
      const decision = decideRollback({
        existing: existing ? clone(existing) : null,
        request: input,
        app: appControl(this.catalogApp(ws, input.appId)),
        target: target ? clone(target) : null,
        origin: origin ? clone(origin) : null,
        artifact: target ? clone(this.artifacts.get(`${ws}/${target.artifactId}`) ?? null) : null,
        source: upload ? clone(this.sources.get(`${ws}/${upload}`) ?? null) : null,
        usage: {
          activeForApp: active.filter((d) => d.appId === input.appId).length,
          activeForWorkspace: active.length,
        },
        deploymentId: newDeploymentId(),
      });
      if (decision.replay) return { record: clone(decision.record), replay: true };
      const record: DeploymentRecord = { ...decision.record, revision: 1 };
      await wake([wakeFor(record, "submit")!], txid);
      const sourceKey = `${ws}/${decision.source.uploadId}`;
      const artifactKey = `${ws}/${decision.artifact.artifactId}`;
      this.sources.set(sourceKey, {
        ...clone(decision.source),
        revision: this.sources.get(sourceKey)!.revision + 1,
      });
      this.artifacts.set(artifactKey, {
        ...clone(decision.artifact),
        revision: this.artifacts.get(artifactKey)!.revision + 1,
      });
      this.deployments.set(this.deploymentKey(ws, record.deploymentId), record);
      return { record: clone(record), replay: false };
    });
  }
  public async releaseForDeployment(
    workspaceId: string,
    appId: string,
    deploymentId: string,
  ): Promise<ReleaseRecord | null> {
    return clone(
      [...this.releases.values()].find(
        (r) =>
          r.workspaceId === workspaceId && r.appId === appId && r.deploymentId === deploymentId,
      ) ?? null,
    );
  }
  public markCandidateRemoved(
    workspaceId: string,
    appId: string,
    releaseId: string,
    now: Date,
  ): Promise<void> {
    return this.transaction(async () => {
      const key = `${workspaceId}/${releaseId}`;
      const release = this.releases.get(key);
      if (release && release.appId === appId && !release.candidateRemovedAt)
        this.releases.set(key, { ...release, candidateRemovedAt: now.toISOString() });
    });
  }
  public async deployment(
    workspaceId: string,
    appId: string,
    deploymentId: string,
  ): Promise<DeploymentRecord | null> {
    const record = this.deployments.get(this.deploymentKey(workspaceId, deploymentId));
    return record && record.appId === appId ? clone(record) : null;
  }
  public claimDeployment(
    key: { workspaceId: string; appId: string; deploymentId: string },
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<{ decision: ClaimDecision | { kind: "missing" } }> {
    return this.transaction(async (txid) => {
      const record = this.deployments.get(this.deploymentKey(key.workspaceId, key.deploymentId));
      if (!record || record.appId !== key.appId) return { decision: { kind: "missing" as const } };
      const decision = decideClaim(clone(record), now, newLeaseToken());
      if (decision.kind === "claimed" || decision.kind === "settled") {
        if (decision.wake) await wake([decision.wake], txid);
        this.deployments.set(this.deploymentKey(key.workspaceId, key.deploymentId), decision.next);
      }
      return { decision: clone(decision) };
    });
  }
  public completeDeployment(
    fence: CompletionFence,
    outcome: StageOutcome,
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<DeploymentRecord> {
    return this.transaction(async (txid) => {
      const key = this.deploymentKey(fence.workspaceId, fence.deploymentId);
      const record = this.deployments.get(key);
      if (!record) throw new StaleDeploymentError();
      const app = this.catalogApp(fence.workspaceId, fence.appId);
      let applied = outcome;
      const sourceKey = `${record.workspaceId}/${record.submission.source.uploadId}`;
      if (outcome.kind === "promote") {
        const artifact = record.artifactId
          ? this.artifacts.get(`${record.workspaceId}/${record.artifactId}`)
          : undefined;
        const refusal = !promotableArtifact(record, artifact)
          ? "ARTIFACT_MISSING"
          : !releaseSourceUsable(record, this.sources.get(sourceKey))
            ? "SOURCE_MISSING"
            : null;
        const invalid =
          !refusal && app
            ? registrationRefusal(record, app, outcome.registration, (registration) =>
                validateRegistration(registration, this.policy),
              )
            : null;
        if (refusal) applied = { kind: "fail", code: "DEPENDENCY_UNAVAILABLE", reason: refusal };
        else if (invalid) applied = { kind: "fail", code: "CHECK_FAILED", reason: invalid };
      }
      const decision = decideComplete({
        record: clone(record),
        fence,
        outcome: applied,
        app: appControl(app),
        now,
      });
      if (decision.wake) await wake([decision.wake], txid);
      if (decision.promote) {
        // Re-read after the hook (M12 re-review N2): nothing else may interleave from here on.
        const ws = record.workspaceId;
        const current = this.catalogApp(ws, record.appId)!;
        const artifact = this.artifacts.get(`${ws}/${record.artifactId}`)!;
        const release = promotedRelease(
          record,
          artifact,
          decision.promote,
          recipeSchemaVersion(artifact.recipe),
          now,
          1 +
            Math.max(
              0,
              ...[...this.releases.values()]
                .filter((r) => r.workspaceId === ws && r.appId === record.appId)
                .map((r) => r.appVersion ?? 0),
            ),
        );
        // The release it replaces drains, then stays a rollback target for 30 days; what it
        // pinned is released to the ordinary retention sweeps (M13 step 4, M12 re-review N1).
        const priorId = current.activeRelease;
        const prior = priorId ? this.releases.get(`${ws}/${priorId}`) : undefined;
        if (prior && prior.releaseId !== release.releaseId) {
          this.releases.set(`${ws}/${prior.releaseId}`, replacedRelease(prior, now));
          const priorArtifact = this.artifacts.get(`${ws}/${prior.artifactId}`);
          const freed = priorArtifact && releasedPin(priorArtifact, prior.releaseId, now);
          if (freed)
            this.artifacts.set(`${ws}/${prior.artifactId}`, {
              ...freed,
              revision: priorArtifact.revision + 1,
            });
          const upload =
            prior.sourceUploadId ??
            this.deployments.get(this.deploymentKey(ws, prior.deploymentId))?.submission.source
              .uploadId;
          const priorSource = upload ? this.sources.get(`${ws}/${upload}`) : undefined;
          const kept = priorSource && releasedPin(priorSource, prior.releaseId, now);
          if (kept)
            this.sources.set(`${ws}/${upload}`, { ...kept, revision: priorSource.revision + 1 });
        }
        this.releases.set(`${ws}/${release.releaseId}`, release);
        this.apps.set(
          `${ws}/${record.appId}`,
          promotedCatalog(current, release, decision.promote.generation),
        );
        this.bump(ws);
        const pinnedArtifact = this.artifacts.get(`${ws}/${artifact.artifactId}`)!;
        this.artifacts.set(`${ws}/${artifact.artifactId}`, {
          ...pinnedArtifact,
          pinnedBy: release.releaseId,
          revision: pinnedArtifact.revision + 1,
        });
        const source = this.sources.get(sourceKey)!;
        this.sources.set(sourceKey, {
          ...source,
          pinnedBy: release.releaseId,
          revision: source.revision + 1,
        });
      }
      this.deployments.set(key, decision.next);
      return clone(decision.next);
    });
  }
  public cancelDeployment(
    key: { workspaceId: string; appId: string; deploymentId: string },
    cancellationFence: number,
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<{ record: DeploymentRecord; changed: boolean }> {
    return this.transaction(async (txid) => {
      const id = this.deploymentKey(key.workspaceId, key.deploymentId);
      const record = this.deployments.get(id);
      if (!record || record.appId !== key.appId) throw new DeploymentError("NOT_FOUND");
      const decision = decideCancel(clone(record), cancellationFence, now);
      if (!decision.changed) return { record: clone(record), changed: false };
      if (decision.wake) await wake([decision.wake], txid);
      this.deployments.set(id, decision.next);
      return { record: clone(decision.next), changed: true };
    });
  }
  public finishCleanup(
    key: { workspaceId: string; appId: string; deploymentId: string },
    epoch: number,
    done: boolean,
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<void> {
    return this.transaction(async (txid) => {
      const id = this.deploymentKey(key.workspaceId, key.deploymentId);
      const record = this.deployments.get(id);
      if (!record || record.appId !== key.appId) return;
      const decision = decideCleanup(clone(record), epoch, done, now);
      if (!decision) return;
      if (decision.wake) await wake([decision.wake], txid);
      this.deployments.set(id, decision.next);
    });
  }
  public async appStatus(workspaceId: string, appId: string): Promise<AppControl | null> {
    return appControl(this.catalogApp(workspaceId, appId));
  }
  public async release(
    workspaceId: string,
    appId: string,
    releaseId: string,
  ): Promise<ReleaseRecord | null> {
    const release = this.releases.get(`${workspaceId}/${releaseId}`);
    return release && release.appId === appId ? clone(release) : null;
  }
  public async releaseHistory(
    workspaceId: string,
    appId: string,
    limit: number,
  ): Promise<readonly ReleaseRecord[]> {
    return [...this.releases.values()]
      .filter((r) => r.workspaceId === workspaceId && r.appId === appId)
      .sort((a, b) => (b.appVersion ?? 0) - (a.appVersion ?? 0))
      .slice(0, limit)
      .map((r) => clone(r));
  }
  public async overdueDeployments(
    now: Date,
    limit: number,
    workspaceId?: string,
  ): Promise<readonly DeploymentRecord[]> {
    return [...this.deployments.values()]
      .filter(
        (d) => (workspaceId === undefined || d.workspaceId === workspaceId) && isOverdue(d, now),
      )
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .slice(0, Math.max(1, Math.min(100, Math.trunc(limit))))
      .map(clone);
  }
  public async transactionStatus(
    txid: string,
  ): Promise<"in-progress" | "committed" | "aborted" | "unknown"> {
    return this.txids.get(txid) ?? "unknown";
  }
  // M15 lifecycle, secrets, logs and the emergency stop.
  private isStopped(workspaceId: string): boolean {
    return this.stops.has("global") || this.stops.has(workspaceId);
  }
  public changeLifecycle(
    input: LifecycleInput,
    wake: DeploymentWakeHook,
  ): Promise<LifecycleResult> {
    validateLifecycle(input);
    return this.transaction(async (txid) => {
      const ws = input.workspaceId;
      if (!this.workspaces.has(ws)) throw new DeploymentError("NOT_FOUND");
      const key = `${ws}/${input.appId}`;
      const prior = this.apps.get(key);
      if (decideLifecycle(prior, input) === "replay") {
        const receipt = this.deletions.get(key);
        return {
          app: clone(prior!),
          changed: false,
          cancelled: [],
          ...(prior!.state === "deleted" && receipt ? { receipt: clone(receipt) } : {}),
        };
      }
      const app = prior!;
      const operation = input.operation;
      const deployments = new Map<string, DeploymentRecord>();
      const wakes = [];
      const cancelled: string[] = [];
      for (const [id, record] of this.deployments) {
        if (record.workspaceId !== ws || record.appId !== input.appId) continue;
        if (operation !== "enable") {
          const fenced = fencedDeployment(clone(record), operation, input.now);
          if (fenced) {
            deployments.set(id, fenced.next);
            if (fenced.wake) wakes.push(fenced.wake);
            cancelled.push(record.deploymentId);
            continue;
          }
        }
        if (operation === "delete") {
          const cleanup = deletionCleanup(clone(record), input.now);
          if (cleanup) {
            deployments.set(id, cleanup.next);
            wakes.push(cleanup.wake);
          }
        }
      }
      const catalog = lifecycleCatalog(app, operation);
      const next: CatalogApp = {
        ...catalog,
        revision: app.revision + 1,
        generation: app.generation + 1,
        lifecycleFence: nextLifecycleFence(app, catalog),
      };
      const receipt =
        operation === "delete"
          ? deletionReceipt(app, input, next.lifecycleFence ?? 0, cancelled)
          : undefined;
      if (wakes.length) await wake(wakes, txid);
      // Committed below, after every check and the wake (memory transactions are serialized).
      for (const [id, record] of deployments) this.deployments.set(id, record);
      if (operation === "delete") {
        for (const [id, release] of this.releases)
          if (release.workspaceId === ws && release.appId === input.appId)
            this.releases.set(id, deletedRelease(release, input.now));
        for (const [id, source] of this.sources)
          if (source.workspaceId === ws && source.appId === input.appId && !source.purging)
            this.sources.set(id, {
              ...releasedForDeletion(source, input.now),
              revision: source.revision + 1,
            });
        for (const [id, artifact] of this.artifacts)
          if (artifact.workspaceId === ws && artifact.appId === input.appId && !artifact.purging)
            this.artifacts.set(id, {
              ...releasedForDeletion(artifact, input.now),
              revision: artifact.revision + 1,
            });
        for (const [id, record] of this.secretRecords)
          if (record.workspaceId === ws && record.appId === input.appId)
            this.secretRecords.set(id, revokedForDeletion(record, input.now));
        this.deletions.set(key, receipt!);
      }
      this.apps.set(key, next);
      this.bump(ws);
      return {
        app: clone(next),
        changed: true,
        cancelled,
        ...(receipt ? { receipt: clone(receipt) } : {}),
      };
    });
  }
  public async deletionReceipt(
    workspaceId: string,
    appId: string,
  ): Promise<AppDeletionReceipt | null> {
    return clone(this.deletions.get(`${workspaceId}/${appId}`) ?? null);
  }
  public async secrets(workspaceId: string, appId: string): Promise<readonly SecretRecord[]> {
    return [...this.secretRecords.values()]
      .filter((record) => record.workspaceId === workspaceId && record.appId === appId)
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map(clone);
  }
  public putSecretVersion(
    input: Parameters<ManagementStore["putSecretVersion"]>[0],
  ): Promise<SecretRecord> {
    id(input.workspaceId);
    return this.transaction(async () => {
      const app = this.catalogApp(input.workspaceId, input.appId);
      if (!app || app.state === "deleted") throw new DeploymentError("NOT_FOUND");
      const key = `${input.workspaceId}/${input.appId}/${input.name}`;
      const count = [...this.secretRecords.values()].filter(
        (record) => record.workspaceId === input.workspaceId && record.appId === input.appId,
      ).length;
      const next = decideSecretWrite(clone(this.secretRecords.get(key)), input, count);
      this.secretRecords.set(key, next);
      return clone(next);
    });
  }
  public revokeSecretVersion(
    input: Parameters<ManagementStore["revokeSecretVersion"]>[0],
  ): Promise<SecretRecord> {
    id(input.workspaceId);
    return this.transaction(async () => {
      const app = this.catalogApp(input.workspaceId, input.appId);
      if (!app || app.state === "deleted") throw new DeploymentError("NOT_FOUND");
      const key = `${input.workspaceId}/${input.appId}/${input.name}`;
      const active = app.activeRelease
        ? this.releases.get(`${input.workspaceId}/${app.activeRelease}`)
        : undefined;
      const references = [
        ...(active?.manifest.secretReferences ?? []),
        ...[...this.deployments.values()]
          .filter(
            (d) =>
              d.workspaceId === input.workspaceId &&
              d.appId === input.appId &&
              !TERMINAL.has(d.state),
          )
          .flatMap((d) => d.submission.secretReferences),
      ];
      const { next, changed } = decideRevoke(
        clone(this.secretRecords.get(key)),
        input.secretVersion,
        referencedVersions(references, input.name),
        input.now,
      );
      if (changed) this.secretRecords.set(key, next);
      return clone(next);
    });
  }
  public confirmSecretDisabled(
    workspaceId: string,
    appId: string,
    name: string,
    secretVersion: number,
  ): Promise<void> {
    return this.transaction(async () => {
      const key = `${workspaceId}/${appId}/${name}`;
      const record = this.secretRecords.get(key);
      if (record) this.secretRecords.set(key, markDisabled(record, secretVersion));
    });
  }
  public async appLogs(query: LogQuery): Promise<readonly LogEntry[]> {
    id(query.workspaceId);
    const limit = LOG_LIMIT(query.limit) + 1;
    const aliases = new Set([query.appId, ...(query.aliases ?? [])]);
    const requests = [...this.admissions.values()]
      .filter(
        (entry) =>
          entry.record.orgId === query.workspaceId &&
          entry.record.appId !== undefined &&
          aliases.has(entry.record.appId) &&
          entry.admittedAt >= query.since,
      )
      .map((entry) => requestEntry(entry.record, entry.admittedAt))
      .filter((entry): entry is LogEntry => entry !== null);
    const deployments = [...this.deployments.values()]
      .filter(
        (d) =>
          d.workspaceId === query.workspaceId &&
          d.appId === query.appId &&
          d.updatedAt >= query.since,
      )
      .map(deploymentEntry);
    return [...requests, ...deployments]
      .filter((entry) => olderThan(entry, query.before) && logFilter(query, entry))
      .sort(newestFirst)
      .slice(0, limit)
      .map(clone);
  }
  public async appServices(workspaceId: string, appId: string): Promise<readonly AppService[]> {
    id(workspaceId);
    return [...this.deployments.values()]
      .filter((d) => d.workspaceId === workspaceId && d.appId === appId && d.candidate?.service)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
      .slice(0, MAX_APP_SERVICES)
      .map((d) => ({ deploymentId: d.deploymentId, service: d.candidate!.service }));
  }
  public async auditLog(query: AuditQuery): Promise<readonly AuditEntry[]> {
    id(query.workspaceId);
    const limit = LOG_LIMIT(query.limit) + 1;
    const aliases = new Set([query.appId, ...(query.aliases ?? [])]);
    return [...this.admissions.values()]
      .filter(
        (entry) =>
          entry.record.orgId === query.workspaceId &&
          entry.record.appId !== undefined &&
          aliases.has(entry.record.appId) &&
          entry.admittedAt >= query.since,
      )
      .map((entry) => auditEntry(entry.record, entry.admittedAt))
      .filter((entry): entry is AuditEntry => entry !== null && auditFilter(query, entry))
      .sort((a, b) =>
        newestFirst({ time: a.time, id: a.requestId }, { time: b.time, id: b.requestId }),
      )
      .slice(0, limit)
      .map(clone);
  }
  public setStop(scope: StopScope, stopped: boolean, actor: string, now: Date): Promise<void> {
    validateStopScope(scope);
    return this.transaction(async () => {
      if (stopped) this.stops.set(scope, { actor, at: now.toISOString() });
      else this.stops.delete(scope);
    });
  }
  public async stopped(workspaceId: string): Promise<boolean> {
    return this.isStopped(workspaceId);
  }
  public async close(): Promise<void> {}
}
/* eslint-enable @typescript-eslint/require-await */
/** Platform database only. Migrations must be invoked separately using the maintenance role. */
export class PostgresGatewayStore
  implements
    GatewayStore,
    WorkspaceMemberStore,
    SourceStore,
    ArtifactStore,
    DeploymentStore,
    ManagementStore
{
  private readonly pool: Pool;
  private readonly callsPerMinute: number;
  private closing?: Promise<void>;
  /** Accepts a URL, or a pool config for TLS/CA and startup options such as search_path. */
  public constructor(
    connection: string | PoolConfig,
    private readonly policy: GatewayRegistryOptions = defaultPolicy,
  ) {
    this.callsPerMinute = resolveCallsPerMinute(policy.callsPerMinute);
    this.pool = new Pool({
      max: 5,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
      statement_timeout: 5000,
      ...(typeof connection === "string" ? { connectionString: connection } : connection),
    });
    // pg emits connection errors on checked-out clients as well as its idle pool.
    // Query promises still reject; prevent an uncaught EventEmitter error from
    // crashing the gateway. Never expose driver text or use a stale fallback.
    this.pool.on("error", () => undefined);
    this.pool.on("connect", (client) => {
      client.on("error", () => {
        console.warn(
          "Gateway store connection lost; authoritative requests reconnect or fail closed",
        );
      });
    });
  }
  public async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Tables are created in the first schema on the role's search_path (public by default,
      // or a dedicated platform schema set through the pool config), so check authority there.
      const authority = await client.query<{ schema: string | null; allowed: boolean }>(
        "SELECT current_schema() AS schema, current_schema() IS NOT NULL AND current_schema() NOT LIKE 'pg\\_%' AND current_schema() <> 'information_schema' AND has_schema_privilege(current_user,current_schema(),'CREATE') AS allowed",
      );
      if (!authority.rows[0]?.allowed)
        throw new Error("Platform migrations require maintenance authority");
      await client.query("SELECT pg_advisory_xact_lock(6240401)");
      // Never create a second, empty set of platform tables that shadows or is shadowed by
      // an existing set elsewhere on the search_path (for example a new "$user" schema in
      // front of public): queries would silently switch to the other set.
      const shadowed = await client.query<{ schema: string }>(
        `SELECT DISTINCT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE c.relname='embody_platform_workspaces' AND n.nspname=ANY(current_schemas(false)) AND n.nspname<>current_schema()`,
      );
      if (shadowed.rows.length > 0)
        throw new Error(
          `Platform tables already exist in schema ${shadowed.rows.map((row) => row.schema).join(", ")} on the search_path; refusing to migrate into ${authority.rows[0]?.schema}`,
        );
      await client.query(`CREATE TABLE IF NOT EXISTS embody_platform_workspaces (id text PRIMARY KEY, revision bigint NOT NULL CHECK (revision > 0));
        CREATE TABLE IF NOT EXISTS embody_platform_apps (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), id text NOT NULL, name text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,name));
        CREATE TABLE IF NOT EXISTS embody_platform_credentials (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), id text NOT NULL, hash text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,hash));
        CREATE TABLE IF NOT EXISTS embody_platform_quotas (workspace_id text PRIMARY KEY REFERENCES embody_platform_workspaces(id), used integer NOT NULL, reset_at timestamptz NOT NULL);
        CREATE TABLE IF NOT EXISTS embody_platform_audit (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), request_id text NOT NULL, document jsonb NOT NULL, admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(), lease_until timestamptz NOT NULL, completed boolean NOT NULL DEFAULT false, PRIMARY KEY(workspace_id,request_id));
        CREATE INDEX IF NOT EXISTS embody_platform_audit_lease ON embody_platform_audit(workspace_id,lease_until) WHERE NOT completed;
        CREATE TABLE IF NOT EXISTS embody_platform_sources (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), upload_id text NOT NULL, app_id text NOT NULL, idempotency_key text NOT NULL, state text NOT NULL CHECK (state IN ('pending','verified','rejected')), bytes bigint NOT NULL CHECK (bytes > 0), access_expires_at timestamptz NOT NULL, retain_until timestamptz NOT NULL, pinned boolean NOT NULL DEFAULT false, purging boolean NOT NULL DEFAULT false, revision bigint NOT NULL CHECK (revision > 0), document jsonb NOT NULL, PRIMARY KEY(workspace_id,upload_id));
        CREATE UNIQUE INDEX IF NOT EXISTS embody_platform_sources_key ON embody_platform_sources(workspace_id,app_id,idempotency_key) WHERE NOT purging;
        CREATE INDEX IF NOT EXISTS embody_platform_sources_retention ON embody_platform_sources(retain_until) WHERE NOT pinned;
        CREATE TABLE IF NOT EXISTS embody_platform_artifacts (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), artifact_id text NOT NULL, app_id text NOT NULL, deployment_id text NOT NULL, attempt integer NOT NULL CHECK (attempt > 0), state text NOT NULL CHECK (state IN ('building','admitted','rejected')), image_digest text, retain_until timestamptz NOT NULL, pinned boolean NOT NULL DEFAULT false, purging boolean NOT NULL DEFAULT false, revision bigint NOT NULL CHECK (revision > 0), document jsonb NOT NULL, PRIMARY KEY(workspace_id,artifact_id), UNIQUE(workspace_id,app_id,deployment_id,attempt));
        CREATE INDEX IF NOT EXISTS embody_platform_artifacts_retention ON embody_platform_artifacts(retain_until) WHERE NOT pinned;
        CREATE TABLE IF NOT EXISTS embody_platform_deployments (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), deployment_id text NOT NULL, app_id text NOT NULL, idempotency_key text NOT NULL, state text NOT NULL CHECK (state IN ('accepted','validating','building','provisioning','checking','promoting','active','failed','cancelled')), due_at timestamptz NOT NULL, lease_until timestamptz, cleanup boolean NOT NULL DEFAULT false, retain_until timestamptz NOT NULL, revision bigint NOT NULL CHECK (revision > 0), document jsonb NOT NULL, PRIMARY KEY(workspace_id,deployment_id), UNIQUE(workspace_id,app_id,idempotency_key));
        CREATE INDEX IF NOT EXISTS embody_platform_deployments_due ON embody_platform_deployments(due_at) WHERE state NOT IN ('active','failed','cancelled') OR cleanup;
        CREATE TABLE IF NOT EXISTS embody_platform_releases (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), release_id text NOT NULL, app_id text NOT NULL, deployment_id text NOT NULL, artifact_id text NOT NULL, created_at timestamptz NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,release_id), UNIQUE(workspace_id,deployment_id));
        CREATE TABLE IF NOT EXISTS embody_platform_members (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), id text NOT NULL, issuer text NOT NULL, subject text, email text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,issuer,email));
        CREATE UNIQUE INDEX IF NOT EXISTS embody_platform_members_subject ON embody_platform_members(workspace_id,issuer,subject) WHERE subject IS NOT NULL;
        CREATE TABLE IF NOT EXISTS embody_platform_secrets (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), app_id text NOT NULL, name text NOT NULL, revision bigint NOT NULL CHECK (revision > 0), document jsonb NOT NULL, PRIMARY KEY(workspace_id,app_id,name));
        CREATE TABLE IF NOT EXISTS embody_platform_app_deletions (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), app_id text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,app_id));
        CREATE TABLE IF NOT EXISTS embody_platform_stops (scope text PRIMARY KEY CHECK (scope = 'global' OR scope ~ '^ws_[a-z0-9]{8,64}$'), document jsonb NOT NULL);
        CREATE INDEX IF NOT EXISTS embody_platform_audit_app ON embody_platform_audit(workspace_id,(document->>'appId'),admitted_at DESC);
        CREATE INDEX IF NOT EXISTS embody_platform_audit_age ON embody_platform_audit(workspace_id,admitted_at) WHERE completed;
        CREATE INDEX IF NOT EXISTS embody_platform_deployments_app ON embody_platform_deployments(workspace_id,app_id,state);`);
      // M13: releases replaced before M13 have no lifecycle and may still pin their artifact
      // and source (M12 re-review N1/N3). Mark them inactive now, with the inactive-release
      // retention starting now, and release what any inactive release still pins. An inactive
      // release never becomes active again (a rollback promotes a new release), so this is
      // safe while promotions run.
      await client.query(`UPDATE embody_platform_releases r SET document = r.document || jsonb_build_object(
          'inactiveSince', to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'drainUntil', to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'retainUntil', to_char((now() + interval '${HOSTED_PROFILE.inactiveReleaseRetentionDays} days') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        WHERE NOT (r.document ? 'inactiveSince') AND NOT EXISTS (SELECT 1 FROM embody_platform_apps a
          WHERE a.workspace_id=r.workspace_id AND a.document->>'activeRelease'=r.release_id)`);
      for (const table of ["artifacts", "sources"] as const)
        await client.query(`UPDATE embody_platform_${table} t SET pinned=false,
            retain_until=greatest(t.retain_until, now() + interval '${HOSTED_PROFILE.inactiveReleaseRetentionDays} days'),
            revision=t.revision+1,
            document=(t.document - 'pinnedBy') || jsonb_build_object(
              'retainUntil', to_char(greatest(t.retain_until, now() + interval '${HOSTED_PROFILE.inactiveReleaseRetentionDays} days') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'revision', t.revision+1)
          WHERE t.pinned AND NOT t.purging AND EXISTS (SELECT 1 FROM embody_platform_releases r
            WHERE r.workspace_id=t.workspace_id AND r.release_id=t.document->>'pinnedBy' AND r.document ? 'inactiveSince')`);
      // Number releases promoted before versions existed, oldest first, after any number
      // already assigned. The workspace locks keep a concurrent promotion from taking one.
      await client.query(`SELECT id FROM embody_platform_workspaces w WHERE EXISTS
        (SELECT 1 FROM embody_platform_releases r
          WHERE r.workspace_id=w.id AND NOT (r.document ? 'appVersion'))
        ORDER BY id FOR UPDATE`);
      await client.query(`UPDATE embody_platform_releases r SET document = r.document
          || jsonb_build_object('appVersion', n.next)
          || coalesce((SELECT jsonb_build_object('deployedBy', d.document->>'actorId')
               FROM embody_platform_deployments d
               WHERE d.workspace_id=r.workspace_id AND d.deployment_id=r.deployment_id), '{}'::jsonb)
        FROM (SELECT u.workspace_id, u.release_id,
            coalesce((SELECT max((m.document->>'appVersion')::int) FROM embody_platform_releases m
              WHERE m.workspace_id=u.workspace_id AND m.app_id=u.app_id),0)
            + row_number() OVER (PARTITION BY u.workspace_id, u.app_id
                ORDER BY (u.document->>'generation')::bigint, u.created_at) AS next
          FROM embody_platform_releases u WHERE NOT (u.document ? 'appVersion')) n
        WHERE r.workspace_id=n.workspace_id AND r.release_id=n.release_id`);
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS embody_platform_releases_version
        ON embody_platform_releases (workspace_id, app_id, ((document->>'appVersion')::int))`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  public async createWorkspace(workspaceId: string): Promise<Workspace> {
    id(workspaceId);
    try {
      await this.pool.query("INSERT INTO embody_platform_workspaces(id,revision) VALUES($1,1)", [
        workspaceId,
      ]);
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError("Workspace exists");
      throw error;
    }
    return { id: workspaceId, revision: 1 };
  }
  public async snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    const result = await this.pool.query<{
      id: string;
      revision: string;
      apps: CatalogApp[];
      suspended: boolean;
    }>(
      `SELECT w.id,w.revision, COALESCE(jsonb_agg(a.document ORDER BY a.id) FILTER (WHERE a.id IS NOT NULL),'[]'::jsonb) AS apps,
      EXISTS (SELECT 1 FROM embody_platform_stops s WHERE s.scope IN ('global', w.id)) AS suspended
      FROM embody_platform_workspaces w LEFT JOIN embody_platform_apps a ON a.workspace_id=w.id WHERE w.id=$1 GROUP BY w.id,w.revision`,
      [workspaceId],
    );
    const row = result.rows[0];
    return row
      ? {
          workspace: { id: row.id, revision: Number(row.revision) },
          apps: row.apps,
          ...(row.suspended ? { suspended: true } : {}),
        }
      : null;
  }
  private async write<T extends { workspaceId: string; id?: string; appId?: string }, R>(
    table: "apps" | "credentials" | "members",
    value: T,
    expected: number | null,
    build: (prior: R | undefined) => R,
  ): Promise<R> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const workspace = await client.query(
        "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
        [value.workspaceId],
      );
      if (!workspace.rows.length) throw new NotFoundError("Workspace not found");
      const key = value.appId ?? value.id;
      const existing = await client.query<{ document: R }>(
        `SELECT document FROM embody_platform_${table} WHERE workspace_id=$1 AND id=$2`,
        [value.workspaceId, key],
      );
      const prior = existing.rows[0]?.document;
      cas(prior as { revision: number } | undefined, expected);
      const next = build(prior);
      if (table === "members") {
        const member = next as WorkspaceMember;
        await client.query(
          `INSERT INTO embody_platform_members(workspace_id,id,issuer,subject,email,document) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id,id) DO UPDATE SET issuer=EXCLUDED.issuer,subject=EXCLUDED.subject,email=EXCLUDED.email,document=EXCLUDED.document`,
          [value.workspaceId, key, member.issuer, member.subject, member.email, next],
        );
      } else if (table === "credentials")
        await client.query(
          `INSERT INTO embody_platform_credentials(workspace_id,id,hash,document) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO UPDATE SET hash=EXCLUDED.hash,document=EXCLUDED.document`,
          [value.workspaceId, key, (next as WorkspaceCredential).hash, next],
        );
      else
        await client.query(
          `INSERT INTO embody_platform_apps(workspace_id,id,name,document) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO UPDATE SET name=EXCLUDED.name,document=EXCLUDED.document`,
          [
            value.workspaceId,
            key,
            (next as CatalogApp).name ?? (next as CatalogApp).registration!.appId,
            next,
          ],
        );
      await client.query("UPDATE embody_platform_workspaces SET revision=revision+1 WHERE id=$1", [
        value.workspaceId,
      ]);
      await client.query("COMMIT");
      return next;
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError("Record identity/name exists");
      throw error;
    } finally {
      client.release();
    }
  }
  public async putApp(input: CatalogWrite, expected: number | null): Promise<CatalogApp> {
    const value = validateApp(input, this.policy);
    return this.write<CatalogWrite, CatalogApp>("apps", value, expected, (prior) => ({
      ...value,
      revision: (prior?.revision ?? 0) + 1,
      generation: (prior?.generation ?? 0) + 1,
      lifecycleFence: nextLifecycleFence(prior, value),
    }));
  }
  public async putCredential(
    input: CredentialWrite,
    expected: number | null,
  ): Promise<WorkspaceCredential> {
    const value = validateCredential(input);
    return this.write<CredentialWrite, WorkspaceCredential>(
      "credentials",
      value,
      expected,
      (prior) => ({ ...value, revision: (prior?.revision ?? 0) + 1 }),
    );
  }
  public async credential(workspaceId: string, hash: string): Promise<WorkspaceCredential | null> {
    return (
      (
        await this.pool.query<{ document: WorkspaceCredential }>(
          "SELECT document FROM embody_platform_credentials WHERE workspace_id=$1 AND hash=$2",
          [workspaceId, hash],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async listCredentials(workspaceId: string): Promise<WorkspaceCredential[]> {
    return (
      await this.pool.query<{ document: WorkspaceCredential }>(
        "SELECT document FROM embody_platform_credentials WHERE workspace_id=$1 ORDER BY id",
        [workspaceId],
      )
    ).rows.map((row) => row.document);
  }

  public async putMember(input: MemberWrite, expected: number | null): Promise<WorkspaceMember> {
    const value = validateMember(input);
    return this.write<MemberWrite, WorkspaceMember>("members", value, expected, (prior) => {
      checkMemberIdentity(prior, value);
      return { ...value, revision: (prior?.revision ?? 0) + 1 };
    });
  }
  public async memberBySubject(
    workspaceId: string,
    issuer: string,
    subject: string,
  ): Promise<WorkspaceMember | null> {
    return (
      (
        await this.pool.query<{ document: WorkspaceMember }>(
          "SELECT document FROM embody_platform_members WHERE workspace_id=$1 AND issuer=$2 AND subject=$3",
          [workspaceId, issuer, subject],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async memberByEmail(
    workspaceId: string,
    issuer: string,
    email: string,
  ): Promise<WorkspaceMember | null> {
    return (
      (
        await this.pool.query<{ document: WorkspaceMember }>(
          "SELECT document FROM embody_platform_members WHERE workspace_id=$1 AND issuer=$2 AND email=$3",
          [workspaceId, issuer, email.trim().toLowerCase()],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async listMembers(workspaceId: string): Promise<readonly WorkspaceMember[]> {
    return (
      await this.pool.query<{ document: WorkspaceMember }>(
        "SELECT document FROM embody_platform_members WHERE workspace_id=$1 ORDER BY email",
        [workspaceId],
      )
    ).rows.map((row) => row.document);
  }
  public async admit(record: AuditRecord): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // One serialization point per workspace: quota increment and audit intent commit together.
      const workspace = await client.query(
        "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
        [record.orgId],
      );
      if (!workspace.rowCount) throw new NotFoundError("Workspace not found");
      await client.query(
        `INSERT INTO embody_platform_quotas(workspace_id,used,reset_at) VALUES($1,0,clock_timestamp()+interval '60 seconds') ON CONFLICT(workspace_id) DO NOTHING`,
        [record.orgId],
      );
      const quota = await client.query<{ used: number; retry: number }>(
        `SELECT CASE WHEN reset_at <= clock_timestamp() THEN 0 ELSE used END AS used, GREATEST(1,ceil(extract(epoch FROM reset_at-clock_timestamp())))::int AS retry FROM embody_platform_quotas WHERE workspace_id=$1`,
        [record.orgId],
      );
      const active = await client.query<{ count: string }>(
        `SELECT count(*) FROM embody_platform_audit WHERE workspace_id=$1 AND NOT completed AND lease_until>clock_timestamp()`,
        [record.orgId],
      );
      if (quota.rows[0]!.used >= this.callsPerMinute || Number(active.rows[0]!.count) >= 20)
        throw new DispatchRateLimitedError(quota.rows[0]!.retry);
      await client.query(
        `UPDATE embody_platform_quotas SET used=CASE WHEN reset_at<=clock_timestamp() THEN 1 ELSE used+1 END, reset_at=CASE WHEN reset_at<=clock_timestamp() THEN clock_timestamp()+interval '60 seconds' ELSE reset_at END WHERE workspace_id=$1`,
        [record.orgId],
      );
      await client.query(
        `INSERT INTO embody_platform_audit(workspace_id,request_id,document,lease_until) VALUES($1,$2,$3,clock_timestamp()+interval '60 seconds')`,
        [record.orgId, record.requestId, record],
      );
      // M15 log retention: each admission removes a few expired completed records of its own
      // workspace, so the audit (and the logs read from it) stay bounded without a periodic job.
      await client.query(
        `DELETE FROM embody_platform_audit WHERE ctid IN (SELECT ctid FROM embody_platform_audit
          WHERE workspace_id=$1 AND completed AND admitted_at < clock_timestamp() - interval '${HOSTED_PROFILE.auditRetentionDays} days' LIMIT 20)`,
        [record.orgId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError("Request already admitted");
      throw error;
    } finally {
      client.release();
    }
  }
  public async complete(record: AuditRecord): Promise<void> {
    await this.pool.query(
      `UPDATE embody_platform_audit SET document=$3,completed=true,lease_until=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2 AND NOT completed`,
      [record.orgId, record.requestId, record],
    );
  }
  public async admitSource(
    input: SourceAdmitInput,
  ): Promise<{ record: SourceRecord; replay: boolean }> {
    validateSourceInput(input);
    // The sweep's fence and completions CAS the row without the workspace lock, so the upsert is
    // revision-checked; a lost race re-reads (a fenced row is then ignored and a fresh identity
    // allocated, a completed one replayed).
    for (let attempt = 1; ; attempt += 1) {
      const admitted = await this.tryAdmitSource(input);
      if (admitted) return admitted;
      if (attempt >= 3) throw new ConflictError("Revision conflict");
    }
  }
  private async tryAdmitSource(
    input: SourceAdmitInput,
  ): Promise<{ record: SourceRecord; replay: boolean } | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Same per-workspace serialization point as catalog writes and dispatch quotas.
      const workspace = await client.query(
        "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
        [input.workspaceId],
      );
      if (!workspace.rowCount) throw new NotFoundError("Workspace not found");
      const existing = (
        await client.query<{ document: SourceRecord }>(
          "SELECT document FROM embody_platform_sources WHERE workspace_id=$1 AND app_id=$2 AND idempotency_key=$3 AND NOT purging",
          [input.workspaceId, input.appId, input.idempotencyKey],
        )
      ).rows[0]?.document;
      const usage = (
        await client.query<{ pending: number; bytes: string }>(
          `SELECT count(*) FILTER (WHERE app_id=$2 AND state='pending' AND access_expires_at>$4)::int AS pending,
            COALESCE(sum(bytes) FILTER (WHERE retain_until>$4 OR pinned),0)::text AS bytes
          FROM embody_platform_sources WHERE workspace_id=$1 AND NOT purging AND NOT (app_id=$2 AND idempotency_key=$3)`,
          [input.workspaceId, input.appId, input.idempotencyKey, input.now],
        )
      ).rows[0]!;
      const decision = decideSourceAdmission(existing, input, {
        pendingForApp: usage.pending,
        retainedBytes: Number(usage.bytes),
      });
      if (!decision.write) {
        await client.query("COMMIT");
        return { record: existing!, replay: decision.replay };
      }
      const next: SourceRecord = { ...decision.record, revision: (existing?.revision ?? 0) + 1 };
      const written = await client.query(
        `INSERT INTO embody_platform_sources(workspace_id,upload_id,app_id,idempotency_key,state,bytes,access_expires_at,retain_until,pinned,revision,document)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT(workspace_id,upload_id) DO UPDATE SET state=EXCLUDED.state,access_expires_at=EXCLUDED.access_expires_at,retain_until=EXCLUDED.retain_until,pinned=EXCLUDED.pinned,revision=EXCLUDED.revision,document=EXCLUDED.document
        WHERE embody_platform_sources.revision=$12 AND NOT embody_platform_sources.purging`,
        [
          next.workspaceId,
          next.uploadId,
          next.appId,
          next.idempotencyKey,
          next.state,
          next.bytes,
          next.accessExpiresAt,
          next.retainUntil,
          Boolean(next.pinnedBy),
          next.revision,
          next,
          existing?.revision ?? 0,
        ],
      );
      if (!written.rowCount) {
        // Fenced by the sweep or advanced by a completion since it was read.
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("COMMIT");
      return { record: next, replay: decision.replay };
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError("Source identity exists");
      throw error;
    } finally {
      client.release();
    }
  }
  public async source(
    workspaceId: string,
    appId: string,
    uploadId: string,
  ): Promise<SourceRecord | null> {
    return (
      (
        await this.pool.query<{ document: SourceRecord }>(
          "SELECT document FROM embody_platform_sources WHERE workspace_id=$1 AND app_id=$2 AND upload_id=$3 AND NOT purging",
          [workspaceId, appId, uploadId],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async updateSource(next: SourceRecord, expected: number): Promise<SourceRecord> {
    if (!Number.isSafeInteger(expected) || expected < 1)
      throw new BadRequestError("Invalid revision");
    const value: SourceRecord = { ...next, revision: expected + 1 };
    const result = await this.pool.query<{ document: SourceRecord }>(
      `UPDATE embody_platform_sources SET state=$5,access_expires_at=$6,retain_until=$7,pinned=$8,revision=$9,document=$10,purging=$15
      WHERE workspace_id=$1 AND upload_id=$2 AND app_id=$3 AND revision=$4 AND idempotency_key=$11
        AND document->>'objectKey'=$12 AND document->>'digest'=$13 AND bytes=$14 AND NOT purging RETURNING document`,
      [
        value.workspaceId,
        value.uploadId,
        value.appId,
        expected,
        value.state,
        value.accessExpiresAt,
        value.retainUntil,
        Boolean(value.pinnedBy),
        value.revision,
        value,
        value.idempotencyKey,
        value.objectKey,
        value.digest,
        value.bytes,
        Boolean(value.purging),
      ],
    );
    // Revision, purging tombstone or immutable identity mismatch: never overwrite another record's identity.
    if (!result.rowCount) throw new ConflictError("Revision conflict");
    return value;
  }
  public async expiredSources(now: Date, limit: number): Promise<SourceRecord[]> {
    return (
      await this.pool.query<{ document: SourceRecord; purging: boolean }>(
        "SELECT document,purging FROM embody_platform_sources WHERE retain_until<=$1 AND NOT pinned ORDER BY retain_until LIMIT $2",
        [now, Math.max(1, Math.min(1000, Math.trunc(limit)))],
      )
    ).rows.map((row) => (row.purging ? { ...row.document, purging: true } : row.document));
  }
  public async deleteSource(record: SourceRecord): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM embody_platform_sources WHERE workspace_id=$1 AND upload_id=$2 AND revision=$3 AND NOT pinned",
      [record.workspaceId, record.uploadId, record.revision],
    );
    return (result.rowCount ?? 0) > 0;
  }
  public async createArtifact(record: ArtifactWrite): Promise<ArtifactRecord> {
    validateArtifact(record);
    const value: ArtifactRecord = { ...record, revision: 1 };
    try {
      const result = await this.pool.query(
        `INSERT INTO embody_platform_artifacts(workspace_id,artifact_id,app_id,deployment_id,attempt,state,image_digest,retain_until,pinned,revision,document)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10 WHERE EXISTS (SELECT 1 FROM embody_platform_workspaces WHERE id=$1)`,
        [
          value.workspaceId,
          value.artifactId,
          value.appId,
          value.deploymentId,
          value.attempt,
          value.state,
          value.imageDigest ?? null,
          value.retainUntil,
          Boolean(value.pinnedBy),
          value,
        ],
      );
      if (!result.rowCount) throw new NotFoundError("Workspace not found");
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new ConflictError("Artifact exists");
      throw error;
    }
    return value;
  }
  public async artifact(
    workspaceId: string,
    appId: string,
    artifactId: string,
  ): Promise<ArtifactRecord | null> {
    return (
      (
        await this.pool.query<{ document: ArtifactRecord }>(
          "SELECT document FROM embody_platform_artifacts WHERE workspace_id=$1 AND app_id=$2 AND artifact_id=$3 AND NOT purging",
          [workspaceId, appId, artifactId],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async artifactForAttempt(
    workspaceId: string,
    appId: string,
    deploymentId: string,
    attempt: number,
  ): Promise<ArtifactRecord | null> {
    return (
      (
        await this.pool.query<{ document: ArtifactRecord }>(
          "SELECT document FROM embody_platform_artifacts WHERE workspace_id=$1 AND app_id=$2 AND deployment_id=$3 AND attempt=$4 AND NOT purging",
          [workspaceId, appId, deploymentId, attempt],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async updateArtifact(next: ArtifactRecord, expected: number): Promise<ArtifactRecord> {
    validateArtifact(next);
    if (!Number.isSafeInteger(expected) || expected < 1)
      throw new BadRequestError("Invalid revision");
    const prior = (
      await this.pool.query<{ document: ArtifactRecord }>(
        "SELECT document FROM embody_platform_artifacts WHERE workspace_id=$1 AND artifact_id=$2 AND revision=$3 AND NOT purging",
        [next.workspaceId, next.artifactId, expected],
      )
    ).rows[0]?.document;
    if (!prior) throw new ConflictError("Revision conflict");
    if (!artifactTransitionAllowed(prior, next))
      throw new BadRequestError("Artifact identity and decision are immutable");
    const value: ArtifactRecord = { ...next, revision: expected + 1 };
    const result = await this.pool.query(
      `UPDATE embody_platform_artifacts SET state=$4,image_digest=$5,retain_until=$6,pinned=$7,purging=$8,revision=$9,document=$10
      WHERE workspace_id=$1 AND artifact_id=$2 AND revision=$3 AND NOT purging`,
      [
        value.workspaceId,
        value.artifactId,
        expected,
        value.state,
        value.imageDigest ?? null,
        value.retainUntil,
        Boolean(value.pinnedBy),
        Boolean(value.purging),
        value.revision,
        value,
      ],
    );
    if (!result.rowCount) throw new ConflictError("Revision conflict");
    return value;
  }
  public async expiredArtifacts(
    now: Date,
    limit: number,
    after?: ArtifactCursor,
  ): Promise<ArtifactRecord[]> {
    const bounded = Math.max(1, Math.min(1000, Math.trunc(limit)));
    // Byte-order collation: the cursor order must not depend on the database locale.
    const order =
      'ORDER BY retain_until, workspace_id COLLATE "C", artifact_id COLLATE "C" LIMIT $2';
    const result = after
      ? await this.pool.query<{ document: ArtifactRecord; purging: boolean }>(
          `SELECT document,purging FROM embody_platform_artifacts WHERE retain_until<=$1 AND NOT pinned
          AND (retain_until, workspace_id COLLATE "C", artifact_id COLLATE "C") > ($3::timestamptz, $4 COLLATE "C", $5 COLLATE "C") ${order}`,
          [now, bounded, after.retainUntil, after.workspaceId, after.artifactId],
        )
      : await this.pool.query<{ document: ArtifactRecord; purging: boolean }>(
          `SELECT document,purging FROM embody_platform_artifacts WHERE retain_until<=$1 AND NOT pinned ${order}`,
          [now, bounded],
        );
    return result.rows.map((row) =>
      row.purging ? { ...row.document, purging: true } : row.document,
    );
  }
  public async artifactKeys(
    workspaceId: string,
    appId: string,
  ): Promise<{ digests: ReadonlySet<string>; artifactIds: ReadonlySet<string> }> {
    const rows = (
      await this.pool.query<{ artifact_id: string; image_digest: string | null }>(
        "SELECT artifact_id,image_digest FROM embody_platform_artifacts WHERE workspace_id=$1 AND app_id=$2",
        [workspaceId, appId],
      )
    ).rows;
    return {
      digests: new Set(rows.flatMap((row) => (row.image_digest ? [row.image_digest] : []))),
      artifactIds: new Set(rows.map((row) => row.artifact_id)),
    };
  }
  public async deleteArtifact(record: ArtifactRecord): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM embody_platform_artifacts WHERE workspace_id=$1 AND artifact_id=$2 AND revision=$3 AND NOT pinned",
      [record.workspaceId, record.artifactId, record.revision],
    );
    return (result.rowCount ?? 0) > 0;
  }
  // M12 deployments. Lock order is always workspace row, then deployment row, then the source or
  // artifact row, so submissions, claims, completions and cancellations cannot deadlock. The wake
  // hook runs inside the transaction before COMMIT: an enqueue failure rolls the write back.
  private async deploymentTransaction<T>(
    work: (client: PoolClient, txid: () => Promise<string>) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const txid = async () =>
        (await client.query<{ txid: string }>("SELECT txid_current()::text AS txid")).rows[0]!.txid;
      const result = await work(client, txid);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  private async lockDeployment(
    client: PoolClient,
    workspaceId: string,
    deploymentId: string,
  ): Promise<DeploymentRecord | undefined> {
    return (
      await client.query<{ document: DeploymentRecord }>(
        "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND deployment_id=$2 FOR UPDATE",
        [workspaceId, deploymentId],
      )
    ).rows[0]?.document;
  }
  private async writeDeployment(
    client: PoolClient,
    next: DeploymentRecord,
    expected: number,
  ): Promise<void> {
    const result = await client.query(
      `UPDATE embody_platform_deployments SET state=$3,due_at=$4,lease_until=$5,cleanup=$6,retain_until=$7,revision=$8,document=$9
      WHERE workspace_id=$1 AND deployment_id=$2 AND revision=$10`,
      [
        next.workspaceId,
        next.deploymentId,
        next.state,
        next.dueAt,
        next.leaseUntil ?? null,
        next.cleanup,
        next.retainUntil,
        next.revision,
        next,
        expected,
      ],
    );
    // Rows are locked FOR UPDATE first, so a miss is a broken invariant, never a lost race.
    if (result.rowCount !== 1) throw new ConflictError("Deployment revision conflict");
  }
  private async catalogDocument(
    client: PoolClient,
    workspaceId: string,
    appId: string,
  ): Promise<CatalogApp | undefined> {
    return (
      await client.query<{ document: CatalogApp }>(
        "SELECT document FROM embody_platform_apps WHERE workspace_id=$1 AND id=$2",
        [workspaceId, appId],
      )
    ).rows[0]?.document;
  }
  public async submitDeployment(
    input: SubmitInput,
    wake: DeploymentWakeHook,
  ): Promise<{ record: DeploymentRecord; replay: boolean }> {
    validateSubmission(input);
    const { submission } = input;
    try {
      return await this.deploymentTransaction(async (client, txid) => {
        // Same per-workspace serialization point as catalog writes, quotas and source admission.
        const workspace = await client.query(
          "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
          [submission.workspaceId],
        );
        if (!workspace.rowCount) throw new DeploymentError("NOT_FOUND");
        const existing =
          (
            await client.query<{ document: DeploymentRecord }>(
              "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2 AND idempotency_key=$3",
              [submission.workspaceId, submission.appId, submission.idempotencyKey],
            )
          ).rows[0]?.document ?? null;
        const source = (
          await client.query<{ document: SourceRecord; purging: boolean; revision: string }>(
            "SELECT document,purging,revision FROM embody_platform_sources WHERE workspace_id=$1 AND upload_id=$2 AND app_id=$3 FOR UPDATE",
            [submission.workspaceId, submission.source.uploadId, submission.appId],
          )
        ).rows[0];
        const usage = (
          await client.query<{ app: number; workspace: number }>(
            `SELECT count(*) FILTER (WHERE app_id=$2)::int AS app, count(*)::int AS workspace
            FROM embody_platform_deployments WHERE workspace_id=$1 AND state NOT IN ('active','failed','cancelled')`,
            [submission.workspaceId, submission.appId],
          )
        ).rows[0]!;
        const decision = decideSubmit({
          existing,
          request: input,
          app: appControl(
            await this.catalogDocument(client, submission.workspaceId, submission.appId),
          ),
          source: source
            ? source.purging
              ? { ...source.document, purging: true }
              : source.document
            : null,
          usage: { activeForApp: usage.app, activeForWorkspace: usage.workspace },
          deploymentId: newDeploymentId(),
        });
        if (decision.replay) return { record: decision.record, replay: true };
        const record: DeploymentRecord = { ...decision.record, revision: 1 };
        // Retention extended to the deployment's (MD15), not pinned: see decideSubmit.
        const retained: SourceRecord = {
          ...decision.source,
          revision: Number(source!.revision) + 1,
        };
        const retain = await client.query(
          `UPDATE embody_platform_sources SET retain_until=$4,revision=$5,document=$6
          WHERE workspace_id=$1 AND upload_id=$2 AND revision=$3 AND NOT purging`,
          [
            retained.workspaceId,
            retained.uploadId,
            source!.revision,
            retained.retainUntil,
            retained.revision,
            retained,
          ],
        );
        if (retain.rowCount !== 1) throw new DeploymentError("INVALID_INPUT");
        await client.query(
          `INSERT INTO embody_platform_deployments(workspace_id,deployment_id,app_id,idempotency_key,state,due_at,lease_until,cleanup,retain_until,revision,document)
          VALUES($1,$2,$3,$4,$5,$6,NULL,false,$7,1,$8)`,
          [
            record.workspaceId,
            record.deploymentId,
            record.appId,
            record.idempotencyKey,
            record.state,
            record.dueAt,
            record.retainUntil,
            record,
          ],
        );
        await wake([wakeFor(record, "submit")!], await txid());
        return { record, replay: false };
      });
    } catch (error) {
      // A concurrent submission with the same key (impossible under the workspace lock) or a
      // colliding random ID: report a retryable conflict, never a partial write.
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError("Deployment identity exists");
      throw error;
    }
  }
  public async submitRollback(
    input: RollbackInput,
    wake: DeploymentWakeHook,
  ): Promise<{ record: DeploymentRecord; replay: boolean }> {
    validateRollback(input);
    try {
      return await this.deploymentTransaction(async (client, txid) => {
        const ws = input.workspaceId;
        // Lock order as for submissions and promotions: workspace, then source, then artifact.
        const workspace = await client.query(
          "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
          [ws],
        );
        if (!workspace.rowCount) throw new DeploymentError("NOT_FOUND");
        const target =
          (
            await client.query<{ document: ReleaseRecord }>(
              "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND app_id=$2 AND release_id=$3",
              [ws, input.appId, input.releaseId],
            )
          ).rows[0]?.document ?? null;
        const origin = target
          ? ((
              await client.query<{ document: DeploymentRecord }>(
                "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND deployment_id=$2",
                [ws, target.deploymentId],
              )
            ).rows[0]?.document ?? null)
          : null;
        const existing =
          (
            await client.query<{ document: DeploymentRecord }>(
              "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2 AND idempotency_key=$3",
              [ws, input.appId, redeployKey(input)],
            )
          ).rows[0]?.document ?? null;
        const source = target?.sourceUploadId
          ? await this.lockSource(client, ws, target.sourceUploadId)
          : undefined;
        const artifact = target
          ? await this.lockArtifact(client, ws, target.artifactId)
          : undefined;
        const usage = (
          await client.query<{ app: number; workspace: number }>(
            `SELECT count(*) FILTER (WHERE app_id=$2)::int AS app, count(*)::int AS workspace
            FROM embody_platform_deployments WHERE workspace_id=$1 AND state NOT IN ('active','failed','cancelled')`,
            [ws, input.appId],
          )
        ).rows[0]!;
        const decision = decideRollback({
          existing,
          request: input,
          app: appControl(await this.catalogDocument(client, ws, input.appId)),
          target,
          origin,
          artifact: artifact ?? null,
          source: source ?? null,
          usage: { activeForApp: usage.app, activeForWorkspace: usage.workspace },
          deploymentId: newDeploymentId(),
        });
        if (decision.replay) return { record: decision.record, replay: true };
        const record: DeploymentRecord = { ...decision.record, revision: 1 };
        await this.writeSourcePin(
          client,
          { ...decision.source, revision: source!.revision + 1 },
          source!.revision,
        );
        await this.writeArtifactPin(
          client,
          { ...decision.artifact, revision: artifact!.revision + 1 },
          artifact!.revision,
        );
        await client.query(
          `INSERT INTO embody_platform_deployments(workspace_id,deployment_id,app_id,idempotency_key,state,due_at,lease_until,cleanup,retain_until,revision,document)
          VALUES($1,$2,$3,$4,$5,$6,NULL,false,$7,1,$8)`,
          [
            record.workspaceId,
            record.deploymentId,
            record.appId,
            record.idempotencyKey,
            record.state,
            record.dueAt,
            record.retainUntil,
            record,
          ],
        );
        await wake([wakeFor(record, "submit")!], await txid());
        return { record, replay: false };
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        throw new ConflictError("Deployment identity exists");
      if (error instanceof ConflictError) throw new DeploymentError("ROLLBACK_INCOMPATIBLE");
      throw error;
    }
  }
  public async releaseForDeployment(
    workspaceId: string,
    appId: string,
    deploymentId: string,
  ): Promise<ReleaseRecord | null> {
    return (
      (
        await this.pool.query<{ document: ReleaseRecord }>(
          "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND app_id=$2 AND deployment_id=$3",
          [workspaceId, appId, deploymentId],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async markCandidateRemoved(
    workspaceId: string,
    appId: string,
    releaseId: string,
    now: Date,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE embody_platform_releases SET document=document || jsonb_build_object('candidateRemovedAt',$4::text)
      WHERE workspace_id=$1 AND app_id=$2 AND release_id=$3 AND NOT (document ? 'candidateRemovedAt')`,
      [workspaceId, appId, releaseId, now.toISOString()],
    );
  }
  public async deployment(
    workspaceId: string,
    appId: string,
    deploymentId: string,
  ): Promise<DeploymentRecord | null> {
    return (
      (
        await this.pool.query<{ document: DeploymentRecord }>(
          "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2 AND deployment_id=$3",
          [workspaceId, appId, deploymentId],
        )
      ).rows[0]?.document ?? null
    );
  }
  public claimDeployment(
    key: { workspaceId: string; appId: string; deploymentId: string },
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<{ decision: ClaimDecision | { kind: "missing" } }> {
    return this.deploymentTransaction(async (client, txid) => {
      const record = await this.lockDeployment(client, key.workspaceId, key.deploymentId);
      if (!record || record.appId !== key.appId) return { decision: { kind: "missing" as const } };
      const decision = decideClaim(record, now, newLeaseToken());
      if (decision.kind === "claimed" || decision.kind === "settled") {
        await this.writeDeployment(client, decision.next, record.revision);
        if (decision.wake) await wake([decision.wake], await txid());
      }
      return { decision };
    });
  }
  private async lockArtifact(
    client: PoolClient,
    workspaceId: string,
    artifactId: string,
  ): Promise<ArtifactRecord | undefined> {
    const row = (
      await client.query<{ document: ArtifactRecord; purging: boolean; revision: string }>(
        "SELECT document,purging,revision FROM embody_platform_artifacts WHERE workspace_id=$1 AND artifact_id=$2 FOR UPDATE",
        [workspaceId, artifactId],
      )
    ).rows[0];
    return row
      ? {
          ...row.document,
          ...(row.purging ? { purging: true } : {}),
          revision: Number(row.revision),
        }
      : undefined;
  }
  private async lockSource(
    client: PoolClient,
    workspaceId: string,
    uploadId: string,
  ): Promise<SourceRecord | undefined> {
    const row = (
      await client.query<{ document: SourceRecord; purging: boolean; revision: string }>(
        "SELECT document,purging,revision FROM embody_platform_sources WHERE workspace_id=$1 AND upload_id=$2 FOR UPDATE",
        [workspaceId, uploadId],
      )
    ).rows[0];
    return row
      ? {
          ...row.document,
          ...(row.purging ? { purging: true } : {}),
          revision: Number(row.revision),
        }
      : undefined;
  }
  /** CAS write of an artifact's pin and retention; the column mirrors `pinnedBy`. */
  private async writeArtifactPin(
    client: PoolClient,
    next: ArtifactRecord,
    expected: number,
  ): Promise<void> {
    const result = await client.query(
      `UPDATE embody_platform_artifacts SET pinned=$3,retain_until=$4,revision=$5,document=$6
      WHERE workspace_id=$1 AND artifact_id=$2 AND revision=$7 AND state='admitted' AND NOT purging`,
      [
        next.workspaceId,
        next.artifactId,
        next.pinnedBy !== undefined,
        next.retainUntil,
        next.revision,
        next,
        expected,
      ],
    );
    if (result.rowCount !== 1) throw new ConflictError("Artifact revision conflict");
  }
  /** CAS write of a source's pin and retention; the column mirrors `pinnedBy`. */
  private async writeSourcePin(
    client: PoolClient,
    next: SourceRecord,
    expected: number,
  ): Promise<void> {
    const result = await client.query(
      `UPDATE embody_platform_sources SET pinned=$3,retain_until=$4,revision=$5,document=$6
      WHERE workspace_id=$1 AND upload_id=$2 AND revision=$7 AND NOT purging`,
      [
        next.workspaceId,
        next.uploadId,
        next.pinnedBy !== undefined,
        next.retainUntil,
        next.revision,
        next,
        expected,
      ],
    );
    if (result.rowCount !== 1) throw new ConflictError("Source revision conflict");
  }
  public completeDeployment(
    fence: CompletionFence,
    outcome: StageOutcome,
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<DeploymentRecord> {
    return this.deploymentTransaction(async (client, txid) => {
      if (outcome.kind === "promote") {
        // Promotion writes the catalog: take the workspace lock first (lock order).
        const workspace = await client.query(
          "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
          [fence.workspaceId],
        );
        if (!workspace.rowCount) throw new StaleDeploymentError();
      }
      const record = await this.lockDeployment(client, fence.workspaceId, fence.deploymentId);
      if (!record) throw new StaleDeploymentError();
      const app = await this.catalogDocument(client, fence.workspaceId, fence.appId);
      let applied = outcome;
      let artifact: ArtifactRecord | undefined;
      let source: SourceRecord | undefined;
      if (outcome.kind === "promote") {
        // Lock order: workspace, deployment, artifact, source, then the replaced release's rows.
        artifact = record.artifactId
          ? await this.lockArtifact(client, record.workspaceId, record.artifactId)
          : undefined;
        let refusal: string | null = null;
        if (!promotableArtifact(record, artifact)) refusal = "ARTIFACT_MISSING";
        else {
          source = await this.lockSource(
            client,
            record.workspaceId,
            record.submission.source.uploadId,
          );
          if (!releaseSourceUsable(record, source)) refusal = "SOURCE_MISSING";
        }
        const invalid =
          !refusal && app
            ? registrationRefusal(record, app, outcome.registration, (registration) =>
                validateRegistration(registration, this.policy),
              )
            : null;
        if (refusal) applied = { kind: "fail", code: "DEPENDENCY_UNAVAILABLE", reason: refusal };
        else if (invalid) applied = { kind: "fail", code: "CHECK_FAILED", reason: invalid };
      }
      const decision = decideComplete({
        record,
        fence,
        outcome: applied,
        app: appControl(app),
        now,
      });
      if (decision.promote) {
        const ws = record.workspaceId;
        const release = promotedRelease(
          record,
          artifact!,
          decision.promote,
          recipeSchemaVersion(artifact!.recipe),
          now,
          // The workspace lock serializes promotions, so no two releases get one number.
          (
            await client.query<{ next: number }>(
              "SELECT coalesce(max((document->>'appVersion')::int),0)+1 AS next FROM embody_platform_releases WHERE workspace_id=$1 AND app_id=$2",
              [ws, record.appId],
            )
          ).rows[0]!.next,
        );
        // The release it replaces drains, then stays a rollback target for 30 days; what it
        // pinned goes back to the ordinary retention sweeps (M13 step 4, M12 re-review N1).
        if (app!.activeRelease && app!.activeRelease !== release.releaseId) {
          const prior = (
            await client.query<{ document: ReleaseRecord }>(
              "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND release_id=$2 FOR UPDATE",
              [ws, app!.activeRelease],
            )
          ).rows[0]?.document;
          if (prior) {
            await client.query(
              "UPDATE embody_platform_releases SET document=$3 WHERE workspace_id=$1 AND release_id=$2",
              [ws, prior.releaseId, replacedRelease(prior, now)],
            );
            const priorArtifact =
              prior.artifactId === artifact!.artifactId
                ? artifact
                : await this.lockArtifact(client, ws, prior.artifactId);
            const freed =
              priorArtifact && !priorArtifact.purging
                ? releasedPin(priorArtifact, prior.releaseId, now)
                : null;
            if (freed && priorArtifact) {
              const next = { ...freed, revision: priorArtifact.revision + 1 };
              await this.writeArtifactPin(client, next, priorArtifact.revision);
              if (next.artifactId === artifact!.artifactId) artifact = next;
            }
            // Releases promoted before M13 name their source only through their deployment
            // (an immutable submission: read without a lock).
            const upload =
              prior.sourceUploadId ??
              (
                await client.query<{ document: DeploymentRecord }>(
                  "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND deployment_id=$2",
                  [ws, prior.deploymentId],
                )
              ).rows[0]?.document.submission.source.uploadId;
            const priorSource =
              upload === undefined
                ? undefined
                : upload === source!.uploadId
                  ? source
                  : await this.lockSource(client, ws, upload);
            const kept =
              priorSource && !priorSource.purging
                ? releasedPin(priorSource, prior.releaseId, now)
                : null;
            if (kept && priorSource) {
              const next = { ...kept, revision: priorSource.revision + 1 };
              await this.writeSourcePin(client, next, priorSource.revision);
              if (next.uploadId === source!.uploadId) source = next;
            }
          }
        }
        await client.query(
          `INSERT INTO embody_platform_releases(workspace_id,release_id,app_id,deployment_id,artifact_id,created_at,document)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            ws,
            release.releaseId,
            release.appId,
            release.deploymentId,
            release.artifactId,
            release.createdAt,
            release,
          ],
        );
        // Route, manifest, active release and generation in one row: every gateway's next
        // snapshot sees the old pair or the new pair, never a mix (M13.a).
        const promoted = promotedCatalog(app!, release, decision.promote.generation);
        // CAS on the generation read under the workspace lock (canPromote already compared it).
        const pointer = await client.query(
          `UPDATE embody_platform_apps SET document=$3 WHERE workspace_id=$1 AND id=$2 AND (document->>'generation')::bigint=$4`,
          [ws, record.appId, promoted, app!.generation],
        );
        if (pointer.rowCount !== 1) throw new ConflictError("App generation conflict");
        await client.query(
          "UPDATE embody_platform_workspaces SET revision=revision+1 WHERE id=$1",
          [ws],
        );
        await this.writeArtifactPin(
          client,
          { ...artifact!, pinnedBy: release.releaseId, revision: artifact!.revision + 1 },
          artifact!.revision,
        );
        await this.writeSourcePin(
          client,
          { ...source!, pinnedBy: release.releaseId, revision: source!.revision + 1 },
          source!.revision,
        );
      }
      await this.writeDeployment(client, decision.next, record.revision);
      if (decision.wake) await wake([decision.wake], await txid());
      return decision.next;
    });
  }
  public cancelDeployment(
    key: { workspaceId: string; appId: string; deploymentId: string },
    cancellationFence: number,
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<{ record: DeploymentRecord; changed: boolean }> {
    return this.deploymentTransaction(async (client, txid) => {
      const record = await this.lockDeployment(client, key.workspaceId, key.deploymentId);
      if (!record || record.appId !== key.appId) throw new DeploymentError("NOT_FOUND");
      const decision = decideCancel(record, cancellationFence, now);
      if (!decision.changed) return { record, changed: false };
      await this.writeDeployment(client, decision.next, record.revision);
      if (decision.wake) await wake([decision.wake], await txid());
      return { record: decision.next, changed: true };
    });
  }
  public finishCleanup(
    key: { workspaceId: string; appId: string; deploymentId: string },
    epoch: number,
    done: boolean,
    now: Date,
    wake: DeploymentWakeHook,
  ): Promise<void> {
    return this.deploymentTransaction(async (client, txid) => {
      const record = await this.lockDeployment(client, key.workspaceId, key.deploymentId);
      if (!record || record.appId !== key.appId) return;
      const decision = decideCleanup(record, epoch, done, now);
      if (!decision) return;
      await this.writeDeployment(client, decision.next, record.revision);
      if (decision.wake) await wake([decision.wake], await txid());
    });
  }
  public async appStatus(workspaceId: string, appId: string): Promise<AppControl | null> {
    return appControl(
      (
        await this.pool.query<{ document: CatalogApp }>(
          "SELECT document FROM embody_platform_apps WHERE workspace_id=$1 AND id=$2",
          [workspaceId, appId],
        )
      ).rows[0]?.document,
    );
  }
  public async release(
    workspaceId: string,
    appId: string,
    releaseId: string,
  ): Promise<ReleaseRecord | null> {
    return (
      (
        await this.pool.query<{ document: ReleaseRecord }>(
          "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND app_id=$2 AND release_id=$3",
          [workspaceId, appId, releaseId],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async releaseHistory(
    workspaceId: string,
    appId: string,
    limit: number,
  ): Promise<readonly ReleaseRecord[]> {
    return (
      await this.pool.query<{ document: ReleaseRecord }>(
        "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND app_id=$2 ORDER BY (document->>'appVersion')::int DESC NULLS LAST, created_at DESC LIMIT $3",
        [workspaceId, appId, limit],
      )
    ).rows.map((row) => row.document);
  }
  public async overdueDeployments(
    now: Date,
    limit: number,
    workspaceId?: string,
  ): Promise<readonly DeploymentRecord[]> {
    const cutoff = new Date(now.getTime() - DEPLOYMENT_LIMITS.recoveryGraceMs);
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = (
      await this.pool.query<{ document: DeploymentRecord }>(
        `SELECT document FROM embody_platform_deployments
        WHERE (state NOT IN ('active','failed','cancelled') OR cleanup) AND due_at<$1
          AND (lease_until IS NULL OR lease_until<$1) AND ($3::text IS NULL OR workspace_id=$3)
        ORDER BY due_at LIMIT $2`,
        [cutoff, bounded, workspaceId ?? null],
      )
    ).rows;
    return rows.map((row) => row.document).filter((record) => isOverdue(record, now));
  }
  public async transactionStatus(
    txid: string,
  ): Promise<"in-progress" | "committed" | "aborted" | "unknown"> {
    if (!/^\d{1,20}$/.test(txid)) return "unknown";
    const status = (
      await this.pool.query<{ status: string | null }>("SELECT txid_status($1::bigint) AS status", [
        txid,
      ])
    ).rows[0]?.status;
    return status === "in progress"
      ? "in-progress"
      : status === "committed" || status === "aborted"
        ? status
        : "unknown";
  }
  // M15 lifecycle, secrets, logs and the emergency stop. Lock order as for promotions:
  // workspace, then deployments, then artifacts and sources, then secrets.
  public changeLifecycle(
    input: LifecycleInput,
    wake: DeploymentWakeHook,
  ): Promise<LifecycleResult> {
    validateLifecycle(input);
    return this.deploymentTransaction(async (client, txid) => {
      const ws = input.workspaceId;
      const workspace = await client.query(
        "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
        [ws],
      );
      if (!workspace.rowCount) throw new DeploymentError("NOT_FOUND");
      const prior = await this.catalogDocument(client, ws, input.appId);
      if (decideLifecycle(prior, input) === "replay") {
        const receipt =
          prior!.state === "deleted" ? await this.deletionReceipt(ws, input.appId) : null;
        return { app: prior!, changed: false, cancelled: [], ...(receipt ? { receipt } : {}) };
      }
      const app = prior!;
      const operation = input.operation;
      const wakes = [];
      const cancelled: string[] = [];
      const records = (
        await client.query<{ document: DeploymentRecord }>(
          "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2 AND (state NOT IN ('active','failed','cancelled') OR state='active') ORDER BY deployment_id FOR UPDATE",
          [ws, input.appId],
        )
      ).rows.map((row) => row.document);
      for (const record of records) {
        if (operation === "enable") break;
        const fenced = fencedDeployment(record, operation, input.now);
        const cleanup =
          !fenced && operation === "delete" ? deletionCleanup(record, input.now) : null;
        const next = fenced?.next ?? cleanup?.next;
        if (!next) continue;
        await this.writeDeployment(client, next, record.revision);
        if (fenced) cancelled.push(record.deploymentId);
        const due = fenced?.wake ?? cleanup?.wake;
        if (due) wakes.push(due);
      }
      const catalog = lifecycleCatalog(app, operation);
      const next: CatalogApp = {
        ...catalog,
        revision: app.revision + 1,
        generation: app.generation + 1,
        lifecycleFence: nextLifecycleFence(app, catalog),
      };
      let receipt: AppDeletionReceipt | undefined;
      if (operation === "delete") {
        receipt = deletionReceipt(app, input, next.lifecycleFence ?? 0, cancelled);
        const at = input.now.toISOString();
        for (const release of (
          await client.query<{ document: ReleaseRecord }>(
            "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND app_id=$2 FOR UPDATE",
            [ws, input.appId],
          )
        ).rows)
          await client.query(
            "UPDATE embody_platform_releases SET document=$3 WHERE workspace_id=$1 AND release_id=$2",
            [ws, release.document.releaseId, deletedRelease(release.document, input.now)],
          );
        for (const table of ["artifacts", "sources"] as const)
          await client.query(
            `UPDATE embody_platform_${table} t SET pinned=false, retain_until=least(t.retain_until,$3::timestamptz), revision=t.revision+1,
              document=(t.document - 'pinnedBy') || jsonb_build_object('retainUntil',
                to_char(least(t.retain_until,$3::timestamptz) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'revision', t.revision+1)
            WHERE t.workspace_id=$1 AND t.app_id=$2 AND NOT t.purging`,
            [ws, input.appId, at],
          );
        for (const row of (
          await client.query<{ document: SecretRecord; revision: string }>(
            "SELECT document,revision FROM embody_platform_secrets WHERE workspace_id=$1 AND app_id=$2 FOR UPDATE",
            [ws, input.appId],
          )
        ).rows) {
          const revoked = revokedForDeletion(row.document, input.now);
          await client.query(
            "UPDATE embody_platform_secrets SET revision=$4,document=$5 WHERE workspace_id=$1 AND app_id=$2 AND name=$3",
            [ws, input.appId, revoked.name, revoked.revision, revoked],
          );
        }
        await client.query(
          "INSERT INTO embody_platform_app_deletions(workspace_id,app_id,document) VALUES($1,$2,$3)",
          [ws, input.appId, receipt],
        );
      }
      const pointer = await client.query(
        `UPDATE embody_platform_apps SET document=$3 WHERE workspace_id=$1 AND id=$2 AND (document->>'revision')::bigint=$4`,
        [ws, input.appId, next, app.revision],
      );
      if (pointer.rowCount !== 1) throw new ConflictError("App revision conflict");
      await client.query("UPDATE embody_platform_workspaces SET revision=revision+1 WHERE id=$1", [
        ws,
      ]);
      if (wakes.length) await wake(wakes, await txid());
      return { app: next, changed: true, cancelled, ...(receipt ? { receipt } : {}) };
    });
  }
  public async deletionReceipt(
    workspaceId: string,
    appId: string,
  ): Promise<AppDeletionReceipt | null> {
    return (
      (
        await this.pool.query<{ document: AppDeletionReceipt }>(
          "SELECT document FROM embody_platform_app_deletions WHERE workspace_id=$1 AND app_id=$2",
          [workspaceId, appId],
        )
      ).rows[0]?.document ?? null
    );
  }
  public async secrets(workspaceId: string, appId: string): Promise<readonly SecretRecord[]> {
    return (
      await this.pool.query<{ document: SecretRecord }>(
        "SELECT document FROM embody_platform_secrets WHERE workspace_id=$1 AND app_id=$2 ORDER BY name",
        [workspaceId, appId],
      )
    ).rows.map((row) => row.document);
  }
  public putSecretVersion(
    input: Parameters<ManagementStore["putSecretVersion"]>[0],
  ): Promise<SecretRecord> {
    id(input.workspaceId);
    return this.deploymentTransaction(async (client) => {
      const workspace = await client.query(
        "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
        [input.workspaceId],
      );
      if (!workspace.rowCount) throw new DeploymentError("NOT_FOUND");
      const app = await this.catalogDocument(client, input.workspaceId, input.appId);
      if (!app || app.state === "deleted") throw new DeploymentError("NOT_FOUND");
      const rows = (
        await client.query<{ document: SecretRecord }>(
          "SELECT document FROM embody_platform_secrets WHERE workspace_id=$1 AND app_id=$2 FOR UPDATE",
          [input.workspaceId, input.appId],
        )
      ).rows.map((row) => row.document);
      const prior = rows.find((record) => record.name === input.name);
      const next = decideSecretWrite(prior, input, rows.length);
      await client.query(
        `INSERT INTO embody_platform_secrets(workspace_id,app_id,name,revision,document) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(workspace_id,app_id,name) DO UPDATE SET revision=EXCLUDED.revision,document=EXCLUDED.document`,
        [input.workspaceId, input.appId, input.name, next.revision, next],
      );
      return next;
    });
  }
  public revokeSecretVersion(
    input: Parameters<ManagementStore["revokeSecretVersion"]>[0],
  ): Promise<SecretRecord> {
    id(input.workspaceId);
    return this.deploymentTransaction(async (client) => {
      // The workspace lock orders this against submissions and promotions, which read the
      // references this check depends on.
      const workspace = await client.query(
        "SELECT id FROM embody_platform_workspaces WHERE id=$1 FOR UPDATE",
        [input.workspaceId],
      );
      if (!workspace.rowCount) throw new DeploymentError("NOT_FOUND");
      const app = await this.catalogDocument(client, input.workspaceId, input.appId);
      if (!app || app.state === "deleted") throw new DeploymentError("NOT_FOUND");
      const record = (
        await client.query<{ document: SecretRecord }>(
          "SELECT document FROM embody_platform_secrets WHERE workspace_id=$1 AND app_id=$2 AND name=$3 FOR UPDATE",
          [input.workspaceId, input.appId, input.name],
        )
      ).rows[0]?.document;
      const active = app.activeRelease
        ? (
            await client.query<{ document: ReleaseRecord }>(
              "SELECT document FROM embody_platform_releases WHERE workspace_id=$1 AND release_id=$2",
              [input.workspaceId, app.activeRelease],
            )
          ).rows[0]?.document
        : undefined;
      const running = (
        await client.query<{ document: DeploymentRecord }>(
          "SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2 AND state NOT IN ('active','failed','cancelled')",
          [input.workspaceId, input.appId],
        )
      ).rows.map((row) => row.document);
      const references = [
        ...(active?.manifest.secretReferences ?? []),
        ...running.flatMap((d) => d.submission.secretReferences),
      ];
      const { next, changed } = decideRevoke(
        record,
        input.secretVersion,
        referencedVersions(references, input.name),
        input.now,
      );
      if (changed)
        await client.query(
          "UPDATE embody_platform_secrets SET revision=$4,document=$5 WHERE workspace_id=$1 AND app_id=$2 AND name=$3",
          [input.workspaceId, input.appId, input.name, next.revision, next],
        );
      return next;
    });
  }
  public async confirmSecretDisabled(
    workspaceId: string,
    appId: string,
    name: string,
    secretVersion: number,
  ): Promise<void> {
    await this.deploymentTransaction(async (client) => {
      const record = (
        await client.query<{ document: SecretRecord }>(
          "SELECT document FROM embody_platform_secrets WHERE workspace_id=$1 AND app_id=$2 AND name=$3 FOR UPDATE",
          [workspaceId, appId, name],
        )
      ).rows[0]?.document;
      if (!record) return;
      const next = markDisabled(record, secretVersion);
      await client.query(
        "UPDATE embody_platform_secrets SET revision=$4,document=$5 WHERE workspace_id=$1 AND app_id=$2 AND name=$3",
        [workspaceId, appId, name, next.revision, next],
      );
    });
  }
  public async appLogs(query: LogQuery): Promise<readonly LogEntry[]> {
    id(query.workspaceId);
    const limit = LOG_LIMIT(query.limit) + 1;
    const aliases = [query.appId, ...(query.aliases ?? [])];
    const before = query.before?.time ?? null;
    // Indexed, bounded reads of this workspace's own rows: no provider query is ever made.
    // Cursor timestamps carry whole milliseconds while PostgreSQL stores microseconds: bound by
    // the end of the cursor's millisecond (`< before + 1 ms`) so siblings in the same ms are
    // returned and tie-broken by `olderThan`.
    const requests =
      query.deploymentId !== undefined
        ? []
        : (
            await this.pool.query<{ document: AuditRecord; admitted: string }>(
              `SELECT document, to_char(admitted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS admitted
              FROM embody_platform_audit WHERE workspace_id=$1 AND document->>'appId' = ANY($2::text[])
                AND admitted_at >= $3::timestamptz
                AND ($4::timestamptz IS NULL OR admitted_at < $4::timestamptz + interval '1 millisecond')
                AND ($5::text IS NULL OR request_id = $5)
              ORDER BY admitted_at DESC, request_id DESC LIMIT $6`,
              [
                query.workspaceId,
                aliases,
                query.since,
                before,
                query.requestId ?? null,
                limit + 50,
              ],
            )
          ).rows
            .map((row) => requestEntry(row.document, row.admitted))
            .filter((entry): entry is LogEntry => entry !== null);
    const deployments =
      query.requestId !== undefined
        ? []
        : (
            await this.pool.query<{ document: DeploymentRecord }>(
              `SELECT document FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2
                AND document->>'updatedAt' >= $3 AND ($4::text IS NULL OR document->>'updatedAt' <= $4)
                AND ($5::text IS NULL OR deployment_id = $5)
              ORDER BY document->>'updatedAt' DESC LIMIT $6`,
              [
                query.workspaceId,
                query.appId,
                query.since,
                before,
                query.deploymentId ?? null,
                limit + 50,
              ],
            )
          ).rows.map((row) => deploymentEntry(row.document));
    return [...requests, ...deployments]
      .filter((entry) => olderThan(entry, query.before) && logFilter(query, entry))
      .sort(newestFirst)
      .slice(0, limit);
  }
  public async appServices(workspaceId: string, appId: string): Promise<readonly AppService[]> {
    id(workspaceId);
    return (
      await this.pool.query<{ deployment: string; service: string }>(
        `SELECT document->>'deploymentId' AS deployment, document->'candidate'->>'service' AS service
        FROM embody_platform_deployments WHERE workspace_id=$1 AND app_id=$2
          AND document->'candidate'->>'service' IS NOT NULL
        ORDER BY document->>'updatedAt' DESC LIMIT $3`,
        [workspaceId, appId, MAX_APP_SERVICES],
      )
    ).rows.map((row) => ({ deploymentId: row.deployment, service: row.service }));
  }
  public async auditLog(query: AuditQuery): Promise<readonly AuditEntry[]> {
    id(query.workspaceId);
    const limit = LOG_LIMIT(query.limit) + 1;
    const aliases = [query.appId, ...(query.aliases ?? [])];
    const before = query.before?.time ?? null;
    // The filters run in SQL so a busy app's page is not starved by other actors' rows.
    const rows = (
      await this.pool.query<{ document: AuditRecord; admitted: string }>(
        `SELECT document, to_char(admitted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS admitted
        FROM embody_platform_audit WHERE workspace_id=$1 AND document->>'appId' = ANY($2::text[])
          AND admitted_at >= $3::timestamptz
          AND ($4::timestamptz IS NULL OR admitted_at < $4::timestamptz + interval '1 millisecond')
          AND ($5::text IS NULL OR document->>'actorId' = $5 OR document->>'subjectId' = $5)
          AND ($6::text IS NULL OR (CASE WHEN document->>'outcome' = 'failure' AND document->>'errorCode' = 'FORBIDDEN' THEN 'denied' ELSE document->>'outcome' END) = $6)
          AND ($7::text IS NULL OR request_id = $7)
        ORDER BY admitted_at DESC, request_id DESC LIMIT $8`,
        [
          query.workspaceId,
          aliases,
          query.since,
          before,
          query.actorId ?? null,
          query.outcome ?? null,
          query.requestId ?? null,
          limit + 50,
        ],
      )
    ).rows;
    return rows
      .map((row) => auditEntry(row.document, row.admitted))
      .filter((entry): entry is AuditEntry => entry !== null && auditFilter(query, entry))
      .sort((a, b) =>
        newestFirst({ time: a.time, id: a.requestId }, { time: b.time, id: b.requestId }),
      )
      .slice(0, limit);
  }
  public async setStop(
    scope: StopScope,
    stopped: boolean,
    actor: string,
    now: Date,
  ): Promise<void> {
    validateStopScope(scope);
    if (stopped)
      await this.pool.query(
        "INSERT INTO embody_platform_stops(scope,document) VALUES($1,$2) ON CONFLICT(scope) DO UPDATE SET document=EXCLUDED.document",
        [scope, { actor, at: now.toISOString() }],
      );
    else await this.pool.query("DELETE FROM embody_platform_stops WHERE scope=$1", [scope]);
  }
  public async stopped(workspaceId: string): Promise<boolean> {
    return (
      (
        await this.pool.query<{ stopped: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM embody_platform_stops WHERE scope IN ('global',$1)) AS stopped",
          [workspaceId],
        )
      ).rows[0]?.stopped ?? false
    );
  }
  public close(): Promise<void> {
    return (this.closing ??= this.pool.end());
  }
}
