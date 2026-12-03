// PD2 in-region Neon qualification (docs/mvp/DATABASE.md): runs `neon-qualify.mjs` as a Cloud Run
// job in us-central1 — the production path from Cloud Run to Neon — instead of from the operator's
// machine, whose round trips make the suites time out (as M09 found for Cloud SQL).
//
//   node infra/mvp/database/neon-job.mjs [--cold=3] [--plan]
//
// Operator prerequisites: gcloud logged in with rights on the project, Docker with buildx, a clean
// committed checkout (the image is built from it), and the Neon env file read by `neon-qualify.mjs`. Every resource
// is run-scoped (`embody-test-pd2-<run>`, label managed_by=embody-pd2) and deleted in `finally`:
// the image (built locally for linux/amd64 and pushed), the registry login, the job, the secret and the service account; the
// inventory is then verified empty. The Neon owner URL travels only as a Secret Manager version
// read by the job's own identity; it is never an argument, a log line or an env literal.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL, URL } from "node:url";
import { promisify } from "node:util";
import { ownerUrl } from "./neon-qualify.mjs";

const ROOT = new URL("../../../", import.meta.url).pathname;
const PROJECT = process.env.EMBODY_GCP_PROJECT ?? "embody-cloud";
const REGION = "us-central1";
const REPOSITORY = process.env.EMBODY_PD2_REPOSITORY ?? "embody-test-m05-images";
const LABEL = "managed_by=embody-pd2";
const run = promisify(execFile);

/** Cost estimate (list prices, us-central1), recorded in the POC ledger before any spend. */
export function estimate({ cold = 3 } = {}) {
  const jobSeconds = (20 + cold * 6.5) * 60; // suites ≈ 20 min in-region + idle waits
  const cpu = 2 * jobSeconds * 0.000018;
  const memory = 4 * jobSeconds * 0.000002;
  const build = 0; // built on the operator
  const storage = 0.01; // image and source archive for under a day
  return { jobSeconds, usd: Math.round((cpu + memory + build + storage) * 100) / 100 };
}

const gcloud = async (args, { input, quiet } = {}) => {
  if (input === undefined) {
    const { stdout } = await run("gcloud", [...args, `--project=${PROJECT}`, "--quiet"], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  }
  // Secret payloads go through stdin only.
  return new Promise((resolve, reject) => {
    const child = spawn("gcloud", [...args, `--project=${PROJECT}`, "--quiet"], {
      stdio: ["pipe", "pipe", quiet ? "ignore" : "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`gcloud ${args[0]} ${args[1]} failed`)),
    );
    child.stdin.end(input);
  });
};
/** A local tool; `input` goes to stdin (never an argument). Output is not echoed. */
const command = (program, args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: ROOT, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)));
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${program} ${args[0]} failed: ${stderr.slice(-400)}`)),
    );
    child.stdin.end(input ?? "");
  });
const retry = async (operation, attempts = 12) => {
  for (let attempt = 1; ; attempt++)
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await delay(10_000);
    }
};

export async function neonJob({ cold = 3, plan = false } = {}) {
  const id = `embody-test-pd2-${randomBytes(3).toString("hex")}`;
  const runId = id.slice(-6);
  const email = `${id}@${PROJECT}.iam.gserviceaccount.com`;
  const { stdout: sha } = await run("git", ["rev-parse", "HEAD"], { cwd: ROOT });
  const { stdout: dirty } = await run("git", ["status", "--porcelain"], { cwd: ROOT });
  if (dirty.trim()) throw new Error("Commit first: the image is built from the checkout");
  const image = `${REGION}-docker.pkg.dev/${PROJECT}/${REPOSITORY}/pd2-neon:${runId}`;
  const cost = estimate({ cold });
  const summary = { run: id, commit: sha.trim(), image, estimateUsd: cost.usd };
  if (plan) return { plan: true, ...summary };
  const owner = await ownerUrl(); // validated before anything is created
  const created = { account: false, secret: false, image: false, job: false, login: null };
  const directory = await mkdtemp(join(tmpdir(), "embody-pd2-job-"));
  try {
    try {
      await gcloud([
        "iam",
        "service-accounts",
        "create",
        id,
        `--display-name=${id}`,
        `--description=embody-pd2 run ${runId}`,
      ]);
      created.account = true;
      await gcloud([
        "secrets",
        "create",
        id,
        "--replication-policy=user-managed",
        `--locations=${REGION}`,
        `--labels=${LABEL},run=${runId}`,
      ]);
      created.secret = true;
      await gcloud(["secrets", "versions", "add", id, "--data-file=-"], {
        input: owner,
        quiet: true,
      });
      await retry(() =>
        gcloud([
          "secrets",
          "add-iam-policy-binding",
          id,
          `--member=serviceAccount:${email}`,
          "--role=roles/secretmanager.secretAccessor",
        ]),
      );
      // Image from this exact commit, built on the operator (linux/amd64) and pushed with a
      // short-lived token: no Cloud Build and no project IAM change (the project's default build
      // identity cannot read Cloud Build sources, run 1). The Cloud SQL harness image already
      // carries Node, pnpm and the built workspace; the job overrides its entrypoint.
      const registry = `https://${REGION}-docker.pkg.dev`;
      const token = (await gcloud(["auth", "print-access-token"])).trim();
      await command(
        "docker",
        ["login", "-u", "oauth2accesstoken", "--password-stdin", registry],
        token,
      );
      created.login = registry;
      created.image = true;
      await command("docker", [
        "buildx",
        "build",
        "--builder=desktop-linux",
        "--platform=linux/amd64",
        "-f",
        "Dockerfile.m05",
        "--build-arg",
        `EMBODY_SOURCE_SHA=${sha.trim()}`,
        "-t",
        image,
        "--push",
        ".",
      ]);
      created.job = true;
      const entry = [
        "mkdir -p /tmp/corepack-bin /tmp/corepack",
        "corepack enable --install-directory /tmp/corepack-bin",
        `PATH=/tmp/corepack-bin:$PATH node infra/mvp/database/neon-qualify.mjs --cold=${Number(cold)}`,
      ].join(" && ");
      await retry(
        () =>
          gcloud([
            "run",
            "jobs",
            "create",
            id,
            `--region=${REGION}`,
            `--image=${image}`,
            `--service-account=${email}`,
            `--set-secrets=EMBODY_NEON_OWNER_URL=${id}:1`,
            "--set-env-vars=COREPACK_HOME=/tmp/corepack,COREPACK_ENABLE_DOWNLOAD_PROMPT=0,EMBODY_NEON_COMPACT=1,EMBODY_NEON_EVIDENCE_DIR=/tmp/pd2",
            "--command=sh",
            `--args=-c,${entry}`,
            "--task-timeout=3600s",
            "--max-retries=0",
            "--cpu=2",
            "--memory=4Gi",
            `--labels=${LABEL},run=${runId}`,
          ]),
        6,
      );
      const started = new Date().toISOString();
      await gcloud(["run", "jobs", "execute", id, `--region=${REGION}`, "--wait"]).catch(
        () => undefined,
      );
      await delay(30_000); // log ingestion
      // Cloud Run parses a one-line JSON stdout record into jsonPayload (run 3).
      const logs = JSON.parse(
        await gcloud([
          "logging",
          "read",
          `resource.type="cloud_run_job" AND resource.labels.job_name="${id}" AND timestamp>="${started}" AND jsonPayload.message="embody.pd2.neonQualification"`,
          "--format=json",
          "--limit=5",
        ]),
      );
      const line = logs.map((entry) => entry.jsonPayload).find(Boolean);
      summary.result = line ?? { error: "no qualification summary in the job logs" };
    } catch (error) {
      // Recorded, not thrown: the teardown report below must always reach the operator.
      summary.error = String(error?.message ?? error).replace(
        /postgres(?:ql)?:\/\/\S+/g,
        "[REDACTED]",
      );
    }
  } finally {
    // Reverse order; every step is attempted, failures are reported, nothing else is touched.
    const failures = [];
    const attempt = async (name, args) => gcloud(args).catch(() => failures.push(name));
    if (created.job) await attempt("job", ["run", "jobs", "delete", id, `--region=${REGION}`]);
    if (created.image)
      await attempt("image", ["artifacts", "docker", "images", "delete", image, "--delete-tags"]);
    if (created.login)
      await command("docker", ["logout", created.login]).catch(() => failures.push("login"));
    if (created.secret) await attempt("secret", ["secrets", "delete", id]);
    if (created.account) await attempt("account", ["iam", "service-accounts", "delete", email]);
    await rm(directory, { recursive: true, force: true });
    const left = [];
    const has = async (args) => (await gcloud(args).catch(() => "")).trim() !== "";
    if (
      await has([
        "run",
        "jobs",
        "list",
        `--region=${REGION}`,
        `--filter=metadata.name=${id}`,
        "--format=value(name)",
      ])
    )
      left.push("job");
    if (await has(["secrets", "list", `--filter=name~${id}`, "--format=value(name)"]))
      left.push("secret");
    if (
      await has([
        "iam",
        "service-accounts",
        "list",
        `--filter=email=${email}`,
        "--format=value(email)",
      ])
    )
      left.push("account");
    if (
      await has([
        "artifacts",
        "docker",
        "images",
        "list",
        `${REGION}-docker.pkg.dev/${PROJECT}/${REPOSITORY}/pd2-neon`,
        `--filter=tags:${runId}`,
        "--format=value(version)",
      ])
    )
      left.push("image");
    summary.teardown = { failures, left };
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cold = Number(
    /^--cold=(\d+)$/.exec(process.argv.find((a) => a.startsWith("--cold=")) ?? "")?.[1] ?? 3,
  );
  neonJob({ cold, plan: process.argv.includes("--plan") })
    .then((report) => {
      console.log(JSON.stringify({ message: "embody.pd2.neonJob", ...report }, null, 2));
      if (!report.plan && (!report.result?.pass || report.teardown?.left?.length))
        process.exitCode = 1;
    })
    .catch((error) => {
      console.log(
        JSON.stringify({
          message: "embody.pd2.neonJob",
          error: String(error?.message).replace(/postgres(?:ql)?:\/\/\S+/g, "[REDACTED]"),
        }),
      );
      process.exitCode = 1;
    });
}
