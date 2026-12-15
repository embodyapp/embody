# Connect Embody to Claude

Use your workspace's apps from Claude: ask Claude to read or change your Kanban board, CRM or any other app in the workspace. You sign in once with your own account; there is no key to copy.

You need two things from a workspace admin:

- The workspace MCP URL: `https://<gateway>/w/<workspace>/mcp`.
- To be added to the workspace with the email you will sign in with. See [Add people to a workspace](./add-people-to-a-workspace.md).

Verification status is tracked in [MCP client support](./mcp-client-support.md).

## Claude on the web (claude.ai)

Verified live on 2026-12-14.

1. Open **Settings**, then **Connectors**, then **Add custom connector**.
2. Paste the MCP URL (`https://<gateway>/w/<workspace>/mcp`) and save. No client ID or secret is needed; Claude identifies itself with a public metadata document.
3. Choose **Connect**. A sign-in page opens. Sign in with the email an admin added.
4. In a chat, enable the connector from the tools menu and ask Claude to use it.

The first sign-in links your account to the invitation. If you see "You are signed in but not a member of this workspace", ask an admin to add the email shown in the message.

## Claude desktop and mobile

Not separately tested. Claude desktop and mobile use the same connectors as the web app, so a connector added on claude.ai should appear there. Add it on the web, then check the connector list in the app. On a team or enterprise plan an owner may need to enable custom connectors first.

## Claude Code

Verified live with OAuth sign-in on 2026-12-15 (Claude Code 2.1.347). Two options:

- **Sign in with OAuth** (verified):

  ```sh
  claude mcp add --transport http embody https://<gateway>/w/<workspace>/mcp
  ```

  Then run `/mcp` inside Claude Code and choose **Authenticate** for `embody`. A browser opens for sign-in. If `/mcp` reports that `embody` rejected the new credentials, quit Claude Code, start it again and authenticate again; that fixed it in the first trial.

- **Workspace key** (works today, no sign-in): add the key as a header.

  ```sh
  claude mcp add --transport http embody https://<gateway>/w/<workspace>/mcp \
    --header "Authorization: Bearer <workspace-key>"
  ```

  A workspace key is a shared secret with no per-person identity. Keep it out of source control and prefer OAuth where it works.

## Claude cloud routines and other cloud agents

Not yet verified live. Cloud agents run without a browser, so they cannot complete an interactive sign-in themselves. Use whichever applies:

- If the routine uses connectors from your Claude account, connect Embody on claude.ai first (above) and enable it for the routine. This is unverified.
- Otherwise send a workspace key as an `Authorization: Bearer` header, as in the Claude Code example. Store it as a secret in the routine's environment, never in a prompt or repository.

## What Claude can do through the connector

- Call the actions of the apps you were granted, as you. Admins decide which apps; you see only those.
- Tool calls are recorded as an agent acting on your behalf, with the client name (for example `claude.ai`) in the audit record.
- If the connector is granted read-only access (`apps:read` without `apps:call`), Claude sees only actions that read.

What it cannot do: deploy or change apps, manage workspace members, or use apps you were not granted. Those need a workspace key held by an admin.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| "Signed in but not a member of this workspace" | Your email was not added, or you signed in with a different email. Ask an admin to add the address shown. |
| Connector worked, then stops | An admin removed you, or the sign-in expired. Reconnect; if it still fails, ask an admin. |
| No tools listed | You were added without any apps. Ask an admin to grant an app. |
| `401` on the URL | The URL is wrong or the connector was never authorised. Check the workspace id and reconnect. |

Sign-in tokens are short-lived (about five minutes) and Claude refreshes them silently, so you should not be asked to sign in again during normal use.

## Disconnecting

Remove the connector in Claude's **Connectors** settings. To end access for everyone using a person's account, an admin revokes the member (see [Add people to a workspace](./add-people-to-a-workspace.md#revoking-access)); that takes effect on the very next request.
