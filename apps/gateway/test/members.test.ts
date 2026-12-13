import { expect, it } from "vitest";
import { MemoryGatewayStore } from "@embody/gateway";
import { runMembersCommand } from "../src/members.js";

const ws = "ws_test00001";
const DEMO_APPS = {
  kanban: "app_kanban0001",
  crm: "app_crm00001",
  admin: "app_admin0001",
} as const;
const issuer = "https://example-tenant.authkit.app";

async function setup() {
  const store = new MemoryGatewayStore({ credentials: {}, allowPrivateEndpoints: true });
  await store.createWorkspace(ws);
  const lines: Record<string, unknown>[] = [];
  const run = (...argv: string[]) =>
    runMembersCommand(argv, {
      store,
      issuer,
      print: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    });
  return { store, lines, run };
}

it("adds the demo owner with app-caller grants on the three demo apps, by email (normalised)", async () => {
  const { store, lines, run } = await setup();
  await run(
    "add",
    "--workspace",
    ws,
    "--email",
    " Owner@Example.TEST ",
    "--app",
    DEMO_APPS.kanban,
    "--app",
    DEMO_APPS.crm,
    "--app",
    DEMO_APPS.admin,
  );
  const grants = Object.values(DEMO_APPS).map((appId) => ({
    workspaceId: ws,
    appId,
    role: "app-caller",
  }));
  expect(lines).toEqual([
    expect.objectContaining({
      action: "added",
      email: "owner@example.test",
      linked: false,
      revoked: false,
      grants,
    }),
  ]);
  const member = await store.memberByEmail(ws, issuer, "owner@example.test");
  expect(member).toMatchObject({ issuer, subject: null, revoked: false, grants });
});

it("merges grants on a second add, lists without subjects, and revokes", async () => {
  const { lines, run } = await setup();
  await run("add", "--workspace", ws, "--email", "owner@example.test", "--app", DEMO_APPS.kanban);
  await run(
    "add",
    "--workspace",
    ws,
    "--email",
    "owner@example.test",
    "--app",
    DEMO_APPS.kanban,
    "--app",
    DEMO_APPS.crm,
  );
  expect(lines[1]).toMatchObject({
    action: "updated",
    grants: [DEMO_APPS.kanban, DEMO_APPS.crm].map((appId) => ({
      workspaceId: ws,
      appId,
      role: "app-caller",
    })),
  });
  lines.length = 0;
  await run("list", "--workspace", ws);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ email: "owner@example.test", linked: false, revoked: false });
  expect(lines[0]).not.toHaveProperty("subject");
  lines.length = 0;
  await run("revoke", "--workspace", ws, "--email", "owner@example.test");
  expect(lines).toEqual([
    expect.objectContaining({ action: "revoked", email: "owner@example.test" }),
  ]);
});

it("explains usage errors", async () => {
  const { run } = await setup();
  await expect(run("invite", "--workspace", ws)).rejects.toThrow(/usage/);
  await expect(run("list")).rejects.toThrow(/usage.*workspace/s);
  await expect(run("add", "--workspace", ws, "--email", "a@b.test")).rejects.toThrow(/usage.*app/s);
  await expect(run("add", "--workspace", ws, "--app", DEMO_APPS.kanban)).rejects.toThrow(
    /usage.*email/s,
  );
  await expect(
    run(
      "add",
      "--workspace",
      ws,
      "--email",
      "a@b.test",
      "--app",
      DEMO_APPS.kanban,
      "--role",
      "owner",
    ),
  ).rejects.toThrow(/role/);
  await expect(run("revoke", "--workspace", ws, "--email", "nobody@b.test")).rejects.toThrow(
    /not a member/i,
  );
});
