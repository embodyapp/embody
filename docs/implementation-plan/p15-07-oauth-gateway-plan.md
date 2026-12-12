# P15-07 implementation plan: OAuth sign-in for the hosted workspace gateway

Status: ready to implement. Branch `feat/p15-07-oauth-gateway`. The design is fixed (ADR 0006 Amendment 3, owner-approved 2026-12-12); this file says exactly what to build. Failing tests already in the branch define "done":

| Test file | Runner | Failing now | What it pins |
|---|---|---|---|
| `packages/gateway/test/oauth.test.ts` | `pnpm --filter @embody/gateway test` | 48 of 52 | Helpers, metadata routes, 401 challenges, linking, membership, read-only, keys unchanged, config |
| `packages/gateway/test/member-store.test.ts` (uses `member-store-conformance.ts`) | same | 16 of 16 | Memory `WorkspaceMemberStore` CRUD/CAS/validation |
| `packages/gateway/test/postgres-store.test.ts` (same conformance + 2 schema checks) | `test:postgres` with the fixture | 18 | Postgres members table, migration, grants |
| `test/verification/workspace-members.test.mjs` | `node --test` (root `test:verification`) | 5 of 5 | Operator `add` / `list` / `revoke` script |

The 4 passing tests in `oauth.test.ts` are guards that must **stay** green: no challenge without OAuth, workspace keys unchanged (×2), keys on source routes, and `server/discover` answered with JSON-RPC `-32601` (already true today; claude.ai sends it before `initialize`).

Stubs to replace (all marked `P15-07` and `not implemented`, with `eslint-disable` comments you must delete): `packages/gateway/src/oauth.ts` (helpers), `newMember` and the eight `putMember/memberBySubject/memberByEmail/listMembers` stubs in `packages/gateway/src/store.ts`, `scripts/workspace-members.mjs`. Types and exports are already final unless this plan says otherwise.

---

## 1. Public API (already declared; keep the signatures)

`packages/gateway/src/oauth.ts`:

```ts
export const DEFAULT_OAUTH_SCOPES: readonly string[]; // ["openid","profile","email","offline_access"]
export interface WorkspaceOAuthOptions {
  readonly publicUrl: string;            // absolute http(s) URL, no query/fragment; trailing "/" stripped
  readonly issuer: string;               // exact token `iss`; https (http only for localhost/127.0.0.1)
  readonly jwksUrl?: string;             // default: discovery `jwks_uri`
  readonly scopes?: readonly string[];   // advertised; default DEFAULT_OAUTH_SCOPES
  readonly fetch?: typeof fetch;         // discovery + JWKS + userinfo only; default globalThis.fetch
  readonly clockToleranceSeconds?: number; // default 60
}
export function workspaceResource(publicUrl: string, workspaceId: string): string;            // `${base}/w/${ws}`
export function protectedResourceMetadataUrl(publicUrl: string, workspaceId: string): string; // `${base}/.well-known/oauth-protected-resource/w/${ws}`
export function oauthActorId(issuer: string, subject: string): string; // "usr_" + sha256(`${issuer}\n${subject}`).hex.slice(0,32)
export function oauthClientLabel(claims: { azp?: unknown; client_id?: unknown }): string | undefined;
```

`oauthClientLabel`: take `azp` if it is a non-empty string, else `client_id`. If the value parses as a URL with protocol `https:` → `url.hostname.toLowerCase()`. Else if it matches `^[A-Za-z0-9._-]{1,200}$` → unchanged. Else `undefined` (includes `http:` URLs, spaces, colons, >200 chars, non-strings). The result always satisfies `delegatedAgentPrincipal`'s rule (no whitespace or `:`; ≤200).

`packages/gateway/src/store.ts` (declared): `WorkspaceMember`, `MemberWrite`, `WorkspaceMemberStore`, `newMember(input)`. `MemoryGatewayStore` and `PostgresGatewayStore` both `implements WorkspaceMemberStore`. `GatewayStore` itself does **not** grow (downstream wrappers implement `GatewayStore` and must keep compiling).

`packages/gateway/src/workspace.ts` (declared): `WorkspaceGatewayOptions.oauth?: WorkspaceOAuthOptions` and `members?: WorkspaceMemberStore`.

`packages/gateway/src/index.ts`: exports already added. No other new public exports are needed; keep the verifier internal.

## 2. Member store

### Validation (`validateMember(value: MemberWrite): MemberWrite`, used by both stores)

- `id(value.workspaceId)` (existing helper).
- `id` matches `^mem_[a-z0-9]{8,64}$`.
- `issuer`: `new URL(issuer)` succeeds and protocol is `https:` (allow `http:` only for hostname `localhost`/`127.0.0.1`).
- `subject`: `null` or a string of 1–255 chars with no control characters.
- `email`: string, ≤254 chars, `email === email.trim().toLowerCase()`, matches `^[^\s@]+@[^\s@]+$`.
- `revoked`: boolean.
- `grants`: exactly like `validateCredential`: `ScopedGrantSchema.parse({ version: 1, ...grant })` and `grant.workspaceId === value.workspaceId`.
- Throw `BadRequestError("Invalid member record")` (or the grant-specific messages). Return a `clone` of exactly these fields.

`newMember({ workspaceId, issuer, email, grants })` → `{ workspaceId, id: \`mem_${randomBytes(12).toString("hex")}\`, issuer, subject: null, email: email.trim().toLowerCase(), grants, revoked: false }` (no validation; `putMember` validates).

### Write rules (both stores)

- CAS exactly like credentials: `cas(prior, expected)`; `null` = create only.
- Immutable after create: `issuer`, `email`. `subject` may go from `null` to a value once; afterwards it must not change (including back to `null`). Violations → `BadRequestError("Member identity is immutable")`.
- Unique per `(workspaceId, issuer, email)` → `ConflictError("Member exists")`. Unique per `(workspaceId, issuer, subject)` when subject non-null → `ConflictError("Member exists")`. (Postgres raises 23505 → the existing `ConflictError("Record identity/name exists")`; tests accept `/exists|conflict/i`.)
- Every successful write advances the workspace revision in the same transaction (as credential writes do). Failed writes change nothing. Unknown workspace → `NotFoundError("Workspace not found")`.
- Reads lowercase+trim the `email` argument of `memberByEmail`. Lookups return revoked records too (the gateway decides). `listMembers` returns members sorted by email. Memory store returns clones.

### Memory store

`private members = new Map<string, WorkspaceMember>()` keyed `${workspaceId}/${id}`. Order in `putMember`: validate → prior → `cas` → immutability → uniqueness scans → `this.bump(workspaceId)` (throws NotFound before any write) → set → return clone. Mirror `putCredential`.

### Postgres store

Add to the DDL string in `migrate()` (same transaction/advisory lock; idempotent):

```sql
CREATE TABLE IF NOT EXISTS embody_platform_members (
  workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id),
  id text NOT NULL,
  issuer text NOT NULL,
  subject text,
  email text NOT NULL,
  document jsonb NOT NULL,
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,issuer,email));
CREATE UNIQUE INDEX IF NOT EXISTS embody_platform_members_subject
  ON embody_platform_members(workspace_id,issuer,subject) WHERE subject IS NOT NULL;
```

The schema test checks `pg_indexes.indexdef` for `UNIQUE … (workspace_id, issuer, email)` and `UNIQUE … (workspace_id, issuer, subject) … WHERE (subject IS NOT NULL)`, and that the runtime role has exactly `DELETE, INSERT, SELECT, UPDATE`.

Implementation: extend the private `write()` table union to `"apps" | "credentials" | "members"` and add a branch:

```sql
INSERT INTO embody_platform_members(workspace_id,id,issuer,subject,email,document) VALUES($1,$2,$3,$4,$5,$6)
ON CONFLICT(workspace_id,id) DO UPDATE SET issuer=EXCLUDED.issuer,subject=EXCLUDED.subject,email=EXCLUDED.email,document=EXCLUDED.document
```

Do the immutability check inside the `build(prior)` callback (it runs after the CAS check, inside the transaction). Reads: `SELECT document FROM embody_platform_members WHERE workspace_id=$1 AND issuer=$2 AND subject=$3` / `… AND email=$3` / `WHERE workspace_id=$1 ORDER BY email`.

Also change `scripts/prepare-platform.mjs` line 28: `tables.length !== 9` → `!== 10` (it already grants DML on every `embody_platform_%` table). `postgres-store.test.ts` already expects 10.

## 3. Gateway behaviour (`packages/gateway/src/workspace.ts` + internal verifier in `oauth.ts`)

### Construction

If `options.oauth` is set:
- Validate: `publicUrl` must parse as absolute `http:`/`https:` with empty `search` and `hash` (strip one trailing `/`); `issuer` as in §2 (https, or http for localhost). Else `throw new TypeError(...)`.
- `const members = options.members ?? ("putMember" in options.store ? (options.store as unknown as WorkspaceMemberStore) : undefined)`; if absent `throw new TypeError("OAuth sign-in requires a WorkspaceMemberStore (members option)")` (test matches `/member/i`).
- Create the internal verifier (suggested: `createOAuthVerifier(options.oauth, members, clock)` in `oauth.ts`, not exported from `index.ts`).

### Public metadata routes (only when OAuth is configured)

`GET /.well-known/oauth-protected-resource/w/:workspace` and `GET /.well-known/oauth-protected-resource/w/:workspace/mcp`:
- Workspace must match `^ws_[a-z0-9]{8,64}$`, else `NotFoundError` (404). Never read the store (same answer for unknown workspaces).
- Body: `{ resource: workspaceResource(publicUrl, ws), authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: [...scopes], resource_name: \`Embody workspace ${ws}\` }`; header `cache-control: public, max-age=300`.
- Add both route URLs to the `onRequest` skip list next to `/health` and `/.well-known/jwks.json` (GET only) so they are not authenticated and do not get `no-store`.

### Which auth path a request takes (in the existing `onRequest` hook)

```
const workspaceRoute = request.routeOptions.url?.startsWith("/w/:workspace") === true;
token = bearer from Authorization (unchanged parsing, ≤4096 chars)
if (oauth && workspaceRoute && token && looksLikeJwt(token)) → OAuth path
else → existing key path, unchanged
```

`looksLikeJwt(token)`: matches `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$` **and** the first segment base64url-decodes to a JSON object with a string `alg`. Workspace keys (`newCredential`: 43-char base64url, no dots) never match, so a key is never sent to the issuer, and garbage like `a.b.c` stays on the key path (→ 401 with no network call). `/v1/workspaces/...` (source/deployment) routes never take the OAuth path: a JWT there is looked up as a key and fails with today's plain 401 (test: "OAuth principals cannot use source/deployment routes").

### Challenge on 401 (only when OAuth is configured, only for `workspaceRoute`, only when the URL workspace id is syntactically valid)

Before `done(error)` for an `UnauthenticatedError`, set:

```
WWW-Authenticate: Bearer resource_metadata="<protectedResourceMetadataUrl>", scope="<scopes joined by single spaces>"
WWW-Authenticate: Bearer error="invalid_token", resource_metadata="<…>", scope="<…>"     (when any bearer token was sent)
```

`reply.header(...)` set in the hook survives the Fastify error handler; the JSON body stays `toErrorEnvelope`'s `{ error: { code: "UNAUTHENTICATED", message, requestId } }`. Without OAuth configured: no header (unchanged). The tests parse the parameters, so parameter order is free, but keep the order above.

### OAuth path, step by step

1. **Discovery (lazy, per process):** `GET <issuer>/.well-known/openid-configuration` via `oauth.fetch` (5 s timeout, `accept: application/json`). Require `issuer` in the document to equal the configured issuer and `jwks_uri` (unless `jwksUrl` given) / `userinfo_endpoint` to be `https:` URLs. Cache the successful document for the process lifetime (it is issuer configuration, not authorization data); do not cache failures. Discovery failure → `UnavailableError` (503).
2. **JWKS:** `createRemoteJWKSet(new URL(jwksUrl), { [customFetch]: oauth.fetch, timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 600000 })` (`customFetch` is exported by jose 6). Create once, lazily.
3. **Verify:** `jwtVerify(token, keys, { issuer: [issuer, issuer + "/"], audience: [resource, resource + "/"], algorithms: ["RS256", "ES256", "PS256"], clockTolerance: tolerance, requiredClaims: ["exp", "sub"], currentDate: clock.now() })` where `resource = workspaceResource(publicUrl, urlWorkspace)`. The workspace always comes from the URL. Any `JOSEError` (bad alg incl. `none`/HS256, unknown kid, signature, iss, aud, exp, nbf, missing sub) → `UnauthenticatedError` → 401 `invalid_token`. Also require `typeof sub === "string" && sub.length > 0 && sub.length <= 255`.
4. **Member by subject:** `members.memberBySubject(ws, issuer, sub)`.
   - Found and `revoked` → 403 (step 7). Do **not** fall through to userinfo.
   - Found and not revoked → step 6.
5. **First sign-in link:** fetch `userinfo_endpoint` with `authorization: Bearer <the caller's token>` and `accept: application/json` (5 s timeout, `redirect: "error"`). Pass headers as a plain object or `Headers` in the `init` argument (the test reads `init.headers`).
   - 401/403 from userinfo → `UnauthenticatedError` (401 invalid_token). Network error, timeout, 5xx, non-JSON → `UnavailableError` (503).
   - Require `userinfo.sub === sub` (OIDC Core 5.3.2) else 403 without linking.
   - Require `email_verified === true` and a string `email`; else 403 (generic message, no email echoed).
   - `members.memberByEmail(ws, issuer, email)`: must exist, `!revoked`, `subject === null`; else 403 (message includes the verified email).
   - Link: `putMember({ ...invite, subject: sub }, invite.revision)`. On `ConflictError` re-read `memberBySubject`; if it now returns an unrevoked member continue with it, else 403.
6. **Principal and catalog** (no positive cache; read `store.snapshot(ws)` exactly like the key path; snapshot null → `UnauthenticatedError`):
   - Effective grants: `member.grants.filter(g => g.workspaceId === ws && g.role === "app-caller")` (OAuth never uses deployer/operator grants, even if present).
   - Visible apps: same filter as the key path (`state !== "deleted"`, `registration !== null`, `hasPermission(grant, app, "app:call")`) using the effective grants; map to `RegisteredApp` exactly as today (factor that mapping into a shared function).
   - Read-only (decision 8 – implemented, cheap): `const scopes = String(claims.scope ?? "").split(" ")`; `readOnly = scopes.includes("apps:read") && !scopes.includes("apps:call")`.
   - `principal = { orgId: ws, actorId: oauthActorId(issuer, sub), actorType: "human", roles: [], scopes: principalScopes, ...(label ? { metadata: { client: label } } : {}) }` with `label = oauthClientLabel(claims)`.
   - `principalScopes`: not read-only → `[...new Set(apps.map(a => \`${a.appId}:*\`))]` (`a.appId` is the namespace, e.g. `kanban`). Read-only → for each visible app, `\`${namespace}:${target}\`` for every `manifest.actions[target].effect === "read"` (no effect = write). If that exceeds 500 entries (`principalSchema` limit), keep the first 500 in sorted order and record a follow-up.
   - Context: `{ member, principal, apps, catalog: snapshot.apps }` (no `credential`).
7. **403 body:** `throw new ForbiddenError(message)` with
   - verified email known: `You are signed in but not a member of this workspace. Ask a workspace admin to add ${email}.`
   - otherwise: `You are signed in but not a member of this workspace. Ask a workspace admin to add you.`
   The same message for existing and non-existing workspaces (never read the workspace before membership). Test: "the non-member answer is the same whether or not the workspace exists".

### Request context and existing consumers

- `RequestContext` becomes `{ credential?: WorkspaceCredential; member?: WorkspaceMember; principal; apps; catalog }`.
- `sessionIdentity`: `credential ? \`${ws}:${credential.id}:${credential.revision}\` : \`${ws}:member:${member.id}:${member.revision}\``.
- `registerSourceRoutes` / `registerDeploymentRoutes` keep `SourceRequestContext` (credential required). Pass a wrapper: `current: () => { const c = current(); if (!c.credential) throw new UnauthenticatedError(); return { credential: c.credential, principal: c.principal, catalog: c.catalog }; }` (defense in depth; those routes never take the OAuth path anyway).
- MCP: no change. `delegatedAgentPrincipal` turns the human OAuth principal into `actorId = "<label>:usr_…"`, `delegation = { subjectId: "usr_…", subjectType: "human", client: label }`; audit records carry `subjectId` and `client` (asserted).
- Never log tokens, userinfo bodies or emails.

## 4. `apps/gateway/src/index.ts` (env wiring, hosted profile only)

```ts
const oauthIssuer = process.env["GATEWAY_OAUTH_ISSUER"];
const oauth = oauthIssuer
  ? {
      publicUrl: required("GATEWAY_PUBLIC_URL"),
      issuer: oauthIssuer,
      ...(process.env["GATEWAY_OAUTH_JWKS_URL"] ? { jwksUrl: process.env["GATEWAY_OAUTH_JWKS_URL"] } : {}),
      ...(process.env["GATEWAY_OAUTH_SCOPES"]
        ? { scopes: process.env["GATEWAY_OAUTH_SCOPES"].split(/\s+/).filter(Boolean) }
        : {}),
    }
  : undefined;
// createWorkspaceGateway({ store, token, environment, invocationToken, ...(oauth ? { oauth } : {}) })
```

OAuth is off when `GATEWAY_OAUTH_ISSUER` is unset. The reference profile ignores these variables. Document them in `apps/gateway/README.md`. No tests exist for `apps/gateway`; `pnpm typecheck` covers it.

## 5. Operator member commands: `scripts/workspace-members.mjs`

Credentials are provisioned today by trusted Node code against the platform store (`docs/mvp/WORKSPACES.md`), so members get a small script in the same spirit.

```
GATEWAY_PLATFORM_DATABASE_URL=<runtime or maintenance URL> GATEWAY_OAUTH_ISSUER=<issuer> \
  node scripts/workspace-members.mjs add    --workspace ws_x --email a@b.c --app app_y [--app app_z …] [--role app-caller]
  node scripts/workspace-members.mjs list   --workspace ws_x
  node scripts/workspace-members.mjs revoke --workspace ws_x --email a@b.c
```

- Export `runMembersCommand(argv, { store, issuer, print })` (tested with `MemoryGatewayStore` from `packages/gateway/dist`). When run directly (`import.meta.url === pathToFileURL(process.argv[1]).href`), build a `PostgresGatewayStore` from the env, run, close it, print errors to stderr and exit 1 on failure. Never print subjects or tokens.
- Parsing: flags may repeat (`--app`); unknown command or missing `--workspace` → `Error` whose message contains `usage`. `add` without `--email` or `--app` → message contains `usage` and the missing flag. `--role` must be one of `RoleSchema` (`app-caller` default; `deployer`/`operator` are allowed to store but grant nothing via OAuth); otherwise message contains `role`. Email is trimmed and lowercased.
- `add`: if `memberByEmail` finds nothing → `putMember(newMember(...), null)`, print `{"action":"added",id,email,linked:false,revoked:false,grants}`. If found → merge grants (dedupe by `appId+role`), set `revoked: false`, CAS write with its revision, print `{"action":"updated",…}`.
- `list`: one JSON line per member sorted by email: `{ id, email, linked: subject !== null, revoked, grants }` (no `subject` key).
- `revoke`: `memberByEmail` → none: throw `Error("<email> is not a member of <ws>")` (matches `/not a member/i`); else CAS write `revoked: true`, print `{"action":"revoked",id,email}`.
- Remove the `eslint-disable` stub comment. `scripts/check-package-boundaries.mjs` and lint run over scripts; import gateway from `../packages/gateway/dist/index.js` like `scripts/prepare-platform.mjs` does.

## 6. Docs and changeset

1. `docs/adr/0006-central-mcp-gateway.md`: status line → `Accepted, amended (Amendments 1, 2 and 3)`; date line add `Amendment 3 2026-12-12`; insert the Amendment 3 text from Appendix A after Amendment 2 (before `## Consequences`).
2. `docs/guides/mcp-client-support.md`: bring over from the spike branch (`git show feat/p15-07-oauth-spike:docs/guides/mcp-client-support.md`), keep the trial rows, and change the intro sentence to point at the gateway instead of the spike script (the spike stays unmerged). Add one sentence: the gateway answers `server/discover` with JSON-RPC "method not found".
3. `docs/mvp/WORKSPACES.md`: new section "OAuth sign-in and workspace members (P15-07)": routes (metadata, challenge format), env vars, member lifecycle (invite by email → first verified sign-in links the subject → revoke denies next request), the `embody_platform_members` table, the migration step for existing deployments (§8), operator commands, `apps:read` read-only behaviour, and that OAuth connections never deploy or administer. Update "Tables:" and the "three tables" runtime-grant sentence to include members.
4. `docs/implementation-plan/15-central-mcp-gateway.md` P15-07 section: replace the `OrgAuthConfig`/`GATEWAY_OIDC_*`/per-workspace-issuer design with the implemented one (one issuer, `<publicUrl>/w/<ws>` resource, membership + userinfo linking, `oauth` option, env names in §4, metadata route paths, tests list = this plan's table). Note slice 0 (provider trial) done with WorkOS AuthKit; effect-scope expansion (`@read`) replaced by the `apps:read` token scope.
5. `docs/implementation-plan/STATUS.md`: P15-07 row → `IN_PROGRESS` when you start, `DONE` only after `pnpm verify` passes (per conventions).
6. `apps/gateway/README.md` and `packages/gateway/README.md`: env vars / `oauth` option, one paragraph each.
7. `.changeset/oauth-workspace-sign-in.md`:

```md
---
"@embody/gateway": minor
---

Hosted workspace gateways can accept OAuth sign-in from chat clients (Claude, ChatGPT). Pass `createWorkspaceGateway({ oauth: { publicUrl, issuer } })` (or set `GATEWAY_PUBLIC_URL` and `GATEWAY_OAUTH_ISSUER`): the gateway serves RFC 9728 metadata at `/.well-known/oauth-protected-resource/w/<workspace>`, answers `401` with a `WWW-Authenticate` challenge, validates issuer, workspace audience `<publicUrl>/w/<workspace>`, signature and expiry, and grants access only to workspace members. Adds `WorkspaceMemberStore` (memory and PostgreSQL, new `embody_platform_members` table: run `migrate()` again), `newMember()`, `oauthActorId()`, `oauthClientLabel()` and `scripts/workspace-members.mjs`. Workspace keys work as before; nothing changes when `oauth` is not set.
```

## 7. Ordered checklist (each step turns specific tests green)

1. `oauth.ts` helpers (`workspaceResource`, `protectedResourceMetadataUrl`, `oauthActorId`, `oauthClientLabel`) → `oauth.test.ts › P15-07 helpers` (11).
2. `validateMember`, `newMember`, memory store methods → `member-store.test.ts` (16) and unblocks every `oauth.test.ts` test that seeds members.
3. Construction checks (`oauth` validation, member-store detection, `members` option) → `P15-07 configuration` (5).
4. Metadata routes + hook skip list → `P15-07 protected resource metadata` (6).
5. `looksLikeJwt`, routing between key and OAuth paths, challenge header → `P15-07 401 challenges` (no token, malformed) and keeps `workspace keys keep working` green.
6. Discovery, JWKS, `jwtVerify` → the 8 `… 401 invalid_token, never reaches userinfo` cases + `accepts RS256`.
7. Member lookup, principal, catalog mapping, session identity, context wrapper for source/deployment routes → `a linked member lists…`, `MCP initialize…`, `unsafe client id…`, `revoked member…`, `without an app:call grant…`, `cannot use source/deployment routes`, `token for one workspace…`.
8. Userinfo linking + 403 messages → `first sign-in links…`, `unverified email…`, `no invite…`, `same whether or not the workspace exists`, `userinfo subject differs…`, `already linked to another subject`, `revoked invite`.
9. Read-only scope → `read-only connections…`.
10. Postgres: migration DDL, `write()` branch, reads; `prepare-platform.mjs` 9→10 → `postgres-store.test.ts` (16 conformance + `platform runtime is restricted…` + `P15-07 members table…`).
11. `scripts/workspace-members.mjs` → `test/verification/workspace-members.test.mjs` (5).
12. `apps/gateway` env wiring; docs; changeset; remove every `P15-07 … not implemented` stub and its `eslint-disable` comment; run the full commands below.

## 8. Commands

Use Node 22 or 24 (verification scripts refuse others; this machine's default `node` is 26, use `~/.nvm/versions/node/v24.21.0/bin`).

```sh
pnpm install --frozen-lockfile
pnpm -r --filter "@embody/gateway^..." build           # once, so gateway typecheck/tests resolve workspace deps
pnpm --filter @embody/gateway test                        # unit suite incl. oauth + member-store (~3 s)
pnpm --filter @embody/gateway exec vitest run test/oauth.test.ts test/member-store.test.ts
pnpm --filter @embody/gateway typecheck

# PostgreSQL (disposable fixture, loopback port 55432; own compose project name)
docker compose --project-name embody-p1507 --file docker-compose.postgres-test.yml up --detach --wait
set -a; . test/postgres/fixture.env.example; set +a
export EMBODY_POSTGRES_TEST_CONTAINER=embody-p1507-postgres-1
pnpm build && node scripts/prepare-platform.mjs && node scripts/prepare-postgres.mjs
pnpm --filter @embody/gateway exec vitest run test/postgres-store.test.ts
pnpm test:gateway-store                                   # mandatory gate (rejects skips)
docker compose --project-name embody-p1507 --file docker-compose.postgres-test.yml down --volumes --remove-orphans

pnpm build && node --test test/verification/workspace-members.test.mjs
pnpm verify                                                # lint, license, typecheck, test, build, api-report, format
```

`migrate()` is idempotent, so `prepare-platform.mjs` can be rerun on the same fixture after you add the members table. Without `prepare-postgres.mjs` three unrelated Postgres tests fail (`embody_schema_migrations` missing, hosted bootstrap needs `apps/gateway` built) — that is fixture setup, not a regression.

Timing on this machine (warm): `pnpm verify` reached the test step in ~45 s (lint + license + typecheck + build of deps) and stopped there on the new failing tests; recursive package tests ~10 s, `test:verification` ~2 s, `build + api-report + format:check` ~10 s. Expect roughly 1–1.5 min for a full green run.

## 9. Pitfalls

- **API report** covers `@embody/core` only (`pnpm api-report` → `packages/core/etc/core.api.md`). Do not touch `@embody/core`/`@embody/cloud-contracts` types; this item needs no core change.
- **Fastify hooks:** `createGateway` registers its own `onRequest` (request id, deadline) before the workspace hook. The workspace hook is callback style (`done`); set `WWW-Authenticate` with `reply.header` before `done(error)`. `request.routeOptions.url` is the route pattern (`/w/:workspace/mcp`), `undefined` for 404s.
- **No positive cache:** member and catalog are read on every request; only the discovery document and the JWKS (jose's own cache with cooldown) are cached. Revocation tests rely on this.
- **Never send a workspace key to the issuer.** Keys are routed by shape (§3). Test `a workspace key works with OAuth configured and triggers no OAuth network call` asserts zero calls to `oauth.fetch`.
- **`oauth.fetch` is separate from `options.fetch`** (the latter is app dispatch, default `publicEndpointFetch`). The test gives them different spies.
- **jose:** pass `algorithms` explicitly (alg `none`/HS256 must fail before key use); `audience`/`issuer` accept arrays; `customFetch` is a symbol import from `jose`.
- **`principalSchema`** limits `scopes` to 500 entries of ≤200 chars and `actorId` to the safe-string rules; `usr_` + 32 hex and `<label>:usr_…` fit.
- **Lint:** `@typescript-eslint/no-base-to-string`, `require-await` (memory store has a file-level disable block for the latter), `no-unused-vars` (delete stub disables). `pnpm lint` first builds all packages (`prelint`).
- **`prepare-platform.mjs` table count** must become 10 or `test:gateway-store`/`test:mvp` fail before running tests.
- **Downstream wrappers** call `createWorkspaceGateway` with a store that only implements `GatewayStore`; keep `members` detection by method presence and the explicit `members` option.
- **publicUrl with a path:** resources and metadata URLs are built by string concatenation (`${publicUrl}/w/<ws>`), but the metadata route is always served at the gateway's own root path. Behind a path-prefix proxy the advertised URL then includes the prefix; that is intended (the proxy maps it). Not tested beyond origin-only URLs.

## 10. Follow-ups (not in this item)

- `403 insufficient_scope` challenge: not needed now (tools are filtered by scope, so a read-only connection never sees write tools). Revisit when WorkOS issues `apps:read`/`apps:call` as requested scopes.
- Read-only principals with more than 500 read actions (scope list cap).
- `--all-apps` for `workspace-members add`, and an admin UI for members (embody-apps admin).
- Token revocation timing at the provider (trial row "Revocation delay" still open).
- Gateway-side JWKS warm-up / readiness, and metrics for OAuth failures by reason (log reason tags only, never tokens).

## 11. Downstream: embody-apps (`embodyapp/embody-apps`, `apps/gateway`)

The live demo gateway is `apps/gateway/src/runtime.ts` in embody-apps, which calls `createWorkspaceGateway({ store, token, limiter, audit, fetch })` from a vendored copy of these packages (`.embody/framework/*`). After this item merges and is vendored:

1. **Store wrappers:** `CachedGatewayStore` and `McpDirectoryStore` (`apps/gateway/src/scale.ts`) implement only `GatewayStore`. Simplest: pass `members: postgresStore` (the unwrapped `PostgresGatewayStore`) to `createWorkspaceGateway`; members are never cached (consistent with the no-positive-cache rule; member writes bump the workspace revision, so the catalog cache invalidates as with credential writes). Alternatively add delegating `putMember/memberBySubject/memberByEmail/listMembers` to both wrappers.
2. **McpDirectoryStore trimming** keys off `requestScope.credential` set inside `credential()`. OAuth requests never call `credential()`, so OAuth callers get the untrimmed catalog. Either accept that for now or also capture the member (e.g. wrap `memberBySubject`) and use the member's grants/pins.
3. **Runtime option:** `createWorkspaceGateway({ …, oauth: { publicUrl, issuer, scopes? }, members })` from its own config (`config.ts`): `GATEWAY_PUBLIC_URL`, `GATEWAY_OAUTH_ISSUER` (WorkOS AuthKit domain), optional `GATEWAY_OAUTH_JWKS_URL`, `GATEWAY_OAUTH_SCOPES`.
4. **WorkOS:** Connect → Configuration → MCP resource indicators: add `<GATEWAY_PUBLIC_URL>/w/*`; keep **no** default resource indicator; CIMD + DCR on; redirect `https://claude.ai/api/mcp/auth_callback`.
5. **Migration of the existing platform DB (one time, before deploying the new gateway):** run `new PostgresGatewayStore(<maintenance URL>).migrate()` (or that repo's equivalent), then `GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.embody_platform_members TO <gateway runtime role>`. Equivalent SQL if run by hand as the table owner role:
   ```sql
   CREATE TABLE IF NOT EXISTS embody_platform_members (workspace_id text NOT NULL REFERENCES embody_platform_workspaces(id), id text NOT NULL, issuer text NOT NULL, subject text, email text NOT NULL, document jsonb NOT NULL, PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,issuer,email));
   CREATE UNIQUE INDEX IF NOT EXISTS embody_platform_members_subject ON embody_platform_members(workspace_id,issuer,subject) WHERE subject IS NOT NULL;
   GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.embody_platform_members TO <runtime role>;
   ```
   The old gateway keeps working against the migrated DB (it never reads the table).
6. **Deploy env:** set the variables in (3) on the Cloud Run service (`embody-cloud`, `europe-north1`). Stage then activate with the usual ~5 minute IAM wait.
7. **First member:** with the platform DB URL, `GATEWAY_OAUTH_ISSUER=<issuer> node scripts/workspace-members.mjs add --workspace <ws> --email <owner email> --app <app id> [--app …]` (or the same calls from its `provision.ts`/admin). Then add `<GATEWAY_PUBLIC_URL>/w/<ws>/mcp` as a custom connector in claude.ai, sign in with that email, and confirm `tools/list`.

---

## Appendix A: ADR 0006 Amendment 3 (accepted text)

```md
## Amendment 3: one Embody sign-in, workspace-bound tokens, membership-based access (2026-12-12)

Accepted 2026-12-12 after the P15-07 sign-in provider trial (`feat/p15-07-oauth-spike`, results in [MCP client support](../guides/mcp-client-support.md)). Reverses the OAuth deferral in Amendment 2.

Context: decision 9 and P15-07 assumed each workspace configures its own identity provider as the token issuer. Small teams have none to configure, so they could never connect Claude chat, ChatGPT or cloud agents. Workspace keys are shared secrets with no per-person identity or revocation.

- **One issuer.** Embody uses one managed authorization server (WorkOS AuthKit after the trial) as the token issuer for all workspaces. It provides sign-in, Client ID Metadata Documents and Dynamic Client Registration, PKCE S256, resource indicators and refresh tokens. The gateway remains a resource server only (decision 9 is unchanged) and depends only on standard OAuth/OIDC, so the vendor can be swapped by changing the issuer.
- **Workspace from the URL, bound by audience.** A workspace's resource identifier is `<publicUrl>/w/<workspace>`, a path prefix of its MCP URL (the provider accepts wildcards only as the final path segment, so one `<publicUrl>/w/*` entry covers every workspace). Protected-resource metadata (RFC 9728) is served at `/.well-known/oauth-protected-resource/w/<workspace>` (and the same path with `/mcp`). The token's `aud` must contain that resource; issuer, signature (asymmetric algorithms only, keys from the issuer's JWKS), expiry and subject are checked. Checks are stateless, so they work with scale-to-zero. No default resource indicator is configured, so a token without a resource binds to no workspace.
- **Membership decides access.** The gateway store holds workspace members (issuer, subject, invited email, `ScopedGrant`s, revoked, revision), read on every request, so removal takes effect on the next call. Members are invited by email; on first sign-in the gateway asks the issuer's OIDC userinfo endpoint with the caller's token and links the member's subject only when the email is verified and the userinfo subject matches the token. A valid token for a non-member grants nothing (`403`), with the same answer whether or not the workspace exists. Token claims never grant Embody roles.
- **Least privilege.** OAuth connections use only app-caller permissions from the member's grants; deployment and administration are never available through OAuth. A token whose scopes include `apps:read` but not `apps:call` sees only read-effect actions.
- **Discovery and errors.** `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="…"` (plus `error="invalid_token"` when a token was sent); unknown and known workspaces return the same challenge.
- **Attribution.** OAuth principals are `human` with an opaque actor id derived from issuer and subject, and become delegated agents on MCP (decision 7), with the OAuth client (`azp`/`client_id`, a Client ID Metadata Document URL reduced to its host name) recorded as the delegation client.
- **Workspace keys stay** for CLI, CI and header-capable clients, and are never sent to the issuer.
- **Customer identity providers** (Okta, Entra ID, Google Workspace) are added later as SSO connections inside the same authorization server, so the gateway does not change. This replaces the per-workspace `OrgAuthConfig` issuer in P15-07.

Consequences: a vendor dependency for sign-in; a membership table (`embody_platform_members`) and operator member commands; the P15-07 section of the Phase 15 plan describes the implemented design.
```
