import { z } from "@embody/core";

/** The gateway's token issuer when GATEWAY_JWT_ISSUER is not set (local and test runs). */
export const DEFAULT_GATEWAY_ISSUER = "embody-gateway";

/**
 * A per-app service (one Cloud Run service per app) must be told the deployed gateway's issuer: the
 * framework's app server falls back to the generic DEFAULT_GATEWAY_ISSUER, which would make a
 * deployed app refuse every call from a gateway with another issuer. Required on Cloud Run
 * (K_SERVICE set), and always for the control-plane app (`admin`), whose Publish hands its issuer to
 * every service it deploys. Local stacks set a made-up issuer of their own.
 */
export function requireExplicitIssuer(env: NodeJS.ProcessEnv, app: string): void {
  if ((app === "admin" || env["K_SERVICE"]) && !env["GATEWAY_JWT_ISSUER"]?.trim())
    throw new Error(`GATEWAY_JWT_ISSUER is required for ${app}: set it to the gateway's issuer`);
}

export const workspaceIdSchema = z
  .string()
  .regex(
    /^ws_[a-z0-9]{8,64}$/,
    "DEMO_WORKSPACE_ID must look like ws_xxxxxxxx (ws_ and 8-64 lower-case letters or digits)",
  );

/** OAuth sign-in for chat clients (P15-07); passed to `createWorkspaceGateway({ oauth })`. */
export interface GatewayOAuthConfig {
  publicUrl: string;
  issuer: string;
  jwksUrl?: string;
  scopes?: string[];
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An absolute https URL (http only on loopback) without userinfo, query or fragment. */
function secureUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    throw new Error(`${name} must be an https URL (http only on localhost)`);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(`${name} must not contain credentials, a query or a fragment`);
  return url;
}

/**
 * OAuth is on only when GATEWAY_OAUTH_ISSUER is set. The public URL is the gateway's own origin
 * (the metadata route is served at the root, so a path is never valid); the issuer is kept exactly
 * as given because members are stored per issuer string.
 */
function readOAuth(env: NodeJS.ProcessEnv): GatewayOAuthConfig | undefined {
  const issuer = env["GATEWAY_OAUTH_ISSUER"]?.trim();
  if (!issuer) return undefined;
  secureUrl("GATEWAY_OAUTH_ISSUER", issuer);
  const publicValue = env["GATEWAY_PUBLIC_URL"]?.trim();
  if (!publicValue)
    throw new Error("GATEWAY_PUBLIC_URL is required when GATEWAY_OAUTH_ISSUER is set");
  const publicUrl = secureUrl("GATEWAY_PUBLIC_URL", publicValue);
  if (publicUrl.pathname !== "/")
    throw new Error("GATEWAY_PUBLIC_URL must be an origin without a path");
  const jwks = env["GATEWAY_OAUTH_JWKS_URL"]?.trim();
  if (jwks) secureUrl("GATEWAY_OAUTH_JWKS_URL", jwks);
  const scopes = (env["GATEWAY_OAUTH_SCOPES"] ?? "").split(/\s+/).filter(Boolean);
  return {
    publicUrl: publicUrl.origin,
    issuer,
    ...(jwks ? { jwksUrl: jwks } : {}),
    ...(scopes.length ? { scopes } : {}),
  };
}

/** GATEWAY_CALLS_PER_MINUTE: the per-workspace call quota; unset keeps the store default (60). */
function readCallsPerMinute(env: NodeJS.ProcessEnv): number | undefined {
  const value = env["GATEWAY_CALLS_PER_MINUTE"]?.trim();
  if (!value) return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(value))
    throw new Error("GATEWAY_CALLS_PER_MINUTE must be a positive whole number");
  return Number(value);
}

/** Use the system trust store for the database's TLS certificate (DATABASE_CA_FILE=system). */
export const SYSTEM_CA = "system";

/**
 * The CA file that verifies the platform database's TLS certificate. A loopback database uses no
 * TLS. Any other database needs DATABASE_CA_FILE: the path of a PEM file (for example a mounted
 * secret), or `system` when the server's chain is publicly trusted. There is no bundled default:
 * provider certificates are not part of this repository.
 */
export function databaseCaFile(env: NodeJS.ProcessEnv, databaseUrl: string): string | undefined {
  const value = env["DATABASE_CA_FILE"]?.trim();
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new Error("PLATFORM_DATABASE_URL must be a postgres URL");
  }
  if (LOOPBACK.has(host)) return value && value !== SYSTEM_CA ? value : undefined;
  if (!value)
    throw new Error(
      `DATABASE_CA_FILE is required for a non-local PLATFORM_DATABASE_URL: the path of the database CA (PEM), or "${SYSTEM_CA}" for the system trust store`,
    );
  return value === SYSTEM_CA ? undefined : value;
}

/**
 * Hosted profile: the gateway only. Credentials and the app catalog live in the platform schema;
 * every app is its own HTTPS service, reached through the catalog. App database URLs are not the
 * gateway's: each app's service holds its own.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const workspaceId = workspaceIdSchema.parse(env["DEMO_WORKSPACE_ID"]);
  if (env["GATEWAY_CREDENTIALS_JSON"])
    throw new Error(
      "GATEWAY_CREDENTIALS_JSON is no longer used; credentials live in the platform store",
    );
  const secret = env["GATEWAY_JWT_SECRET"];
  if (!secret || Buffer.byteLength(secret) < 32)
    throw new Error("GATEWAY_JWT_SECRET must contain at least 32 bytes");
  const platformUrl = env["PLATFORM_DATABASE_URL"];
  if (!platformUrl || !/^postgres(ql)?:/.test(platformUrl))
    throw new Error("PLATFORM_DATABASE_URL is required");
  // Apps verify the gateway's tokens against this issuer: a deployed gateway sets it explicitly
  // (deploy/deploy.mjs requires it); the default is for local runs only.
  const issuer = env["GATEWAY_JWT_ISSUER"]?.trim() || DEFAULT_GATEWAY_ISSUER;
  const port = z.coerce
    .number()
    .int()
    .min(0)
    .max(65535)
    .parse(env["PORT"] ?? "8080");
  const caFile = databaseCaFile(env, platformUrl);
  const oauth = readOAuth(env);
  const callsPerMinute = readCallsPerMinute(env);
  return {
    workspaceId,
    signingKey: Buffer.from(secret),
    port,
    issuer,
    platformUrl,
    ...(caFile ? { caFile } : {}),
    ...(oauth ? { oauth } : {}),
    ...(callsPerMinute ? { callsPerMinute } : {}),
  };
}

export type GatewayConfig = ReturnType<typeof readConfig>;
