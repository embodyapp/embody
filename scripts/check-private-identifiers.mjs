#!/usr/bin/env node
// Fails when a tracked file contains a private deployment identifier.
//
// The identifiers themselves are never stored in the repository. They come from the
// PRIVATE_IDENTIFIERS environment variable (a GitHub Actions secret in CI), one per line.
// Matching is case-insensitive. Hits are reported as file:line plus the identifier's
// index in the list, never the matched value, so CI logs do not leak it.
// Without the variable (forks, PRs that cannot read secrets) the check is skipped.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const SKIPPED_FILES = new Set(["pnpm-lock.yaml"]);

const identifiers = (process.env.PRIVATE_IDENTIFIERS ?? "")
  .split(/\r?\n/u)
  .map((value) => value.trim().toLowerCase())
  .filter((value) => value.length > 0);

if (identifiers.length === 0) {
  console.log("check-private-identifiers: PRIVATE_IDENTIFIERS is not set; skipping.");
  process.exit(0);
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const files = execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 1 << 28,
})
  .split("\0")
  .filter((file) => file.length > 0 && !SKIPPED_FILES.has(file));

const hits = [];
for (const file of files) {
  let buffer;
  try {
    buffer = readFileSync(join(root, file));
  } catch {
    continue; // Deleted in the working tree or not a regular file (e.g. a submodule).
  }
  if (buffer.subarray(0, 8000).includes(0)) continue; // Binary.
  const lines = buffer.toString("utf8").toLowerCase().split("\n");
  lines.forEach((line, lineIndex) => {
    identifiers.forEach((identifier, identifierIndex) => {
      if (line.includes(identifier))
        hits.push(`${file}:${lineIndex + 1}: private identifier #${identifierIndex + 1}`);
    });
  });
}

if (hits.length > 0) {
  console.error(
    `check-private-identifiers: ${hits.length} hit(s) for private deployment identifiers.`,
  );
  for (const hit of hits) console.error(`  ${hit}`);
  console.error("Replace them with placeholders such as <project>, <region> or <gateway-url>.");
  process.exit(1);
}

console.log(
  `check-private-identifiers: ${files.length} tracked files clean (${identifiers.length} identifiers).`,
);
