// Builds the gateway image for Cloud Run (linux/amd64) from a clean main commit (prepare-release.mjs),
// pushes it and prints it by digest:
//   node apps/gateway/deploy/build-image.mjs
// The repository is ARTIFACT_REGISTRY (<region>-docker.pkg.dev/<project>/<repository>) and the image
// name GATEWAY_IMAGE_NAME (default embody-gateway), from the environment or the deploy env file. Needs
// Docker with buildx and `gcloud auth configure-docker <region>-docker.pkg.dev` once. Saves the
// digest as GATEWAY_IMAGE in the deploy env file, for deploy.mjs.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { readEnvFile, settings, writeEnvFile } from "./deploy-target.mjs";

const env = await readEnvFile();
const registry = settings(env)("ARTIFACT_REGISTRY");
if (!/^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9._-]+$/.test(registry))
  throw new Error(
    "ARTIFACT_REGISTRY must look like <region>-docker.pkg.dev/<project>/<repository>",
  );
const name = (process.env.GATEWAY_IMAGE_NAME ?? env.GATEWAY_IMAGE_NAME ?? "embody-gateway").trim();
if (!/^[a-z0-9._/-]+$/.test(name)) throw new Error("GATEWAY_IMAGE_NAME is not a valid image name");
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    ...options,
  });
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed`);
  return (result.stdout ?? "").trim();
};
const context = await mkdtemp(join(tmpdir(), "embody-gateway-release-"));
try {
  const prepare = fileURLToPath(new URL("./prepare-release.mjs", import.meta.url));
  const commit = run(process.execPath, [prepare, join(context, "tree")])
    .split("\n")
    .at(-1);
  const tag = `${registry}/${name}:${commit.slice(0, 12)}`;
  run(
    "docker",
    [
      "buildx",
      "build",
      "--platform",
      "linux/amd64",
      "--provenance=false",
      "--build-arg",
      `EMBODY_SOURCE_SHA=${commit}`,
      "-f",
      join(context, "tree", "apps/gateway/Dockerfile"),
      "--push",
      "-t",
      tag,
      join(context, "tree"),
    ],
    { stdio: "inherit" },
  );
  const digest = run("docker", [
    "buildx",
    "imagetools",
    "inspect",
    tag,
    "--format",
    "{{json .Manifest.Digest}}",
  ]).replaceAll('"', "");
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Could not read the pushed digest");
  const image = `${registry}/${name}@${digest}`;
  await writeEnvFile({ ...env, GATEWAY_IMAGE: image });
  console.log(`gateway: ${image} (commit ${commit})`);
} finally {
  await rm(context, { recursive: true, force: true });
}
