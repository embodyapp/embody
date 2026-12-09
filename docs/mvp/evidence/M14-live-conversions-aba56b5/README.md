# Live proof: update a production-topology app v1 → v2 → rollback, with data conversions

**Run `1e1852`** on clean `aba56b5` (`dirty: false`), 2026-12-09, project `embody-cloud`, region `us-central1`, resource prefix `embody-test-m14`, operator gcloud login, Cloud SQL Auth Proxy v2.28.2, Node v24.21.0. Owner-approved budget: **$6 cap** (2026-12-09, disposable qualification run). Command: `pnpm build && caffeinate -i node scripts/test-mvp-cloud.mjs` with `EMBODY_MVP_CLOUD_SUITES=m14`, `EMBODY_MVP_CLOUD_PROJECT`, `EMBODY_MVP_CLOUD_RESOURCE_PREFIX=embody-test-m14`, `EMBODY_MVP_CLOUD_BUDGET_USD=6`, `EMBODY_MVP_CLOUD_BUDGET_APPROVED=true`, `EMBODY_MVP_CLOUD_CREDENTIALS=gcloud`, `EMBODY_CLOUD_SQL_PROXY` (names only). Sanitized results: [`mvp-cloud-m14-conversions-run1.json`](../mvp-cloud-m14-conversions-run1.json).

**Result: 23/23 passed, zero skips, first live run.** The 18 existing M14 cases passed unchanged ([earlier run](../M14-live-8d4bb07/README.md)); the five new `M14.d` cases drive the **packed CLI** against the real topology (Cloud Build with the pinned recipe, Cloud SQL per-app database, the Cloud Run deployment worker with the real release stages and the conversion driver, real private Cloud Run candidates, the public hosted gateway). Candidates received `EMBODY_CONVERT_AUDIENCE` and `EMBODY_CONVERT_INVOKER_EMAIL`, so this run exercised the Cloud Run request path (controller ID token → candidate `/_embody/convert`) that unit tests only cover by request shape.

| Case | Result | Observed |
|---|---|---|
| `M14.d.conversion-refused` | pass | a release that renames `title` to `name` with no conversion: exit 8, `CHECK_FAILED`, the message names `app.card.title`; active release and version unchanged (v3), the record untouched |
| `M14.d.convert-deploy` | pass | the same change with a conversion: v4 active; all 4 records (the original and three more) read back in the new shape, values intact |
| `M14.d.rollback-reverse` | pass | `embody rollback cards 3` (default option A): v5, history names restored v3; the old records are back in the old shape **and the record created under v4 is still there**, converted back |
| `M14.d.convert-nodown` | pass | a conversion without `down`: v6 active, `snapshot` recorded on the release, records converted |
| `M14.d.rollback-snapshot` | pass | without a flag the rollback was refused with snapshot guidance; `--snapshot` alone stated the data that would be lost and sent nothing; with `--confirm-data-loss`: v7 (restored v5), data as before the conversion, the record written after the snapshot is gone |
| `cleanup` | pass | 33 resources removed, inventory empty; project IAM identical before and after; no services enabled |

Covers the card's checks 4–6 (broken version, refused field change, conversion of every record), 8–12 (writes during conversion are caught up, both rollbacks, snapshot-only without `down`, new version naming the restored one) and 14 (history) on the real topology. Checks 6's "too large for one batch" and 7's "fail halfway, retry converts each record once" are proven against real PostgreSQL with the app runtime role (`pnpm test:m13`, storage suite), not live.

**Cleanup, verified independently** after the run with gcloud: no Cloud Run services, Cloud SQL instances, secrets, service accounts, buckets, Artifact Registry repositories or task queues matching `m14`/`1e1852`; no running builds.

**Spend:** 7 Cloud Build builds, 13.0 build-minutes measured; the suite's conservative estimate is **$0.77** of the $6 cap (projection $1.23). Invoice confirmation stays open, as for earlier live runs.

**Known limits of this evidence:** one workspace, small data (4–5 records); the swap-to-switch window is not exercised under load (see [UPDATES](../../UPDATES.md#residual-risks)); the snapshot of a large database and its storage cost are not measured.

**Reviewer decision:** pending (independent review).
