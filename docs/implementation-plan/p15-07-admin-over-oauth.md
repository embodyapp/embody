# P15-07 follow-up: the Admin app over OAuth (decision needed)

Status: proposal, not implemented. Needs an owner decision before code.

## The problem

Every Admin action resolves "who is calling" through one function (`caller` in the Admin app's
`platform.ts`, and its twin `callerCredential` in `packages/gateway/src/control-plane.ts`). It reads
`principal.metadata.credentialId`, re-reads that workspace credential from the store, and then
checks the credential's grants with `can(credential, app, permission)`.

The gateway sets `credentialId` only for workspace-key callers (`workspace.ts`). An OAuth caller is
a workspace member, not a credential, so its principal has no `credentialId`, and every Admin
action fails with "Call this through the workspace gateway". This is why the first OAuth member
was granted Kanban and CRM only.

## Constraint already decided

ADR 0006 Amendment 3, least privilege: OAuth connections use only `app-caller` grants from the
member's record; deployment and administration are never available through OAuth. The gateway
enforces this today (`workspace.ts` keeps only `app-caller` grants for members, and source and
deployment routes accept workspace keys only). `app-caller` carries `app:call` and `app:read`
and nothing else (`cloud-contracts` role table).

So "Admin over OAuth" cannot mean "an OAuth member administers". It can only mean one of the
options below.

## Options

**A. Do nothing; Admin stays key-only (recommended default).** People who administer use the
Admin web console or a workspace key. OAuth chat clients get the apps people use every day.
No code, no new risk. The card follow-up is closed as "by design".

**B. Read-only Admin for members (small, safe).** Let an OAuth member call the Admin read actions
(list and search apps, who am I, logs, versions) with their `app-caller` grants, and refuse every
write exactly as `can()` already does for `app-caller`. Implementation sketch:

1. Gateway: for OAuth principals add `metadata.memberId` (the member record id, never the subject
   or email) next to the existing `client` label.
2. Admin `Platform` gains `members?: WorkspaceMemberStore` (the raw Postgres store; the catalog
   cache wrapper does not expose members, as in `apps/gateway/src/hosted.ts`).
3. `caller()` accepts `credentialId` or `memberId`. For a member it re-reads the member on every
   call (revocation stays immediate: revoked or missing means unauthenticated), then returns a
   credential-shaped value built from the member's `app-caller` grants (id `member:<id>`, no
   expiry beyond the token's, same principal). `whoami` reports it as a member.
4. Tests first: removed member refused on the next Admin call; member sees only apps they hold
   grants for; every Admin write action (publish, issue or revoke credentials, disable, delete)
   is refused for a member; workspace-key behaviour unchanged; the member cannot reach another
   workspace.

Cost: touches three places (gateway metadata, Admin platform, hosted wiring of the member store
into the Admin service). The Admin service is a separate deployment, so it also needs a runtime
grant on the members table.

**C. Full Admin for chosen members.** Allow `operator` grants over OAuth. This reverses ADR 0006
Amendment 3 (least privilege) and puts deploy/revoke power behind a chat connector that a prompt
injection could drive. Not recommended without a separate decision, a confirmation step for every
destructive action, and `requireHuman`-style checks that a chat client (delegated agent) cannot
satisfy by design.

## Recommendation

Choose A now; pick B only if people ask to see the app catalog and logs from Claude. Do not do C.

## Owner questions

1. Is read-only Admin from a chat connector wanted at all (A or B)?
2. If B: should the Admin service get its own member-table grant, or should the gateway pass the
   resolved member grants in a signed claim so Admin needs no new database access?
