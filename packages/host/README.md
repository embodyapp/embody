# @embody/host

HTTP host runtime, application assembly, SSE execution, registration, and durable event/workflow workers for Embody applications.

```sh
npm install @embody/core @embody/host
```

Requires Node.js 22 or 24 and uses ESM.

## Define and run an application

```ts
import { definePlugin, z } from "@embody/core";
import { createAppHost, defineApp } from "@embody/host";

const config = defineApp({
  appId: "operations",
  version: "1.0.0",
  plugins: [
    definePlugin({
      id: "system",
      version: "1.0.0",
      actions: {
        ping: { input: z.object({}), handler: () => ({ ok: true }) },
      },
    }),
  ],
});

const runtime = await createAppHost(config);
await runtime.start();
console.log(runtime.url);
```

Development defaults to loopback SQLite. Reference production requires PostgreSQL, gateway JWT verification, explicit public/gateway URLs, registration credentials, TLS, and graceful shutdown with `await runtime.stop()`. Hosted apps explicitly set `EMBODY_HOST_PROFILE=hosted`, `EMBODY_WORKSPACE_ID`, `GATEWAY_JWT_ISSUER` and HTTPS `GATEWAY_JWKS_URL`; they verify ES256 app/workspace-bound tokens using public keys only and do not require reference registration credentials. Shared/private signing secrets, platform database URLs and verifier overrides are rejected. See the [hosted identity contract](https://github.com/embodyapp/embody/blob/main/docs/mvp/IDENTITY.md); the [request-only runtime contract](https://github.com/embodyapp/embody/blob/main/docs/mvp/RUNTIME.md) documents sleep-safe startup, separate migrations, cooperative cancellation and zero-retention generated CRUD notifications. Hosted mode rejects registration/background workloads, startup callbacks, local persistence, custom event publishing and adapter overrides; reference mode is unchanged. Live provider/private-ingress qualification remains a separate gate.

The application host exposes health and execution endpoints. Organization-wide CLI and MCP discovery are exposed by a registered `@embody/gateway` deployment.

See the [deployment guide](https://github.com/embodyapp/embody/blob/main/docs/production/01-deployment.md).

## One app per process behind a hosted gateway

`@embody/host/app-server` runs one code app as its own service (for example one Cloud Run service per app) behind a workspace gateway that does not share its process:

```ts
import { loadAppServerEnv, readAppServerConfig, serveApp } from "@embody/host/app-server";
import app from "./embody.config.js";

const config = readAppServerConfig(loadAppServerEnv(), { schema: `embody_${app.appId}` });
await serveApp(app, config); // stops on SIGTERM/SIGINT
```

- Calls are accepted only with a gateway HS256 token in `x-gateway-auth` (audience = app ID, at most 60 seconds old), signed with the app's own key. The gateway derives that key; the app receives only the result in `GATEWAY_JWT_SECRET`, never the gateway's key. `authorization` is left to the platform (for example Cloud Run IAM).
- `GET /embody/manifest` returns the app's manifest and `sha256:` hash to a token with audience `<app>#manifest`, so a deployer registers exactly what runs.
- The outbox runs during requests, not on a timer: before each action and again before its response ends, for the calling workspace. Apps with workflows are refused.
- `openRuntimeStorage` connects as the app's runtime role with the schema pinned on the search path and serializable isolation, verifies TLS for non-loopback hosts (`DATABASE_CA` PEM, or the `caFile` option), refuses superuser, `BYPASSRLS`, table-owning roles and missing migrations, and retries serialization failures.

Environment: `GATEWAY_JWT_ISSUER` (default `embody-gateway`), `GATEWAY_JWT_SECRET` (at least 32 bytes), `DATABASE_URL`, `DATABASE_SCHEMA`, `DATABASE_CA`, `PORT` (default 8080). `EMBODY_CONFIG_FILE` names an optional JSON file (for example a mounted secret) whose values override the environment. Lower-level pieces (`startAppServer`, `openRuntimeStorage`, `runtimeDatabaseConfig`, `queueTransactions`, `MANIFEST_PATH`, `manifestAudience`) are exported for custom entries.

## Experimental GenUI resources

`AppDefinition.genui` compiles trusted application-authored views at boot. The runtime exposes the enriched `manifest` and its SHA-256 `generation`; registration publishes that same manifest. Ordinary action outputs are unchanged: view props use the validated domain output, without a projector or presentation envelope.

Presented applications expose `POST /genui/resources/read` with the strict body:

```json
{ "protocolVersion": 1, "uri": "ui://kanban/board@1.0.0", "generation": "<manifest SHA-256>" }
```

The endpoint requires a verified credential for the exact application audience, the reserved `@embody/genui:resource:read` scope, and signed principal metadata `genuiResource: { uri, generation }` matching the request. This scope grants no domain-action authority. Default production verification limits credential age to 60 seconds; custom verifiers must enforce equivalent freshness. The gateway's negotiated MCP resource broker issues these narrowed grants; ordinary gateway action credentials cannot be used as resource grants. The application receives them in `X-Gateway-Auth`, not as client-facing bearer credentials.

Static HTML and strict CSP/permission metadata are detached at boot, not loaded from request paths or model input. Reads revalidate captured integrity and generation, reject unknown resources, and support authenticated `If-None-Match` responses with private immutable caching. Resource failures do not change committed actions or ordinary execution availability. Aggregate boot resources are limited to 16 MiB.

This is resource-serving infrastructure, not a browser renderer, native Pi adapter, or completed MCP Apps host. Minimal preview/diagnostics remain pending.

Licensed under the [Elastic License 2.0](./LICENSE).
