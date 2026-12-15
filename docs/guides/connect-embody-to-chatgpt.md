# Connect Embody to ChatGPT

> **Not yet verified live.** The Embody gateway follows the standard MCP sign-in that ChatGPT documents, and the same flow works with claude.ai (see [Connect Embody to Claude](./connect-embody-to-claude.md)), but no ChatGPT connector has been tested against a real workspace. Treat these steps as expected behaviour and report differences.

You need a workspace admin to add you (see [Add people to a workspace](./add-people-to-a-workspace.md)) and the workspace MCP URL: `https://<gateway>/w/<workspace>/mcp`.

## Steps (expected)

1. In ChatGPT, open **Settings**, then **Connectors** (or **Apps**), and enable developer mode if your plan requires it for custom MCP servers. Availability depends on plan and workspace policy.
2. Add a custom MCP connector. Enter the MCP URL and choose OAuth as the authentication method. Leave client ID and secret empty so ChatGPT registers itself.
3. Select **Connect** and sign in with the email an admin added.
4. In a chat, enable the connector and ask ChatGPT to use it.

## What to expect

- ChatGPT must support OAuth 2.1 with PKCE (`S256`) and send the `resource` parameter; the gateway refuses tokens not issued for the workspace in the URL.
- Access is the same as for Claude: only the apps you were granted, no deployment or administration, and every call is audited as an agent acting for you.
- If sign-in works but ChatGPT reports no tools, ask an admin to check you have at least one app granted.

If ChatGPT cannot complete sign-in, record the client, date and error in [MCP client support](./mcp-client-support.md) so the matrix stays accurate.
