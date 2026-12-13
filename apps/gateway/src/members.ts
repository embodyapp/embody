import { newMember, type WorkspaceMemberStore } from "@embody/gateway";

/**
 * Operator member commands for P15-07 OAuth sign-in, run by `deploy/members.mjs` against the
 * platform store (the platform runtime role suffices). Same commands and output as embody's
 * `scripts/workspace-members.mjs`:
 *
 *   add    --workspace ws_x --email a@b.c --app app_y [--app …] [--role app-caller]
 *   list   --workspace ws_x
 *   revoke --workspace ws_x --email a@b.c
 *
 * Members are invited by email; the first verified sign-in links the issuer's subject. Subjects
 * are never printed.
 */
const ROLES = ["app-caller", "deployer", "operator"] as const;
export const MEMBERS_USAGE =
  "usage: members.mjs <add|list|revoke> --workspace ws_x [--email a@b.c] [--app app_y ...] [--role app-caller]";

function parse(args: readonly string[]) {
  const [command, ...rest] = args;
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    const value = rest[i + 1];
    if (!name?.startsWith("--") || value === undefined || value.startsWith("--"))
      throw new Error(`${MEMBERS_USAGE} (bad flag ${String(name)})`);
    (flags[name.slice(2)] ??= []).push(value);
  }
  return { command, flags };
}

export async function runMembersCommand(
  argv: readonly string[],
  deps: { store: WorkspaceMemberStore; issuer: string; print: (line: string) => void },
): Promise<void> {
  const { store, issuer, print } = deps;
  const { command, flags } = parse(argv);
  if (command !== "add" && command !== "list" && command !== "revoke")
    throw new Error(MEMBERS_USAGE);
  const workspace = flags["workspace"]?.[0];
  if (!workspace) throw new Error(`${MEMBERS_USAGE} (missing --workspace)`);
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

  if (!email) throw new Error(`${MEMBERS_USAGE} (missing --email)`);
  const existing = await store.memberByEmail(workspace, issuer, email);
  const bare = <T extends { revision: number }>(member: T): Omit<T, "revision"> => {
    const rest: Partial<T> = { ...member };
    delete rest.revision;
    return rest as Omit<T, "revision">;
  };

  if (command === "revoke") {
    if (!existing) throw new Error(`${email} is not a member of ${workspace}`);
    await store.putMember({ ...bare(existing), revoked: true }, existing.revision);
    print(JSON.stringify({ action: "revoked", id: existing.id, email }));
    return;
  }

  const apps = flags["app"] ?? [];
  if (apps.length === 0) throw new Error(`${MEMBERS_USAGE} (missing --app)`);
  const role = flags["role"]?.[0] ?? "app-caller";
  if (!(ROLES as readonly string[]).includes(role))
    throw new Error(`Invalid role "${role}"; expected one of ${ROLES.join(", ")}`);
  const requested = apps.map((appId) => ({
    workspaceId: workspace,
    appId,
    role: role as (typeof ROLES)[number],
  }));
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
    { ...bare(existing), grants, revoked: false },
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
