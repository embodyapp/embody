---
"@embody/gateway": minor
"@embody/genui": minor
---

Gateway: `GatewayStore.listCredentials(workspaceId)` returns every credential record of a workspace, revoked included, ordered by id (memory and PostgreSQL); custom `GatewayStore` implementations and wrappers must add it. `PostgresGatewayStore` accepts a `pg` `PoolConfig` as well as a URL, so TLS/CA and startup options such as `options: "-c search_path=<schema>"` can be passed. `migrate()` now creates the platform tables in the role's current schema (the first existing schema on its `search_path`, `public` by default) and checks `CREATE` authority there instead of always on `public`; it refuses `pg_*`/`information_schema` and refuses to migrate when platform tables already exist in another schema on the `search_path`, so a new schema can never silently shadow (or be shadowed by) existing tables. Requests made with a workspace key forward the verified credential id to apps as `principal.metadata.credentialId`; OAuth principals carry none, and a stored value of the same name is overridden.

GenUI: new `item` node (title, optional subtitle and status badge, then children). Badges take an optional `tone` (`neutral`, `info`, `success`, `warning`, `danger`) and actions an optional `variant` (`primary`, `secondary`, `destructive`); both only change web appearance and are ignored by the text fallback. Exports the `GenUiTone` type.
