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

What is **not** in the seam, because it is plain PostgreSQL 16 and identical on every provider: database and role provisioning (`CREATE ROLE … NOSUPERUSER NOBYPASSRLS CONNECTION LIMIT`, `CREATE DATABASE … OWNER`, `REVOKE … FROM PUBLIC`, schema grants), credential rotation markers (role comments), advisory locks, framework migrations under `SET ROLE <owner>`, runtime DML grants, and all storage/RLS SQL. That code (`PostgresAppDatabase`, `@embody/storage`, the gateway store) connects as a dedicated **provisioner** role (`CREATEDB CREATEROLE`, no superuser, no `BYPASSRLS`) and never as the provider's admin.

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

Credentials never live in this configuration: the platform runtime URL, the platform migration URL and the provisioner URL stay in Secret Manager (as since M12/M13), and each app's runtime URL is written by the controller into the app's own secret.

### Guard

[`test/verification/database-seam.test.mjs`](../../test/verification/database-seam.test.mjs) (part of `pnpm test:verification`, so of `test:mvp` and CI) fails when:

1. Cloud SQL coupling (`/cloudsql`, `cloudSqlInstance:`, `roles/cloudsql.client`, `cloud-sql-proxy`) or Neon coupling (`.neon.tech`, `-pooler`, Neon admin roles) appears in `packages/*/src`, `infra/mvp` or `scripts` outside the adapter files;
2. any SQL string in product sources, or any storage migration, uses provider-specific SQL: `CREATE EXTENSION`, provider admin roles (`cloudsqlsuperuser`, `neon_superuser`, `rds_superuser`, …), provider settings (`cloudsql.*`, `neon.*`, `rds.*`), or non-core extensions (`pg_cron`, `pg_stat_statements`, `pgaudit`, …);
3. the harness twin and the product Cloud SQL adapter disagree.

Known Cloud SQL-only material that stays outside the seam on purpose: the M05/M09 Terraform (it *creates* the Cloud SQL instance: provisioning a provider is per provider by definition), `Dockerfile.m05` (packages the Auth Proxy for the Cloud SQL harness image), the M09 backup/restore drill (Cloud SQL Admin API), and permission names in the M05 negative probe. A Neon deployment does not use any of them.

## Provider notes

**Cloud SQL (MD05).** One shared `db-f1-micro` PostgreSQL 16 instance in `us-central1`; ≈ 20 usable connections, so only the gateway plus 3 apps have full pools (MD06 worksheet). The instance is always on: no cold start of the database itself. Runtimes reach it through the connector socket; the controller's project-IAM grant is conditioned to modify the client role only.

**Neon.** One project per environment, in AWS `us-east-2` (Ohio; nearest Neon region to `us-central1`, a cross-cloud hop). One Neon database and least-privilege roles per app, created by the same provisioner SQL as on Cloud SQL. Points to know:

- *Pooled vs direct.* App runtimes and the gateway use the pooled endpoint (PgBouncer, transaction mode). The runtime SQL is transaction-scoped (`SET LOCAL`, transaction advisory locks), and per-role settings (`statement_timeout`, `idle_in_transaction_session_timeout`) still apply. Provisioning, migrations and the credential lock (a session advisory lock) use the direct endpoint, which the adapter enforces for `migration` use.
- *Separate migration credentials.* As on Cloud SQL: app owner roles are `NOLOGIN` and migrations run as the provisioner under `SET ROLE <owner>`; the platform has its own migrator role. The Neon project owner (`neondb_owner`, a `neon_superuser` member with `BYPASSRLS`) is used only once, to create the provisioner and platform roles, and is not stored by the platform.
- *Scale to zero.* The compute suspends after 5 idle minutes (free tier; configurable on paid plans), so a cold action may pay a compute start: this is MD06's "database idle/suspended ≤ 10 s" case. Measured values are in the [qualification](#neon-qualification).
- *Network.* Cloud Run reaches Neon over the public internet with TLS. A service whose egress is routed through a VPC (`vpcAccess.egress=ALL_TRAFFIC`, as the M05 fixture does for Cloud SQL private IP) needs Cloud NAT, or `PRIVATE_RANGES_ONLY` egress, to reach Neon.
- *Limits.* Free tier: 0.5 GiB storage per project, 191.9 compute hours per month, 10 branches. Production use needs a paid plan; Neon must then fit the MD06 $50/month ceiling (re-run the worksheet before switching).

## Switch runbook

Per environment, in a maintenance window. `$OLD`/`$NEW` are provider-admin (direct, non-pooled) URLs; never paste them into tickets or logs. Commands use `pg_dump`/`pg_restore` 16.

1. **Configure.** Prepare the new environment variables (`EMBODY_DATABASE_PROVIDER`, `EMBODY_NEON_HOST` or `EMBODY_SQL_CONNECTION`) for the gateway and deployment worker. Do not deploy them yet.
2. **Provision.** On the new provider create, as its admin: the platform database with its migrator and runtime roles, and the provisioner role (`LOGIN NOSUPERUSER CREATEDB CREATEROLE NOINHERIT NOBYPASSRLS`), with fresh passwords; store the platform runtime/migration URLs and the provisioner URL as **new versions** of their Secret Manager secrets, adapted to the new provider (`connectionUrl(url, "runtime")` for the gateway store, `"migration"` for migrators and the provisioner). Keep the old versions (rollback).
3. **Freeze.** Pause the controller queue (Cloud Tasks `pause`), stop new deployments, and scale the gateway and apps to zero with ingress blocked (or accept writes being lost after the dump point).
4. **Dump and restore each database.** For the platform database and every app database (`SELECT datname FROM pg_database WHERE datname LIKE 'embody_%'`):
   - `pg_dump --format=custom --no-owner --dbname="$OLD/<db>" --file=<db>.dump` (as the old provider's admin or the provisioner with owner membership).
   - On the new provider, create the database and its roles first with the platform's own provisioning (`PostgresAppDatabase.ensure`; for the platform database, step 2). Role names are deterministic (`appResourceNames`), so they match the old provider's.
   - `pg_restore --no-owner --role=<owner role> --single-transaction --dbname="$NEW/<db>" <db>.dump`, connected as the provisioner: objects are created under `SET ROLE <owner>`, so the owner owns them, and the dump's grants (runtime DML, runtime functions, ledger `SELECT`) are restored onto the same-named roles.
   - Platform database: the same, with the platform migrator as `--role`.
5. **Rotate app credentials.** For each app, write a new runtime password on the new provider and a new secret version holding the new provider's `runtimeUrl` (the controller's credential convergence does exactly this when the role's marker does not match the newest secret version: deploy each app once, or add a version and let the next deploy converge).
6. **Verify.** Before cutting over: row counts and the evidence checksum per app (`PostgresAppDatabase.checksum`) match the old provider; `embody_schema_migrations` versions match; runtime roles cannot connect to another app's database (expect `42501`); the platform runtime role has DML only. Run `pnpm test:postgres` and `pnpm test:gateway-store` against a scratch copy on the new provider if anything changed.
7. **Cut over.** Deploy the gateway and deployment worker with the new configuration (secrets already point at the new provider), un-pause the queue, and run a CLI discovery and one authorized action per app. Keep the old provider read-only until the next successful backup on the new one.

**Rollback** is the same steps in reverse: freeze, dump each database from the new provider and restore to the old one (or, if no writes happened since the cut-over, simply re-enable the old secret versions), switch the configuration back, rotate credentials, verify, un-pause. Do not delete the old provider's instance or project until the POC's rollback window has passed.

## Neon qualification

Harness: [`infra/mvp/database/neon-qualify.mjs`](../../infra/mvp/database/neon-qualify.mjs). Against a dedicated Neon project it creates the M03 fixture layout plus the provisioner, runs the storage/RLS/role suite (`test:postgres`), the gateway-store suite and the M13 per-app database/role/migration suite (`release.postgres`) on the direct endpoint, then the storage and gateway-store suites again with runtimes on the pooled endpoint, samples warm and cold connection latency, and drops everything it created, verifying an empty inventory. Zero skips are required.

Results: see the P2 row of the [POC](./POC.md#missions) and the [evidence](./evidence/PD2-neon-qualification.md).
