import type { DeploymentStore, ReleaseRecord } from "./deployment.js";
import { decodeCursor, encodeCursor, pageLimit, type Page } from "./paging.js";
import { PIPELINE_RUNNER, type Release, type ReleaseLogReader } from "./release-log.js";

/** How many promotion records of one app the adapter reads to page through them. */
const HISTORY_WINDOW = 1000;

/**
 * The M12/M13 deployment pipeline's promoted releases, read as release-log rows.
 *
 * The pipeline writes its `ReleaseRecord`s inside the promotion transaction, together with the
 * catalog switch (`embody_platform_releases`), and decides rollbacks itself (`decideRollback`).
 * The release log (`embody_release_log`) is a different table with its own writers. Merging the
 * two tables would be a schema change, so instead this adapter lets catalog pages and Versions
 * lists read pipeline-deployed apps through the same `ReleaseLogReader` interface. It never
 * writes. Records without a version number (never promoted) are not listed.
 */
export function pipelineReleaseLog(
  store: Pick<DeploymentStore, "release" | "releaseHistory" | "appStatus">,
): ReleaseLogReader {
  const live = async (workspaceId: string, appId: string) => {
    const status = await store.appStatus(workspaceId, appId);
    return status ? { active: status.activeReleaseId, deleted: status.status === "deleted" } : null;
  };
  const view = (record: ReleaseRecord, app: { active: string | null; deleted: boolean } | null) =>
    pipelineRelease(record, app?.active ?? null, app?.deleted ?? false);
  const history = async (workspaceId: string, appId: string) =>
    (await store.releaseHistory(workspaceId, appId, HISTORY_WINDOW)).filter(
      (r) => (r.appVersion ?? 0) > 0,
    );
  return {
    async get(workspaceId, appId, releaseId) {
      const record = await store.release(workspaceId, appId, releaseId);
      if (!record || !record.appVersion) return null;
      return view(record, await live(workspaceId, appId));
    },
    async list(workspaceId, appId, options = {}) {
      const limit = pageLimit(options.limit, 20);
      const after = options.cursor ? Number(decodeCursor(options.cursor)) : Infinity;
      const app = await live(workspaceId, appId);
      const rows = (await history(workspaceId, appId)).filter((r) => r.appVersion! < after);
      const items = rows.slice(0, limit).map((r) => view(r, app));
      const page: Page<Release> = {
        items,
        nextCursor: rows.length > limit ? encodeCursor(String(items.at(-1)!.version)) : null,
      };
      return page;
    },
    async latest(workspaceId, appId) {
      const [record] = await history(workspaceId, appId);
      return record ? view(record, await live(workspaceId, appId)) : null;
    },
    async liveOf(workspaceId, appIds) {
      const found = new Map<string, Release>();
      for (const appId of new Set(appIds)) {
        const app = await live(workspaceId, appId);
        if (!app?.active || app.deleted) continue;
        const record = await store.release(workspaceId, appId, app.active);
        if (record?.appVersion) found.set(appId, view(record, app));
      }
      return found;
    },
  };
}

/** One promotion record as a release-log row (read-only: revision 1). */
export function pipelineRelease(
  record: ReleaseRecord,
  activeReleaseId: string | null,
  deleted = false,
): Release {
  const registration = record.registration ?? null;
  const title =
    (registration?.manifest as { app?: { title?: string } } | undefined)?.app?.title ?? null;
  const digest = /@(sha256:[a-f0-9]{64})$/.exec(record.imageReference)?.[1] ?? "unknown";
  const state: Release["state"] = deleted
    ? "retired"
    : record.releaseId === activeReleaseId
      ? "live"
      : "kept"; // A removed candidate can still be rolled back to (until `retainUntil`).
  return {
    workspaceId: record.workspaceId,
    appId: record.appId,
    releaseId: record.releaseId,
    version: record.appVersion ?? 0,
    revision: 1,
    name: registration?.appId ?? record.appId,
    title,
    source: "cli",
    artifact: { kind: "image", digest, runtime: record.imageReference },
    manifestHash: registration?.manifestHash ?? null,
    runner: {
      provider: PIPELINE_RUNNER,
      ...(record.candidate ? { service: record.candidate.service } : {}),
    },
    migrations: { remap: [], clear: [], deleted: [] },
    changes: record.rollbackOf ? [`Rollback to ${record.rollbackOf}`] : [],
    baseReleaseId: record.rollbackOf ?? null,
    createdBy: record.deployedBy ?? "unknown",
    createdAt: record.createdAt,
    liveAt: record.createdAt,
    state,
    revisions: [{ id: `${record.releaseId}.1`, at: record.createdAt }],
    ref: { deploymentId: record.deploymentId },
    registration,
  };
}
