// P15-07: operator member commands (scripts/workspace-members.mjs) against the memory store.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MemoryGatewayStore } from "../../packages/gateway/dist/index.js";
import { runMembersCommand } from "../../scripts/workspace-members.mjs";

const ISSUER = "https://auth.example.test";
async function fixture() {
  const store = new MemoryGatewayStore();
  const workspace = `ws_${randomUUID().replaceAll("-", "")}`;
  await store.createWorkspace(workspace);
  const lines = [];
  const run = (...argv) =>
    runMembersCommand(argv, { store, issuer: ISSUER, print: (line) => lines.push(line) });
  const output = () => lines.splice(0).map((line) => JSON.parse(line));
  return { store, workspace, run, output };
}

test("add invites an email with app-caller grants by default", async () => {
  const f = await fixture();
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    " Alice@Example.com ",
    "--app",
    "app_kanban0001",
    "--app",
    "app_crm0000001",
  );
  const [added] = f.output();
  assert.equal(added.action, "added");
  assert.equal(added.email, "alice@example.com");
  assert.equal(added.linked, false);
  assert.match(added.id, /^mem_[a-z0-9]{8,64}$/);
  const member = await f.store.memberByEmail(f.workspace, ISSUER, "alice@example.com");
  assert.equal(member.issuer, ISSUER);
  assert.equal(member.subject, null);
  assert.deepEqual(member.grants.map((g) => `${g.appId}:${g.role}`).sort(), [
    "app_crm0000001:app-caller",
    "app_kanban0001:app-caller",
  ]);
});

test("add on an existing member merges grants; on a revoked member restores it", async () => {
  const f = await fixture();
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    "alice@example.com",
    "--app",
    "app_kanban0001",
  );
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    "alice@example.com",
    "--app",
    "app_crm0000001",
    "--role",
    "app-caller",
  );
  assert.equal(f.output()[1].action, "updated");
  let member = await f.store.memberByEmail(f.workspace, ISSUER, "alice@example.com");
  assert.equal(member.grants.length, 2);
  await f.run("revoke", "--workspace", f.workspace, "--email", "alice@example.com");
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    "alice@example.com",
    "--app",
    "app_kanban0001",
  );
  member = await f.store.memberByEmail(f.workspace, ISSUER, "alice@example.com");
  assert.equal(member.revoked, false);
});

test("list prints one JSON line per member, sorted by email, without subjects", async () => {
  const f = await fixture();
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    "bob@example.com",
    "--app",
    "app_kanban0001",
  );
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    "alice@example.com",
    "--app",
    "app_kanban0001",
  );
  const alice = await f.store.memberByEmail(f.workspace, ISSUER, "alice@example.com");
  await f.store.putMember({ ...alice, subject: "user_alice" }, alice.revision);
  f.output();
  await f.run("list", "--workspace", f.workspace);
  const rows = f.output();
  assert.deepEqual(
    rows.map((r) => [r.email, r.linked, r.revoked]),
    [
      ["alice@example.com", true, false],
      ["bob@example.com", false, false],
    ],
  );
  assert.ok(rows.every((r) => !("subject" in r)));
});

test("revoke denies an existing member and refuses unknown emails", async () => {
  const f = await fixture();
  await f.run(
    "add",
    "--workspace",
    f.workspace,
    "--email",
    "alice@example.com",
    "--app",
    "app_kanban0001",
  );
  await f.run("revoke", "--workspace", f.workspace, "--email", "ALICE@example.com");
  const member = await f.store.memberByEmail(f.workspace, ISSUER, "alice@example.com");
  assert.equal(member.revoked, true);
  await assert.rejects(
    f.run("revoke", "--workspace", f.workspace, "--email", "nobody@example.com"),
    /not a member/i,
  );
});

test("invalid usage is refused without writing", async () => {
  const f = await fixture();
  await assert.rejects(
    f.run("add", "--workspace", f.workspace, "--email", "a@example.com"),
    /usage|--app/i,
  );
  await assert.rejects(
    f.run("add", "--workspace", f.workspace, "--app", "app_kanban0001"),
    /usage|--email/i,
  );
  await assert.rejects(
    f.run(
      "add",
      "--workspace",
      f.workspace,
      "--email",
      "a@example.com",
      "--app",
      "app_kanban0001",
      "--role",
      "owner",
    ),
    /role/i,
  );
  await assert.rejects(f.run("frobnicate", "--workspace", f.workspace), /usage/i);
  assert.deepEqual(await f.store.listMembers(f.workspace), []);
});
