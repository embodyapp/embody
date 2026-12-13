import { access } from "node:fs/promises";
import * as nodeModule from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveAppDefinition, type AppDefinition } from "@embody/host";

/** Config file names, in the order `embody dev` and `embody start` look for them. */
export const CONFIG_FILES = [
  "embody.config.ts",
  "embody.config.mts",
  "embody.config.js",
  "embody.config.mjs",
  "dist/embody.config.js",
] as const;

/** An app definition with its conventional defaults filled and its paths made absolute. */
export type LoadedApp = AppDefinition & {
  readonly appId: string;
  readonly version: string;
  /** The config file the app was loaded from. */
  readonly configPath: string;
  /** The directory the app's relative paths (SQLite file) resolve against. */
  readonly directory: string;
};

type ResolveHook = (
  specifier: string,
  context: { parentURL?: string | undefined },
  next: (specifier: string, context?: unknown) => { url: string; format?: string | null },
) => { url: string; format?: string | null; shortCircuit?: boolean };

let generation = 0;
const roots = new Set<string>();
let installed = false;

function inRoot(url: string): boolean {
  if (!url.startsWith("file:") || url.includes("/node_modules/")) return false;
  const path = fileURLToPath(url.split("?")[0]!);
  for (const root of roots) if (path.startsWith(`${root}${sep}`)) return true;
  return false;
}

/**
 * Lets Node load TypeScript app sources without a build: relative `.js`/`.mjs` imports from a
 * TypeScript file fall back to the `.ts`/`.mts` file next to it (the NodeNext convention), and
 * app files get a reload generation so `embody dev` re-evaluates edited plugins. Node strips
 * types itself (22.18+ and 24); this adds no compiler.
 */
export function enableSourceLoading(root: string): void {
  roots.add(resolve(root));
  if (installed) return;
  const register = (
    nodeModule as unknown as {
      registerHooks?: (hooks: { resolve: ResolveHook }) => unknown;
    }
  ).registerHooks;
  if (register === undefined)
    throw new Error("Loading embody.config.ts needs Node 22.18 or later, or Node 24");
  installed = true;
  register({
    resolve(specifier, context, next) {
      let result;
      try {
        result = next(specifier, context);
      } catch (error) {
        const parent = context.parentURL?.split("?")[0] ?? "";
        const typed = /\.m?ts$/.test(parent);
        const relative = specifier.startsWith("./") || specifier.startsWith("../");
        if (!typed || !relative || !/\.m?js$/.test(specifier)) throw error;
        result = next(specifier.replace(/\.(m?)js$/, ".$1ts"), context);
      }
      if (generation > 0 && inRoot(result.url))
        return {
          ...result,
          url: `${result.url.split("?")[0]}?embody-dev=${generation}`,
          shortCircuit: true,
        };
      return result;
    },
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The first conventional config file in `directory`, or `undefined`. */
export async function findConfig(directory: string): Promise<string | undefined> {
  for (const name of CONFIG_FILES) {
    const path = join(directory, name);
    if (await exists(path)) return path;
  }
  return undefined;
}

/** Resolves a command's config argument: a config file, or a directory holding one. */
export async function locateConfig(path: string | undefined): Promise<string> {
  const target = resolve(path ?? ".");
  if (path !== undefined && /\.(m?[jt]s)$/.test(target)) {
    if (!(await exists(target))) throw new Error(`Config file not found: ${path}`);
    return target;
  }
  const found = await findConfig(target);
  if (found === undefined)
    throw new Error(`No embody.config.ts found in ${path ?? "the current directory"}`);
  return found;
}

/**
 * Imports an app config (TypeScript or JavaScript), checks its shape and fills the conventional
 * defaults: app ID and version from `package.json`, SQLite path relative to the app.
 * `reload` re-evaluates the config and the app files it imports.
 */
export async function loadApp(
  configPath: string,
  options: { readonly reload?: boolean; readonly defaultSqlitePath?: string } = {},
): Promise<LoadedApp> {
  const path = resolve(configPath);
  const pkgDirectory = appDirectory(path);
  enableSourceLoading(pkgDirectory);
  if (options.reload) generation += 1;
  const url = pathToFileURL(path).href;
  const module = (await import(generation > 0 ? `${url}?embody-dev=${generation}` : url)) as {
    default?: unknown;
  };
  const value = module.default as Partial<AppDefinition> | undefined;
  if (value === null || typeof value !== "object" || !Array.isArray(value.plugins))
    throw new Error(`${path} must default-export defineApp({ plugins })`);
  const resolved = resolveAppDefinition(value as AppDefinition, { directory: pkgDirectory });
  const sqlitePath = resolved.sqlitePath ?? options.defaultSqlitePath;
  return {
    ...resolved,
    ...(sqlitePath === undefined
      ? {}
      : { sqlitePath: sqlitePath === ":memory:" ? sqlitePath : resolve(pkgDirectory, sqlitePath) }),
    configPath: path,
    directory: pkgDirectory,
  };
}

/** The app's root: the config's directory, or the package above a `dist/` build output. */
export function appDirectory(configPath: string): string {
  const directory = dirname(resolve(configPath));
  return directory.endsWith(`${sep}dist`) ? dirname(directory) : directory;
}

/** Absolute path of this CLI's executable script, for MCP client configs. */
export function cliScript(): string {
  return fileURLToPath(new URL("./bin.js", import.meta.url));
}
