# Management: logs, audit, secrets, app lifecycle and the emergency stop (M15)

Reference and runbook for operating hosted apps and the workspace gateway. Contracts live in
[`@embody/cloud-contracts` `management.ts`](../../packages/cloud-contracts/src/management.ts);
the gateway routes are in [`management-routes.ts`](../../packages/gateway/src/management-routes.ts).
Every management request goes through the same chain as a deployment: authenticate → exact app
grant → workspace quota and audit admission → store.

## Who can do what

Grants are per workspace and per app. A role never reaches another app or workspace.

| Operation                                   | app-caller | deployer | operator |
| ------------------------------------------- | :--------: | :------: | :------: |
| `embody logs`, `embody deployments logs`    |     –      |    ✓     |    ✓     |
| `embody audit`                              |     –      |    –     |    ✓     |
| `embody secrets list`                       |     –      |    ✓     |    ✓     |
| `embody secrets set/rotate/revoke`          |     –      |    –     |    ✓     |
| `embody apps disable/enable/delete`         |     –      |    –     |    ✓     |
| `embody rollout`, `deploy`, `rollback`      |     –      |    ✓     |    ✓     |

Refusals: no grant for the app → `404` (exit 5, the app is not revealed); a grant without the
permission → `403` (exit 4); a credential of another workspace → `401` (exit 3).

## Logs

`embody logs <app>` returns one newest-first, cursor-paged stream of three kinds of entries:

| Kind         | Source                                                         | What it holds                                                                 |
| ------------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `request`    | the platform's audit records                                   | request ID, target, outcome, error code, duration, actor                      |
| `deployment` | the platform's deployment records                              | deployment ID, state, public error code, actor                                |
| `runtime`    | the gateway's and the app's structured lines in Cloud Logging  | severity, request ID, route/target, status, error code, redacted message      |

```bash
embody logs cards                                  # newest 50
embody logs cards --limit 200 --since 2026-12-01T00:00:00Z
embody logs cards --request 0b6c1e5a-3f2d-4c1b-9a8e-7d6c5b4a3f2e
embody logs cards --deployment dep_7xw2…
embody logs cards --cursor <value printed by the previous page>
```

Bounds: at most 200 entries per page, 14 days back (`HOSTED_PROFILE.logRetentionDays`), runtime
messages clipped to 500 bytes. Log reads count against the workspace quota (60 requests per
minute) and are themselves audited (`app.logs`). Unknown query parameters are refused (`400`);
there is no way to pass provider filter text.

If Cloud Logging cannot be read within 8 seconds, the page still returns the platform records
and says `"runtime": "unavailable"` (the CLI prints a note). `"not-configured"` means the gateway
has no log provider (local topologies).

### Tracing one request

Every gateway response and every public error carries a request ID (`x-request-id`; the CLI
prints `(request <id>)` on failure). The gateway sends the same ID to the app, and both write it
into their log lines and into Cloud Logging's trace field, so:

1. Take the request ID from the error.
2. `embody logs <app> --request <id>` shows the audit record, the gateway's lines (request and
   `audit` event) and the app's lines (including a database error's SQLSTATE as `dbCode`).
3. Operators: the reply's `consoleUrl` (printed as "Open in Cloud Logging") opens the same filter
   in the Logs Explorer. Ready-made query, same as the link:

```text
resource.type="cloud_run_revision"
(logName:"run.googleapis.com%2Fstdout" OR logName:"run.googleapis.com%2Fstderr")
labels."embody.requestId"="<request id>"
```

For an app or a deployment without a request ID, add
`resource.labels.service_name="<candidate service>"` (from `embody deployments status`), or for
the gateway's lines about one app: `labels."embody.workspaceId"="ws_…" AND
labels."embody.appId"="<app>"`. Also in the Logs Explorer, the trace view of a gateway line shows
the app's lines of the same call.

### What is logged, and what is never logged

Both sides write one JSON line per request with `@embody/host` `structuredLogger`
([`log.ts`](../../packages/host/src/log.ts)): `severity`, `message`, `time`, `event`, request ID,
workspace, app, method, route pattern (never the concrete URL), status, duration, target,
outcome, error code, actor IDs, and for server faults only a `detail` (error class and message)
and `dbCode`. Labels: `embody.requestId`, `embody.workspaceId`, `embody.appId`,
`embody.component`. The gateway also writes one `audit` line per dispatched action.

Never written: payloads, inputs, outputs, headers, tokens, credentials, secret values. Fields
are allow-listed and shape-checked (an ID with an unexpected shape is dropped), and `detail` is
redacted (bearer tokens, `password=`/`token=`/`secret=` pairs, `emb_` keys, JWTs, cloud keys,
database URLs) and clipped. A line that would contain a known secret value is dropped.

Hosted apps write these lines by default (`EMBODY_LOG=off` turns them off; `EMBODY_LOG=json`
turns them on elsewhere). `/health` is never logged. Customer code may also print to stdout;
those lines show up as `app` runtime entries with their text redacted and clipped.

### Isolation

The gateway builds the Cloud Logging filter itself from validated IDs. App lines are trusted only
from the app's own candidate services (its 50 most recent deployments): customer code can print
any label, so labels alone prove nothing. Gateway lines are trusted only from the gateway's own
service and only with that workspace's and app's labels. Each returned entry is checked again
against those rules. A foreign workspace's lines and a line forged by another app never appear.

The gateway's identity holds `roles/logging.viewer` on the project to run these queries
(platform-trusted code, filters built server side). `consoleUrl` is returned only by
operator-run gateways (`logs.consoleLinks`): it names internal services and opens with the
reader's own Google Cloud access.

## Audit trail

`embody audit <app>` (operators only) lists who did what, for whom, when and with what outcome:

```bash
embody audit cards
embody audit cards --actor alice          # also calls an agent made for alice
embody audit cards --outcome denied
embody audit cards --request <id>
```

Each entry: time, request ID, actor, the person an agent acted for (`subjectId`) and the agent's
client, target, outcome, error code, duration, surface (`http` or `mcp`). Outcomes:

- `success`: confirmed.
- `failure`: refused or failed with a known result (error code says why).
- `denied`: refused for lack of permission (or during an emergency stop). Management denials are
  recorded under the missing permission, e.g. `app:disable`.
- `unknown`: the result was never confirmed (a host fault after admission, a deadline, or an
  audit store outage). Treat the effect as possibly applied; do not replay blindly.
- `cancelled` is recorded as `unknown` when admission was durable.

Retention: audit records are kept 90 days (`HOSTED_PROFILE.auditRetentionDays`), longer than
logs (14 days). Delete keeps the app's audit records and its deletion receipt.

## Secrets

Values are write-only: they go from the CLI's stdin straight to the vault (Secret Manager) and
no API returns them.

```bash
printf %s "$VALUE" | embody secrets set cards API_KEY            # new version, then roll out
printf %s "$VALUE" | embody secrets rotate cards API_KEY         # new version, roll out, revoke older
embody secrets revoke cards API_KEY --version 1
embody secrets list cards
```

A value given as an argument is refused and never echoed. Reserved names (`DATABASE_URL`,
`NODE_ENV`, `PORT`, gateway settings, …) cannot be shadowed. A deployment pins the latest enabled
version of every secret; `embody rollout` redeploys the active release with the current
versions. The active release's or a running deployment's version cannot be revoked
(`SECRET_IN_USE`): roll out first. A revocation completes when the vault confirms the version is
disabled; if it did not, rerun the same `revoke`. Rolling back never brings a revoked version
back.

## App lifecycle

- **Disable** (`embody apps disable`): the next call is refused without contacting the app;
  in-flight deployments are cancelled and fenced, so queued tasks cannot resurrect the app; queued
  delayed workflow steps and event deliveries are acknowledged without waking it. Deploy, retry
  and rollout are refused until **enable**.
- **Delete** (`embody apps delete <app> --confirm <app_id>`): needs the app ID, not the name.
  Stops traffic, cancels deployments, ends releases, revokes secrets and the runtime credential,
  removes candidates, and returns a receipt: database kept 30 days for operator export or
  recovery, sources and images released, backups per instance retention, secrets revoked, audit
  retained. Final and idempotent; `embody apps deletion <app_id>` shows the receipt again.
- **Dead letters** of event handlers: the generated `<plugin>.deadLetters.list/retry/purge`
  actions (operators; tenant-scoped; no payloads). A retry delivers only what failed, once.

## Emergency stop

An operator can suspend one workspace, or every workspace, without deleting anything:

```bash
EMBODY_PLATFORM_URL=… node scripts/platform-stop.mjs ws_abc123def456 on oncall
EMBODY_PLATFORM_URL=… node scripts/platform-stop.mjs global on oncall
EMBODY_PLATFORM_URL=… node scripts/platform-stop.mjs ws_abc123def456 off oncall
```

While stopped: deploys, rollouts, secret writes, deletes and app calls are refused
(`SUSPENDED`); deployment-controller tasks re-arm every 5 minutes instead of running; queued
wakes answer `503` so the queue keeps them. Status, logs, audit, disable and revocation keep
working. Lifting the stop resumes the held work.

## Scale to zero

Nothing in this document polls. Log lines are written during requests; runtime logs are read only
when someone runs `embody logs`; the audit is written in the request's own admission. Idle
gateways and apps still scale to zero.
