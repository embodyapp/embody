/**
 * Catalog identities for apps a gateway process hosts itself (bundled apps, `syncCatalog`'s
 * `catalogIds`): app name → catalog app id. These are the ids the first hosted workspace gave its
 * Kanban, CRM and Admin apps; image releases of those apps keep them, so credentials and member
 * grants stay valid. Pass `catalogIds` to `startWorkspaceGateway` to use others.
 */
export const DEFAULT_CATALOG_IDS: Readonly<Record<string, string>> = Object.freeze({
  kanban: "app_kanban0001",
  crm: "app_crm00001",
  admin: "app_admin0001",
});

/**
 * Fixed loopback ports for bundled apps in local stacks, so every instance (including an old
 * revision that is still draining) registers identical endpoints.
 */
export const BUNDLED_APP_PORTS: Readonly<Record<string, number>> = Object.freeze({
  kanban: 18081,
  crm: 18082,
  admin: 18083,
});
