import {
  DatabaseProviderConfigError,
  credentialUrl,
  type DatabaseConnectionUse,
  type DatabaseProvider,
} from "./database-provider.js";

/**
 * Neon serverless PostgreSQL adapter (MD05's recorded fallback; PD2). Connections are plain
 * TCP with TLS (`sslmode=verify-full`, the server certificate is publicly trusted) to the
 * project's endpoint: serving traffic uses the **pooled** endpoint (`ep-…-pooler…`, PgBouncer in
 * transaction mode), and provisioning/migrations/advisory locks use the **direct** endpoint,
 * because they need a real session. Authorization is by role password only: no volume, no
 * cloud IAM. Per-app databases and least-privilege roles are created with plain SQL by the
 * same `PostgresAppDatabase` as on every adapter, connected as a dedicated provisioner role
 * (`CREATEDB CREATEROLE`, no `BYPASSRLS`), never as the project owner. Credentials live in
 * Secret Manager like on Cloud SQL. See docs/mvp/DATABASE.md.
 */
const DIRECT_HOST =
  /^(ep-[a-z0-9]+(?:-[a-z0-9]+)*?)(-pooler)?(\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech)$/;

export interface NeonDatabaseOptions {
  /** The endpoint host, direct or pooled form (`ep-….<region>.aws.neon.tech`). */
  readonly host: string;
  /**
   * Whether serving traffic uses the pooled endpoint (default `true`). `false` sends runtimes to
   * the direct endpoint (fewer connections available; no pooler in the path).
   */
  readonly pooled?: boolean;
}

export function neonEndpoints(host: string): { readonly direct: string; readonly pooled: string } {
  const match = DIRECT_HOST.exec(host.toLowerCase());
  if (!match) throw new DatabaseProviderConfigError("Invalid Neon endpoint host");
  return { direct: `${match[1]}${match[3]}`, pooled: `${match[1]}-pooler${match[3]}` };
}

export function neonDatabase(options: NeonDatabaseOptions): DatabaseProvider {
  const endpoints = neonEndpoints(options.host);
  const serving = options.pooled === false ? endpoints.direct : endpoints.pooled;
  const tls = (url: URL): string => {
    url.searchParams.delete("sslmode");
    url.searchParams.delete("host");
    url.searchParams.set("sslmode", "verify-full");
    return url.href;
  };
  return {
    kind: "neon",
    connectionUrl(value: string, use: DatabaseConnectionUse) {
      const url = new URL(value);
      url.hostname = use === "runtime" ? serving : endpoints.direct;
      url.port = "";
      return tls(url);
    },
    runtimeUrl: (database, role, password) => tls(credentialUrl(serving, database, role, password)),
    runtimeAttachment: () => undefined,
    authorizeRuntime: () => Promise.resolve(),
  };
}
