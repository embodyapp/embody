---
"@embody/gateway": minor
---

Add the hosted gateway's control plane to the library: the workspace release log (`ReleaseStore` with memory and PostgreSQL implementations, `appendRelease`, `activateRelease`, `markLive`, `mirrorReleases`, `rollbackBlocked`) and `pipelineReleaseLog`, which reads the deployment pipeline's promoted releases through the same reader interface; the paginated catalog API (`registerCatalogRoutes`, `catalogPage`, `releasePage`); the catalog cache, MCP directory mode and circuit breakers (`CachedGatewayStore`, `McpDirectoryStore`, `Breakers`); per-app token keys and token re-signing (`appKey`, `resignHeaders`, `gatewayTokenOrg`, `signAppToken`); platform-schema wiring (`openPlatformStore`, `openPlatformExtras`, `platformConfig`, `syncCatalog`); control-plane authorization helpers; and a content-addressed `fileContentStore`. The release log uses the existing `embody_release_log` table unchanged.
