#!/usr/bin/env node
// P15-07 live verification: revocation timing and read-only scope against a running gateway.
//
// Everything comes from the environment; there are no defaults and nothing is stored in the
// repository. Tokens are sent only to VERIFY_WORKSPACE_URL and are never printed.
//
//   VERIFY_WORKSPACE_URL      <gateway origin>/w/<workspace>   (no trailing slash)
//   VERIFY_APP                app name in the route, e.g. the Kanban app's id
//   VERIFY_READ_TARGET        a read action, e.g. the list action's target
//   VERIFY_READ_INPUT         JSON input for the read action ("{}" is fine)
//   VERIFY_WRITE_CALLS        JSON array of {"target": "...", "input": {...}}: create, update
//                             and delete calls that a read-only connection must be refused
//   VERIFY_READONLY_TOKEN     access token of a connection that has only apps:read
//   VERIFY_MEMBER_TOKEN       access token of the member to remove (a full connection)
//   VERIFY_REVOKE_COMMAND     shell command that removes that member (for example the
//                             `workspace-members.mjs revoke` operator command). The script runs it
//                             and times the next request. Set VERIFY_REVOKE_COMMAND=manual to be
//                             asked to remove the member yourself and press Enter.
//
// Access tokens are short-lived (minutes): get both right before running. Run the checks in
// order with `--only scope` or `--only revocation` to do one part. Exit code 0 only when every
// selected check passed. The JSON report on stdout has no tokens, subjects or emails.
//
// WARNING: if the gateway wrongly allows a write for the read-only token, that write happens
// against the target workspace. Point VERIFY_WRITE_CALLS at disposable data.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { URL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const { fetch, AbortSignal } = globalThis;

const NAMES = [
  "VERIFY_WORKSPACE_URL",
  "VERIFY_APP",
  "VERIFY_READ_TARGET",
  "VERIFY_READ_INPUT",
  "VERIFY_WRITE_CALLS",
  "VERIFY_READONLY_TOKEN",
  "VERIFY_MEMBER_TOKEN",
  "VERIFY_REVOKE_COMMAND",
];

const args = process.argv.slice(2);
const onlyIndex = args.indexOf("--only");
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : "all";
if (!["all", "scope", "revocation"].includes(only)) fail("--only must be scope or revocation");

const needed = new Set(
  only === "scope"
    ? [
        "VERIFY_WORKSPACE_URL",
        "VERIFY_APP",
        "VERIFY_READ_TARGET",
        "VERIFY_READ_INPUT",
        "VERIFY_WRITE_CALLS",
        "VERIFY_READONLY_TOKEN",
      ]
    : only === "revocation"
      ? [
          "VERIFY_WORKSPACE_URL",
          "VERIFY_APP",
          "VERIFY_READ_TARGET",
          "VERIFY_READ_INPUT",
          "VERIFY_MEMBER_TOKEN",
          "VERIFY_REVOKE_COMMAND",
        ]
      : NAMES,
);
const env = {};
for (const name of NAMES) {
  const value = process.env[name]?.trim();
  if (needed.has(name) && !value) fail(`${name} is required (see the header of this script)`);
  env[name] = value ?? "";
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
const json = (name, value) => {
  try {
    return JSON.parse(value);
  } catch {
    return fail(`${name} must be valid JSON`);
  }
};

let base;
if (needed.has("VERIFY_WORKSPACE_URL")) {
  base = new URL(env.VERIFY_WORKSPACE_URL);
  if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1")
    fail("VERIFY_WORKSPACE_URL must be https (http only for localhost)");
  if (!/^\/w\/[^/]+$/.test(base.pathname)) fail("VERIFY_WORKSPACE_URL must end in /w/<workspace>");
  if (base.search || base.hash || base.username || base.password)
    fail("VERIFY_WORKSPACE_URL must not carry a query, fragment or credentials");
}
const readInput = needed.has("VERIFY_READ_INPUT")
  ? json("VERIFY_READ_INPUT", env.VERIFY_READ_INPUT)
  : {};
const writeCalls = needed.has("VERIFY_WRITE_CALLS")
  ? json("VERIFY_WRITE_CALLS", env.VERIFY_WRITE_CALLS)
  : [];
if (
  !Array.isArray(writeCalls) ||
  (needed.has("VERIFY_WRITE_CALLS") && writeCalls.length === 0) ||
  writeCalls.some((call) => typeof call?.target !== "string")
)
  fail('VERIFY_WRITE_CALLS must be a non-empty JSON array of {"target": "...", "input": {}}');

/** One action call. Returns the status and the timing; never the token or the body. */
async function call(token, target, input) {
  const started = Date.now();
  const response = await fetch(`${base.href}/api/execute/${env.VERIFY_APP}/${target}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(input ?? {}),
    signal: AbortSignal.timeout(30_000),
  });
  await response.arrayBuffer();
  return { status: response.status, at: new Date().toISOString(), ms: Date.now() - started };
}
const denied = (status) => status === 401 || status === 403;

const report = { script: "verify-oauth-live", startedAt: new Date().toISOString(), checks: [] };
const record = (check) => {
  report.checks.push(check);
  console.error(`${check.passed ? "PASS" : "FAIL"}  ${check.name}`);
};

async function scope() {
  const list = await call(env.VERIFY_READONLY_TOKEN, env.VERIFY_READ_TARGET, readInput);
  record({
    name: "read-only connection can run the read action",
    expected: "200",
    status: list.status,
    passed: list.status === 200,
  });
  for (const write of writeCalls) {
    const result = await call(env.VERIFY_READONLY_TOKEN, write.target, write.input);
    record({
      name: `read-only connection is refused ${write.target}`,
      expected: "401 or 403",
      status: result.status,
      passed: denied(result.status),
    });
  }
}

async function revocation() {
  const before = await call(env.VERIFY_MEMBER_TOKEN, env.VERIFY_READ_TARGET, readInput);
  record({
    name: "member is allowed before removal",
    expected: "200",
    status: before.status,
    passed: before.status === 200,
  });
  if (before.status !== 200) return;

  if (env.VERIFY_REVOKE_COMMAND === "manual") {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    await rl.question("Remove the member now, then press Enter to send the next request. ");
    rl.close();
  } else {
    const ran = spawnSync(env.VERIFY_REVOKE_COMMAND, {
      shell: true,
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (ran.status !== 0) fail("VERIFY_REVOKE_COMMAND failed; the member may still be present");
  }
  const removedAt = Date.now();
  const next = await call(env.VERIFY_MEMBER_TOKEN, env.VERIFY_READ_TARGET, readInput);
  record({
    name: "member is refused on the very next request after removal",
    expected: "401 or 403",
    status: next.status,
    msAfterRemoval: Date.now() - removedAt,
    passed: denied(next.status),
  });
  // Same token, a few seconds later: still refused (nothing is cached).
  await sleep(5_000);
  const later = await call(env.VERIFY_MEMBER_TOKEN, env.VERIFY_READ_TARGET, readInput);
  record({
    name: "member is still refused five seconds later",
    expected: "401 or 403",
    status: later.status,
    passed: denied(later.status),
  });
}

if (only === "all" || only === "scope") await scope();
if (only === "all" || only === "revocation") await revocation();
report.finishedAt = new Date().toISOString();
report.passed = report.checks.every((check) => check.passed);
console.log(JSON.stringify(report, null, 2));
process.exit(report.passed ? 0 : 1);
