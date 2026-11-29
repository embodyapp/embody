import {
  DatabaseProviderConfigError,
  postgresDatabase,
  type DatabaseAttachment,
  type DatabaseProvider,
} from "./database-provider.js";

/**
 * Cloud SQL for PostgreSQL adapter (MD05 default): one shared instance, reached from Cloud Run
 * through the Cloud SQL connector's Unix socket volume, authorized per runtime identity by
 * `roles/cloudsql.client` **conditioned on the one shared instance** (M13 review note 1). This is
 * the only product file that knows these names (docs/mvp/DATABASE.md).
 */
export const CLOUD_SQL_CLIENT_ROLE = "roles/cloudsql.client";
export const CLOUD_SQL_MOUNT = "/cloudsql";
const VOLUME = "cloudsql";
const CONNECTION = /^([a-z][a-z0-9-]{4,28}[a-z0-9]):([a-z]+-[a-z]+\d+):([a-z][a-z0-9-]{0,96})$/;

export interface CloudSqlDatabaseOptions {
  /** `project:region:instance` connection name of the shared instance. */
  readonly connection: string;
  /**
   * Whether this process (the platform side) reaches the instance through the mounted socket.
   * `false` keeps a configured DSN's host (local smoke runs through the Auth Proxy). App
   * runtimes always use the socket.
   */
  readonly platformSocket?: boolean;
}

export function parseCloudSqlConnection(connection: string): {
  readonly project: string;
  readonly region: string;
  readonly instance: string;
} {
  const match = CONNECTION.exec(connection);
  if (!match) throw new DatabaseProviderConfigError("Invalid Cloud SQL connection name");
  return { project: match[1]!, region: match[2]!, instance: match[3]! };
}
export const cloudSqlSocket = (connection: string): string => `${CLOUD_SQL_MOUNT}/${connection}`;
export const cloudSqlAttachment = (connection: string): DatabaseAttachment => ({
  volumes: [{ name: VOLUME, cloudSqlInstance: { instances: [connection] } }],
  volumeMounts: [{ name: VOLUME, mountPath: CLOUD_SQL_MOUNT }],
});
/** The IAM condition limiting a runtime's connector access to the one shared instance. */
export const cloudSqlInstanceCondition = (project: string, instance: string): string =>
  `resource.name == "projects/${project}/instances/${instance}"`;

export function cloudSqlDatabase(options: CloudSqlDatabaseOptions): DatabaseProvider {
  const { project, instance } = parseCloudSqlConnection(options.connection);
  const socket = cloudSqlSocket(options.connection);
  const runtime = postgresDatabase({ runtimeHost: socket });
  return {
    kind: "cloudsql",
    connectionUrl(url) {
      if (options.platformSocket === false) return url;
      const dsn = new URL(url);
      dsn.searchParams.set("host", socket);
      return dsn.href;
    },
    runtimeUrl: (database, role, password) => runtime.runtimeUrl(database, role, password),
    runtimeAttachment: () => cloudSqlAttachment(options.connection),
    authorizeRuntime: (email, iam, signal) =>
      iam.addConditionedProjectMember(
        {
          role: CLOUD_SQL_CLIENT_ROLE,
          member: `serviceAccount:${email}`,
          condition: {
            title: "embody app runtimes: shared instance only",
            expression: cloudSqlInstanceCondition(project, instance),
          },
        },
        signal,
      ),
  };
}
