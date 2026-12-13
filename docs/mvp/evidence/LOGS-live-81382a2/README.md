# Logs card live evidence (M14 journey with logs cases)

**Run `9f73cb`** on clean `81382a2` (`dirty: false`), 2026-12-09, project `<project>`, region `us-central1`, resource prefix `embody-test-m14`, operator gcloud login, Cloud SQL Auth Proxy v2.26.0, Node v24.21.0. Budget: the owner-approved M14 cap of **$6** (within the POC's $100 cap); the owner approved this run on 2026-12-09. Command: `pnpm build && caffeinate -i node scripts/test-mvp-cloud.mjs` with `EMBODY_MVP_CLOUD_SUITES=m14` and the usual variables (names only). Sanitized results: [`mvp-cloud-m14-run1.json`](./mvp-cloud-m14-run1.json).

**Result: 21/21 passed, zero skips.** The 18 M14 cases from the [M14 evidence](../M14-live-8d4bb07/README.md) all passed again. This time the gateway wrote structured logs and read Cloud Logging through the `LogProvider` adapter, with `roles/logging.viewer` granted for the run and removed at teardown. Three logs-card cases were added:

| Case | Result | Observed |
|---|---|---|
| `LOGS.trace-request` | pass | `cards card get <missing id>` failed and the CLI printed request `f661b63c…`. Within 15 s, `embody logs m14-cards --request <id>` returned the audit record (`failure`), **2 gateway lines** (the request and its `audit` event) and **1 app line** from the app's own Cloud Run candidate (status 404, `NOT_FOUND`). `runtime: included`; the console link holds the request's filter. |
| `LOGS.audit` | pass | The operator's `embody audit --request <id>` shows the call with actor `m14-user` and outcome `failure`. A deployer's refused `apps disable` is recorded as `denied` under `app:disable`. The app's audit holds `success`, `failure`, `denied` and `unknown` outcomes. |
| `LOGS.isolation` | pass | Deployer `audit`, app-caller `logs` and app-caller `audit` are refused (exit 4). A foreign workspace's operator key is refused for `logs` and `audit` (exit 3). The app's log page names only its own workspace. |
| `M14.c.no-secrets` | pass | 6 secrets (5 keys and the source canary) are absent from 860 KB: all CLI output (including every `logs` and `audit` reply), the run's Cloud Run logs, build logs and stored sources. |
| `cleanup` | pass | 31 resources removed; inventory empty; project IAM identical before and after. |

**Cleanup checked independently** after the run with gcloud: no Cloud Run services, service accounts, Cloud SQL instances, secrets or buckets matching `m14` or `t9f73cb`, and no project IAM binding mentioning them.

**Spend:** 4 builds, 5.89 build-minutes. The suite's conservative estimate is **$0.72** of the $6 cap; actual charges are lower. Invoice check open.

**Known limits:**
- Scale to zero was not measured in this run. By design the logs work adds no background work: lines are written during requests and Cloud Logging is read only when someone runs `embody logs`. M17 owns the measured zero-instance proof.
- The app error traced here is an application error (`NOT_FOUND`). A database fault's SQLSTATE (`dbCode`) is proven locally (`packages/cli/test/logs.test.ts`), not on Cloud SQL.

**Reviewer decision:** reviewed on PR #60; sub-ms cursor bound (`8497a88`) and same-millisecond burst `nextPageToken` paging (`3f38009`) fixed with regression tests (live run `9f73cb` stands; scale-to-zero tracked in M17).
