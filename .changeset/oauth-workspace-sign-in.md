---
"@embody/gateway": minor
---

Hosted workspace gateways can accept OAuth sign-in from chat clients (Claude, ChatGPT). Pass `createWorkspaceGateway({ oauth: { publicUrl, issuer } })` (or set `GATEWAY_PUBLIC_URL` and `GATEWAY_OAUTH_ISSUER`): the gateway serves RFC 9728 metadata at `/.well-known/oauth-protected-resource/w/<workspace>`, answers `401` with a `WWW-Authenticate` challenge, validates issuer, workspace audience `<publicUrl>/w/<workspace>`, signature and expiry, and grants access only to workspace members. Adds `WorkspaceMemberStore` (memory and PostgreSQL, new `embody_platform_members` table: run `migrate()` again), `newMember()`, `oauthActorId()`, `oauthClientLabel()` and `scripts/workspace-members.mjs`. Workspace keys work as before; nothing changes when `oauth` is not set.
