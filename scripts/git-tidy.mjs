#!/usr/bin/env node
/**
 * Audit and safely tidy local/remote Git state (branches, worktrees, open PRs).
 *
 * Usage:
 *   pnpm git:tidy             # Dry-run audit (read-only except git fetch --prune)
 *   pnpm git:tidy -- --apply  # Safely prune merged/gone local branches and clean merged worktrees
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const apply = process.argv.includes("--apply");
const STALE_DAYS = 14;

function run(cmd, args, { cwd, allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) {
      return null;
    }
    throw err;
  }
}

function parseWorktrees() {
  const raw = run("git", ["worktree", "list", "--porcelain"]);
  const entries = [];
  let cur = {};
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      if (Object.keys(cur).length > 0) {
        entries.push(cur);
        cur = {};
      }
      continue;
    }
    const idx = line.indexOf(" ");
    const key = idx === -1 ? line : line.slice(0, idx);
    const val = idx === -1 ? true : line.slice(idx + 1);
    cur[key] = val;
  }
  if (Object.keys(cur).length > 0) {
    entries.push(cur);
  }
  return entries;
}

function main() {
  console.log(
    apply ? "Running git-tidy (APPLY mode)...\n" : "Running git-tidy (DRY-RUN audit)...\n",
  );

  run("git", ["fetch", "--prune", "origin"]);

  const repoRoot = fs.realpathSync(run("git", ["rev-parse", "--show-toplevel"]));
  const currentBranch = run("git", ["branch", "--show-current"]);

  const mergedBranches = new Set(
    run("git", ["branch", "--merged", "origin/main", "--format=%(refname:short)"])
      .split("\n")
      .filter(Boolean),
  );

  // 1. Worktrees
  const worktrees = parseWorktrees();
  const extraWorktrees = worktrees.filter((wt) => {
    if (!wt.worktree || !fs.existsSync(wt.worktree)) return true;
    return fs.realpathSync(wt.worktree) !== repoRoot;
  });

  const wtByBranch = new Map();
  console.log(`Worktrees (${worktrees.length} total, ${extraWorktrees.length} extra):`);
  if (extraWorktrees.length === 0) {
    console.log("  OK: no extra worktrees.");
  }
  for (const wt of extraWorktrees) {
    const wtPath = wt.worktree;
    const branch = wt.branch ? wt.branch.replace(/^refs\/heads\//, "") : "(detached)";
    const exists = fs.existsSync(wtPath);
    const dirty = exists ? run("git", ["status", "--porcelain"], { cwd: wtPath }) : "";
    const isClean = !dirty;
    const isMerged = branch !== "(detached)" && mergedBranches.has(branch);
    const locked = Boolean(wt.locked);
    wtByBranch.set(branch, { wtPath, isClean, isMerged, locked });

    const status = !exists
      ? "MISSING"
      : `${isClean ? "clean" : "DIRTY"}${isMerged ? ", merged" : ""}${locked ? ", LOCKED" : ""}`;
    console.log(`  - ${branch} [${status}] -> ${wtPath}`);

    if (apply && isClean && isMerged && !locked) {
      run("git", ["worktree", "remove", wtPath]);
      console.log(`    -> removed clean merged worktree: ${wtPath}`);
      wtByBranch.delete(branch);
    }
  }
  if (apply) {
    run("git", ["worktree", "prune"]);
  }

  // 2. Local branches
  const branchLines = run("git", [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:short)\t%(committerdate:short)\t%(upstream:track)",
    "refs/heads/",
  ])
    .split("\n")
    .filter(Boolean);

  console.log(`\nLocal branches (${branchLines.length}):`);
  let prunableLocal = 0;
  for (const line of branchLines) {
    const [branch, date, track = ""] = line.split("\t");
    if (branch === "main") continue;
    const isGone = track.includes("[gone]");
    const isMerged = mergedBranches.has(branch);
    const inWorktree = wtByBranch.has(branch);
    const reasons = [];
    if (isMerged) reasons.push("merged");
    if (isGone) reasons.push("upstream-gone");
    if (inWorktree) reasons.push("in-worktree");

    const tag = reasons.length > 0 ? reasons.join(", ") : "active";
    console.log(`  - ${branch} (${date}) [${tag}]`);

    if ((isMerged || isGone) && !inWorktree && branch !== currentBranch) {
      prunableLocal += 1;
      if (apply) {
        const flag = isMerged ? "-d" : "-D";
        run("git", ["branch", flag, branch]);
        console.log(`    -> deleted local branch: ${branch}`);
      }
    }
  }
  if (branchLines.length === 1 && branchLines[0].startsWith("main\t")) {
    console.log("  OK: only main exists locally.");
  } else if (!apply && prunableLocal > 0) {
    console.log(
      `  Tip: ${prunableLocal} local branch(es) can be pruned with: pnpm git:tidy -- --apply`,
    );
  }

  // 3. Remote branches & open PRs (best-effort via gh CLI)
  const remoteBranches = run("git", [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:short)\t%(committerdate:short)",
    "refs/remotes/origin/",
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, date] = line.split("\t");
      return { ref, name: ref.replace(/^origin\//, ""), date };
    })
    .filter((b) => b.name !== "HEAD" && b.name !== "origin" && b.name !== "main");

  const prsJson = run(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,title,headRefName,isDraft,mergeable,updatedAt",
    ],
    {
      allowFail: true,
    },
  );
  const openPrs = prsJson ? JSON.parse(prsJson) : null;
  const prHeads = new Set((openPrs ?? []).map((pr) => pr.headRefName));

  console.log(`\nRemote non-main branches (${remoteBranches.length}):`);
  if (remoteBranches.length === 0) {
    console.log("  OK: no non-main remote branches.");
  }
  for (const b of remoteBranches) {
    const hasPr = openPrs
      ? prHeads.has(b.name)
        ? "has-PR"
        : "ORPHAN (no open PR)"
      : "PR status unknown";
    console.log(`  - ${b.ref} (${b.date}) [${hasPr}]`);
  }

  if (openPrs) {
    console.log(`\nOpen PRs (${openPrs.length}):`);
    const now = Date.now();
    for (const pr of openPrs) {
      const ageDays = Math.floor((now - Date.parse(pr.updatedAt)) / (1000 * 60 * 60 * 24));
      const flags = [];
      if (pr.isDraft) flags.push("DRAFT");
      if (pr.mergeable === "CONFLICTING") flags.push("CONFLICTING");
      if (ageDays >= STALE_DAYS) flags.push(`STALE(${ageDays}d)`);
      const flagStr = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
      console.log(`  - #${pr.number} ${pr.headRefName}${flagStr}: ${pr.title}`);
    }
  } else {
    console.log("\n(gh CLI unavailable or unauthenticated; skipped open PR audit.)");
  }

  // 4. Archive tags
  const archiveTags = run("git", ["tag", "-l", "archive/*"]).split("\n").filter(Boolean);
  if (archiveTags.length > 0) {
    console.log(`\nLocal archive tags (${archiveTags.length}):`);
    for (const tag of archiveTags) {
      console.log(`  - ${tag} (restore: git checkout -b feat/${path.basename(tag)} ${tag})`);
    }
  }
}

main();
