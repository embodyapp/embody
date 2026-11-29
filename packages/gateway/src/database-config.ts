import { cloudSqlDatabase } from "./database-cloud-sql.js";
import { neonDatabase } from "./database-neon.js";
import {
  DatabaseProviderConfigError,
  postgresDatabase,
  type DatabaseProvider,
} from "./database-provider.js";

/**
 * Selects the database adapter from configuration only (PD2):
 *
 * - `EMBODY_DATABASE_PROVIDER=cloudsql` (default when `EMBODY_SQL_CONNECTION` is set):
 *   `EMBODY_SQL_CONNECTION=project:region:instance`; `EMBODY_SQL_SOCKET=false` keeps the
 *   platform DSN's host (local smoke through the Auth Proxy).
 * - `EMBODY_DATABASE_PROVIDER=neon`: `EMBODY_NEON_HOST=ep-….<region>.aws.neon.tech`;
 *   `EMBODY_NEON_POOLED=false` sends serving traffic to the direct endpoint.
 * - `EMBODY_DATABASE_PROVIDER=postgres`: `EMBODY_DATABASE_RUNTIME_HOST=host[:port]` or a socket
 *   directory (local fixtures, CI).
 */
export function databaseProviderFromConfig(
  env: Readonly<Record<string, string | undefined>>,
): DatabaseProvider {
  const kind =
    env["EMBODY_DATABASE_PROVIDER"]?.trim() || (env["EMBODY_SQL_CONNECTION"] ? "cloudsql" : "");
  switch (kind) {
    case "cloudsql":
      return cloudSqlDatabase({
        connection: required(env, "EMBODY_SQL_CONNECTION"),
        platformSocket: env["EMBODY_SQL_SOCKET"] !== "false",
      });
    case "neon":
      return neonDatabase({
        host: required(env, "EMBODY_NEON_HOST"),
        pooled: env["EMBODY_NEON_POOLED"] !== "false",
      });
    case "postgres":
      return postgresDatabase({ runtimeHost: required(env, "EMBODY_DATABASE_RUNTIME_HOST") });
    default:
      throw new DatabaseProviderConfigError(
        "EMBODY_DATABASE_PROVIDER must be cloudsql, neon or postgres",
      );
  }
}
function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new DatabaseProviderConfigError(`Missing ${name}`);
  return value;
}
