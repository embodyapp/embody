import { watch, type FSWatcher } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Kernel, type EmbodyPlugin, type Principal } from "@embody/core";
import { localDevVerifier } from "@embody/auth";
import {
  appMetadataOf,
  createHost,
  resolveAppDefinition,
  WorkflowWorker,
  type EmbodyHost,
} from "@embody/host";
import { SqliteStorage } from "@embody/storage";
import { withDeclaredViews, type CollectionView, type GenUiTheme } from "@embody/genui";
import { appDirectory, loadApp, locateConfig } from "./config.js";
import { buildViews } from "./build.js";

/** Default SQLite file of a single-app development host, relative to the app. */
export const DEV_SQLITE_PATH = ".embody/dev.sqlite";

export interface EmbodyDevConfig {
  /** Defaults to the nearest package.json name (see `resolveAppDefinition`). */
  readonly appId?: string;
  readonly version?: string;
  readonly plugins: readonly EmbodyPlugin[];
  readonly views?: Readonly<Record<string, CollectionView>>;
  readonly theme?: GenUiTheme;
  readonly port?: number;
  readonly principal?: Principal;
  readonly sqlitePath?: string;
  readonly title?: string;
  readonly description?: string;
  readonly instructions?: string;
}
export interface DevServer {
  readonly host: EmbodyHost;
  readonly url: string;
  readonly targets: readonly string[];
  close(): Promise<void>;
}
/**
 * Loads an app config straight from its TypeScript source (no build step): a config file or a
 * directory holding `embody.config.ts`. Relative `.js` imports resolve to `.ts` sources and
 * defaults are filled (see `loadApp`).
 */
export async function loadDevConfig(path?: string, reload = true): Promise<EmbodyDevConfig> {
  return loadApp(await locateConfig(path), { reload, defaultSqlitePath: DEV_SQLITE_PATH });
}

/** Starts a loopback-only local host and development inspector. */
export async function startDevServer(input: EmbodyDevConfig): Promise<DevServer> {
  const config = withDeclaredViews(resolveAppDefinition(input));
  const principal = config.principal ?? {
    orgId: "local",
    actorId: "local-developer",
    actorType: "human" as const,
    roles: ["developer"],
    scopes: config.plugins.map((plugin) => `${plugin.id}:*`),
  };
  const filename = resolve(config.sqlitePath ?? DEV_SQLITE_PATH);
  await mkdir(dirname(filename), { recursive: true });
  const storage = new SqliteStorage({ filename });
  const app = appMetadataOf(config);
  const kernel = new Kernel({
    plugins: config.plugins,
    storage,
    ...(app === undefined ? {} : { app }),
  });
  await kernel.boot();
  const workflowWorker = new WorkflowWorker({ storage, kernel });
  const host = createHost({
    kernel,
    verifier: localDevVerifier({ enabled: true, environment: "development", principal }),
    appId: config.appId,
    version: config.version ?? "0.0.0",
    environment: "development",
  });
  host.app.get("/__inspector", () => ({
    endpoints: [
      "/__inspector/manifest",
      "/__inspector/execute",
      "/__inspector/outbox",
      "/__inspector/workflows/:id",
      "/__inspector/workflows/tick",
    ],
  }));
  host.app.get("/__inspector/manifest", () => kernel.manifest);
  host.app.get("/__inspector/outbox", async () => {
    const rows = await storage.transaction("system", (tx) => tx.outbox.list());
    return rows.map(({ id, eventName, status, attempts, lastError, scheduledAt }) => ({
      id,
      eventName,
      status,
      attempts,
      scheduledAt,
      ...(lastError === undefined ? {} : { lastError }),
    }));
  });
  host.app.get("/__inspector/workflows/:id", async (request) => {
    const { id } = request.params as { id: string };
    const snapshot = await storage.transaction(principal.orgId, (tx) => tx.workflows.get(id));
    if (snapshot === null) return { found: false };
    return {
      ...snapshot,
      input: "[REDACTED]",
      principal: { ...snapshot.principal, metadata: undefined },
      steps: snapshot.steps.map((step) => ({
        id: step.id,
        name: step.name,
        status: step.status,
        dependencies: step.dependencies,
        attempt: step.attempt,
        scheduledAt: step.scheduledAt,
        ...(step.error === undefined ? {} : { error: step.error }),
        ...(step.claimedAt === undefined ? {} : { claimedAt: step.claimedAt }),
      })),
    };
  });
  host.app.post("/__inspector/workflows/tick", async () => {
    await workflowWorker.tick();
    return { ticked: true };
  });
  host.app.post("/__inspector/execute", async (request) => {
    const body = request.body as { target?: unknown; input?: unknown };
    if (typeof body?.target !== "string") throw new Error("target is required");
    return kernel.execute(body.target, body.input, { principal });
  });
  await host.start();
  const address = await host.app.listen({ port: config.port ?? 8080, host: "127.0.0.1" });
  return {
    host,
    url: address,
    targets: kernel.actionTargets,
    close: async () => {
      await workflowWorker.stop(0);
      await host.stop();
      await kernel.stop();
    },
  };
}

const IGNORED = /(^|[\\/])(node_modules|\.embody|\.git|dist|coverage)([\\/]|$)/;

/**
 * Calls `onChange` (debounced) when a source file of the app in `directory` changes. Ignores
 * dependencies, build output and the app's own `.embody` state.
 */
export function watchSources(directory: string, onChange: () => void): { close(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher: FSWatcher = watch(directory, { recursive: true }, (_event, file) => {
    const name = file?.toString() ?? "";
    if (IGNORED.test(name) || !/\.(m?[jt]s|json)$/.test(name)) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(onChange, 75);
  });
  return {
    close() {
      watcher.close();
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * Runs the app's TypeScript config directly and restarts the local host when the config or any
 * app source changes; a failed reload leaves a visible error and watches on.
 */
export function watchDevServer(
  path: string | undefined,
  onServer: (server: DevServer) => void,
  onError: (error: unknown) => void,
): { close(): Promise<void> } {
  let server: DevServer | undefined;
  let watcher: { close(): void } | undefined;
  let closed = false;
  let reloading = Promise.resolve();
  const reload = (): void => {
    reloading = reloading.then(async () => {
      if (closed) return;
      try {
        const config = await loadApp(await locateConfig(path), {
          reload: server !== undefined,
          defaultSqlitePath: DEV_SQLITE_PATH,
        });
        watcher ??= watchSources(config.directory, reload);
        // Bundled custom views are built here too, so development needs no build step.
        await buildViews(config);
        await server?.close();
        server = undefined;
        server = await startDevServer(config);
        onServer(server);
      } catch (error) {
        // Watch the config's directory even when the first load fails, so a fix is picked up.
        const target = resolve(path ?? ".");
        watcher ??= watchSources(
          /\.(m?[jt]s)$/.test(target) ? appDirectory(target) : target,
          reload,
        );
        onError(error);
      }
    });
  };
  reload();
  return {
    async close() {
      closed = true;
      watcher?.close();
      await reloading;
      await server?.close();
    },
  };
}
