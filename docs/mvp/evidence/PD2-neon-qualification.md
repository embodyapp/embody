# PD2 Neon qualification (2026-11-30 → 2026-12-03)

Mission P2 of the [POC](../POC.md), decision PD2. Design: [DATABASE.md](../DATABASE.md). Branch `claude/mvp-poc-db-seam-44e83d`, draft PR [#68](https://github.com/embodyapp/embody/pull/68).

## Setup

- **Neon project:** a dedicated free-tier project created by the owner. Endpoint `ep-wild-king-bd2q9yi8`, AWS `us-east-2` (cell `c-8`). Server **PostgreSQL 18.0** (`server_version_num` 180007): Neon's current default; MD05 qualified PostgreSQL 16 on Cloud SQL. The project owner `neondb_owner` is not a superuser (`CREATEDB CREATEROLE BYPASSRLS`). The harness used it only to create the fixture roles and the provisioner.
- **Harness:** [`infra/mvp/database/neon-qualify.mjs`](../../../infra/mvp/database/neon-qualify.mjs).
  - It refuses any project that is not dedicated and empty.
  - It marks every fixture object as it creates it.
  - Teardown drops only marked objects and per-app objects with test-only prefixes, after ending their pooler sessions.
- **In-region job:** [`infra/mvp/database/neon-job.mjs`](../../../infra/mvp/database/neon-job.mjs) ran the harness as a Cloud Run job in `us-central1` (2 vCPU, 4 GiB). The image was built locally from the committed branch (`linux/amd64`). The service account, secret, job and image were all run-scoped and deleted afterwards; the inventory was verified empty.
- **Switch drill:** [`infra/mvp/database/switch-drill.mjs`](../../../infra/mvp/database/switch-drill.mjs).

## Results (in-region run, job `embody-test-pd2-f882a9`, image from commit `4324684`)

| Suite (zero skips required) | Direct endpoint | Pooled endpoint (runtimes) |
|---|---|---|
| Storage / RLS / roles (`test:postgres` files) | 15/16 | 15/16 |
| Gateway store (`test:gateway-store` file) | 67/68 | 66/68 |
| M13 per-app databases, roles, credentials, migrations (`release.postgres`) | **14/14** | — (runtimes already on the pooler) |
| Hosted app runtime, 20 concurrent boots (`request-only-postgres`) | **1/1** | **1/1** |

The four failures are all understood:

1. **Storage: "server idle-in-transaction termination…" (both endpoints): a Neon limitation, not a defect.** The test sets a 300 ms `idle_in_transaction_session_timeout` on its own pool. Neon's proxy silently drops session settings sent as startup parameters (finding F1), so the override never applies. Production runtimes get their timeouts as role settings, which do apply.
2. **Gateway store: "M07.d lost COMMIT acknowledgement…" (both endpoints): the test can't inject its fault, so this says nothing about Neon.** The test injects a fault with a proxy that parses the plaintext PostgreSQL protocol. Every Neon connection is TLS, so the proxy cannot see the COMMIT acknowledgement it must drop. The property is provider-independent and stays proven in CI and on Cloud SQL (where the harness talks plaintext to the local Auth Proxy).
3. **Gateway store: "app runtime cannot connect to platform database…" (pooled only): a timeout whose root cause is not isolated.** It hit the test's own fixed 20 s limit. The same test passed on the direct endpoint. A pooled connection denial on its own returns `42501` immediately (checked separately), so the extra time is somewhere in the test's hosted-boot and probe sequence through the pooler. This is an open item.

## Latency (from Cloud Run in `us-central1` to Neon `us-east-2`)

| Measure | Result |
|---|---|
| TCP connect RTT | p50 21 ms, p95 23 ms |
| New connection + `SELECT` (warm compute), direct | p50 151 ms, p95 161 ms (20 trials) |
| New connection + `SELECT` (warm compute), pooled | p50 147 ms, p95 159 ms (20 trials) |
| **Cold compute start** (after 6 min idle; compute uptime 0–1 s proves a fresh start) | **2,127 ms, 1,668 ms, 905 ms** |

MD06 allows ≤ 10 s p95 for a cold action when the database itself was suspended. Neon's compute start (≤ 2.2 s in 3 trials) leaves most of that budget for the gateway and app cold starts. A new connection costs about 150 ms because of the TLS and SCRAM round trips over a 21 ms path, so long-lived pools matter more on Neon than on the Cloud SQL socket.

## Switch drill: local PostgreSQL 16 (Cloud SQL stand-in) → Neon (PostgreSQL 18)

The drill ran from the operator machine in 39 s:

- **Source side:** the platform's own provisioning created the app on the source, and the runtime wrote 25 tenant rows. `pg_dump --role=<owner>` ran as the provisioner.
- **Restore:** the same names were provisioned on Neon, then restored with `pg_restore --no-owner --role=<owner> --single-transaction --exit-on-error` over verified TLS. The runtime credential was then rotated, and the runtime connected through the pooled endpoint.
- **Verification passed:**
  - migrations match;
  - the evidence checksum matches;
  - 25 rows are visible with tenant context and 0 without it (RLS);
  - runtime DDL is denied (`42501`);
  - the next deploy finds the schema `current`;
  - the old password is rejected (`28P01`).
- **Teardown on both sides was clean.**
- The same drill passes between two local PostgreSQL 16 servers.

## Findings (recorded in DATABASE.md)

- **F1. Startup session settings.** Neon's proxy silently drops session settings sent as startup parameters (both endpoints), and the pooled endpoint rejects `options=-c …` (`08P01`). Role-level settings (`ALTER ROLE … SET`) apply on both endpoints. App runtime roles already carry them; the platform runtime role needs `statement_timeout = 5000` at provisioning.
- **F2. Error relay.** A connect-time `CONNECT` denial comes back as `42501` with severity `ERROR` instead of `FATAL`. The runtime-isolation probe now accepts both, with a regression test.
- **F3. Pooler sessions block drops.** PgBouncer keeps idle server sessions as the runtime role, so `DROP DATABASE … WITH (FORCE)` by a non-superuser fails (`permission denied to terminate process`) until the dropping role joins the runtime role and ends those sessions. App deletion (M15) and the switch rollback on Neon must do this. Both harnesses now do.
- **F4. libpq tooling.** `pg_dump`/`pg_restore` with `sslmode=verify-full` need `sslrootcert` pointing at a CA bundle. The `postgres:16` image has none, so the drill mounts the operator's bundle read-only.

## Earlier attempts (all cleaned up)

- **Operator-machine runs (2026-11-30):** storage passed 14/16. Most other failures were timeouts and connection resets (round trips to Ohio, plus a 10-hour run across laptop sleep). This is the reason for the in-region job. One crash skipped teardown; scoped `--teardown` recovered.
- **In-region attempts 1–3 (2026-12-03), all short, all with verified empty inventory:**
  - Attempt 1: Cloud Build's default identity cannot read build sources in this project; nothing ran.
  - Attempt 2: the `corepack` directory was missing.
  - Attempt 3: the image's `/workspace` is root-owned, so evidence now goes to `/tmp`.

## Spend

- **Neon:** free tier, $0.
- **GCP:** Cloud Run job time of about 1,940 s across attempts 2–4 at 2 vCPU / 4 GiB is about **$0.09 at list price**. It is likely inside the Cloud Run free tier; the invoice was not checked. Image storage and logs were negligible (all deleted).
- Estimate recorded before the run: $0.20.
- **Budget alert:** the PD1 budget alert was not yet in place. The owner waived it for this run only; P3 still needs it.
