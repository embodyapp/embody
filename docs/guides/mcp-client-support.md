# MCP client support

Which MCP clients can connect to an Embody workspace, and how. The hosted workspace gateway implements the sign-in described in [ADR 0006 Amendment 3](../adr/0006-central-mcp-gateway.md); the trial rows below were produced against the sign-in provider trial. One row per client, provider and date tested. Requirements below come from vendor docs read on 2026-12-12 and are not verified until the status table says so.

## Verification status

| Client | Sign-in verified live | Date | Notes |
|---|---|---|---|
| Claude web (claude.ai) | Yes | 2026-12-14 | Demo gateway with WorkOS AuthKit, CIMD client `https://claude.ai/oauth/mcp-oauth-client-metadata`, sign-in and tool use through the connector. claude.ai sends `server/discover` before `initialize`. |
| Claude desktop and mobile | Not tested | n/a | Expected to share connectors with claude.ai. |
| Claude Code | Yes | 2026-12-15 | Claude Code 2.1.347 on the demo gateway with no header: `claude mcp add --transport http`, then `/mcp` Authenticate; tools listed and called. The first attempt reported "rejected on reconnect" (gateway logged 401s); restarting Claude Code and authenticating again worked. Cause not confirmed. The workspace key header also still works. |
| Claude cloud routines | Not yet verified | n/a | Cannot sign in interactively; key header or account connectors. |
| ChatGPT | Not yet verified | n/a | See [Connect Embody to ChatGPT](./connect-embody-to-chatgpt.md). |
| MCP Inspector | Not tested against the gateway | n/a | Needs DCR. |

## Expected client requirements (unverified)

| Client | Registration | Redirect | Notes |
|---|---|---|---|
| Claude (web, desktop, mobile share one client) | Client ID Metadata Document preferred, else Dynamic Client Registration, else pre-registered client ID/secret | `https://claude.ai/api/mcp/auth_callback` | Needs RFC 9728 metadata. |
| Claude Code | Its own Client ID Metadata Document | Loopback | Also works today with a static `Authorization` header (workspace key). |
| ChatGPT | CIMD preferred, DCR, or predefined client | Stable connector redirect with RFC 9207 issuer identification, else per-connector callback | PKCE `S256` required; echoes `resource`. |
| MCP Inspector | DCR | Loopback | Fails when only CIMD is enabled (per WorkOS docs). |

## Trial results

| Date | Client (version) | Provider | Registration used | Token `aud` | Scopes honoured | Refresh without sign-in | Revocation delay | Result |
|---|---|---|---|---|---|---|---|---|
| 2026-12-12 | Embody probe client (`scripts/spikes/mcp-oauth/probe-client.mjs`, DCR, loopback) | WorkOS AuthKit (staging) | DCR, public client, PKCE S256 | `<server>/w/ws_trial00003` (per workspace, matched by the `<server>/w/*` wildcard) | Only `openid profile email offline_access`; custom scopes not set up | Yes; refreshed token keeps the same `aud` | Not tested yet | Pass |
| 2026-12-12 | claude.ai web (custom connector, user agent `Claude-User`) | WorkOS AuthKit (staging) | **CIMD**: client ID `https://claude.ai/oauth/mcp-oauth-client-metadata`, no DCR call | `<server>/w/ws_trial00001` | `openid profile email offline_access` | Not tested yet (5-minute tokens) | Not tested yet | Pass: connect, `tools/list`, `whoami` call |
| 2026-12-14 | claude.ai web (custom connector) | WorkOS AuthKit (demo gateway) | CIMD | `<gateway>/w/<workspace>` | Gateway intersects member grants with OAuth scopes `apps:read`, `apps:call` | Not recorded | Membership read per request | Pass: connector works end to end |

## Provider findings

### WorkOS AuthKit (2026-12-12, staging environment)

- Metadata advertises CIMD, DCR (`/oauth2/register`), PKCE `S256`, RFC 9207 `iss` on the redirect, refresh, revocation, introspection, device code and token exchange.
- Resource indicators must be listed in the dashboard (Connect → Configuration → MCP resource indicators). A wildcard is allowed only as the leftmost subdomain label or the **final path segment**, so `<gateway>/w/<workspace>/mcp` cannot be covered by one entry, but `<gateway>/w/*` can. The gateway therefore uses the workspace prefix `<gateway>/w/<workspace>` as the resource identifier (a path prefix of the MCP URL).
- A token issued for `ws_trial00003` has exactly that `aud`; the same token is refused on `ws_trial00001` and `ws_trial00002` (audience check). A refresh with the same `resource` keeps the binding.
- Without a default resource indicator, a client that omits `resource` gets a token not bound to any workspace; the gateway refuses it. Keep no default.
- Access tokens last 5 minutes by default (configurable per DCR/CIMD). Claims: `iss aud sub client_id scope sid jti iat exp auth_time`. **No `email` in the access token**: linking an invited email to a sign-in needs the WorkOS user API (by `sub`) on first sign-in.
- claude.ai used CIMD on its own (no settings needed) and also sent an MCP `server/discover` request before `initialize`; the trial server answered "method not found" and claude.ai carried on. The real gateway should answer it or keep failing it cleanly.
- "Default scopes" for DCR/CIMD clients are granted to every client even when not requested, so they cannot express read-only connections. Read-only needs WorkOS permissions used as requested scopes (not tested yet).

The gateway answers the MCP `server/discover` request (sent by claude.ai before `initialize`) with JSON-RPC "method not found", and the client carries on.

## Connecting a chat client

- People: [Connect Embody to Claude](./connect-embody-to-claude.md) and [Connect Embody to ChatGPT](./connect-embody-to-chatgpt.md).
- Admins: [Add people to a workspace](./add-people-to-a-workspace.md).

Header-capable clients (Claude Code, CLI, CI) can keep using a workspace key. Removing a member takes effect on the next request.
