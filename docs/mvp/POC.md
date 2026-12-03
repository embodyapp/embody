# Proof of concept (POC) scope

**Recorded 2026-11-29.** The owner set the spend cap and the database-switching requirement and delegated the rest of the decisions below to claude. This page narrows the [minimal hosted MVP](./README.md) to what proves its core promise. It does not change the MVP's acceptance cases. A task left out here stays open in [STATUS](./STATUS.md).

## What the POC proves

> An operator-provisioned workspace deploys a supported app with the CLI, then discovers and controls it through one central gateway, from the CLI and from the supported MCP client. The gateway and the app both reach zero instances when idle and wake on requests without losing data, registrations or authorization state.

The POC is **done** when the [POC proof](#pd4-poc-proof-m17-poc) passes on the integrated candidate and the spend ledger stays within the cap.

## Starting point

As of this date, M01–M14, M19 and M20 are DONE (16/21) but unmerged: they sit in the stacked PRs #37–#56 on top of a `main` that has since moved on (GenUI, #57). M15 is in progress in #60. M16–M18 and M21 have not started.

## Decisions

| ID | Decision | Decided by |
|---|---|---|
| PD1 | **Spend cap: $100 total** for all cloud spend from 2026-11-29 until the POC is declared done. This covers every session's live runs and any baseline left running. It is a cap, not a monthly budget. The $50/month running ceiling (MD06) still applies inside it. | Owner |
| PD2 | **Switching databases must be easy.** Cloud SQL stays the default (MD05). Every database dependency goes behind one provider seam, so that moving to Neon (or another managed PostgreSQL) is a configuration change plus a dump/restore runbook, with no code edits. | Owner requirement; design by claude |
| PD3 | **Integrate before proving.** Bring the accepted stack onto current `main` as one integration branch with green CI. Merging remains the owner's step. | claude |
| PD4 | **POC proof = M17-POC**, a subset of M17 defined below. | claude |
| PD5 | **Deferred until after the POC:** M15 (finish later; its CLI lifecycle commands are not needed to prove the promise), M16 and MD10 (the POC handles no customer data), M18 (release), M21 and event wakes (the core promise does not need app-to-app events), open item N8 (keep operator app reservation), and the M12 source-quota policy (keep 100 MiB per workspace and 90-day deployment retention). | claude |
| PD6 | **MCP client:** Claude Code over direct HTTP, as in MD07. The POC run records the version actually used; a newer Claude Code version is accepted if the same transcript checks pass. | claude |

### PD1: how the cap is enforced

- Alerts alone are not a cap. Before any live run, the session estimates its cost and records it in the ledger below. It does not start if the ledger total plus the estimate would exceed $100.
- Mission allocations: database portability **≤ $10**, POC proof **≤ $40**, integration **$0**. The remaining **$50** is reserve; using it needs the owner's approval.
- A project budget alert at 50/80/100% of $100 is created before the first POC live run. It is reused if it already exists.
- Every live run tears down its own run-ID-scoped resources and verifies an empty inventory. No session deletes resources from another run.

### PD2: what "easy to switch" means

1. One provider seam (for example `DatabaseProvider`) owns, for the platform DB and each app DB: the connection string or socket, the runtime's network/volume attachment, and the IAM grants. Cloud SQL-specific code (the `/cloudsql` volume, `roles/cloudsql.client` bindings in `release-stages.ts` and `cloud-release.ts`, and the `infra/mvp` helpers) lives only in the Cloud SQL adapter.
2. A second adapter, **Neon** (connection URL with TLS, pooled endpoint, per-app database and role), passes the same storage/RLS/role and gateway-store suites. It is qualified live, within its $10 allocation.
3. The application code uses only standard PostgreSQL 16 features. A test or lint fails on provider-specific SQL or extensions outside the adapters.
4. `docs/mvp/DATABASE.md` documents switching as: change configuration → provision → `pg_dump`/`pg_restore` per database → verify → cut over. Rollback is the same steps in reverse.

### PD4: M17-POC (the POC proof)

Run on the integrated candidate (PD3) with one workspace, two apps and the default Cloud SQL adapter:

- **M17.a:** the gateway and both apps are evidenced at zero instances by provider metrics. An authenticated discovery wakes only the gateway; an authorized action wakes only its app.
- **M17.b:** data, catalog, credentials, audit and quotas survive instance replacement. A cold store failure is unavailable, never permissive.
- **M17.c:** the CLI and real MCP (PD6) journey succeeds within the MD06 latency targets without sticky sessions or duplicate writes. Denied calls wake no app.
- **Delayed step:** a workflow delayed step (M20) resumes at its due time while the gateway and app are at zero.
- At least **10** cold trials with zero state evidenced. Record p50/p95 and cost.

Out of scope for the POC proof: the second workspace, event wakes (M21), and rerunning the isolation, rollback and failed-deployment cases already proven live in M05 and M09–M14.

## Missions

| Mission | Depends on | Spend | Branch / session |
|---|---|---|---|
| P1 Integrate the accepted stack onto `main` | — | $0 | to be recorded |
| P2 Database provider seam and Neon adapter (PD2) | — | ≤ $10 | `claude/mvp-poc-db-seam-44e83d`, draft [#68](https://github.com/embodyapp/embody/pull/68). **Done.** Seam, Cloud SQL and Neon adapters, guard, [DATABASE.md](./DATABASE.md) and an executable switch drill. Local suites pass on the Cloud SQL adapter (mvp 669, m12 129, m13 102, m14 16, zero skips); independent review accepted with nits, all fixed. Neon was qualified live in-region ([evidence](./evidence/PD2-neon-qualification.md)): per-app databases 14/14; storage 15/16 and gateway store 66–67/68, with every failure explained (one pooled timeout still to isolate); cold compute start ≤ 2.2 s; the PostgreSQL 16 → Neon switch drill passes. Spend ≈ $0.09. |
| P3 M17-POC proof (PD4) | P1 (runs on the integrated candidate; may prepare tooling on the stack earlier) | ≤ $40 | to be recorded |

## Spend ledger

| Date | Mission | Run | Estimate | Measured | Running total |
|---|---|---|---|---|---|
| 2026-11-30 | P2 | Neon live runs 1–3 from the operator machine (Neon free tier; no GCP resources) | $0.00 | $0.00 | $0.00 |
| 2026-12-03 | P2 | In-region Neon qualification job (`infra/mvp/database/neon-job.mjs`, Cloud Build + Cloud Run job in `us-central1`). The PD1 budget alert is not yet in place (the operator account has no billing-account rights); the owner waived it for this run only. P3 still needs it. | $0.20 | ≈ $0.09 (list price for about 1,940 s of 2 vCPU / 4 GiB job time over attempts 2–4; likely within the Cloud Run free tier, invoice not checked) | $0.09 |
