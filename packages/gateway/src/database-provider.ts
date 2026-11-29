/**
 * PD2 database provider seam (docs/mvp/DATABASE.md). Everything that depends on *where* the
 * managed PostgreSQL runs lives behind `DatabaseProvider`: the connection strings the platform
 * and app runtimes use, the runtime's volume attachment, and the cloud IAM a runtime identity
 * needs to reach the database. Database and role provisioning, migrations and grants are plain
 * PostgreSQL 16 (`PostgresAppDatabase`) and run unchanged on every adapter; an adapter only
 * decides which endpoint they connect to.
 *
 * Adapters: `postgresDatabase` (any directly reachable server: local fixtures, CI),
 * `cloudSqlDatabase` (the MD05 default; `database-cloud-sql.ts`) and `neonDatabase` (the
 * recorded fallback; `database-neon.ts`). `databaseProviderFromConfig` selects one from
 * configuration only, so switching providers needs no code edit.
 *
 * Provider-specific names (connector volumes, IAM roles, endpoint host formats) must not appear
 * outside the adapter files; `test/verification/database-seam.test.mjs` enforces it.
 */

/** A Cloud Run service template volume, in the Admin API v2 shape. */
export type DatabaseVolume = Readonly<Record<string, unknown>> & { readonly name: string };
export interface DatabaseVolumeMount {
  readonly name: string;
  readonly mountPath: string;
}
/** What a runtime container needs attached to reach the database (none for TCP/TLS providers). */
export interface DatabaseAttachment {
  readonly volumes: readonly DatabaseVolume[];
  readonly volumeMounts: readonly DatabaseVolumeMount[];
}
/** A project IAM member grant limited by an IAM condition. */
export interface ConditionedProjectGrant {
  readonly role: string;
  readonly member: string;
  readonly condition: { readonly title: string; readonly expression: string };
}
/** The one cloud IAM operation an adapter may use to authorize a runtime identity. */
export interface ProjectIamWriter {
  addConditionedProjectMember(grant: ConditionedProjectGrant, signal: AbortSignal): Promise<void>;
}
/**
 * `runtime`: serving traffic (an app runtime or the gateway): pooled where the provider pools.
 * `migration`: provisioning, DDL, migrations and advisory locks: always a direct session.
 */
export type DatabaseConnectionUse = "runtime" | "migration";

export interface DatabaseProvider {
  readonly kind: "postgres" | "cloudsql" | "neon";
  /**
   * Adapts a configured DSN (role, password, database) to this provider's transport for the
   * given use. Credentials and the database name are kept; only the endpoint and transport
   * parameters change. Idempotent.
   */
  connectionUrl(url: string, use: DatabaseConnectionUse): string;
  /** The URL an app runtime connects with, stored in its database secret. */
  runtimeUrl(database: string, role: string, password: string): string;
  /** Volumes and mounts the runtime container needs, or `undefined`. */
  runtimeAttachment(): DatabaseAttachment | undefined;
  /**
   * Lets a runtime identity reach the database at the network/connector level (never database
   * access, which stays per app role). Idempotent; a no-op for providers that authorize by
   * password over TLS.
   */
  authorizeRuntime(email: string, iam: ProjectIamWriter, signal: AbortSignal): Promise<void>;
}

/** Thrown for invalid adapter configuration (values are never echoed). */
export class DatabaseProviderConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DatabaseProviderConfigError";
  }
}

export const credentialUrl = (
  host: string,
  database: string,
  role: string,
  password: string,
): URL =>
  new URL(
    `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${host}/${database}`,
  );

/**
 * Plain PostgreSQL reachable at `runtimeHost`: `host[:port]`, or an absolute socket directory.
 * A URL needs a host (the hosted app validates it): with a socket directory the URL names
 * `localhost` and passes the directory as `host`, which the driver uses instead.
 */
export function postgresDatabase(options: { readonly runtimeHost: string }): DatabaseProvider {
  const { runtimeHost } = options;
  if (!runtimeHost) throw new DatabaseProviderConfigError("PostgreSQL runtime host required");
  return {
    kind: "postgres",
    connectionUrl: (url) => url,
    runtimeUrl(database, role, password) {
      const user = encodeURIComponent(role);
      const secret = encodeURIComponent(password);
      return runtimeHost.startsWith("/")
        ? `postgresql://${user}:${secret}@localhost/${database}?host=${encodeURIComponent(runtimeHost)}`
        : `postgresql://${user}:${secret}@${runtimeHost}/${database}`;
    },
    runtimeAttachment: () => undefined,
    authorizeRuntime: () => Promise.resolve(),
  };
}
