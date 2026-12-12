// P15-07 operator tool: add, list and revoke OAuth workspace members by email.
//
//   GATEWAY_PLATFORM_DATABASE_URL=... GATEWAY_OAUTH_ISSUER=https://<issuer> \
//     node scripts/workspace-members.mjs add --workspace ws_x --email a@b.c --app app_y [--app ...] [--role app-caller]
//   node scripts/workspace-members.mjs list --workspace ws_x
//   node scripts/workspace-members.mjs revoke --workspace ws_x --email a@b.c
//
// STUB: behaviour is specified in docs/implementation-plan/p15-07-oauth-gateway-plan.md and pinned
// by test/verification/workspace-members.test.mjs.

/**
 * @param {readonly string[]} _argv command and flags (without `node script`)
 * @param {{ store: import("@embody/gateway").WorkspaceMemberStore, issuer: string, print: (line: string) => void }} _deps
 * @returns {Promise<void>}
 */
// eslint-disable-next-line no-unused-vars -- P15-07 stub; remove with the stub.
export function runMembersCommand(_argv, _deps) {
  return Promise.reject(new Error("P15-07: workspace-members not implemented"));
}
