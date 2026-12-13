// Deploys the workspace gateway to Cloud Run (the gateway only: apps are their own services).
//   node apps/gateway/deploy/deploy.mjs <image@sha256:…> [--no-traffic --tag=<name>]
// --no-traffic: the new revision gets no traffic, only its tagged URL (https://<tag>---<service>…),
// for a smoke test before `gcloud run services update-traffic`. Prints the serving revision (the
// rollback target) before changing anything. Reads the target and settings from the deploy env
// file (deploy-target.mjs). Build the app first (pnpm --filter "@embody/app-gateway..." build).
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { runtimeVariables, SYSTEM_CA } from "../dist/src/service.js";
import { envFile, literal, readEnvFile, settings } from "./deploy-target.mjs";

const env = await readEnvFile();
const setting = settings(env);
const project = setting("GCP_PROJECT");
const region = setting("GCP_REGION");
const service = setting("GATEWAY_SERVICE");
const identity = setting("GATEWAY_SERVICE_ACCOUNT");
if (!identity.endsWith(`@${project}.iam.gserviceaccount.com`))
  throw new Error("GATEWAY_SERVICE_ACCOUNT must be a service account email in GCP_PROJECT");
const secret = `${service}-runtime`;
const image = process.argv[2];
const noTraffic = process.argv.includes("--no-traffic");
const tag = process.argv.find((a) => a.startsWith("--tag="))?.slice("--tag=".length);
if (noTraffic && !/^[a-z][a-z0-9-]{0,30}$/.test(tag ?? ""))
  throw new Error("--no-traffic needs --tag=<name> (lower case)");
// Gateway images: any Artifact Registry repository of GCP_PROJECT, by digest.
const imageRef = new RegExp(
  `^[a-z0-9-]+-docker\\.pkg\\.dev/${literal(project)}/[a-z0-9._-]+/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$`,
);
if (!image || !imageRef.test(image))
  throw new Error("Supply the reviewed immutable gateway image digest");

// The database CA: a Secret Manager secret holding the PEM (DATABASE_CA_SECRET), mounted as a file,
// or DATABASE_CA_FILE=system when the database's chain is publicly trusted. Never baked into the image.
const caSecret = (process.env.DATABASE_CA_SECRET ?? env.DATABASE_CA_SECRET ?? "").trim();
const caMount = "/var/run/secrets/database-ca/ca.crt";
const caFile = caSecret
  ? caMount
  : (process.env.DATABASE_CA_FILE ?? env.DATABASE_CA_FILE ?? "").trim() === SYSTEM_CA
    ? SYSTEM_CA
    : undefined;
// Gateway only: the platform connection, the workspace id, the signing key, the token issuer, the
// CA path and, when configured, the OAuth sign-in settings. App database URLs belong to each app's
// own service. Validated here, before any gcloud call.
const variables = runtimeVariables({ ...env, DATABASE_CA_FILE: caFile });
console.log(
  variables.GATEWAY_OAUTH_ISSUER
    ? `OAuth sign-in: on (${variables.GATEWAY_OAUTH_ISSUER})`
    : "OAuth sign-in: off",
);

function gcloud(args, optional = false) {
  const result = spawnSync("gcloud", [...args, `--project=${project}`, "--quiet"], {
    encoding: "utf8",
  });
  if (result.status !== 0 && !optional)
    throw new Error(`gcloud ${args.slice(0, 3).join(" ")} failed: ${result.stderr}`);
  return result;
}
function missing(result) {
  if (result.status === 0) return false;
  if (!/NOT_FOUND|not found|does not exist/i.test(result.stderr))
    throw new Error("GCP resource inspection failed; refusing to assume resource is missing");
  return true;
}
const latestVersion = (name) => {
  const version = gcloud([
    "secrets",
    "versions",
    "describe",
    "latest",
    `--secret=${name}`,
    "--format=value(name)",
  ])
    .stdout.trim()
    .split("/")
    .at(-1);
  if (!/^\d+$/.test(version ?? ""))
    throw new Error(`Could not identify the latest version of ${name}`);
  return version;
};

// Record the serving revision first so a rollback target is known before anything changes.
const serving = gcloud(
  ["run", "services", "describe", service, `--region=${region}`, "--format=json(status.traffic)"],
  true,
);
const previous =
  serving.status === 0
    ? (JSON.parse(serving.stdout).status?.traffic ?? [])
        .filter((t) => t.percent === 100)
        .map((t) => t.revisionName)[0]
    : undefined;
if (previous) console.log(`Serving revision (rollback target): ${previous}`);
if (missing(gcloud(["iam", "service-accounts", "describe", identity], true)))
  gcloud([
    "iam",
    "service-accounts",
    "create",
    identity.split("@")[0],
    "--display-name=Embody gateway runtime",
  ]);
if (missing(gcloud(["secrets", "describe", secret], true)))
  gcloud(["secrets", "create", secret, "--replication-policy=automatic"]);
const dir = await mkdtemp(join(tmpdir(), "embody-gateway-secrets-"));
try {
  const file = join(dir, "runtime.json");
  await writeFile(file, JSON.stringify(variables), { mode: 0o600 });
  const versionName = gcloud([
    "secrets",
    "versions",
    "add",
    secret,
    `--data-file=${file}`,
    "--format=value(name)",
  ]).stdout.trim();
  const version = versionName.split("/").at(-1);
  if (!/^\d+$/.test(version ?? "")) throw new Error("Could not identify secret version");
  const mounts = [`/var/run/secrets/gateway/runtime.json=${secret}:${version}`];
  for (const name of [secret, ...(caSecret ? [caSecret] : [])])
    gcloud([
      "secrets",
      "add-iam-policy-binding",
      name,
      `--member=serviceAccount:${identity}`,
      "--role=roles/secretmanager.secretAccessor",
    ]);
  if (caSecret) mounts.push(`${caMount}=${caSecret}:${latestVersion(caSecret)}`);
  const result = gcloud([
    "run",
    "deploy",
    service,
    `--region=${region}`,
    `--image=${image}`,
    `--service-account=${identity}`,
    // One instance that takes concurrent requests: MCP sessions live in the instance's memory, and
    // with concurrency 1 (forced below 1 vCPU) a client's parallel requests start a second instance
    // that doesn't know the session. Billing stays per request (CPU throttled between requests).
    "--allow-unauthenticated",
    "--min=0",
    "--max=1",
    "--cpu=1",
    "--memory=512Mi",
    "--concurrency=20",
    "--execution-environment=gen1",
    "--cpu-throttling",
    "--cpu-boost",
    "--timeout=60",
    "--session-affinity",
    "--port=8080",
    ...(noTraffic ? ["--no-traffic", `--tag=${tag}`] : []),
    `--set-env-vars=GATEWAY_PROFILE=hosted,DEMO_CONFIG_FILE=/var/run/secrets/gateway/runtime.json,EMBODY_IMAGE_DIGEST=${image.split("@")[1]}`,
    // Replaces every earlier secret mount.
    `--set-secrets=${mounts.join(",")}`,
    "--format=value(status.url)",
  ]);
  const base = result.stdout.trim();
  const revision = gcloud([
    "run",
    "services",
    "describe",
    service,
    `--region=${region}`,
    "--format=value(status.latestCreatedRevisionName)",
  ]).stdout.trim();
  if (noTraffic) {
    const tagged = `https://${tag}---${new URL(base).host}`;
    console.log(
      `Deployed revision ${revision} with no traffic: ${tagged}/w/${variables.DEMO_WORKSPACE_ID}`,
    );
    console.log(
      `Shift traffic with: gcloud run services update-traffic ${service} --region=${region} --to-revisions=${revision}=100 --project=${project}`,
    );
  } else {
    const url = `${base}/w/${variables.DEMO_WORKSPACE_ID}`;
    const current = (await readFile(envFile, "utf8"))
      .split("\n")
      .filter((line) => !line.startsWith("EMBODY_GATEWAY_URL="));
    await writeFile(envFile, current.join("\n").trimEnd() + `\nEMBODY_GATEWAY_URL='${url}'\n`, {
      mode: 0o600,
    });
    console.log(`Deployed gateway revision ${revision}: ${url} (MCP: ${url}/mcp)`);
  }
  if (previous)
    console.log(
      `Roll back with: gcloud run services update-traffic ${service} --region=${region} --to-revisions=${previous}=100 --project=${project}`,
    );
  console.log(
    "Owner/agent tokens remain in the ignored env file; database admin credentials were not uploaded.",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
