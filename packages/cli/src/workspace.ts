import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { Principal } from "@embody/core";
import { gatewayJwtVerifier } from "@embody/auth";
import { createAppHost, type AppHostRuntime } from "@embody/host";
import { findConfig, loadApp, type LoadedApp } from "./config.js";
import { DEV_SQLITE_PATH, watchSources } from "./dev.js";
import { buildViews } from "./build.js";

/** Default port of the local development gateway (the CLI's default gateway URL). */
export const DEV_GATEWAY_PORT = 3000;
/** Shell-sourceable credentials `embody dev` writes at the workspace root (mode 0600). */
export const DEV_CREDENTIALS_FILE = ".embody/dev-cli.env";

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** Package globs from `pnpm-workspace.yaml` (its `packages:` list) or `package.json` workspaces. */
export async function workspacePatterns(root: string): Promise<readonly string[] | undefined> {
  let yaml: string | undefined;
  try {
    yaml = await readFile(join(root, "pnpm-workspace.yaml"), "utf8");
  } catch {
    yaml = undefined;
  }
  if (yaml !== undefined) {
    const patterns: string[] = [];
    let inPackages = false;
    for (const line of yaml.split(/\r?\n/)) {
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        continue;
      }
      if (!inPackages) continue;
      const item = /^\s+-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/.exec(line);
      if (item) patterns.push(item[1]!);
      else if (/^\S/.test(line)) inPackages = false;
    }
    return patterns;
  }
  const pkg = (await readJson(join(root, "package.json"))) as { workspaces?: unknown } | undefined;
  const workspaces = Array.isArray(pkg?.workspaces)
    ? pkg.workspaces
    : (pkg?.workspaces as { packages?: unknown } | undefined)?.packages;
  return Array.isArray(workspaces)
    ? workspaces.filter((value): value is string => typeof value === "string")
    : undefined;
}

async function directories(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => join(path, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Config files of the apps in a workspace: every workspace package with an `embody.config.*`.
 * Supports literal paths and `dir/*` or `dir/**` patterns; `!` exclusions remove matches.
 */
export async function workspaceApps(root: string): Promise<readonly string[]> {
  const patterns = (await workspacePatterns(root)) ?? [];
  const included = new Set<string>();
  const excluded = new Set<string>();
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw).replace(/\/+$/, "");
    let matches: string[];
    if (pattern.endsWith("/**")) {
      const queue = await directories(resolve(root, pattern.slice(0, -3)));
      matches = [];
      while (queue.length) {
        const next = queue.shift()!;
        matches.push(next);
        queue.push(...(await directories(next)));
      }
    } else if (pattern.endsWith("/*"))
      matches = await directories(resolve(root, pattern.slice(0, -2)));
    else matches = [resolve(root, pattern)];
    for (const match of matches) (negated ? excluded : included).add(match);
  }
  const configs: string[] = [];
  for (const directory of [...included].sort()) {
    if (excluded.has(directory)) continue;
    const config = await findConfig(directory);
    if (config !== undefined) configs.push(config);
  }
  return configs;
}

/** True when `directory` declares a pnpm or npm/yarn workspace. */
export async function isWorkspaceRoot(directory: string): Promise<boolean> {
  return (await workspacePatterns(directory)) !== undefined;
}

export interface LocalGatewayApp {
  readonly appId: string;
  readonly url: string;
  readonly directory: string;
  readonly sqlitePath: string;
}

export interface LocalGateway {
  readonly gatewayUrl: string;
  readonly mcpUrl: string;
  /** Owner credential for the CLI and MCP clients; regenerated on every start. */
  readonly token: string;
  readonly apps: readonly LocalGatewayApp[];
  /** Reloads one app's config and sources, then restarts its host on the same port. */
  reload(appId: string): Promise<void>;
  stop(): Promise<void>;
}

export interface LocalGatewayOptions {
  /** App config files; each app gets its own host, port and SQLite file. */
  readonly configs: readonly string[];
  readonly gatewayPort?: number;
  /** First port for apps that do not declare one; default gateway port + 1. */
  readonly basePort?: number;
  /**
   * Per-app port and SQLite file, by app ID, replacing the app's own (for tests and side-by-side
   * runs that must not touch an app's usual port or database).
   */
  readonly overrides?: Readonly<
    Record<string, { readonly port?: number; readonly sqlitePath?: string }>
  >;
}

/**
 * Starts one loopback gateway and every app behind it, each with its own database and a
 * generated, audience-bound credential. Nothing is persisted except the apps' SQLite files.
 */
export async function startLocalGateway(options: LocalGatewayOptions): Promise<LocalGateway> {
  const { AuthChain, GatewayRegistry, apiKeyProvider, createGateway, hashApiKey } =
    await import("@embody/gateway");
  const gatewayPort = options.gatewayPort ?? DEV_GATEWAY_PORT;
  const loaded: LoadedApp[] = [];
  for (const config of options.configs) {
    const app = await loadApp(config, { defaultSqlitePath: DEV_SQLITE_PATH });
    const override = options.overrides?.[app.appId];
    loaded.push({
      ...app,
      ...(override?.port === undefined ? {} : { port: override.port }),
      ...(override?.sqlitePath === undefined ? {} : { sqlitePath: resolve(override.sqlitePath) }),
    });
  }
  const seen = new Map<string, string>();
  for (const app of loaded) {
    const prior = seen.get(app.appId);
    if (prior !== undefined)
      throw new Error(`Apps in ${prior} and ${app.directory} share the app ID "${app.appId}"`);
    seen.set(app.appId, app.directory);
  }
  const taken = new Set<number>([gatewayPort, ...loaded.flatMap((app) => app.port ?? [])]);
  let nextPort = options.basePort ?? gatewayPort + 1;
  const ports = new Map<string, number>();
  for (const app of loaded) {
    if (app.port !== undefined && app.port !== 0) {
      if ([...ports.values()].includes(app.port))
        throw new Error(`Two apps declare port ${app.port}`);
      ports.set(app.appId, app.port);
      continue;
    }
    while (taken.has(nextPort)) nextPort += 1;
    taken.add(nextPort);
    ports.set(app.appId, nextPort);
  }
  const token = randomBytes(32).toString("hex");
  const signingKey = randomBytes(32);
  const issuer = "embody-local-gateway";
  const credentials = Object.fromEntries(
    loaded.map((app) => [app.appId, randomBytes(32).toString("hex")]),
  );
  const principal: Principal = {
    orgId: "local",
    actorId: "local-owner",
    actorType: "human",
    roles: ["owner"],
    // The gateway checks the app scope, each app's kernel its plugin scopes.
    scopes: [
      ...new Set(
        loaded.flatMap((app) => [
          `${app.appId}:*`,
          ...app.plugins.map((plugin) => `${plugin.id}:*`),
        ]),
      ),
    ],
  };
  const endpoint = (appId: string) => `http://127.0.0.1:${ports.get(appId)!}`;
  const gateway = createGateway({
    environment: "development",
    registry: new GatewayRegistry({
      credentials,
      allowPrivateEndpoints: true,
      allowedOrigins: loaded.map((app) => endpoint(app.appId)),
    }),
    auth: new AuthChain([
      apiKeyProvider([{ id: "local-owner", hash: hashApiKey(token), principal }]),
    ]),
    token: { issuer, key: signingKey },
    // One local process: keep MCP sessions so clients' MCP Apps (GenUI) capability applies.
    mcp: { sessionMode: "stateful" },
  });
  const runtimes = new Map<string, AppHostRuntime>();
  const apps = new Map(loaded.map((app) => [app.appId, app]));
  let gatewayUrl = "";
  const startApp = async (app: LoadedApp): Promise<void> => {
    await buildViews(app);
    const runtime = await createAppHost(app, {
      host: "127.0.0.1",
      env: {
        NODE_ENV: "development",
        PORT: String(ports.get(app.appId)),
        DATABASE_FILE: app.sqlitePath ?? resolve(app.directory, DEV_SQLITE_PATH),
        GATEWAY_URL: gatewayUrl,
        PUBLIC_URL: endpoint(app.appId),
        GATEWAY_REGISTRATION_SECRET: credentials[app.appId]!,
        TRUST_INSECURE_HTTP: "true",
      },
      verifier: gatewayJwtVerifier({
        issuer,
        audience: app.appId,
        key: signingKey,
        algorithms: ["HS256"],
      }),
    });
    runtimes.set(app.appId, runtime);
    await runtime.start();
  };
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      for (const runtime of [...runtimes.values()].reverse()) await runtime.stop();
    } finally {
      await gateway.close();
    }
  };
  try {
    gatewayUrl = await gateway.listen({ host: "127.0.0.1", port: gatewayPort });
    for (const app of loaded) await startApp(app);
  } catch (error) {
    await stop();
    throw error;
  }
  let reloading = Promise.resolve();
  return {
    gatewayUrl,
    mcpUrl: `${gatewayUrl}/mcp`,
    token,
    apps: loaded.map((app) => ({
      appId: app.appId,
      url: endpoint(app.appId),
      directory: app.directory,
      sqlitePath: app.sqlitePath ?? resolve(app.directory, DEV_SQLITE_PATH),
    })),
    reload(appId) {
      const run = reloading.then(async () => {
        if (stopped) return;
        const current = apps.get(appId);
        if (current === undefined) throw new Error(`Unknown app ${appId}`);
        const reloaded = await loadApp(current.configPath, {
          reload: true,
          defaultSqlitePath: DEV_SQLITE_PATH,
        });
        // A reload keeps the port and database the app started with.
        const next = {
          ...reloaded,
          ...(current.port === undefined ? {} : { port: current.port }),
          ...(current.sqlitePath === undefined ? {} : { sqlitePath: current.sqlitePath }),
        };
        if (next.appId !== appId)
          throw new Error(`Changing the app ID (${appId} → ${next.appId}) needs a restart`);
        await runtimes.get(appId)?.stop();
        runtimes.delete(appId);
        apps.set(appId, next);
        await startApp(next);
      });
      reloading = run.catch(() => undefined);
      return run;
    },
    stop: async () => {
      await reloading;
      await stop();
    },
  };
}

/** Writes the gateway URL and owner token for the CLI and `embody mcp --dev` (mode 0600). */
export async function writeDevCredentials(root: string, gateway: LocalGateway): Promise<string> {
  const directory = join(root, ".embody");
  await mkdir(directory, { recursive: true });
  // The directory holds credentials and databases: keep it out of version control.
  await writeFile(join(directory, ".gitignore"), "*\n");
  const path = join(root, DEV_CREDENTIALS_FILE);
  await writeFile(
    path,
    `export EMBODY_GATEWAY_URL='${gateway.gatewayUrl}'\nexport EMBODY_TOKEN='${gateway.token}'\n`,
    { mode: 0o600 },
  );
  await chmod(path, 0o600);
  return path;
}

/** Reads the credentials a running workspace `embody dev` wrote under `root`. */
export async function readDevCredentials(
  root: string,
): Promise<{ readonly gatewayUrl: string; readonly token: string }> {
  let text: string;
  try {
    text = await readFile(join(root, DEV_CREDENTIALS_FILE), "utf8");
  } catch {
    throw new Error(
      `No local gateway credentials in ${join(root, DEV_CREDENTIALS_FILE)}; start \`embody dev\` at the workspace root first`,
    );
  }
  const gatewayUrl = /^export EMBODY_GATEWAY_URL='([^']+)'$/m.exec(text)?.[1];
  const token = /^export EMBODY_TOKEN='([a-f0-9]+)'$/m.exec(text)?.[1];
  if (!gatewayUrl || !token)
    throw new Error(`${DEV_CREDENTIALS_FILE} is malformed; restart embody dev`);
  return { gatewayUrl, token };
}

/**
 * `embody dev` at a workspace root: the local gateway plus every app, each restarted when its
 * sources change. Resolves once everything is listening.
 */
export async function runWorkspaceDev(
  root: string,
  options: {
    readonly configs?: readonly string[];
    readonly gatewayPort?: number;
    readonly basePort?: number;
    readonly log?: (line: string) => void;
    readonly onError?: (error: unknown) => void;
  } = {},
): Promise<LocalGateway & { readonly credentialsPath: string }> {
  const log = options.log ?? ((line: string) => console.log(line));
  const configs = options.configs ?? (await workspaceApps(root));
  if (configs.length === 0)
    throw new Error(`No workspace package in ${root} has an embody.config.ts`);
  const gateway = await startLocalGateway({
    configs,
    ...(options.gatewayPort === undefined ? {} : { gatewayPort: options.gatewayPort }),
    ...(options.basePort === undefined ? {} : { basePort: options.basePort }),
  });
  const watchers = gateway.apps.map((app) =>
    watchSources(app.directory, () => {
      gateway.reload(app.appId).then(
        () => log(`Reloaded ${app.appId}`),
        (error: unknown) => (options.onError ?? ((value: unknown) => console.error(value)))(error),
      );
    }),
  );
  let credentialsPath: string;
  try {
    credentialsPath = await writeDevCredentials(root, gateway);
  } catch (error) {
    for (const watcher of watchers) watcher.close();
    await gateway.stop();
    throw error;
  }
  log(`Gateway: ${gateway.gatewayUrl}`);
  log(`MCP:     ${gateway.mcpUrl}`);
  for (const app of gateway.apps)
    log(`  ${app.appId.padEnd(16)} ${app.url}  (${relative(root, app.directory) || "."})`);
  log(
    `CLI credentials: ${credentialsPath} (private, regenerated on restart). Run \`source ${relative(process.cwd(), credentialsPath) || credentialsPath}\` to use the embody CLI, or \`embody mcp-config <client>\` for an MCP client.`,
  );
  return {
    ...gateway,
    credentialsPath,
    stop: async () => {
      for (const watcher of watchers) watcher.close();
      await gateway.stop();
    },
  };
}
