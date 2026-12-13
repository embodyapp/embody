// The gateway service as a library (`@embody/app-gateway/service`): for local stacks and tests that
// run the workspace gateway in their own process, and for the operator scripts in ../deploy.
export {
  APP_CALL_TIMEOUT_MS,
  ephemeralGatewayIdentity,
  startWorkspaceGateway,
  type BundledAppSpec,
  type WorkspaceGateway,
  type WorkspaceGatewayOptions,
} from "./runtime.js";
export {
  databaseCaFile,
  DEFAULT_GATEWAY_ISSUER,
  readConfig,
  requireExplicitIssuer,
  SYSTEM_CA,
  workspaceIdSchema,
  type GatewayConfig,
  type GatewayOAuthConfig,
} from "./config.js";
export { BUNDLED_APP_PORTS, DEFAULT_CATALOG_IDS } from "./catalog.js";
export { googleIdentityTokens } from "./identity.js";
export { provisionDatabase, provisionPlatform, renameOrg } from "./provision.js";
export { MEMBERS_USAGE, runMembersCommand } from "./members.js";
export {
  OPTIONAL_RUNTIME_VARIABLES,
  REQUIRED_RUNTIME_VARIABLES,
  runtimeVariables,
} from "./deploy-env.js";
