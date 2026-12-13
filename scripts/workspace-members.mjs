// P15-07 operator tool: add, list and revoke OAuth workspace members by email.
//
//   GATEWAY_PLATFORM_DATABASE_URL=... GATEWAY_OAUTH_ISSUER=https://<issuer> \
//     node scripts/workspace-members.mjs add --workspace ws_x --email a@b.c --app app_y [--app ...] [--role app-caller]
//   node scripts/workspace-members.mjs list --workspace ws_x
//   node scripts/workspace-members.mjs revoke --workspace ws_x --email a@b.c
//
// Members are invited by email; the first verified sign-in links the issuer's subject. Behaviour
// is specified in docs/implementation-plan/p15-07-oauth-gateway-plan.md. Never prints subjects.
import { pathToFileURL } from "node:url";
import { newMember, PostgresGatewayStore } from "../packages/gateway/dist/index.js";

const ROLES = ["app-caller", "deployer", "operator"];
const USAGE =
  "usage: workspace-members.mjs <add|list|revoke> --workspace ws_x [--email a@b.c] [--app app_y ...] [--role app-caller]";

/** @param {readonly string[]} args */
function parse(args) {
  const [command, ...rest] = args;
  /** @type {Record<string, string[]>} */
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    const value = rest[i + 1];
    if (!name?.startsWith("--") || value === undefined || value.startsWith("--"))
      throw new Error(`${USAGE} (bad flag ${String(name)})`);
    (flags[name.slice(2)] ??= []).push(value);
  }
  return { command, flags };
}

/**
 * @param {readonly string[]} argv command and flags (without `node script`)
 * @param {{ store: import("@embody/gateway").WorkspaceMemberStore, issuer: string, print: (line: string) => void }} deps
 * @returns {Promise<void>}
 */
export async function runMembersCommand(argv, { store, issuer, print }) {
  const { command, flags } = parse(argv);
  if (command !== "add" && command !== "list" && command !== "revoke") throw new Error(USAGE);
  const workspace = flags["workspace"]?.[0];
  if (!workspace) throw new Error(`${USAGE} (missing --workspace)`);
  const email = (flags["email"]?.[0] ?? "").trim().toLowerCase();

  if (command === "list") {
    for (const member of await store.listMembers(workspace))
      print(
        JSON.stringify({
          id: member.id,
          email: member.email,
          linked: member.subject !== null,
          revoked: member.revoked,
          grants: member.grants,
        }),
      );
    return;
  }

  if (!email) throw new Error(`${USAGE} (missing --email)`);
  const existing = await store.memberByEmail(workspace, issuer, email);

  if (command === "revoke") {
    if (!existing) throw new Error(`${email} is not a member of ${workspace}`);
    await store.putMember({ ...withoutRevision(existing), revoked: true }, existing.revision);
    print(JSON.stringify({ action: "revoked", id: existing.id, email }));
    return;
  }

  const apps = flags["app"] ?? [];
  if (apps.length === 0) throw new Error(`${USAGE} (missing --app)`);
  const role = flags["role"]?.[0] ?? "app-caller";
  if (!ROLES.includes(role))
    throw new Error(`Invalid role "${role}"; expected one of ${ROLES.join(", ")}`);
  const requested = apps.map((appId) => ({ workspaceId: workspace, appId, role }));
  if (!existing) {
    const written = await store.putMember(
      newMember({ workspaceId: workspace, issuer, email, grants: requested }),
      null,
    );
    print(
      JSON.stringify({
        action: "added",
        id: written.id,
        email,
        linked: false,
        revoked: false,
        grants: written.grants,
      }),
    );
    return;
  }
  const grants = [...existing.grants];
  for (const grant of requested)
    if (!grants.some((g) => g.appId === grant.appId && g.role === grant.role)) grants.push(grant);
  const written = await store.putMember(
    { ...withoutRevision(existing), grants, revoked: false },
    existing.revision,
  );
  print(
    JSON.stringify({
      action: "updated",
      id: written.id,
      email,
      linked: written.subject !== null,
      revoked: written.revoked,
      grants: written.grants,
    }),
  );
}

/** @param {{ revision: number }} member */
function withoutRevision(member) {
  const rest = { ...member };
  delete rest.revision;
  return rest;
}

async function main() {
  const url = process.env["GATEWAY_PLATFORM_DATABASE_URL"];
  const issuer = process.env["GATEWAY_OAUTH_ISSUER"];
  if (!url || !issuer)
    throw new Error("GATEWAY_PLATFORM_DATABASE_URL and GATEWAY_OAUTH_ISSUER are required");
  const store = new PostgresGatewayStore(url);
  try {
    await runMembersCommand(process.argv.slice(2), {
      store,
      issuer,
      print: (line) => console.log(line),
    });
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
