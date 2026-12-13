// Prepares the build context of a release image: the repository tree at HEAD, exported with
// `git archive` (no untracked, ignored or uncommitted files can reach the image).
//   node apps/gateway/deploy/prepare-release.mjs <absolute empty directory>
// Refuses a dirty working tree and a HEAD that is not on origin/main (an ancestor of it, after a
// fetch), so every released gateway image is built from a reviewed main commit.
// Prints the commit; build-image.mjs records it as the image's source label.
import { spawnSync } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import { isAbsolute } from "node:path";

const destination = process.argv[2];
if (!destination || !isAbsolute(destination))
  throw new Error("Supply an absolute empty build-context directory");
const git = (args, options = {}) => {
  const result = spawnSync("git", args, { encoding: "utf8", ...options });
  if (result.status !== 0 && !options.allowFailure)
    throw new Error(`git ${args[0]} failed: ${(result.stderr ?? "").trim()}`);
  return result;
};
const root = git(["rev-parse", "--show-toplevel"]).stdout.trim();
if (git(["status", "--porcelain", "--untracked-files=normal"], { cwd: root }).stdout.trim())
  throw new Error("The working tree has changes; release images are built from a clean commit");
if (!process.argv.includes("--no-fetch"))
  git(["fetch", "--quiet", "origin", "main"], { cwd: root });
const commit = git(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
const onMain = git(["merge-base", "--is-ancestor", commit, "origin/main"], {
  cwd: root,
  allowFailure: true,
});
if (onMain.status !== 0)
  throw new Error(`HEAD ${commit} is not on origin/main; release images are built from main only`);
await mkdir(destination, { recursive: true });
if ((await readdir(destination)).length) throw new Error(`${destination} is not empty`);
const archive = spawnSync("git", ["archive", "--format=tar", commit], {
  cwd: root,
  maxBuffer: 1 << 30,
});
if (archive.status !== 0) throw new Error("git archive failed");
const extract = spawnSync("tar", ["-x", "-C", destination], { input: archive.stdout });
if (extract.status !== 0) throw new Error("Could not extract the release tree");
console.log(commit);
