// PD2 Cloud SQL adapter for the qualification harnesses (infra/mvp). The product adapter is
// `packages/gateway/src/database-cloud-sql.ts`; this dependency-free twin serves harnesses that
// run before or without a gateway build (M05 fixtures, M09/M12/M13 operators), and
// test/verification/database-seam.test.mjs keeps the two identical. Outside the adapters no
// harness or product file names the Cloud SQL connector, socket volume or client role
// (docs/mvp/DATABASE.md).
import { URL } from "node:url";

export const CLOUD_SQL_CLIENT_ROLE = "roles/cloudsql.client";
export const CLOUD_SQL_MOUNT = "/cloudsql";
/** The Cloud SQL Auth Proxy v2 binary inside harness images (Dockerfile.m05). */
export const CLOUD_SQL_PROXY_BINARY = "/usr/local/bin/cloud-sql-proxy";
/** Operator-side proxy binary for live harnesses (local path), checked before any spend. */
export const CLOUD_SQL_PROXY_ENV = "EMBODY_CLOUD_SQL_PROXY";
const VOLUME = "cloudsql";

export const cloudSqlConnection = (project, region, instance) => `${project}:${region}:${instance}`;
export const cloudSqlSocket = (connection) => `${CLOUD_SQL_MOUNT}/${connection}`;
/** Cloud Run v2 template `volumes` entry for the instance's connector socket. */
export const cloudSqlVolumes = (connection) => [
  { name: VOLUME, cloudSqlInstance: { instances: [connection] } },
];
/** Cloud Run v2 container `volumeMounts` for the connector socket. */
export const cloudSqlVolumeMounts = () => [{ name: VOLUME, mountPath: CLOUD_SQL_MOUNT }];
/** Cloud Run v1 (Admin API v1 / jobs) volume and mount shapes are the same objects. */
export const cloudSqlAttachment = (connection) => ({
  volumes: cloudSqlVolumes(connection),
  volumeMounts: cloudSqlVolumeMounts(),
});
/** Points a DSN at the mounted socket directory (keeps credentials, database and other params). */
export function viaCloudSqlSocket(dsn, connection) {
  const url = new URL(dsn);
  url.searchParams.set("host", cloudSqlSocket(connection));
  return url.href;
}
/** Cloud SQL Admin resource name, as IAM conditions and API paths use it. */
export const cloudSqlInstanceResource = (project, instance) =>
  `projects/${project}/instances/${instance}`;
/** The product adapter's runtime connector condition (one shared instance). */
export const cloudSqlInstanceCondition = (project, instance) =>
  `resource.name == "${cloudSqlInstanceResource(project, instance)}"`;
/** A project-IAM-admin condition that may only modify the Cloud SQL client role. */
export const ONLY_CLOUD_SQL_CLIENT = `api.getAttribute('iam.googleapis.com/modifiedGrantsByRole', []).hasOnly(['${CLOUD_SQL_CLIENT_ROLE}'])`;
/** Auth Proxy arguments: listen on loopback `port` for `connection`. */
export const cloudSqlProxyArgs = (connection, port = 5432) => [
  `--port=${port}`,
  "--address=127.0.0.1",
  connection,
];
