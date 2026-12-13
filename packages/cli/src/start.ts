import { runApp, type AppHostRuntime, type RunAppOptions } from "@embody/host";
import { loadApp, locateConfig } from "./config.js";

/** Default SQLite file of `embody start` (reference profile), relative to the app. */
export const START_SQLITE_PATH = ".embody/app.sqlite";

/**
 * `embody start [config|dir]`: loads the app's config (TypeScript runs directly, or a built
 * `dist/embody.config.js`) and runs its host until SIGINT or SIGTERM. It replaces each app's
 * hand-written `src/index.ts`. Settings come from the environment as for `createAppHost`.
 */
export async function startApp(
  path?: string,
  options: RunAppOptions = {},
): Promise<AppHostRuntime> {
  const app = await loadApp(await locateConfig(path), { defaultSqlitePath: START_SQLITE_PATH });
  return runApp(app, options);
}
