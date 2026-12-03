# Database providers (PD2)

**Recorded 2026-11-29** for [POC](./POC.md) decision PD2: *switching databases must be easy*. Cloud SQL for PostgreSQL 16 stays the default ([MD05](./STATUS.md#decision-ledger)); Neon is the qualified alternative. Switching is a configuration change plus the [dump/restore runbook](#switch-runbook) below, with no code edits.

## The seam

Everything that depends on *where* PostgreSQL runs is behind one port, `DatabaseProvider` ([`packages/gateway/src/database-provider.ts`](../../packages/gateway/src/database-provider.ts)). It owns, for the platform database and every app database:

| Concern | Port member | Used by |
|---|---|---|
| Connection string / socket for the platform side (gateway store, deployment worker, provisioner) | `connectionUrl(url, "runtime" \| "migration")` | `PostgresAppDatabase` (provisioner, always `migration`), the M13 worker/gateway entrypoints |
| Connection string an app runtime uses (stored in its Secret Manager secret) | `runtimeUrl(database, role, password)` | `PostgresAppDatabase.runtimeUrl` → `ReleaseStages.provision` |
| The runtime's volume/network attachment | `runtimeAttachment()` → Cloud Run `volumes` + `volumeMounts`, or none | `ReleaseStages` → `CandidateSpec.databaseAttachment` → `GoogleReleaseProvider.create` |
| Cloud IAM a runtime identity needs to reach the database | `authorizeRuntime(email, iam, signal)` | `provisionAppIdentity` → `GoogleReleaseProvider.ensureDatabaseClient` → `addConditionedProjectMember` |

What is **not** in the seam, because it is plain PostgreSQL 16 and identical on every provider: database and role provisioning (`CREATE ROLE … NOSUPERUSER NOBYPASSRLS CONNECTION LIMIT`, `CREATE DATABASE … OWNER`, `REVOKE … FROM PUBLIC`, schema grants), credential rotation markers (role comments), advisory locks, framework migrations under `SET ROLE <owner>`, runtime DML grants, and all storage/RLS SQL. Provisioning and migrations (`PostgresAppDatabase`) connect as a dedicated **provisioner** role (`CREATEDB CREATEROLE`, no superuser, no `BYPASSRLS`); app runtimes (`@embody/storage`) and the gateway store connect as their own least-privilege runtime roles. Nothing connects as the provider's admin.

Adapters:

| Adapter | File | Transport | Runtime attachment | Runtime IAM |
|---|---|---|---|---|
| `cloudSqlDatabase({ connection, platformSocket })` (default) | [`database-cloud-sql.ts`](../../packages/gateway/src/database-cloud-sql.ts) | Unix socket of the Cloud SQL connector, `/cloudsql/<project:region:instance>` (URL host `localhost`, socket as `host`) | the `cloudsql` volume and its mount | `roles/cloudsql.client` conditioned on the one shared instance |
| `neonDatabase({ host, pooled })` | [`database-neon.ts`](../../packages/gateway/src/database-neon.ts) | TCP + TLS (`sslmode=verify-full`); serving traffic on the **pooled** endpoint `ep-…-pooler…`, provisioning/migrations on the **direct** endpoint | none | none (authorization is the role password; the secret's accessor IAM is unchanged) |
| `postgresDatabase({ runtimeHost })` | [`database-provider.ts`](../../packages/gateway/src/database-provider.ts) | direct `host:port` or a socket directory | none | none |

The qualification harnesses use a dependency-free twin of the Cloud SQL adapter, [`infra/mvp/database/cloud-sql.mjs`](../../infra/mvp/database/cloud-sql.mjs) (socket, volumes, client role, Auth Proxy arguments, IAM conditions), because some run before or without a gateway build. The guard below keeps the twins identical.

### Selecting a provider (configuration only)

`databaseProviderFromConfig(env)` ([`database-config.ts`](../../packages/gateway/src/database-config.ts)):

| `EMBODY_DATABASE_PROVIDER` | Required | Optional |
|---|---|---|
| `cloudsql` (default when `EMBODY_SQL_CONNECTION` is set) | `EMBODY_SQL_CONNECTION=project:region:instance` | `EMBODY_SQL_SOCKET=false` (platform side keeps the DSN host, e.g. through a local Auth Proxy) |
| `neon` | `EMBODY_NEON_HOST=ep-….<region>.aws.neon.tech` (direct or pooled form) | `EMBODY_NEON_POOLED=false` (runtimes on the direct endpoint) |
| `postgres` | `EMBODY_DATABASE_RUNTIME_HOST=host[:port]` or a socket directory | — |

The deployable entrypoints (the deployment worker `infra/mvp/m13/worker.mjs` and the gateway `infra/mvp/m13/gateway.mjs`) call `databaseProviderFromConfig(process.env)`; the worker takes its GCP project from `EMBODY_GCP_PROJECT` when no Cloud SQL connection is configured. The operator's app provisioning step in the M13/M14 harness (`infra/mvp/m13/gcp.mjs`, `provisionApp`) is a Cloud SQL qualification harness and stays on the Cloud SQL adapter.

Credentials never live in this configuration: the platform runtime URL, the platform migration URL and the provisioner URL stay in Secret Manager (as since M12/M13), and each app's runtime URL is written by the controller into the app's own secret.

### Guard

[`test/verification/database-seam.test.mjs`](../../test/verification/database-seam.test.mjs) (part of `pnpm test:verification`, so of `test:mvp` and CI) fails when:

1. Cloud SQL coupling (`/cloudsql`, `cloudSqlInstance:`, `roles/cloudsql.client`, `cloud-sql-proxy`) or Neon coupling (`.neon.tech`, `-pooler`, Neon admin roles) appears in `packages/*/src`, `infra/mvp` or `scripts` outside the adapter files;
2. any SQL string in product sources, or any storage migration, uses provider-specific SQL: `CREATE EXTENSION`, provider admin roles (`cloudsqlsuperuser`, `neon_superuser`, `rds_superuser`, …), provider settings (`cloudsql.*`, `neon.*`, `rds.*`), or non-core extensions (`pg_cron`, `pg_stat_statements`, `pgaudit`, …);
3. the harness twin and the product Cloud SQL adapter disagree.

Scanned: `packages/*/src`, `packages/*/test/fixtures` (imported by live harnesses), `infra/mvp` and `scripts`; the SQL check also covers `infra/mvp/m09/sql.mjs` (the fixture bootstrap every provider runs). The Cloud SQL Admin API (`sqladmin.googleapis.com`) is allowed only in the harnesses that create, operate or probe the Cloud SQL instance (M05/M09/M12). Out of scope on purpose: the M05/M09 Terraform (it *creates* the Cloud SQL instance: provisioning a provider is per provider by definition), `Dockerfile.m05` (packages the Auth Proxy for the Cloud SQL harness image), `.sql` fixture files and workflows (`test/postgres/init.sql` is plain PostgreSQL), the `EMBODY_CLOUD_SQL_PROXY` operator prerequisite of the Cloud SQL live suites, and IAM permission names in the M05 negative probe. A Neon deployment uses none of them.

## Provider notes

**Cloud SQL (MD05).** One shared `db-f1-micro` PostgreSQL 16 instance in `us-central1`; ≈ 20 usable connections, so only the gateway plus 3 apps have full pools (MD06 worksheet). The instance is always on: no cold start of the database itself. Runtimes reach it through the connector socket; the controller's project-IAM grant is conditioned to modify the client role only.

**Neon.** One project per environment, in AWS `us-east-2` (Ohio; nearest Neon region to `us-central1`, a cross-cloud hop). One Neon database and least-privilege roles per app, created by the same provisioner SQL as on Cloud SQL. Points to know:

- *Pooled vs direct.* App runtimes and the gateway use the pooled endpoint (PgBouncer, transaction mode). The runtime SQL is transaction-scoped (`SET LOCAL`, transaction advisory locks), and per-role settings (`statement_timeout`, `idle_in_transaction_session_timeout`) still apply. Provisioning, migrations and the credential lock (a session advisory lock) use the direct endpoint, which the adapter enforces for `migration` use.
- *Separate migration credentials.* As on Cloud SQL: app owner roles are `NOLOGIN` and migrations run as the provisioner under `SET ROLE <owner>`; the platform has its own migrator role. The Neon project owner (`neondb_owner`, a `neon_superuser` member with `BYPASSRLS`) is used only once, to create the provisioner and platform roles, and is not stored by the platform.
- *Session settings must be role-level (live finding, 2026-11-30).* Neon's proxy **silently drops** session settings sent as startup parameters (how `pg` sends a pool's `statement_timeout` / `idle_in_transaction_session_timeout`) on both endpoints, and the pooled endpoint **rejects** `options=-c …` (`08P01 unsupported startup parameter`). Role-level settings (`ALTER ROLE … SET`) do apply on both endpoints. App runtimes are already covered: `PostgresAppDatabase.ensure` sets 30 s statement and idle-in-transaction timeouts on every runtime role, the same values the hosted runtime's pool asks for. The **platform runtime role** must get `ALTER ROLE <platform runtime> SET statement_timeout = 5000` at provisioning (runbook step 2) to match the gateway store's pool; its client-side `query_timeout` (5 s) bounds the caller either way. A pool-level override below the role's value (one storage test sets 300 ms idle-in-transaction on its own pool) has no effect on Neon.
- *Pooler sessions block drops (live finding).* PgBouncer keeps idle server sessions open as the runtime role, so a non-superuser's `DROP DATABASE … WITH (FORCE)` fails (`permission denied to terminate process`) until the dropping role joins the runtime role (`GRANT … WITH INHERIT TRUE`; the provisioner created it, so it may) and ends those sessions (`pg_terminate_backend`). App deletion (M15) and any rollback that drops databases on Neon must do this; both qualification harnesses do.
- *Version.* New Neon projects default to PostgreSQL 18. The qualification ran on 18 and passed with no SQL change; pin 16 when creating the production project to match MD05, or record the upgrade. Use `pg_dump`/`pg_restore` of at least the source server's major version, and give libpq a CA bundle for `verify-full` (`sslrootcert`; the `postgres` image has none).
- *Error relay.* The proxy relays a startup `CONNECT` denial as `42501` with severity `ERROR` (PostgreSQL itself sends `FATAL`). The runtime-isolation probe accepts both, and only when raised during connect.
- *Scale to zero.* The compute suspends after 5 idle minutes (free tier; configurable on paid plans), so a cold action may pay a compute start: this is MD06's "database idle/suspended ≤ 10 s" case. Measured values are in the [qualification](#neon-qualification).
- *Network.* Cloud Run reaches Neon over the public internet with TLS. A service whose egress is routed through a VPC (`vpcAccess.egress=ALL_TRAFFIC`, as the M05 fixture does for Cloud SQL private IP) needs Cloud NAT, or `PRIVATE_RANGES_ONLY` egress, to reach Neon.
- *Limits.* Free tier: 0.5 GiB storage per project, 191.9 compute hours per month, 10 branches. Production use needs a paid plan; Neon must then fit the MD06 $50/month ceiling (re-run the worksheet before switching).

## Switch runbook

Per environment, in a maintenance window. `$OLD`/`$NEW` are provisioner URLs on the direct (non-pooled) endpoints; never paste them into tickets or logs. Tools: `pg_dump`/`pg_restore` 16 (the drill uses the `postgres:16` image). The app-database steps are automated and verified by [`infra/mvp/database/switch-drill.mjs`](../../infra/mvp/database/switch-drill.mjs) (see [evidence](./evidence/PD2-neon-qualification.md)).

1. **Configure.** Prepare the new environment for the gateway and deployment worker: `EMBODY_DATABASE_PROVIDER` plus `EMBODY_NEON_HOST` or `EMBODY_SQL_CONNECTION` (and `EMBODY_GCP_PROJECT` when leaving Cloud SQL). Do not deploy it yet. When moving **to** Cloud SQL, the runtimes' services also need the connector volume, which only a new revision carries (step 7). When moving **to** Neon, check that the services' egress reaches the internet (no `ALL_TRAFFIC` VPC egress without Cloud NAT).
2. **Provision.** On the new provider, as its admin, once: the platform database with its migrator and runtime roles (`ALTER ROLE … SET statement_timeout / idle_in_transaction_session_timeout` as on the old one; on Neon the platform runtime role needs `statement_timeout = 5000`, see Provider notes), and the provisioner role (`LOGIN NOSUPERUSER CREATEDB CREATEROLE NOINHERIT NOBYPASSRLS`) with `GRANT <platform migrator> TO <provisioner> WITH INHERIT FALSE, SET TRUE` (so it can restore the platform database as the migrator). Fresh passwords. Store the platform runtime/migration URLs and the provisioner URL as **new versions** of their Secret Manager secrets (`connectionUrl(url, "runtime")` for the gateway store, `"migration"` for migrators and the provisioner). Note the old versions' names (rollback).
3. **Freeze.** Pause the controller queue (Cloud Tasks `pause`), stop new deployments, and block ingress to the gateway and apps (writes after the dump would be lost).
4. **Dump and restore each database.** For the platform database and every app database (`SELECT datname FROM pg_database WHERE datname LIKE 'embody_%'`):
   - Dump as the provisioner under the owner role (the provisioner holds the owner with `INHERIT FALSE`, so it reads nothing without `--role`): `pg_dump --format=custom --no-owner --role=<owner role> --dbname="$OLD/<db>" --file=<db>.dump`.
   - Create the database and its roles on the new provider with the platform's own provisioning first (`PostgresAppDatabase.ensure`; for the platform database, step 2). Role names are deterministic (`appResourceNames`), so the dump's grants name roles that exist.
   - Review the archive: `pg_restore --list <db>.dump | grep -E 'ACL|EXTENSION|COMMENT'`. Grants must name only `embody_*` roles or `PUBLIC`; an `ACL` entry naming a provider role (`cloudsqlsuperuser`, `neon_superuser`, …) must be removed from the list (`pg_restore --use-list`) or the restore aborts. The guard keeps such grants out of the product, so a hit means a manual change on the old provider.
   - Restore as the provisioner under the owner role: `pg_restore --no-owner --role=<owner role> --single-transaction --exit-on-error --dbname="$NEW/<db>" <db>.dump`. Objects are owned by the owner; the runtime DML, runtime-function and ledger grants are restored onto the same-named roles. Platform database: the same with the platform migrator as `--role`.
   - Role settings and role comments are not in a database dump: `ensure` (and step 2) recreate the settings, and step 5 recreates the credential marker.
5. **Rotate app credentials.** For each app, set a new runtime password on the new provider and add a secret version holding the new provider's `runtimeUrl` (`setCredential` with the new version as marker: exactly what the controller's credential convergence does when the role's marker differs from the newest version, so a deploy of each app also does it).
6. **Verify.** Per app: `embody_schema_migrations` versions and the evidence checksum (`PostgresAppDatabase.checksum`) match the old provider; the runtime sees its tenant's rows and none without tenant context (RLS); the runtime cannot run DDL (`42501`) or connect to another app's database (`42501`); the old password is rejected; `applyNextMigration` reports `current`. Platform: row counts per `embody_platform_*` table match.
7. **Cut over.** Deploy the gateway and deployment worker with the new configuration. **Authorize and redeploy every app:** run `ensureDatabaseClient` for every app's runtime identity (the connector IAM is set only at reservation, so apps reserved while on another provider lack it), then redeploy each app's active release so its revision carries the new provider's attachment and reads the new `latest` secret. Un-pause the queue and run a CLI discovery and one authorized action per app. Keep the old provider read-only until the new one has a successful backup.

**Rollback** is the same steps in reverse: freeze, dump each database from the new provider and restore it to the old one (or, if nothing was written since the cut-over, skip the copy), switch the configuration back, then **add new secret versions** that copy the old providers' URLs and set matching credentials (Cloud Run and credential convergence both follow the *newest* version: re-enabling an old version is not enough unless the newer ones are disabled), authorize and redeploy every app (step 7), verify and un-pause. Do not delete the old provider's instance or project until the POC's rollback window has passed.

## Neon qualification

Harness: [`infra/mvp/database/neon-qualify.mjs`](../../infra/mvp/database/neon-qualify.mjs). Against a dedicated Neon project it creates the M03 fixture layout plus the provisioner, runs the storage/RLS/role suite (`test:postgres`), the gateway-store suite and the M13 per-app database/role/migration suite (`release.postgres`) on the direct endpoint, then the storage and gateway-store suites again with runtimes on the pooled endpoint, samples warm and cold connection latency, and drops everything it created, verifying an empty inventory. Zero skips are required.

It runs in-region as a Cloud Run job ([`neon-job.mjs`](../../infra/mvp/database/neon-job.mjs)): from an operator machine abroad, round trips make the suites time out, as M09 found for Cloud SQL.

**Result (2026-12-03, from `us-central1`):** Neon passes the per-app database/role/migration suite (14/14) and the hosted-runtime boot test on both endpoints. Storage passes 15/16 and the gateway store 67/68 (direct) and 66/68 (pooled). The failures are a Neon limitation already handled in production by role settings (a pool-level timeout override), a fault-injection test that cannot run over TLS, and one pooled-only fixed-20-s timeout still to be isolated. Cold compute start is 0.9–2.1 s. The switch drill from PostgreSQL 16 to Neon passes. Details and spend: [evidence](./evidence/PD2-neon-qualification.md).
