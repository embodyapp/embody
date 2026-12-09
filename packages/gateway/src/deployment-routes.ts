import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ConflictError,
  UnauthenticatedError,
  type EmbodyErrorCode,
  type Principal,
} from "@embody/core";
import {
  AppManagementSchema,
  DeploymentSubmissionSchema,
  HOSTED_PROFILE,
  hasPermission,
  publicError,
  RELEASE_HISTORY_LIMIT,
  submissionFingerprint,
  type Permission,
} from "@embody/cloud-contracts";
import type { TaskQueue } from "@embody/host";
import { DispatchRateLimitedError, recordDenied, type AuditRecord } from "./dispatch.js";
import type { GatewayStore } from "./store.js";
import {
  verifySubmissionSource,
  type SourceRequestContext,
  type SourceStore,
} from "./source-admission.js";
import {
  DEPLOYMENT_LIMITS,
  DeploymentError,
  appControl,
  deploymentStatus,
  type DeploymentStore,
  type DeploymentTaskBody,
  type PublicErrorCode,
} from "./deployment.js";
import { deploymentWakeHook, reconcileDeployments } from "./deployment-controller.js";
import { currentReferences, resolveReferences, type ManagementStore } from "./management.js";
import {
  registerManagementRoutes,
  type BuildLogReader,
  type LogRouteOptions,
  type SecretRouteOptions,
} from "./management-routes.js";
import { rollbackSpan } from "./conversion-policy.js";

export interface DeploymentRouteOptions {
  /** M15 customer secrets; absent means the secret routes are not served. */
  readonly secrets?: SecretRouteOptions;
  /** M15 bounded, redacted build logs of one deployment attempt; absent means not served. */
  readonly buildLogs?: BuildLogReader;
  /** Runtime logs from the provider merged into `GET …/logs`; absent means platform records only. */
  readonly logs?: LogRouteOptions;
  /** Defaults to the workspace gateway store when it implements DeploymentStore. */
  readonly store?: DeploymentStore & ManagementStore & Pick<SourceStore, "source">;
  /** The controller queue; tasks target the deployment worker, never the gateway. */
  readonly queue: TaskQueue<DeploymentTaskBody>;
  readonly storageTimeoutMs?: number;
}

const STATUS: Record<PublicErrorCode, number> = {
  INVALID_INPUT: 400,
  UNSUPPORTED_PROFILE: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  STALE_GENERATION: 409,
  CANCELLED: 409,
  LIMIT_EXCEEDED: 429,
  BUILD_FAILED: 409,
  CHECK_FAILED: 409,
  DEPENDENCY_UNAVAILABLE: 503,
  ROLLBACK_INCOMPATIBLE: 409,
  SUSPENDED: 403,
  SECRET_IN_USE: 409,
};
const AUDIT_CODE: Partial<Record<PublicErrorCode, EmbodyErrorCode>> = {
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  IDEMPOTENCY_CONFLICT: "CONFLICT",
  STALE_GENERATION: "CONFLICT",
  LIMIT_EXCEEDED: "RATE_LIMITED",
  DEPENDENCY_UNAVAILABLE: "DEPENDENCY_ERROR",
  ROLLBACK_INCOMPATIBLE: "CONFLICT",
  SUSPENDED: "FORBIDDEN",
  SECRET_IN_USE: "CONFLICT",
};
export function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new DeploymentError("DEPENDENCY_UNAVAILABLE")), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}
/** Store, queue and provider failures surface as one fixed retryable error. */
export const opaque = (error: unknown): never => {
  if (error instanceof DeploymentError) throw error;
  throw new DeploymentError("DEPENDENCY_UNAVAILABLE");
};

/**
 * M12 management routes. Order on every request: authenticate (workspace hook) → exact app grant
 * → durable quota/audit admission → store. Submission commits the deployment, its idempotency
 * binding, the source retention and the first controller task in one transaction and returns at
 * once (202, or 200 for a replay) without waiting for any build. Requests also run bounded MD12
 * recovery for the workspace's overdue deployments; it never fails or delays the request beyond
 * two seconds.
 */
export function registerDeploymentRoutes(
  app: FastifyInstance,
  deps: {
    current: () => SourceRequestContext;
    admission: Pick<GatewayStore, "admit" | "complete">;
    store: DeploymentStore & ManagementStore & Pick<SourceStore, "source">;
    queue: TaskQueue<DeploymentTaskBody>;
    clock: { now(): Date };
    storageTimeoutMs?: number;
    secrets?: SecretRouteOptions;
    buildLogs?: BuildLogReader;
    logs?: LogRouteOptions;
  },
): void {
  const timeout = deps.storageTimeoutMs ?? 10_000;
  const wake = deploymentWakeHook(deps.queue);
  const prefix = "/v1/workspaces/:workspace/apps/:app";
  const fail = (reply: FastifyReply, code: PublicErrorCode, detail?: string) =>
    reply.status(STATUS[code]).send({ error: publicError(code, detail) });
  /**
   * `mutation`: refused while an operator emergency stop covers the workspace (reads, logs,
   * cancellation, disable and revocation stay available). `allowDeleted`: delete replays and the
   * deletion receipt still answer for a deleted app.
   */
  // The gateway's own request ID (set by its first `onRequest` hook) and pending denial records,
  // which are written before the refusal is sent.
  const requestIds = new WeakMap<FastifyRequest, string>();
  const denials = new WeakMap<FastifyRequest, Promise<void>>();
  app.addHook("onRequest", (request, reply, done) => {
    const id = reply.getHeader("x-request-id");
    if (typeof id === "string") requestIds.set(request, id);
    done();
  });
  app.addHook("onSend", async (request, _reply, payload) => {
    await denials.get(request);
    return payload;
  });
  const authorize = (
    request: FastifyRequest,
    permission: Permission,
    options: { readonly mutation?: boolean; readonly allowDeleted?: boolean } = {},
  ) => {
    const { workspace, app: appId } = request.params as { workspace: string; app: string };
    const { credential, catalog, principal, suspended } = deps.current();
    if (credential.workspaceId !== workspace) throw new UnauthenticatedError();
    const grants = credential.grants.filter(
      (grant) => grant.workspaceId === workspace && grant.appId === appId,
    );
    const target = catalog.find(
      (entry) => entry.appId === appId && (options.allowDeleted || entry.state !== "deleted"),
    );
    // Do not reveal apps the caller holds no grant for.
    if (!grants.length || !target) throw new DeploymentError("NOT_FOUND");
    // Logs card: refusals of a caller who holds a grant for this app are audited (the denial
    // is awaited by the error path below, never by a successful request).
    const deny = (code: "FORBIDDEN" | "SUSPENDED") => {
      denials.set(
        request,
        recordDenied(deps.admission, {
          requestId: requestIds.get(request) ?? String(request.id),
          orgId: workspace,
          appId,
          target: permission,
          actorId: principal.actorId,
          ...(principal.delegation
            ? {
                subjectId: principal.delegation.subjectId,
                ...(principal.delegation.client ? { client: principal.delegation.client } : {}),
              }
            : {}),
          surface: "http",
          outcome: "failure",
          errorCode: "FORBIDDEN",
          durationMs: 0,
        }),
      );
      return new DeploymentError(code);
    };
    if (
      !grants.some((grant) => hasPermission(grant, { workspaceId: workspace, appId }, permission))
    )
      throw deny("FORBIDDEN");
    if (options.mutation && suspended) throw deny("SUSPENDED");
    return { workspace, appId, principal, target };
  };
  const recover = async (workspace: string) => {
    const now = deps.clock.now();
    await deadline(
      deps.store
        .overdueDeployments(now, DEPLOYMENT_LIMITS.recoveryBatch, workspace)
        .then((overdue) => reconcileDeployments(deps.queue, overdue, now)),
      2_000,
    ).catch(() => undefined);
  };
  const audited = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    scope: { workspace: string; appId: string; principal: Principal },
    target: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const started = Date.now();
    const base = {
      requestId: String(reply.getHeader("x-request-id") ?? request.id),
      orgId: scope.workspace,
      appId: scope.appId,
      target,
      actorId: scope.principal.actorId,
      ...(scope.principal.delegation
        ? {
            subjectId: scope.principal.delegation.subjectId,
            ...(scope.principal.delegation.client
              ? { client: scope.principal.delegation.client }
              : {}),
          }
        : {}),
      surface: "http" as const,
    };
    try {
      await deps.admission.admit({ ...base, outcome: "unknown", durationMs: 0 });
    } catch (error) {
      if (error instanceof DispatchRateLimitedError) {
        reply.header("retry-after", String(error.retryAfterSeconds));
        throw new DeploymentError("LIMIT_EXCEEDED");
      }
      throw new DeploymentError("DEPENDENCY_UNAVAILABLE");
    }
    let record: AuditRecord = { ...base, outcome: "failure", durationMs: 0 };
    try {
      const result = await work();
      record = { ...base, outcome: "success", durationMs: Date.now() - started };
      return result;
    } catch (error) {
      const code = error instanceof DeploymentError ? error.code : undefined;
      record = {
        ...base,
        outcome: "failure",
        errorCode: code ? (AUDIT_CODE[code] ?? "VALIDATION_ERROR") : "INTERNAL_ERROR",
        durationMs: Date.now() - started,
      };
      throw error;
    } finally {
      await deadline(deps.admission.complete(record), 5_000).catch(() => undefined);
    }
  };
  const routeOptions = {
    bodyLimit: HOSTED_PROFILE.maxSubmissionBytes,
    errorHandler: (
      error: Error & { statusCode?: number; code?: string },
      _request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      if (error instanceof DeploymentError) return fail(reply, error.code, error.detail);
      if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE")
        return reply.status(413).send({ error: publicError("LIMIT_EXCEEDED") });
      if (
        error.code?.startsWith("FST_ERR_CTP_") ||
        error.statusCode === 400 ||
        error.statusCode === 415
      )
        return reply
          .status(error.statusCode === 415 ? 415 : 400)
          .send({ error: publicError("INVALID_INPUT") });
      throw error; // Authentication and unexpected errors use the gateway envelope.
    },
  };
  /**
   * Rolling back over records converted since the target needs a decision about the data:
   * `reverse` (the live release's `down` functions; records written since are kept) or
   * `snapshot` (the data as it was before the first conversion since the target; everything
   * written since is lost and must be confirmed). Without one, `reverse` is the default when
   * every conversion can be reversed, and the request is refused otherwise, saying what to do.
   */
  const planRollback = async (
    workspace: string,
    appId: string,
    releaseId: string,
    wanted: "reverse" | "snapshot" | undefined,
    confirmed: boolean,
  ): Promise<{ mode?: "reverse" | "snapshot"; snapshotId?: string }> => {
    const refuse = (detail: string): never => {
      throw new DeploymentError("ROLLBACK_INCOMPATIBLE", detail);
    };
    const status = await deadline(deps.store.appStatus(workspace, appId), timeout).catch(opaque);
    if (!status?.activeReleaseId) return {};
    const [active, target] = await deadline(
      Promise.all([
        deps.store.release(workspace, appId, status.activeReleaseId),
        deps.store.release(workspace, appId, releaseId),
      ]),
      timeout,
    ).catch(opaque);
    const span = rollbackSpan(active?.registration?.manifest, target?.registration?.manifest);
    if (!span.length) {
      if (wanted === "snapshot" && confirmed) return {};
      return {};
    }
    const unreversible = span
      .filter((item) => !item.reversible)
      .map((item) => item.entity)
      .join(",");
    const mode = wanted ?? (unreversible ? "snapshot" : "reverse");
    if (mode === "reverse") {
      if (unreversible)
        return refuse(
          `These entities have conversions without a reverse (down): ${unreversible}. Roll back with the snapshot option instead; it discards data written since the deploy.`,
        );
      return { mode };
    }
    if (!confirmed)
      return refuse(
        "Rolling back by snapshot discards all data written since the snapshot was taken (right before the first conversion after the target). Confirm to proceed.",
      );
    const history = await deadline(
      deps.store.releaseHistory(workspace, appId, RELEASE_HISTORY_LIMIT),
      timeout,
    ).catch(opaque);
    const first = history
      .filter(
        (release) =>
          release.snapshotId !== undefined &&
          release.appVersion !== undefined &&
          target?.appVersion !== undefined &&
          release.appVersion > target.appVersion,
      )
      .sort((a, b) => a.appVersion! - b.appVersion!)[0];
    if (!first?.snapshotId)
      return refuse("No snapshot of the data from before the conversion exists (or it expired).");
    return { mode, snapshotId: first.snapshotId };
  };
  const deploymentIdOf = (request: FastifyRequest) => {
    const id = (request.params as { deployment: string }).deployment;
    if (!/^dep_[a-z0-9]{8,64}$/.test(id)) throw new DeploymentError("NOT_FOUND");
    return id;
  };

  const activeVersion = async (workspace: string, appId: string, releaseId: string | null) => {
    if (releaseId === null) return {};
    const release = await deadline(deps.store.release(workspace, appId, releaseId), timeout).catch(
      opaque,
    );
    return release?.appVersion === undefined ? {} : { activeVersion: release.appVersion };
  };

  // M14: the apps this credential may read, from the request's authoritative catalog snapshot
  // (no app is contacted). Apps the caller holds no `app:read` grant for are never listed.
  app.get("/v1/workspaces/:workspace/apps", routeOptions, async (request, reply) => {
    const { workspace } = request.params as { workspace: string };
    const { credential, catalog } = deps.current();
    if (credential.workspaceId !== workspace) throw new UnauthenticatedError();
    const apps = catalog
      .filter(
        (entry) =>
          entry.state !== "deleted" &&
          credential.grants.some(
            (grant) =>
              grant.workspaceId === workspace &&
              hasPermission(grant, { workspaceId: workspace, appId: entry.appId }, "app:read"),
          ),
      )
      .map((entry) => ({ entry, status: appControl(entry)! }))
      .sort((a, b) => (a.entry.appId < b.entry.appId ? -1 : 1))
      .map(({ entry, status }) => ({
        version: 1 as const,
        workspaceId: workspace,
        appId: entry.appId,
        ...(status.name !== undefined ? { name: status.name } : {}),
        generation: status.generation,
        lifecycleFence: status.lifecycleFence,
        status: status.status,
        activeReleaseId: status.activeReleaseId,
      }));
    const versioned = await Promise.all(
      apps.map(async (entry) => ({
        ...entry,
        ...(await activeVersion(workspace, entry.appId, entry.activeReleaseId)),
      })),
    );
    return reply.status(200).send({ version: 1, workspaceId: workspace, apps: versioned });
  });

  app.get(prefix, routeOptions, async (request, reply) => {
    const scope = authorize(request, "app:read");
    const status = await deadline(
      deps.store.appStatus(scope.workspace, scope.appId),
      timeout,
    ).catch(opaque);
    if (!status || status.status === "deleted") throw new DeploymentError("NOT_FOUND");
    return reply.status(200).send({
      version: 1,
      workspaceId: scope.workspace,
      appId: scope.appId,
      ...(status.name !== undefined ? { name: status.name } : {}),
      generation: status.generation,
      lifecycleFence: status.lifecycleFence,
      status: status.status,
      activeReleaseId: status.activeReleaseId,
      ...(await activeVersion(scope.workspace, scope.appId, status.activeReleaseId)),
    });
  });

  app.get(`${prefix}/releases`, routeOptions, async (request, reply) => {
    const scope = authorize(request, "app:read");
    const [status, history] = await deadline(
      Promise.all([
        deps.store.appStatus(scope.workspace, scope.appId),
        deps.store.releaseHistory(scope.workspace, scope.appId, RELEASE_HISTORY_LIMIT),
      ]),
      timeout,
    ).catch(opaque);
    if (!status || status.status === "deleted") throw new DeploymentError("NOT_FOUND");
    const versions = new Map(history.map((release) => [release.releaseId, release.appVersion]));
    const releases = await Promise.all(
      history.map(async (release) => {
        // The restored release may be older than the page.
        const restored = release.rollbackOf
          ? (versions.get(release.rollbackOf) ??
            (
              await deadline(
                deps.store.release(scope.workspace, scope.appId, release.rollbackOf),
                timeout,
              ).catch(opaque)
            )?.appVersion)
          : undefined;
        return {
          releaseId: release.releaseId,
          ...(release.appVersion !== undefined ? { appVersion: release.appVersion } : {}),
          createdAt: release.createdAt,
          ...(release.deployedBy ? { deployedBy: release.deployedBy } : {}),
          active: release.releaseId === status.activeReleaseId,
          ...(release.rollbackOf ? { rollbackOf: release.rollbackOf } : {}),
          ...(restored !== undefined ? { restoredVersion: restored } : {}),
          ...(release.retainUntil ? { rollbackUntil: release.retainUntil } : {}),
          ...(release.snapshotId ? { snapshot: true } : {}),
        };
      }),
    );
    return reply
      .status(200)
      .send({ version: 1, workspaceId: scope.workspace, appId: scope.appId, releases });
  });

  app.post(`${prefix}/deployments`, routeOptions, async (request, reply) => {
    const scope = authorize(request, "deployment:submit", { mutation: true });
    const parsed = DeploymentSubmissionSchema.safeParse(request.body);
    if (
      !parsed.success ||
      parsed.data.workspaceId !== scope.workspace ||
      parsed.data.appId !== scope.appId
    )
      throw new DeploymentError("INVALID_INPUT");
    const submission = parsed.data;
    const result = await audited(request, reply, scope, "deployment.submit", async () => {
      const now = deps.clock.now();
      // M15: references must name this app's current, enabled secret versions.
      if (submission.secretReferences.length) {
        const records = await deadline(
          deps.store.secrets(scope.workspace, scope.appId),
          timeout,
        ).catch(opaque);
        if (typeof resolveReferences(submission.secretReferences, records) === "string")
          throw new DeploymentError("INVALID_INPUT");
      }
      // M10: the upload must be this app's verified source with the submitted digest and size.
      // The transaction re-checks it under lock and pins it.
      await deadline(verifySubmissionSource(deps.store, submission, now), timeout).catch(
        (error: unknown) => {
          if (error instanceof DeploymentError) throw error;
          if (error instanceof Error && error.name === "SourceAdmissionError")
            throw new DeploymentError("INVALID_INPUT");
          throw new DeploymentError("DEPENDENCY_UNAVAILABLE");
        },
      );
      return deadline(
        deps.store.submitDeployment(
          {
            submission,
            fingerprint: submissionFingerprint(submission),
            actorId: scope.principal.actorId,
            now,
          },
          wake,
        ),
        timeout,
      ).catch((error: unknown) => {
        if (error instanceof ConflictError) throw new DeploymentError("DEPENDENCY_UNAVAILABLE");
        return opaque(error);
      });
    });
    await recover(scope.workspace);
    return reply.status(result.replay ? 200 : 202).send(deploymentStatus(result.record));
  });

  // M13 rollback: a fenced deployment of a retained release's artifact (fresh candidate, fresh
  // checks, same promotion CAS). A target that cannot be rolled back to is refused explicitly.
  app.post(`${prefix}/rollback`, routeOptions, async (request, reply) => {
    const scope = authorize(request, "app:rollback", { mutation: true });
    const parsed = AppManagementSchema.safeParse(request.body);
    if (
      !parsed.success ||
      parsed.data.operation !== "rollback" ||
      parsed.data.workspaceId !== scope.workspace ||
      parsed.data.appId !== scope.appId
    )
      throw new DeploymentError("INVALID_INPUT");
    const { releaseId, expectedGeneration, mode, confirmDataLoss } = parsed.data;
    const result = await audited(request, reply, scope, "app.rollback", async () => {
      const data = await planRollback(
        scope.workspace,
        scope.appId,
        releaseId,
        mode,
        confirmDataLoss === true,
      );
      // M15: the redeploy uses the app's current secret versions (see `submitRedeploy`).
      return submitRedeploy(scope, releaseId, expectedGeneration, false, data);
    });
    await recover(scope.workspace);
    return reply.status(result.replay ? 200 : 202).send(deploymentStatus(result.record));
  });

  /**
   * A rollback or (M15) a rollout: a fenced deployment of a retained release's artifact with the
   * app's current secret versions. A secret the target needs that has no enabled version left is
   * an explicit refusal, so a rotated and revoked value never comes back.
   */
  const submitRedeploy = async (
    scope: { workspace: string; appId: string; principal: Principal },
    releaseId: string,
    expectedGeneration: number,
    rollout: boolean,
    data: { readonly mode?: "reverse" | "snapshot"; readonly snapshotId?: string } = {},
  ) => {
    const now = deps.clock.now();
    const [records, target] = await deadline(
      Promise.all([
        deps.store.secrets(scope.workspace, scope.appId),
        deps.store.release(scope.workspace, scope.appId, releaseId),
      ]),
      timeout,
    ).catch(opaque);
    const references = currentReferences(records);
    if (
      target &&
      target.manifest.secretReferences.some(
        (ref) => !references.some((current) => current.name === ref.name),
      )
    )
      throw new DeploymentError("ROLLBACK_INCOMPATIBLE");
    return deadline(
      deps.store.submitRollback(
        {
          workspaceId: scope.workspace,
          appId: scope.appId,
          releaseId,
          expectedGeneration,
          actorId: scope.principal.actorId,
          now,
          secretReferences: references,
          ...(rollout ? { rollout: true } : {}),
          ...(data.mode ? { mode: data.mode } : {}),
          ...(data.snapshotId ? { snapshotId: data.snapshotId } : {}),
        },
        wake,
      ),
      timeout,
    ).catch((error: unknown) => {
      if (error instanceof ConflictError) throw new DeploymentError("DEPENDENCY_UNAVAILABLE");
      return opaque(error);
    });
  };

  registerManagementRoutes(app, {
    prefix,
    routeOptions,
    authorize,
    audited,
    recover,
    submitRedeploy,
    store: deps.store,
    clock: deps.clock,
    timeout,
    wake,
    ...(deps.secrets ? { secrets: deps.secrets } : {}),
    ...(deps.buildLogs ? { buildLogs: deps.buildLogs } : {}),
    ...(deps.logs ? { logs: deps.logs } : {}),
  });

  app.get(`${prefix}/deployments/:deployment`, routeOptions, async (request, reply) => {
    const scope = authorize(request, "deployment:read");
    const deploymentId = deploymentIdOf(request);
    const record = await deadline(
      deps.store.deployment(scope.workspace, scope.appId, deploymentId),
      timeout,
    ).catch(opaque);
    if (!record) throw new DeploymentError("NOT_FOUND");
    await recover(scope.workspace);
    return reply.status(200).send(deploymentStatus(record));
  });

  app.post(`${prefix}/deployments/:deployment/cancel`, routeOptions, async (request, reply) => {
    const scope = authorize(request, "deployment:cancel");
    const deploymentId = deploymentIdOf(request);
    const parsed = AppManagementSchema.safeParse(request.body);
    if (
      !parsed.success ||
      parsed.data.operation !== "cancel" ||
      parsed.data.workspaceId !== scope.workspace ||
      parsed.data.appId !== scope.appId ||
      parsed.data.deploymentId !== deploymentId
    )
      throw new DeploymentError("INVALID_INPUT");
    const fence = parsed.data.cancellationFence;
    const result = await audited(request, reply, scope, "deployment.cancel", () =>
      deadline(
        deps.store.cancelDeployment(
          { workspaceId: scope.workspace, appId: scope.appId, deploymentId },
          fence,
          deps.clock.now(),
          wake,
        ),
        timeout,
      ).catch(opaque),
    );
    return reply.status(200).send(deploymentStatus(result.record));
  });
}
