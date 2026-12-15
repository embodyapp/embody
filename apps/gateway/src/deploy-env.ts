import { readConfig } from "./config.js";

/**
 * The variables `deploy/deploy.mjs` uploads as the gateway's runtime secret (DEMO_CONFIG_FILE),
 * picked from the operator's env file. Gateway only: the platform runtime URL, the workspace id, the
 * signing key, the token issuer, the database CA file path and, when configured, the P15-07 OAuth
 * settings. The issuer is required here (not defaulted) because every deployed app verifies it: it
 * must stay equal to the value the running services were deployed with. Never tokens, passwords or
 * other services' database URLs. Validated with `readConfig` before anything is uploaded.
 */
export const REQUIRED_RUNTIME_VARIABLES = [
  "DEMO_WORKSPACE_ID",
  "PLATFORM_DATABASE_URL",
  "GATEWAY_JWT_SECRET",
  "GATEWAY_JWT_ISSUER",
] as const;
export const OPTIONAL_RUNTIME_VARIABLES = [
  "DATABASE_CA_FILE",
  "GATEWAY_PUBLIC_URL",
  "GATEWAY_OAUTH_ISSUER",
  "GATEWAY_OAUTH_JWKS_URL",
  "GATEWAY_OAUTH_SCOPES",
  "GATEWAY_CALLS_PER_MINUTE",
] as const;

export function runtimeVariables(env: Record<string, string | undefined>): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of REQUIRED_RUNTIME_VARIABLES) {
    const value = env[key];
    if (!value) throw new Error(`Missing ${key}; run deploy/configure-hosted.mjs first`);
    selected[key] = value;
  }
  for (const key of OPTIONAL_RUNTIME_VARIABLES) {
    const value = env[key];
    if (value?.trim()) selected[key] = value;
  }
  readConfig(selected);
  return selected;
}
