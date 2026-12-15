import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stdin as input, stdout, stderr } from "node:process";

export {
  loadDevConfig,
  startDevServer,
  watchDevServer,
  type DevServer,
  type EmbodyDevConfig,
} from "./dev.js";
export {
  startMcpBridge,
  startMcpProxy,
  type McpBridge,
  type McpBridgeOptions,
  type McpProxyOptions,
} from "./mcp-bridge.js";
export {
  CONFIG_FILES,
  enableSourceLoading,
  findConfig,
  loadApp,
  locateConfig,
  type LoadedApp,
} from "./config.js";
export { startApp, START_SQLITE_PATH } from "./start.js";
export {
  GENERATED_DOCKERFILE_MARKER,
  generateDockerfile,
  writeDockerfile,
  type DockerfileOptions,
  type WrittenDockerfile,
} from "./dockerfile.js";
export {
  FIXTURE_FILES,
  previewHtml,
  previewView,
  previewableViews,
  readFixtures,
  type Fixtures,
  type PreviewResult,
} from "./preview.js";
export { buildViews, viewBundles, type BuiltView } from "./build.js";
export {
  budgetOf,
  checkApp,
  formatCheck,
  type CheckReport,
  type DuplicateHook,
  type FileCount,
} from "./check.js";
export { DEV_SQLITE_PATH } from "./dev.js";
export {
  DEV_CREDENTIALS_FILE,
  DEV_GATEWAY_PORT,
  isWorkspaceRoot,
  readDevCredentials,
  runWorkspaceDev,
  startLocalGateway,
  workspaceApps,
  type LocalGateway,
  type LocalGatewayApp,
  type LocalGatewayOptions,
} from "./workspace.js";
export {
  MCP_CLIENTS,
  mcpClientConfig,
  runMcpConfig,
  type McpClient,
  type McpConfigOptions,
} from "./mcp-config.js";
import { runSourceCommand } from "./source.js";
import { EXIT, USAGE as MANAGE_USAGE, runManageCommand } from "./manage.js";
import { joinUrl as gatewayUrl, resolveTarget, TargetError } from "./target.js";

export { EXIT, hostedCapabilities, hostedRecipe } from "./manage.js";
export { resolveTarget, type GatewayTarget } from "./target.js";
export interface CliIo {
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
}
export interface CliOptions {
  readonly fetch?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly io?: CliIo;
  readonly signal?: AbortSignal;
  /** Deployment status polling while waiting (tests and embedders); defaults to 2 s timers. */
  readonly poll?: {
    readonly intervalMs?: number;
    readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    readonly now?: () => number;
  };
}
interface Schema {
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly items?: Schema;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly default?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly [key: string]: unknown;
}
type CatalogApp = {
  readonly appId: string;
  readonly manifest: {
    readonly entities: Readonly<Record<string, { readonly schema: Schema }>>;
    readonly actions: Readonly<
      Record<string, { readonly inputSchema: Schema; readonly effect?: string }>
    >;
  };
};
interface CliConfig {
  readonly defaultProfile?: string;
  readonly profiles?: Readonly<
    Record<
      string,
      { readonly baseUrl?: string; readonly token?: string; readonly workspace?: string }
    >
  >;
}
interface CatalogCache {
  readonly etag?: string;
  readonly fetchedAt: number;
  readonly catalog: CatalogApp[];
}
async function config(path: string): Promise<CliConfig> {
  try {
    const info = await stat(path);
    const value = JSON.parse(await readFile(path, "utf8")) as CliConfig;
    const hasToken = Object.values(value.profiles ?? {}).some((profile) => profile.token);
    if (hasToken && (info.mode & 0o077) !== 0)
      throw new Error("Credential config must have mode 0600");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}
async function readCache(path: string): Promise<CatalogCache | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as CatalogCache;
  } catch {
    return undefined;
  }
}

function fail(io: CliIo, message: string, code: number): number {
  io.stderr.write(`${message}\n`);
  return code;
}
function scalar(value: string, schema?: Schema): unknown {
  if (schema?.type === "object") throw new Error("Complex input requires --json");
  if (schema?.type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error("must be true or false");
  }
  if (schema?.type === "number" || schema?.type === "integer") {
    const n = Number(value);
    if (!Number.isFinite(n) || (schema.type === "integer" && !Number.isInteger(n)))
      throw new Error("must be a number");
    return n;
  }
  if (schema?.type === "array") return value.split(",").map((item) => scalar(item, schema.items));
  if (schema?.enum && Array.isArray(schema.enum) && !schema.enum.includes(value))
    throw new Error("must be an allowed value");
  return value;
}
/** An option's name without any `=value` part: error messages never echo values (M14.c). */
export function optionName(arg: string): string {
  const name = arg.slice(2);
  const equals = name.indexOf("=");
  return equals >= 0 ? name.slice(0, equals) : name;
}
/**
 * Removes a global `--name <value>` or `--name=<value>` from `args`. `undefined` when absent;
 * a missing value is an error that names the option only.
 */
function takeOption(args: string[], name: string): string | undefined {
  const index = args.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
  if (index < 0) return undefined;
  const arg = args[index]!;
  if (arg !== `--${name}`) {
    args.splice(index, 1);
    const value = arg.slice(name.length + 3);
    if (!value) throw new Error(`Missing value for --${name}`);
    return value;
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
  args.splice(index, 2);
  return value;
}
function flags(args: string[], schema: Schema): Record<string, unknown> {
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const result: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    // Never echo an argument's text: it may be a credential passed in the wrong place.
    if (!arg?.startsWith("--")) throw new Error(`Unexpected argument at position ${i + 1}`);
    if (arg.includes("=")) throw new Error(`Use --${optionName(arg)} <value> (no "=")`);
    const key = arg.slice(2);
    const property = properties[key];
    if (!property) throw new Error(`Unknown option: --${key}`);
    const next = args[i + 1];
    if (property.type === "boolean" && (next === undefined || next.startsWith("--")))
      result[key] = true;
    else {
      if (next === undefined || next.startsWith("--"))
        throw new Error(`Missing value for --${key}`);
      const value = scalar(next, property);
      if (property.type === "array")
        result[key] = [...((result[key] as unknown[] | undefined) ?? []), ...(value as unknown[])];
      else result[key] = value;
      i += 1;
    }
  }
  for (const [key, property] of Object.entries(properties))
    if (result[key] === undefined && property.default !== undefined) result[key] = property.default;
  for (const key of schema.required ?? [])
    if (result[key] === undefined) throw new Error(`Missing required option: --${key}`);
  validate(result, schema);
  return result;
}
function validate(value: unknown, schema: Schema, path = "input"): void {
  if (schema.enum && !schema.enum.includes(value))
    throw new Error(`${path} must be an allowed value`);
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error(`${path} must be an object`);
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? [])
      if (record[key] === undefined) throw new Error(`${path}.${key} is required`);
    for (const [key, child] of Object.entries(schema.properties ?? {}))
      if (record[key] !== undefined) validate(record[key], child, `${path}.${key}`);
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    if (schema.items)
      value.forEach((item, index) => validate(item, schema.items!, `${path}[${index}]`));
  } else if (schema.type === "string" && typeof value !== "string")
    throw new Error(`${path} must be a string`);
  else if ((schema.type === "number" || schema.type === "integer") && typeof value !== "number")
    throw new Error(`${path} must be a number`);
  else if (schema.type === "integer" && !Number.isInteger(value))
    throw new Error(`${path} must be an integer`);
  else if (schema.type === "boolean" && typeof value !== "boolean")
    throw new Error(`${path} must be a boolean`);
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum)
    throw new Error(`${path} is below minimum`);
  if (typeof value === "number" && schema.maximum !== undefined && value > schema.maximum)
    throw new Error(`${path} is above maximum`);
}
function usage(io: CliIo, code: number = EXIT.usage): number {
  return fail(
    io,
    `Usage: embody dev [config|dir] [--gateway] [--port <gateway port>] | embody start [config|dir] | embody build [config|dir] | embody test [config|dir] | embody check [config|dir] [--json] | embody mcp --url <endpoint> [--token <token>] | embody mcp --dev [workspace] | embody mcp-config <client> [--dir <workspace>] [--name <server>] | embody source pack|upload [dir] [--workspace <ws>] [--app <app>] [--out <file>] | embody apps list|inspect <app> | embody <app> <entity> <create|get|list|update|delete> [id] [--flags] | embody <app> <action> [--flags]\n${MANAGE_USAGE}\nGlobal: --profile <name> --base-url <url> --token <token> --output json|table --request-timeout <seconds>`,
    code,
  );
}
/** Commands that take the record or workflow instance ID as a positional argument. */
const POSITIONAL_ID = ["get", "update", "delete", "status", "cancel", "retry"];

/**
 * Resolves `<name> <operation>` (entity CRUD, workflow start/status/cancel/retry) before a
 * single-word action, so `orders fulfil start` cannot match another workflow's `start`.
 */
function actionFor(
  app: CatalogApp,
  words: string[],
): { readonly target: string; readonly words: 1 | 2 } | undefined {
  const targets = Object.keys(app.manifest.actions);
  if (words.length >= 2) {
    const target = targets.find((candidate) => candidate.endsWith(`.${words[0]}.${words[1]}`));
    if (target) return { target, words: 2 };
  }
  const target = targets.find((candidate) => candidate.endsWith(`.${words[0]}`));
  return target ? { target, words: 1 } : undefined;
}
export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const io = options.io ?? { stdin: input, stdout, stderr };
  const env = options.env ?? process.env;
  const fetcher = options.fetch ?? fetch;
  const args = [...argv];
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) return usage(io, 0);
  let requestedProfile: string | undefined;
  let baseUrlOption: string | undefined;
  let tokenOption: string | undefined;
  let outputOption: string | undefined;
  let timeoutOption: string | undefined;
  try {
    requestedProfile = takeOption(args, "profile") ?? env["EMBODY_PROFILE"];
    baseUrlOption = takeOption(args, "base-url");
    tokenOption = takeOption(args, "token");
    outputOption = takeOption(args, "output");
    timeoutOption = takeOption(args, "request-timeout");
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : "Invalid option", EXIT.usage);
  }
  let settings: CliConfig;
  const configPath = env["EMBODY_CONFIG"] ?? join(homedir(), ".config", "embody", "config.json");
  try {
    settings = await config(configPath);
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : "Invalid config", EXIT.auth);
  }
  const profile = requestedProfile ?? settings.defaultProfile ?? "default";
  const profileSettings = settings.profiles?.[profile];
  const baseUrl =
    baseUrlOption ??
    env["EMBODY_GATEWAY_URL"] ??
    profileSettings?.baseUrl ??
    "http://localhost:3000";
  const token = tokenOption ?? env["EMBODY_TOKEN"] ?? profileSettings?.token;
  const json = args.includes("--json");
  if (json) args.splice(args.indexOf("--json"), 1);
  const output = outputOption ?? "table";
  if (output !== "json" && output !== "table")
    return fail(io, "--output must be json or table", EXIT.usage);
  const timeoutValue = timeoutOption ?? env["EMBODY_REQUEST_TIMEOUT"];
  const requestTimeoutMs = timeoutValue === undefined ? 90_000 : Number(timeoutValue) * 1000;
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0 || requestTimeoutMs > 600_000)
    return fail(io, "--request-timeout must be more than 0 and at most 600 seconds", EXIT.usage);
  const workspace = env["EMBODY_WORKSPACE"] ?? profileSettings?.workspace;
  if (args[0] === "source")
    return runSourceCommand(args.slice(1), {
      io,
      fetch: fetcher,
      baseUrl: baseUrl ?? "",
      ...(workspace ? { workspace } : {}),
      token,
      output,
      exit: EXIT,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  if (
    args[0] === "deploy" ||
    args[0] === "deployments" ||
    args[0] === "rollback" ||
    args[0] === "rollout" ||
    args[0] === "logs" ||
    args[0] === "audit" ||
    args[0] === "secrets" ||
    (args[0] === "apps" &&
      ["status", "releases", "disable", "enable", "delete", "deletion"].includes(args[1] ?? "")) ||
    (args[0] === "mcp" && args[1] === "setup")
  )
    return runManageCommand(args, {
      io,
      fetch: fetcher,
      baseUrl: baseUrl ?? "",
      ...(workspace ? { workspace } : {}),
      token,
      output,
      requestTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.poll?.intervalMs !== undefined ? { pollMs: options.poll.intervalMs } : {}),
      ...(options.poll?.sleep ? { sleep: options.poll.sleep } : {}),
      ...(options.poll?.now ? { now: options.poll.now } : {}),
    });
  let base: string;
  try {
    base = resolveTarget(baseUrl ?? "", workspace).workspaceBase;
  } catch (error) {
    return fail(
      io,
      error instanceof TargetError ? error.message : "Invalid gateway URL",
      EXIT.usage,
    );
  }
  if (!token)
    return fail(io, "Authentication token is required (EMBODY_TOKEN or --token)", EXIT.auth);
  const coldTimeout = (what: string) =>
    `${what} did not answer within ${requestTimeoutMs / 1000} s (the gateway or app may be starting from zero instances).`;
  let catalog: CatalogApp[];
  const cacheRoot = env["EMBODY_CACHE_DIR"] ?? join(homedir(), ".cache", "embody");
  const cachePath = join(
    cacheRoot,
    `${createHash("sha256").update(`${profile}:${base}:${token}`).digest("hex")}.json`,
  );
  const cached = await readCache(cachePath);
  const catalogTimeout = AbortSignal.timeout(requestTimeoutMs);
  try {
    const response = await fetcher(gatewayUrl(base, "api/catalog"), {
      headers: {
        authorization: `Bearer ${token}`,
        ...(cached?.etag ? { "if-none-match": cached.etag } : {}),
      },
      signal: options.signal ? AbortSignal.any([options.signal, catalogTimeout]) : catalogTimeout,
    });
    if (response.status === 304 && cached) catalog = cached.catalog;
    else {
      if (!response.ok)
        return response.status === 401
          ? fail(
              io,
              "Authentication failed: the credential is missing, expired, revoked or for another workspace. Ask your workspace operator for a new key and update your profile.",
              EXIT.auth,
            )
          : fail(io, "Gateway unavailable; retry.", EXIT.unavailable);
      catalog = (await response.json()) as CatalogApp[];
      const etag = response.headers.get("etag") ?? undefined;
      await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
      await writeFile(
        cachePath,
        JSON.stringify({ ...(etag ? { etag } : {}), fetchedAt: Date.now(), catalog }),
        { mode: 0o600 },
      );
    }
  } catch {
    if (options.signal?.aborted) return EXIT.interrupted;
    if (catalogTimeout.aborted)
      return fail(io, `${coldTimeout("The gateway")} Retry.`, EXIT.unavailable);
    return fail(io, "Gateway unavailable; retry.", EXIT.unavailable);
  }
  if (args[0] === "apps") {
    if (args[1] === "--help") return usage(io, 0);
    if (args[1] === "list") {
      io.stdout.write(
        output === "json"
          ? `${JSON.stringify(catalog.map((a) => a.appId))}\n`
          : `${catalog.map((a) => a.appId).join("\n")}\n`,
      );
      return 0;
    }
    if (args[1] === "inspect" && args[2]) {
      const app = catalog.find((a) => a.appId === args[2]);
      if (!app) return fail(io, "App not found", EXIT.notFound);
      io.stdout.write(`${JSON.stringify(app.manifest, null, 2)}\n`);
      return 0;
    }
    return usage(io);
  }
  const app = catalog.find((candidate) => candidate.appId === args[0]);
  if (!app || !args[1]) return usage(io);
  const resolved = actionFor(app, args.slice(1, 3));
  if (!resolved) return fail(io, "Action not found", EXIT.notFound);
  const target = resolved.target;
  const action = app.manifest.actions[target];
  if (!action) return fail(io, "Action not found", EXIT.notFound);
  if (args.includes("--help")) {
    io.stdout.write(`${target}\n${JSON.stringify(action.inputSchema, null, 2)}\n`);
    return 0;
  }
  const operation = resolved.words === 2 ? args[2] : undefined;
  const positional =
    POSITIONAL_ID.includes(operation ?? "") && args[3] !== undefined && !args[3].startsWith("--")
      ? args.splice(3, 1)[0]
      : undefined;
  const rest = args.slice(1 + resolved.words);
  let body: unknown;
  try {
    if (json) {
      if ((io.stdin as { isTTY?: boolean }).isTTY)
        return fail(io, "--json requires stdin", EXIT.usage);
      let text = "";
      for await (const chunk of io.stdin) text += String(chunk);
      if (!text.trim()) return fail(io, "--json input is empty", EXIT.usage);
      if (rest.length) return fail(io, "Cannot mix --json and flags", EXIT.usage);
      body = JSON.parse(text);
      validate(body, action.inputSchema);
    } else {
      const top = (action.inputSchema.properties ?? {}) as Record<string, Schema>;
      const dataSchema = top["data"];
      if (operation === "list") {
        const entityTarget = target.replace(/\.list$/, "");
        const entitySchema = app.manifest.entities[entityTarget]?.schema;
        const combined: Schema = {
          type: "object",
          properties: {
            ...(entitySchema?.properties ?? {}),
            limit: top["limit"] ?? {},
            offset: top["offset"] ?? {},
          },
        };
        const values = flags(rest, combined);
        const limit = values["limit"];
        const offset = values["offset"];
        delete values["limit"];
        delete values["offset"];
        body = {
          ...(Object.keys(values).length ? { filter: values } : {}),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        };
      } else {
        if (["get", "update", "delete"].includes(operation ?? "") && !positional)
          throw new Error(`${operation} requires an ID`);
        const positionalRequired = action.inputSchema.required?.filter((key) => key !== "id");
        const flagSchema =
          !dataSchema && positional
            ? {
                ...action.inputSchema,
                ...(positionalRequired ? { required: positionalRequired } : {}),
              }
            : (dataSchema ?? action.inputSchema);
        const values = flags(rest, flagSchema);
        if (dataSchema) body = { data: values, ...(positional ? { id: positional } : {}) };
        else {
          if (positional) values["id"] = positional;
          body = values;
        }
      }
      validate(body, action.inputSchema);
    }
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : "Invalid input", EXIT.usage);
  }
  // Public gateway errors carry a fixed code, message and request ID (never raw host output).
  const describe = (value: unknown): string => {
    const error = (value as { error?: { code?: unknown; message?: unknown; requestId?: unknown } })
      ?.error;
    if (!error || typeof error.code !== "string") return "Remote execution failed";
    return `Remote execution failed: ${error.code}${typeof error.message === "string" ? `: ${error.message}` : ""}${typeof error.requestId === "string" ? ` (request ${error.requestId})` : ""}`;
  };
  const write = action.effect !== "read";
  const unknownOutcome = write
    ? " The outcome is unknown: check the result before retrying; the CLI never replays a write."
    : " Retry.";
  const executeTimeout = AbortSignal.timeout(requestTimeoutMs);
  try {
    const response = await fetcher(
      gatewayUrl(
        base,
        `api/execute/stream/${encodeURIComponent(app.appId)}/${encodeURIComponent(target)}`,
      ),
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: options.signal ? AbortSignal.any([options.signal, executeTimeout]) : executeTimeout,
      },
    );
    if (!response.ok || !response.body) {
      const detail: unknown = await response.json().catch(() => undefined);
      return fail(
        io,
        response.status === 401
          ? "Authentication failed: the credential is missing, expired, revoked or for another workspace."
          : response.status === 403
            ? `${describe(detail)}. This credential may lack app-caller access to ${app.appId}.`
            : `${describe(detail)}${response.status >= 500 ? `.${unknownOutcome}` : ""}`,
        response.status === 403
          ? EXIT.forbidden
          : response.status === 404
            ? EXIT.notFound
            : response.status === 401
              ? EXIT.auth
              : response.status >= 500 || response.status === 429
                ? EXIT.unavailable
                : EXIT.remote,
      );
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let result: unknown;
    let remoteError: unknown;
    const handle = (frame: string): void => {
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (!event || !data) return;
      const value: unknown = JSON.parse(data);
      if (event === "progress") {
        const progress = value as { percent?: unknown; message?: unknown };
        const line = `${typeof progress.percent === "number" ? `${progress.percent}% ` : ""}${typeof progress.message === "string" ? progress.message : ""}`;
        io.stderr.write((io.stderr as { isTTY?: boolean }).isTTY ? `\r${line}` : `${line}\n`);
      }
      if (event === "result") result = value;
      if (event === "error") remoteError = value ?? {};
    };
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        handle(pending.slice(0, boundary));
        pending = pending.slice(boundary + 2);
      }
    }
    if ((io.stderr as { isTTY?: boolean }).isTTY) io.stderr.write("\n");
    if (remoteError !== undefined) {
      const code = (remoteError as { error?: { code?: unknown } }).error?.code;
      const unavailable = code === "UNAVAILABLE" || code === "INTERNAL_ERROR";
      return fail(
        io,
        `${describe(remoteError)}${unavailable ? `.${unknownOutcome}` : ""}`,
        unavailable || code === "RATE_LIMITED" ? EXIT.unavailable : EXIT.remote,
      );
    }
    io.stdout.write(`${JSON.stringify(result, null, output === "json" ? 0 : 2)}\n`);
    return 0;
  } catch {
    if (options.signal?.aborted) {
      io.stderr.write(
        `Interrupted.${write ? " A write may already have been applied; check before retrying." : ""}\n`,
      );
      return EXIT.interrupted;
    }
    if (executeTimeout.aborted)
      return fail(
        io,
        `${coldTimeout(`${app.appId} ${target}`)}${unknownOutcome}`,
        EXIT.unavailable,
      );
    return fail(io, `Gateway unavailable.${unknownOutcome}`, EXIT.unavailable);
  }
}
