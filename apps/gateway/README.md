# Gateway application

`@embody/app-gateway` is the deployable gateway service. One process, picked with `GATEWAY_PROFILE`:

| Profile | What it runs | Used by |
| --- | --- | --- |
| `hosted` | The workspace gateway service: credentials, the app catalog, releases and OAuth members in the PostgreSQL platform store; routes under `/w/<workspace>`; apps are separate services reached through the catalog. | The gateway image (`Dockerfile`) and its deploy profile ([deploy/](./deploy/README.md)) |
| `reference` (default) | The reference/e2e gateway: an in-memory registry with example identities and registration secrets. | `pnpm gateway:dev`, `docker-compose.e2e.yml`, `Dockerfile.e2e` |
| `mvp` | The MVP platform gateway (ES256 signing identity, Cloud Run invocation token). | The M05 qualification fixture (`infra/mvp/fixture`) |

The library pieces live in `@embody/gateway` (control plane) and `@embody/host` (the one-app-per-process app server). `@embody/app-gateway/service` exports the hosted runtime (`startWorkspaceGateway`), its config reader and the operator provisioning functions for local stacks and tests.

## Hosted profile

```sh
pnpm --filter "@embody/app-gateway..." build
GATEWAY_PROFILE=hosted DEMO_WORKSPACE_ID=ws_test0001 GATEWAY_JWT_SECRET=<32+ bytes> \
  PLATFORM_DATABASE_URL=postgresql://embody_platform_runtime:<password>@127.0.0.1:5432/postgres \
  pnpm --filter @embody/app-gateway start
```

Settings come from the environment, merged with a JSON file of the same names (`DEMO_CONFIG_FILE`, a mounted secret):

- `DEMO_WORKSPACE_ID` (required): the workspace this gateway serves first; calls in other catalogued workspaces work too.
- `PLATFORM_DATABASE_URL` (required): the platform runtime role. The gateway never migrates; provision the schema with `node dist/src/migrate.js` or [deploy/configure-hosted.mjs](./deploy/configure-hosted.mjs).
- `GATEWAY_JWT_SECRET` (required, at least 32 bytes): every app's key is derived from it (`appKey`).
- `GATEWAY_JWT_ISSUER`: the issuer apps verify; `embody-gateway` when unset (local runs only).
- `DATABASE_CA_FILE`: the database CA, a PEM path or `system`. Required for any non-loopback database; there is no bundled provider certificate.
- `PORT` (default 8080), `EMBODY_IMAGE_DIGEST` (recorded on releases), `EMBODY_LOCAL_APPS=1` (local tests only: reach catalogued `http://127.0.0.1` apps; refused on Cloud Run).
- Workspace call quota: `GATEWAY_CALLS_PER_MINUTE` (positive whole number; default 60 calls per workspace per minute, see [docs/mvp/WORKSPACES.md](../../docs/mvp/WORKSPACES.md)).
- OAuth sign-in for chat clients: `GATEWAY_OAUTH_ISSUER` with `GATEWAY_PUBLIC_URL` (the gateway's origin), optional `GATEWAY_OAUTH_JWKS_URL` and space-separated `GATEWAY_OAUTH_SCOPES`. Off when the issuer is unset. Members: [deploy/members.mjs](./deploy/members.mjs).

Every call to an app is re-signed with that app's own derived key, and remote apps get the gateway's Google ID token (Cloud Run IAM), a 60-second deadline, a circuit breaker and a per-app rate limit. Standalone MCP `GET` streams answer 405 so an idle client cannot pin an instance.

Tests: `pnpm --filter @embody/app-gateway test` (unit, in-repo fixture apps), `pnpm test:gateway-service` (PostgreSQL) and `pnpm test:gateway-image` (image + container smoke).

## Reference profile: local first run (repository checkout)

You need Node.js 22/24, pnpm (Corepack works), and Docker with Compose. Docker must be running; ports 4400, 8081, and 8082 must be free. No local PostgreSQL, prebuilt packages, or hand-written secrets are needed.

```sh
corepack enable
pnpm gateway:dev
```

The command creates a gitignored `.env.gateway.local` with random, test-only credentials (mode 0600), builds the images, starts the Gateway, Kanban, Email, and PostgreSQL, and waits for both apps to appear in the authorized catalog. It prints the Gateway URL and a working CLI command. Defaults:

- Gateway health: http://127.0.0.1:4400/health
- Authenticated catalog: http://127.0.0.1:4400/api/catalog
- MCP: http://127.0.0.1:4400/mcp (or `/mcp/kanban`)

To inspect from the repository root, run the command printed by `pnpm gateway:dev`, or:

```sh
EMBODY_GATEWAY_URL=http://127.0.0.1:4400 EMBODY_TOKEN="$(node scripts/gateway-dev.mjs token)" npx -y @embody/cli apps list
```

`pnpm gateway:dev` can be rerun without changing credentials. If ports are busy, edit `GATEWAY_PORT`, `KANBAN_PORT`, and `EMAIL_PORT` in `.env.gateway.local` before starting; the CLI URL printed on startup follows `GATEWAY_PORT`. To inspect failures, run `pnpm gateway:dev:logs`. To stop and **delete the disposable database and mail data**, run `pnpm gateway:dev:down`. To rotate local credentials, run down, delete `.env.gateway.local`, then run `pnpm gateway:dev` again. Never commit or reuse that file's credentials.

The Compose ports bind only to loopback. The stack uses intentional test-only settings, including HTTP inside the Docker network and reference identities/scopes. It is not suitable for exposure on an untrusted network or production use. For development of **just one app**, use that app's `pnpm dev` and loopback `/__inspector`; a Gateway is unnecessary.

The reference profile hardcodes Kanban and Email credentials and example principals. Its `E2E_SECOND_API_KEY` is only for tenant/scope isolation tests. Registration is at `/register` and `/api/registry/register` (with heartbeat routes); execution is under `/api/execute`, discovery under `/api/catalog`, and MCP under `/mcp`. For a production deployment use the hosted profile, or compose your own `@embody/gateway` service; see [self-hosting the Gateway](../../docs/production/07-self-hosting-the-gateway.md).
