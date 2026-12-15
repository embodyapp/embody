# Deploying the hosted gateway

This is the deploy profile of the hosted workspace gateway (`GATEWAY_PROFILE=hosted`, see [../README.md](../README.md)) on Google Cloud Run. It is generic: the operator's project, region, services, identities, registry, workspace and issuer are never in this repository. Every script reads them from the environment or from the operator's deploy env file, and stops when one is missing.

Names in angle brackets (`<project>`, `<region>`, `<gateway-service>`, `<service-account>`, `<registry>`, `<gateway-host>`, `<workspace-id>`) stand for the operator's deployment.

## Layout

| Piece | Where it runs | Holds |
| --- | --- | --- |
| Gateway (`<gateway-service>`; 1 vCPU, 512 MiB, concurrency 20, max 1, min 0) | Cloud Run, as `<service-account>`; public (it authenticates every request) | the gateway key, the platform runtime URL (secret `<gateway-service>-runtime`), the database CA (secret `DATABASE_CA_SECRET`) |
| Apps (one service per app and release) | Cloud Run, invocable only by `<service-account>` (and their deployer) | their own derived key and database URL |
| Platform store (`embody_platform` schema) | PostgreSQL | workspaces, catalog, credentials, members, releases |

- The gateway runs no app. It reaches an app only when the app's **HTTPS** endpoint is in the calling workspace's catalog, with its Google ID token (Cloud Run IAM) and a 60-second token signed with that app's own key. Its catalog store refuses private (loopback) endpoints.
- MCP sessions live in the instance's memory: one instance with concurrency 20 and session affinity keeps them. Below 1 vCPU Cloud Run allows one request per instance, so parallel requests would start a second instance that doesn't know the session.
- App images, app deploys (stage/activate) and the control-plane app are not part of this profile; the apps repository deploys them.

## Setup

Node 24, from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter "@embody/app-gateway..." build
cp apps/gateway/deploy/.env.example apps/gateway/deploy/.env.deploy   # then fill it in; never commit it
chmod 600 apps/gateway/deploy/.env.deploy
```

`GATEWAY_ENV_FILE` points the scripts at another file. The `.env.*` pattern is ignored by git.

### Environment

| Variable | Used by | Meaning |
| --- | --- | --- |
| `GCP_PROJECT`, `GCP_REGION` | deploy | The Cloud Run target. |
| `GATEWAY_SERVICE`, `GATEWAY_SERVICE_ACCOUNT` | deploy, smoke-workspace | The gateway's service and its runtime identity (an account in `GCP_PROJECT`). |
| `ARTIFACT_REGISTRY`, `GATEWAY_IMAGE_NAME` | build-image | `<region>-docker.pkg.dev/<project>/<repository>`; the image name (default `embody-gateway`). |
| `DATABASE_CA_SECRET` | deploy | Secret Manager secret holding the database CA (PEM), mounted at `/var/run/secrets/database-ca/ca.crt`. |
| `DATABASE_CA_FILE` | runtime, configure-hosted, members | A PEM path, or `system` for the system trust store. Required for any non-loopback database; there is no bundled certificate. |
| `DEMO_WORKSPACE_ID` | runtime | The hosted workspace, `ws_` and 8–64 lower-case letters or digits. |
| `PLATFORM_DATABASE_URL` | runtime | The `embody_platform_runtime` role (table DML only). Written by `configure-hosted.mjs platform`. |
| `GATEWAY_JWT_SECRET` | runtime | At least 32 bytes; every app's key is derived from it. |
| `GATEWAY_JWT_ISSUER` | runtime | The issuer of the gateway's tokens. Must stay equal to what the running apps were deployed with. A generic name, not a service name. |
| `GATEWAY_CALLS_PER_MINUTE` | runtime | Optional per-workspace call quota per minute; default 60. |
| `GATEWAY_PUBLIC_URL`, `GATEWAY_OAUTH_ISSUER`, `GATEWAY_OAUTH_JWKS_URL`, `GATEWAY_OAUTH_SCOPES` | runtime | OAuth sign-in for chat clients; off when the issuer is unset. |
| `PLATFORM_ADMIN_DATABASE_URL` or `ROOT_ENV_FILE` | configure-hosted | The database administrator connection. Never written to the deploy env file or uploaded. |
| `SMOKE_WORKSPACE_ID` | smoke-workspace | A separate workspace for smoking a no-traffic revision. |
| `MEMBER_DEFAULT_APPS` | members | Apps that `add` grants without `--app`. |

`deploy.mjs` uploads only the runtime rows (plus the CA file path) as the service's config secret (`DEMO_CONFIG_FILE`), validated with the gateway's own config reader first. Tokens, passwords and the admin connection stay local.

## Provision

Each step is separate, prints no secret and can be re-run (`configure-hosted.mjs` header has the details):

1. **Back up** the database (`pg_dump -Fc -n embody_platform …`).
2. **Platform schema:** `node apps/gateway/deploy/configure-hosted.mjs platform` creates `embody_platform`, a `NOLOGIN` owner and a runtime role with table DML only, and the platform tables; on an existing schema it adds what is missing. The same step runs inside the image as `node dist/src/migrate.js` (`PLATFORM_ADMIN_DATABASE_URL`, `PLATFORM_RUNTIME_PASSWORD`, `DATABASE_CA_FILE`), for example as a one-off job.
3. **Credentials:** `configure-hosted.mjs credentials` creates `<workspace-id>` and issues `DEMO_OWNER_TOKEN` (call + operate) and `DEMO_AGENT_TOKEN` (call, restricted scopes) for 30 days. The grants and scopes come from [demo-catalog.mjs](./demo-catalog.mjs).
4. **App schemas** (when apps keep their data in this database): `configure-hosted.mjs app-database <app>` makes `embody_<app>` with its own roles; `app-schemas <app> …` applies newer storage migrations.
5. **Members** (OAuth): `node apps/gateway/deploy/members.mjs add --workspace <workspace-id> --email <email> --app <app id>`; `list` and `revoke` as well.

## Release

1. **Image:** `node apps/gateway/deploy/build-image.mjs` builds `linux/amd64` from `git archive` of HEAD, pushes `<registry>/embody-gateway:<commit>` and saves `GATEWAY_IMAGE=<registry>/embody-gateway@sha256:…` in the env file. It refuses a dirty tree and a commit that is not on `origin/main` (`prepare-release.mjs`).
2. **No-traffic revision:** `node apps/gateway/deploy/deploy.mjs <image@sha256:…> --no-traffic --tag=<tag>`. It prints the serving revision (the rollback target) first.
3. **Smoke it:** `configure-hosted.mjs smoke-workspace kanban=<kanban URL> crm=<crm URL>` registers the staged app services in `SMOKE_WORKSPACE_ID` (it reads each service's manifest route with an ID token for `<service-account>`, so the operator needs token-creator on that account) and writes smoke tokens to `<env file>.smoke`. Then `GATEWAY_ENV_FILE=<env file>.smoke node apps/gateway/deploy/smoke.mjs https://<tag>---<gateway-host>/w/<smoke-workspace-id> [--won-deal]`.
4. **Switch:** `gcloud run services update-traffic <gateway-service> --region=<region> --to-revisions=<revision>=100 --project=<project>`, then `smoke.mjs https://<gateway-host>/w/<workspace-id>`.

`deploy.mjs` without `--no-traffic` deploys and serves at once, and saves `EMBODY_GATEWAY_URL` in the env file.

**IAM:** wait at least five minutes after granting the gateway's identity the invoker role on a new app service before routing traffic to it; until the grant propagates, the app answers the gateway with 403.

## Rollback

`gcloud run services update-traffic <gateway-service> --region=<region> --to-revisions=<previous>=100 --project=<project>` (`deploy.mjs` prints the exact command). The platform schema changes only additively, so the previous revision runs on it.

## Local checks

- `pnpm --filter @embody/app-gateway test` (unit), `pnpm test:gateway-service` (PostgreSQL; `EMBODY_GATEWAY_TEST_DATABASE_URL` = a disposable loopback server's admin URL) and `pnpm test:gateway-image` (builds the image and smokes it against a throwaway PostgreSQL container).
- A split stack: run the image with `EMBODY_LOCAL_APPS=1` next to app servers on loopback, register them with `configure-hosted.mjs smoke-workspace <app>=http://127.0.0.1:<port> … --local`, and run `smoke.mjs` against `http://127.0.0.1:<port>/w/<smoke-workspace-id>`.
