// M13 qualification deployment worker: the real controller (`@embody/gateway`) on Cloud Run with
// the real M13 release stages: Cloud Run candidates, runtime identities and database secrets
// (Google adapters), per-app databases and framework migrations on the run's Cloud SQL instance
// through the provisioner role, health checks with the worker's own identity, and the candidate
// sweep. Woken only by the controller queue's OIDC tasks, as in M12. No fault injection.
import { platformInvokerVerifier } from "../../../packages/auth/dist/index.js";
import {
  BuildAdmission,
  CandidateSweep,
  CloudBuildProvider,
  DeploymentController,
  GcsSourceObjectStore,
  GoogleReleaseProvider,
  PostgresAppDatabase,
  PostgresGatewayStore,
  ReleaseStages,
  appResourceNames,
  cloudRunHealthProbe,
  databaseProviderFromConfig,
  createDeploymentWorker,
} from "../../../packages/gateway/dist/index.js";
import { cloudTasksQueue } from "../../../packages/host/dist/index.js";
import {
  STORAGE_MIGRATIONS,
  STORAGE_RUNTIME_FUNCTIONS,
} from "../../../packages/storage/dist/index.js";

const env = process.env;
const required = [
  "EMBODY_PLATFORM_URL",
  "EMBODY_PROVISIONER_URL",
  "EMBODY_M12_RECIPE",
  "EMBODY_M12_SOURCE_BUCKET",
  "EMBODY_M12_READ_SIGNER",
  "EMBODY_M12_QUEUE",
  "EMBODY_M12_TASK_URL",
  "EMBODY_M12_INVOKER",
  "EMBODY_M13_PLATFORM",
  "EMBODY_M13_PROJECT_NUMBER",
  "EMBODY_M13_WAKE_SERVICE",
];
for (const name of required) if (!env[name]) throw new Error(`Missing ${name}`);
// PD2: the database adapter comes from configuration only (Cloud SQL when
// EMBODY_SQL_CONNECTION is set; EMBODY_DATABASE_PROVIDER=neon + EMBODY_NEON_HOST for Neon).
const sql = databaseProviderFromConfig(env);
if (
  sql.kind === "cloudsql" &&
  !/^[a-z][a-z0-9-]+:us-central1:embody-test-[a-z0-9-]+$/.test(env.EMBODY_SQL_CONNECTION)
)
  throw new Error("Approved SQL connection required");
const platform = JSON.parse(env.EMBODY_M13_PLATFORM);
const project = env.EMBODY_GCP_PROJECT ?? env.EMBODY_SQL_CONNECTION?.split(":")[0];
if (!project) throw new Error("Missing EMBODY_GCP_PROJECT");
const recipe = JSON.parse(env.EMBODY_M12_RECIPE);
const store = new PostgresGatewayStore(sql.connectionUrl(env.EMBODY_PLATFORM_URL, "runtime"));
const builds = new CloudBuildProvider({ recipe, timeoutMs: 15_000 });
const google = new GoogleReleaseProvider({
  project,
  region: "us-central1",
  projectNumber: env.EMBODY_M13_PROJECT_NUMBER,
  prefix: platform.prefix,
  database: sql,
  wakeService: env.EMBODY_M13_WAKE_SERVICE,
});
const migrations = STORAGE_MIGRATIONS.map((m) => ({
  version: m.version,
  compatibility: m.compatibility,
  postgres: m.postgres,
  ...(m.readerFloor !== undefined ? { readerFloor: m.readerFloor } : {}),
}));
const database = new PostgresAppDatabase({
  provisionerUrl: env.EMBODY_PROVISIONER_URL,
  provider: sql,
  migrations,
  runtimeFunctions: STORAGE_RUNTIME_FUNCTIONS,
});
const queue = cloudTasksQueue({
  queue: env.EMBODY_M12_QUEUE,
  url: env.EMBODY_M12_TASK_URL,
  audience: env.EMBODY_M12_TASK_URL,
  invokerEmail: env.EMBODY_M12_INVOKER,
});
const controller = new DeploymentController({
  store,
  queue,
  builds: new BuildAdmission({
    store,
    provider: builds,
    recipe,
    sources: new GcsSourceObjectStore({
      bucket: env.EMBODY_M12_SOURCE_BUCKET,
      signerEmail: env.EMBODY_M12_READ_SIGNER.replace("-r-", "-u-"),
      readSignerEmail: env.EMBODY_M12_READ_SIGNER,
      timeoutMs: 10_000,
    }),
  }),
  stages: new ReleaseStages({
    platform: { ...platform, database: sql },
    candidates: google,
    identities: google,
    database,
    health: cloudRunHealthProbe({ serviceAccountEmail: platform.controllerServiceAccount }),
    outputs: builds,
    store,
    migrations,
  }),
  sweeper: new CandidateSweep({ prefix: platform.prefix, candidates: google, store }),
  log: (record) => console.log(JSON.stringify(record)),
});
const app = createDeploymentWorker({
  controller,
  verifier: platformInvokerVerifier({
    audience: env.EMBODY_M12_TASK_URL,
    invokerEmail: env.EMBODY_M12_INVOKER,
  }),
  // Durable apps' stable wake route: forwards to the active release (review B1).
  wake: {
    baseUrl: platform.wakeBaseUrl,
    invokerFor: (workspaceId, appId) =>
      `${appResourceNames(platform.prefix, workspaceId, appId).invokerAccount}@${project}.iam.gserviceaccount.com`,
    mint: (email, audience, signal) => google.mintIdToken(email, audience, signal),
    store,
  },
});
await app.listen({ host: "0.0.0.0", port: Number(env.PORT ?? 8080) });
