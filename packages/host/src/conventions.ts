import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const APP_ID = /^[a-z][a-z0-9-]{0,62}$/;

/** The app fields that have conventional defaults (D3: `defineApp({ plugins })` is enough). */
export interface AppConventionFields {
  readonly appId?: string;
  readonly version?: string;
  readonly plugins: readonly { readonly id: string }[];
}

export interface ResolveAppOptions {
  /**
   * Directory the defaults are read from: the nearest `package.json` at or above it supplies the
   * app ID (its unscoped name) and version. Defaults to the working directory.
   */
  readonly directory?: string;
}

interface PackageInfo {
  readonly name?: string;
  readonly version?: string;
  readonly directory: string;
}

function nearestPackage(start: string): PackageInfo | undefined {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    try {
      const value = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      return {
        directory,
        ...(typeof value.name === "string" ? { name: value.name } : {}),
        ...(typeof value.version === "string" ? { version: value.version } : {}),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    if (dirname(directory) === directory) return undefined;
  }
}

/**
 * Turns a package or directory name into an app ID: drops an npm scope, lowercases and replaces
 * other characters with hyphens. Returns `undefined` when nothing valid remains.
 */
export function appIdFromName(name: string): string | undefined {
  const unscoped = name.replace(/^@[^/]+\//, "");
  const candidate = unscoped
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return APP_ID.test(candidate) ? candidate : undefined;
}

/**
 * Fills the conventional defaults of an app definition: the app ID comes from the nearest
 * `package.json` name (without its scope), then the directory name; the version from that
 * `package.json`, then `0.0.0`. Explicit values always win and are validated.
 */
export function resolveAppDefinition<T extends AppConventionFields>(
  definition: T,
  options: ResolveAppOptions = {},
): T & { readonly appId: string; readonly version: string } {
  if (definition.appId !== undefined && definition.version !== undefined) {
    if (!APP_ID.test(definition.appId))
      throw new Error("appId must use lowercase letters, digits and hyphens (at most 63)");
    return definition as T & { appId: string; version: string };
  }
  const directory = resolve(options.directory ?? process.cwd());
  const pkg = nearestPackage(directory);
  const appId =
    definition.appId ??
    (pkg?.name === undefined ? undefined : appIdFromName(pkg.name)) ??
    appIdFromName(basename(pkg?.directory ?? directory));
  if (appId === undefined)
    throw new Error(
      "Cannot infer an app ID from package.json or the directory name; set appId in defineApp",
    );
  if (!APP_ID.test(appId))
    throw new Error("appId must use lowercase letters, digits and hyphens (at most 63)");
  return { ...definition, appId, version: definition.version ?? pkg?.version ?? "0.0.0" };
}
