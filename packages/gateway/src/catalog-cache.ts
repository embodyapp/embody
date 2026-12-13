import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";
import type { AuditRecord } from "./dispatch.js";
import type {
  CatalogApp,
  CatalogWrite,
  CredentialWrite,
  GatewayStore,
  Workspace,
  WorkspaceCredential,
  WorkspaceSnapshot,
} from "./store.js";
import { credentialCan, isRegistered, type RegisteredCatalogApp } from "./catalog-view.js";

/**
 * Catalog cache. The workspace gateway reads `store.snapshot(workspace)` on every request, and
 * the Postgres store builds it from every app document (manifests included). Every catalog or
 * credential write bumps the workspace's revision in the same transaction, so a one-row probe
 * says whether the cached snapshot is still current; when it isn't, only the changed app rows
 * are read again. Revoking a credential or disabling an app is therefore seen by the very next
 * request.
 */
export interface CatalogSource {
  /** The workspace revision, or null when the workspace doesn't exist. */
  revision(workspaceId: string): Promise<number | null>;
  /** Every app's id and catalog revision (small rows). */
  index(workspaceId: string): Promise<{ id: string; revision: number }[]>;
  /** Full documents of these apps. */
  apps(workspaceId: string, ids: readonly string[]): Promise<CatalogApp[]>;
  /** Whether an operator emergency stop currently covers this workspace. */
  suspended?(workspaceId: string): Promise<boolean>;
}

/** The Postgres gateway store's tables, read with the platform runtime role. */
export function postgresCatalogSource(pool: pg.Pool): CatalogSource {
  return {
    async revision(workspaceId) {
      const { rows } = await pool.query<{ revision: string }>(
        "SELECT revision FROM embody_platform_workspaces WHERE id=$1",
        [workspaceId],
      );
      return rows[0] ? Number(rows[0].revision) : null;
    },
    async index(workspaceId) {
      const { rows } = await pool.query<{ id: string; revision: string }>(
        `SELECT id, (document->>'revision')::bigint AS revision FROM embody_platform_apps WHERE workspace_id=$1`,
        [workspaceId],
      );
      return rows.map((r) => ({ id: r.id, revision: Number(r.revision) }));
    },
    async apps(workspaceId, ids) {
      // In batches, so a cold start of thousands of apps is many small reads, not one huge one.
      const found: CatalogApp[] = [];
      for (let i = 0; i < ids.length; i += 500) {
        const { rows } = await pool.query<{ document: CatalogApp }>(
          "SELECT document FROM embody_platform_apps WHERE workspace_id=$1 AND id = ANY($2)",
          [workspaceId, ids.slice(i, i + 500)],
        );
        for (const row of rows) found.push(row.document);
      }
      return found;
    },
    async suspended(workspaceId) {
      const { rows } = await pool.query<{ suspended: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM embody_platform_stops WHERE scope IN ('global', $1)) AS suspended",
        [workspaceId],
      );
      return rows[0]?.suspended ?? false;
    },
  };
}

export interface CacheStats {
  probes: number;
  reloads: number;
  rowsRead: number;
}

export class CachedGatewayStore implements GatewayStore {
  private readonly cache = new Map<
    string,
    { revision: number; apps: Map<string, CatalogApp>; snapshot: WorkspaceSnapshot }
  >();
  private readonly loading = new Map<string, Promise<WorkspaceSnapshot | null>>();
  public readonly stats: CacheStats = { probes: 0, reloads: 0, rowsRead: 0 };
  public constructor(
    private readonly inner: GatewayStore,
    private readonly source: CatalogSource,
  ) {}

  public async snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    this.stats.probes++;
    const [revision, suspended] = await Promise.all([
      this.source.revision(workspaceId),
      this.source.suspended ? this.source.suspended(workspaceId) : Promise.resolve(false),
    ]);
    if (revision === null) {
      this.cache.delete(workspaceId);
      return null;
    }
    const cached = this.cache.get(workspaceId);
    let snapshot: WorkspaceSnapshot | null;
    if (cached?.revision === revision) {
      snapshot = cached.snapshot;
    } else {
      const key = `${workspaceId}@${revision}`;
      let pending = this.loading.get(key);
      if (!pending) {
        pending = this.reload(workspaceId, revision).finally(() => this.loading.delete(key));
        this.loading.set(key, pending);
      }
      snapshot = await pending;
    }
    if (!snapshot) return null;
    return suspended ? { ...snapshot, suspended: true } : snapshot;
  }
  private async reload(workspaceId: string, revision: number) {
    this.stats.reloads++;
    const previous = this.cache.get(workspaceId)?.apps ?? new Map<string, CatalogApp>();
    const index = await this.source.index(workspaceId);
    const changed = index
      .filter((row) => previous.get(row.id)?.revision !== row.revision)
      .map((row) => row.id);
    const fresh = await this.source.apps(workspaceId, changed);
    this.stats.rowsRead += fresh.length;
    const apps = new Map<string, CatalogApp>();
    for (const row of index) {
      const app = fresh.find((a) => a.appId === row.id) ?? previous.get(row.id);
      if (app) apps.set(row.id, Object.freeze(app));
    }
    const snapshot: WorkspaceSnapshot = Object.freeze({
      workspace: { id: workspaceId, revision },
      apps: Object.freeze([...apps.values()].sort((a, b) => a.appId.localeCompare(b.appId))),
    });
    const current = this.cache.get(workspaceId);
    if (!current || current.revision <= revision)
      this.cache.set(workspaceId, { revision, apps, snapshot });
    return snapshot;
  }
  public createWorkspace(id: string): Promise<Workspace> {
    return this.inner.createWorkspace(id);
  }
  public putApp(value: CatalogWrite, expected: number | null): Promise<CatalogApp> {
    return this.inner.putApp(value, expected);
  }
  public putCredential(
    value: CredentialWrite,
    expected: number | null,
  ): Promise<WorkspaceCredential> {
    return this.inner.putCredential(value, expected);
  }
  public credential(workspaceId: string, hash: string): Promise<WorkspaceCredential | null> {
    return this.inner.credential(workspaceId, hash);
  }
  public listCredentials(workspaceId: string): Promise<WorkspaceCredential[]> {
    return this.inner.listCredentials(workspaceId);
  }
  public admit(record: AuditRecord): ReturnType<GatewayStore["admit"]> {
    return this.inner.admit(record);
  }
  public complete(record: AuditRecord): ReturnType<GatewayStore["complete"]> {
    return this.inner.complete(record);
  }
  public close(): Promise<void> {
    return this.inner.close();
  }
}

/**
 * MCP directory mode. An agent can't take every tool of thousands of apps, and MCP `tools/list`
 * has no paging. On the workspace-wide endpoint (`/w/<ws>/mcp`), a credential that can call more
 * than `limit` apps sees only the directory apps (`directory`, by name, e.g. an app offering
 * `catalog.search`) and the apps pinned on its credential (`principal.metadata.pinnedApps`,
 * catalog ids or names); every app keeps its own endpoint, `/w/<ws>/mcp/<app>`.
 *
 * The gateway reads the credential and then the snapshot within one request, so the request's
 * path and credential are carried in `requestScope`, which the HTTP server opens per request:
 * `requestScope.run({ path: request.url }, () => gateway.routing(request, response))`.
 */
export const requestScope = new AsyncLocalStorage<{
  path: string;
  credential?: WorkspaceCredential;
}>();
export const WORKSPACE_MCP = /^\/w\/ws_[a-z0-9]{8,64}\/mcp\/?(?:\?.*)?$/;

export class McpDirectoryStore implements GatewayStore {
  public constructor(
    private readonly inner: GatewayStore,
    private readonly options: { limit: number; directory: readonly string[] },
  ) {}
  public async credential(workspaceId: string, hash: string): Promise<WorkspaceCredential | null> {
    const found = await this.inner.credential(workspaceId, hash);
    const scope = requestScope.getStore();
    if (scope && found) scope.credential = found;
    return found;
  }
  public async snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    const snapshot = await this.inner.snapshot(workspaceId);
    const scope = requestScope.getStore();
    if (!snapshot || !scope?.credential || !WORKSPACE_MCP.test(scope.path)) return snapshot;
    const credential = scope.credential;
    const callable = snapshot.apps
      .filter(isRegistered)
      .filter((app) => app.state !== "deleted" && credentialCan(credential, app, "app:call"));
    if (callable.length <= this.options.limit) return snapshot;
    const pinned = new Set(
      (credential.principal.metadata?.["pinnedApps"] as string[] | undefined) ?? [],
    );
    const keep = (app: RegisteredCatalogApp) =>
      this.options.directory.includes(app.registration.appId) ||
      pinned.has(app.appId) ||
      pinned.has(app.registration.appId);
    return {
      workspace: snapshot.workspace,
      apps: callable.filter(keep),
      ...(snapshot.suspended ? { suspended: true } : {}),
    };
  }
  public createWorkspace(id: string): Promise<Workspace> {
    return this.inner.createWorkspace(id);
  }
  public putApp(value: CatalogWrite, expected: number | null): Promise<CatalogApp> {
    return this.inner.putApp(value, expected);
  }
  public putCredential(
    value: CredentialWrite,
    expected: number | null,
  ): Promise<WorkspaceCredential> {
    return this.inner.putCredential(value, expected);
  }
  public listCredentials(workspaceId: string): Promise<WorkspaceCredential[]> {
    return this.inner.listCredentials(workspaceId);
  }
  public admit(record: AuditRecord): ReturnType<GatewayStore["admit"]> {
    return this.inner.admit(record);
  }
  public complete(record: AuditRecord): ReturnType<GatewayStore["complete"]> {
    return this.inner.complete(record);
  }
  public close(): Promise<void> {
    return this.inner.close();
  }
}

/**
 * Per-app circuit breaker for calls to apps: after `failures` consecutive failures or timeouts
 * the app is refused at once for `openMs`, then one call is let through to try it again.
 */
export class Breakers {
  private readonly state = new Map<string, { failures: number; openUntil: number }>();
  public constructor(
    private readonly options: { failures: number; openMs: number; now?: () => number } = {
      failures: 5,
      openMs: 30_000,
    },
  ) {}
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  public check(key: string): void {
    const entry = this.state.get(key);
    if (entry && entry.openUntil > this.now())
      throw new Error("This app is not answering; try again shortly");
  }
  public success(key: string): void {
    this.state.delete(key);
  }
  public failure(key: string): void {
    const entry = this.state.get(key) ?? { failures: 0, openUntil: 0 };
    entry.failures++;
    if (entry.failures >= this.options.failures) {
      entry.openUntil = this.now() + this.options.openMs;
      entry.failures = this.options.failures - 1;
    }
    this.state.set(key, entry);
  }
  public isOpen(key: string): boolean {
    return (this.state.get(key)?.openUntil ?? 0) > this.now();
  }
}
