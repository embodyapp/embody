# @embody/gateway

Registry, authentication, authorization, dispatch, health, audit, limits, MCP endpoints, and optional durable relay for the Embody control plane.

```sh
npm install @embody/gateway
```

Requires Node.js 22 or 24 and uses ESM.

`createGateway(options)` creates a Fastify application. Its required collaborators are explicit: registry, authentication providers, signing credentials, audit sink, and network policy. Registered application hosts then become available through:

- `/api/catalog` for CLI discovery.
- `/api/execute` and `/api/execute/stream` for dispatch.
- `/mcp` and `/mcp/:appId` for Model Context Protocol clients.
- Registration and heartbeat routes for application hosts.

`createWorkspaceGateway({ store, token, sources: { objects } })` additionally serves authenticated source admission (`/v1/workspaces/:workspace/apps/:app/sources`) backed by a `SourceObjectStore` (`MemorySourceObjectStore` for tests, `GcsSourceObjectStore` for a private Cloud Storage bucket). It stores and verifies source archives as data and never builds or evaluates them; see [hosted source admission](https://github.com/embodyapp/embody/blob/main/docs/mvp/SOURCES.md).

`createWorkspaceGateway({ ..., oauth: { publicUrl, issuer } })` adds OAuth sign-in for chat clients on `/w/:workspace/*`: RFC 9728 metadata at `/.well-known/oauth-protected-resource/w/:workspace`, a `WWW-Authenticate` challenge on `401`, verification of issuer, signature, expiry and the workspace audience `<publicUrl>/w/<workspace>`, and access only for workspace members held in a `WorkspaceMemberStore` (`members`, or a store that implements it, such as `PostgresGatewayStore`). Workspace keys keep working; without `oauth` nothing changes.

`PostgresGatewayStore` takes a connection URL or a `pg` `PoolConfig`. Its tables live in the role's current schema (the first existing schema on its `search_path`, `public` by default); to use a dedicated schema, set it for both the migration and runtime roles, for example `{ connectionString, options: "-c search_path=embody_platform" }`. `migrate()` needs `CREATE` on that schema and refuses to run if platform tables already exist in another schema on the `search_path`. Requests made with a workspace key reach apps with the verified credential id in `principal.metadata.credentialId`.

`BuildAdmission` turns a verified source into an admitted, digest-addressed image (M11): it plans a pinned Cloud Build recipe in which customer code runs only in a no-network, unprivileged sandbox, then admits the result only if the provider's record, the trusted step outputs, the pushed image digest and the manifest/SBOM digests all match the plan. `CloudBuildProvider` is the Cloud Build adapter and `MemoryBuildProvider` a test fake; see [isolated builds](https://github.com/embodyapp/embody/blob/main/docs/mvp/BUILDS.md).

### Hosted control plane

A hosted workspace gateway keeps its control-plane data in one platform schema (`PLATFORM_SCHEMA`, `embody_platform`) used by a restricted runtime role. `openPlatformStore(url, caFile?)` opens the `PostgresGatewayStore` there and fails closed unless the role is not a superuser, owns no platform tables and finds every table in `PLATFORM_TABLES` plus the release log. `openPlatformExtras` opens the release log and a probe pool on the same connection. Provisioning the schema and roles is an operator step.

- **Release log.** `ReleaseStore` (`MemoryReleaseStore`, optionally saved to a JSON file, and `PostgresReleaseStore` on the `embody_release_log` table, created by `RELEASES_MIGRATION`) holds one row per version of every app, whatever deployed it. `appendRelease`, `updateRelease`, `addRevision`, `markLive`, `retireAll` and `mirrorReleases` (a publisher keeping the log in step with its own records) write it. `activateRelease` switches the catalog entry and the live marker together. `rollbackBlocked` says why a version can't be gone back to. The M12/M13 deployment pipeline keeps its own promotion records. `pipelineReleaseLog(store)` reads them through the same `ReleaseLogReader` interface, so catalog pages and Versions lists show pipeline-deployed apps too.
- **Catalog API.** `registerCatalogRoutes(gateway, { store, releases })` serves paginated, credential-checked `GET /w/:workspace/api/apps` and `GET /w/:workspace/api/apps/:app/releases` (`catalogPage`, `releasePage`, `pageOf`).
- **Scale.** `CachedGatewayStore` with `postgresCatalogSource(pool)` probes the workspace revision and re-reads only changed apps, so revocations and disables are seen by the next request. `McpDirectoryStore` lists only directory and pinned apps on `/w/:ws/mcp` for credentials that can call many apps (run each request in `requestScope`). `Breakers` are per-app circuit breakers.
- **Per-app keys.** `appKey(gatewayKey, app)` derives each app's own HS256 key. `resignHeaders`/`resignToken` turn a gateway ES256 call token into one only that app accepts. `gatewayTokenOrg` reads the workspace of a verified call token. `signAppToken` signs a short-lived token for one of an app's own routes, such as its records endpoint.
- **Bundled apps.** `syncCatalog(stores, workspace, apps, catalogIds)` registers apps shipped in the gateway image on boot and records a release per build digest.
- **Control-plane apps.** `ControlPlane`, `callerCredential`, `visibleCatalogApps`, `findCatalogApp` and `requireHuman` authorize an admin app's actions from the credential the gateway forwarded. `fileContentStore` keeps published artifacts by digest.

The gateway is available in two operating models: the paid managed Embody Gateway, or an operator-owned deployment built with this package. Applications use the same registration and execution contracts with either model.

The environment-driven process in [`apps/gateway`](https://github.com/embodyapp/embody/tree/main/apps/gateway) is a distributed-test reference with example-specific identities and credentials, not a generic production binary. Production operators must provide TLS, rotated secrets, explicit endpoint allowlists, durable audit export, appropriate rate limits, and registration recovery.

See the [gateway guide](https://github.com/embodyapp/embody/blob/main/docs/guides/07-gateway-and-control-plane.md) and [self-hosting guide](https://github.com/embodyapp/embody/blob/main/docs/production/07-self-hosting-the-gateway.md).

## Experimental GenUI resource broker

The broker requires `mcp: { sessionMode: "stateful" }`. The default `stateless` mode, which the hosted profile uses, serves each MCP request on a fresh server, so a client's MCP Apps capability from `initialize` is not available to later calls; it advertises tools only, and object results carry `structuredContent`. Stateful mode keeps SDK sessions (use session affinity behind several replicas) and force-closes their streams on shutdown.

Negotiated MCP Apps clients can discover and read static `ui://` resources for currently authorized presented actions through `/mcp` or `/mcp/:appId`. Resource reads use the registered application's exact manifest generation and integrity. The broker preserves the initiating organization, actor ID and actor type, but issues a separate ≤60-second application-audience credential containing only the reserved resource scope, no roles, and the exact signed URI/generation purpose. Client credentials and unrelated principal metadata are not forwarded as resource grants. Resource credentials cannot execute domain actions.

The broker forbids redirects, limits response bodies to 8 MiB, validates the transport URI/MIME and static resource JSON/integrity, and rechecks registration health/generation/authorization before delivery. `resourceTimeoutMs` defaults to 10,000 and accepts integers from 1 to 30,000. Provider failures return value-free MCP errors and do not alter ordinary action output. General gateway token options also accept `ttlSeconds` from 1 to 300; ordinary tokens retain the 300-second default.

MCP session identity is an unambiguous organization/actor-ID/actor-type tuple. Switching an agent session to a human credential—even for the same actor ID—requires a new session.

This is authenticated resource/direct-props infrastructure, not a completed interactive MCP Apps host. App/AppBridge per-view call authorization, refresh/outcome visibility, browser/native rendering and vendor evidence remain pending.

Licensed under the [Elastic License 2.0](./LICENSE).
