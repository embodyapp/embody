import { readFileSync } from "node:fs";
import {
  CachedGatewayStore,
  openPlatformExtras,
  openPlatformStore,
  postgresCatalogSource,
  structuredLogger,
} from "@embody/gateway";
import { readConfig } from "./config.js";
import { googleIdentityTokens } from "./identity.js";
import { startWorkspaceGateway } from "./runtime.js";

// Hosted profile: the workspace gateway on its own. Apps are services of their own (for example
// one Cloud Run service per app, @embody/host's app server), reached like every published app:
// only when their HTTPS endpoint is in the calling workspace's catalog, with this service's Google
// ID token (Cloud Run IAM) and a per-app gateway token. Nothing is bundled, so no loopback
// endpoint is reachable or accepted.
//
// Configuration comes from the environment, merged with a JSON file of the same variables
// (DEMO_CONFIG_FILE, a mounted secret). See README.md and deploy/README.md for the variables.
const configFile = process.env["DEMO_CONFIG_FILE"];
const secretConfig = configFile
  ? (JSON.parse(readFileSync(configFile, "utf8")) as NodeJS.ProcessEnv)
  : {};
const config = readConfig({ ...process.env, ...secretConfig });
const { releases, probe } = openPlatformExtras(config.platformUrl, config.caFile);
// The catalog cache, shared by everything that reads the catalog. `platform` is the raw Postgres
// store: it also holds the OAuth members, which are never cached.
const platform = await openPlatformStore(config.platformUrl, config.caFile, {
  allowPrivateEndpoints: false,
  ...(config.callsPerMinute ? { callsPerMinute: config.callsPerMinute } : {}),
});
const store = new CachedGatewayStore(platform, postgresCatalogSource(probe));
// EMBODY_LOCAL_APPS=1 lets a local test of this layout reach catalogued http://127.0.0.1 apps
// (split stacks, the container smoke). Refused on Cloud Run, where only HTTPS services are reachable.
const localApps = process.env["EMBODY_LOCAL_APPS"] === "1";
if (localApps && process.env["K_SERVICE"])
  throw new Error("EMBODY_LOCAL_APPS is for local tests only");
const image = process.env["EMBODY_IMAGE_DIGEST"];
const runtime = await startWorkspaceGateway({
  workspaceId: config.workspaceId,
  signingKey: config.signingKey,
  issuer: config.issuer,
  port: config.port,
  store,
  members: platform,
  apps: [],
  releases,
  source: "hosted",
  remoteApps: localApps ? "any" : "https",
  ...(image ? { image } : {}),
  ...(config.oauth ? { oauth: config.oauth } : {}),
  ...(process.env["EMBODY_LOG"] === "off"
    ? {}
    : {
        log: structuredLogger({
          component: "gateway",
          ...(process.env["EMBODY_GCP_PROJECT"]
            ? { project: process.env["EMBODY_GCP_PROJECT"] }
            : {}),
        }),
      }),
  identityToken: googleIdentityTokens({ metadata: true }),
});
console.log(config.oauth ? `OAuth sign-in: on (${config.oauth.issuer})` : "OAuth sign-in: off");
console.log(`Workspace gateway listening on ${runtime.workspaceUrl}`);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    void runtime
      .stop()
      .then(() => Promise.all([store.close(), releases.close(), probe.end()]))
      .catch(() => {
        console.error("Gateway shutdown failed");
        process.exitCode = 1;
      });
  });
