# Add people to a workspace

For workspace admins and operators. People connect Claude or ChatGPT by signing in; you decide who may, and which apps they may use. See [Connect Embody to Claude](./connect-embody-to-claude.md) for what they will do.

## How access works

- The workspace comes from the connector URL, `https://<gateway>/w/<workspace>/mcp`. The sign-in token must be issued for that exact workspace, so a token for one workspace is refused on another.
- Membership is stored by the gateway and read on every request. A valid sign-in for someone who is not a member gets `403`, the same answer whether or not the workspace exists.
- A member's access is the intersection of their **grants** (which apps) and the **scopes** the connector was issued. Token claims never grant Embody roles.
- OAuth connections use only `app-caller` grants. They can never deploy or administer, even if the member also holds higher grants elsewhere. Source and deployment routes accept workspace keys only.
- Scopes: `apps:read` and `apps:call`. With `apps:read` but not `apps:call`, a member sees only actions marked as reads.

## Adding a member

Members are invited by email. Run the operator command with trusted access to the platform database:

```sh
GATEWAY_PLATFORM_DATABASE_URL=<url> GATEWAY_OAUTH_ISSUER=<issuer> \
  node scripts/workspace-members.mjs add --workspace <workspace> --email person@example.com --app <app>
```

- `--app` is required and may be repeated. `--role` defaults to `app-caller`, the only role OAuth honours.
- Adding an existing member merges the new apps into their grants and restores them if revoked.
- The email is lower-cased. The member's first sign-in links their account: the provider must report the email as verified and the same subject as the token. An email already linked to another account is never re-linked.

Then send them the MCP URL. If they sign in with a different email they get "You are signed in but not a member of this workspace" and the message names the address, which you can add.

> A first-class `embody members add|list|remove` command is not in this repository yet. Until it ships, use `scripts/workspace-members.mjs`. Its subcommands are `add`, `list` and `revoke` (not `remove`).

## Listing members

```sh
node scripts/workspace-members.mjs list --workspace <workspace>
```

One JSON line per member: id, email, whether the first sign-in has happened (`linked`), `revoked` and grants. Account identifiers are never printed.

## Revoking access

```sh
node scripts/workspace-members.mjs revoke --workspace <workspace> --email person@example.com
```

Because membership is read on every request and nothing is cached, the next request from that person fails with `403`, even though their access token may have several minutes left. A revoked member cannot be re-linked by signing in again; `add` restores them deliberately. To cut off everyone's OAuth access at once, suspend the workspace or remove the gateway's issuer setting. To retire a leaked workspace key, revoke the key itself.

## Security notes

What a connector can do:

- Call the apps you granted, as an agent acting for that person, recorded with the client name (for example `claude.ai`) in the audit record.

What it cannot do:

- Deploy, change or inspect source, or manage members and keys.
- Reach apps outside the member's grants, or another workspace.
- Act after revocation (next request) or after the token expires (about five minutes; clients refresh silently).

Remember:

- Anything a member's Claude can do, a prompt injection in content Claude reads can attempt. Grant the narrowest apps and prefer read-only where it fits.
- A workspace key is a shared bearer secret. Use it for CLI and CI, not for people.
- The sign-in provider is a single shared service for all workspaces; the gateway only checks standard tokens and holds no passwords.
- Never commit workspace URLs, ids, keys or emails to a public repository.
