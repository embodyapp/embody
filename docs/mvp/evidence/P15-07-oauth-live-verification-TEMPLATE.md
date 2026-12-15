# P15-07 OAuth sign-in: live verification evidence (TEMPLATE)

Copy this file to `P15-07-oauth-live-<YYYY-MM-DD>.md` and fill every `<placeholder>`. Do not put
cloud project or service names, run.app URLs, workspace IDs, registry paths, emails, subjects or
tokens in this file; say "the demo gateway" and "the demo workspace". The private-identifier check
(`node scripts/check-private-identifiers.mjs`) must pass before this is committed.

- Date (UTC): `<date>`
- Run by: `<name>`
- Gateway build: `<commit sha of the deployed build>`
- Automated twins (CI): `examples/kanban/test/oauth-members.test.ts` (removed member refused on
  the next request; apps:read refused create, update, delete against the real Kanban kernel);
  `packages/gateway/test/oauth.test.ts` and `oauth-kernel-scopes.test.ts`.

## 1. Client matrix (also update `docs/guides/mcp-client-support.md`)

| Client | Version | Signed in without a pasted key | Listed tools | Called a tool | Result |
|---|---|---|---|---|---|
| claude.ai web | `<version/date>` | `<yes/no>` | `<n>` | `<tool>` | `<pass/fail>` |
| Claude desktop | `<version>` | `<yes/no>` | `<n>` | `<tool>` | `<pass/fail>` |
| Claude Code (OAuth, no header) | `<version>` | `<yes/no>` | `<n>` | `<tool>` | `<pass/fail>` |
| ChatGPT | `<plan/version>` | `<yes/no>` | `<n>` | `<tool>` | `<pass/fail>` |
| claude.ai cloud routine | `<date>` | `<yes/no>` | `<n>` | read the Kanban board | `<pass/fail>` |

## 2. Revocation timing (definition of done 4)

Command: `node scripts/verify-oauth-live.mjs --only revocation` (inputs from the environment).

| Step | HTTP status | Time (UTC) | Notes |
|---|---|---|---|
| Member call before removal | `<200>` | `<time>` | |
| Member removed | n/a | `<time>` | command used: `<operator command name only>` |
| Next request, same token | `<401/403>` | `<time>` | `<ms>` after removal |
| Request five seconds later | `<401/403>` | `<time>` | |

Result: `<pass/fail>`. The access token was still unexpired: `<yes/no>`.

## 3. Read-only scope (definition of done 6)

Command: `node scripts/verify-oauth-live.mjs --only scope`. Connection granted only `apps:read`.

| Call | Expected | Actual status | Result |
|---|---|---|---|
| list (read) | 200 | `<status>` | `<pass/fail>` |
| get (read) | 200 | `<status>` | `<pass/fail>` |
| create | 401 or 403 | `<status>` | `<pass/fail>` |
| update | 401 or 403 | `<status>` | `<pass/fail>` |
| delete | 401 or 403 | `<status>` | `<pass/fail>` |

Data unchanged afterwards: `<yes/no>`.

## 4. Other definition-of-done checks

| Check | Evidence | Result |
|---|---|---|
| Non-member signs in, gets no access (DoD 3) | `<what was seen>` | `<pass/fail>` |
| Token for workspace A refused on workspace B (DoD 5) | `<what was seen>` | `<pass/fail>` |
| Audit shows person and client for every call (DoD 7) | `<log line fields, no identifiers>` | `<pass/fail>` |
| Workspace keys still work (DoD 8) | `<what was seen>` | `<pass/fail>` |

## 5. Cleanup

- Temporary trial services removed: `<yes/no, date>`
- Test member restored/removed: `<state>`

## 6. Notes and follow-ups

`<anything surprising>`
