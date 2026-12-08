import { URL } from "node:url";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { isValidDelegation, UnauthenticatedError, type Principal } from "@embody/core";

export interface GatewayJwtVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  /** A symmetric HMAC secret or a verification key. */
  readonly key?: Uint8Array;
  /** A remote JWKS endpoint, used when keys rotate. */
  readonly jwksUrl?: string | URL;
  readonly algorithms: readonly string[];
  readonly clockTolerance?: number;
  /** Hosted apps must pin their provisioned workspace, not trust a token's orgId. */
  readonly workspaceId?: string;
  /** Maximum cached remote key lifetime. Defaults to 60 seconds. */
  readonly cacheMaxAge?: number;
  /** Requires iat and bounds credential age independently of exp (1–300 seconds). */
  readonly maxTokenAgeSeconds?: number;
}
export interface AppAuthVerifier {
  readonly id: string;
  /** Lets hosts reject the intentionally insecure verifier in production. */
  readonly localDevelopmentOnly?: boolean;
  verify(token: string): Promise<Principal>;
}

function principalFromClaims(claims: JWTPayload): Principal {
  const { orgId, actorId, actorType, roles, scopes, metadata, delegation } = claims;
  if (
    typeof orgId !== "string" ||
    !orgId ||
    typeof actorId !== "string" ||
    !actorId ||
    (actorType !== "agent" && actorType !== "human" && actorType !== "system") ||
    !Array.isArray(roles) ||
    !roles.every((value) => typeof value === "string") ||
    !Array.isArray(scopes) ||
    !scopes.every((value) => typeof value === "string") ||
    (metadata !== undefined &&
      (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) ||
    (delegation !== undefined && (actorType !== "agent" || !isValidDelegation(delegation)))
  )
    throw new UnauthenticatedError("Gateway token has invalid principal claims");
  return {
    orgId,
    actorId,
    actorType,
    roles,
    scopes,
    ...(metadata === undefined ? {} : { metadata: metadata as Readonly<Record<string, unknown>> }),
    ...(isValidDelegation(delegation) ? { delegation } : {}),
  };
}

/** Verifies only explicitly allowed algorithms; JWT header algorithms are never trusted alone. */
export function gatewayJwtVerifier(options: GatewayJwtVerifierOptions): AppAuthVerifier {
  if (options.algorithms.length === 0)
    throw new TypeError("At least one JWT algorithm is required");
  if (
    options.maxTokenAgeSeconds !== undefined &&
    (!Number.isInteger(options.maxTokenAgeSeconds) ||
      options.maxTokenAgeSeconds < 1 ||
      options.maxTokenAgeSeconds > 300)
  )
    throw new TypeError("Maximum token age must be an integer from 1 to 300 seconds");
  if ((options.key === undefined) === (options.jwksUrl === undefined))
    throw new TypeError("Configure exactly one of key or jwksUrl");
  if (
    options.workspaceId !== undefined &&
    (options.algorithms.length !== 1 || options.algorithms[0] !== "ES256" || !options.jwksUrl)
  )
    throw new TypeError("Workspace-bound authentication requires ES256 remote public keys");
  if (
    options.workspaceId !== undefined &&
    ((options.cacheMaxAge ?? 60_000) < 1 ||
      (options.cacheMaxAge ?? 60_000) > 60_000 ||
      (options.clockTolerance ?? 0) !== 0)
  )
    throw new TypeError("Hosted key cache must be 1..60000ms with zero clock tolerance");
  const key =
    options.key ??
    createRemoteJWKSet(new URL(options.jwksUrl!), {
      cacheMaxAge: options.cacheMaxAge ?? 60_000,
      cooldownDuration: options.workspaceId === undefined ? 0 : 1000,
      timeoutDuration: 5000,
    });
  return {
    id: "gateway-jwt",
    verify(token: string): Promise<Principal> {
      return jwtVerify(token, key, {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: [...options.algorithms],
        ...(options.maxTokenAgeSeconds === undefined
          ? {}
          : { maxTokenAge: options.maxTokenAgeSeconds }),
        ...(options.clockTolerance === undefined ? {} : { clockTolerance: options.clockTolerance }),
      })
        .then(({ payload, protectedHeader }) => {
          if (
            options.workspaceId !== undefined &&
            (typeof protectedHeader.kid !== "string" ||
              !protectedHeader.kid ||
              protectedHeader.kid.length > 100 ||
              payload["orgId"] !== options.workspaceId ||
              payload.aud !== options.audience ||
              typeof payload.exp !== "number" ||
              typeof payload.iat !== "number" ||
              payload.exp <= payload.iat ||
              payload.exp - payload.iat > 300 ||
              payload.iat > Date.now() / 1000 + (options.clockTolerance ?? 0))
          )
            throw new UnauthenticatedError("Gateway token has invalid workspace or lifetime");
          return principalFromClaims(payload);
        })
        .catch((error: unknown) => {
          if (error instanceof UnauthenticatedError) throw error;
          throw new UnauthenticatedError("Gateway token is invalid");
        });
    },
  };
}

export interface LocalDevVerifierOptions {
  readonly enabled: boolean;
  readonly environment: "development" | "production";
  readonly principal: Principal;
}
/** Intended exclusively for an explicitly configured loopback development host. */
export function localDevVerifier(options: LocalDevVerifierOptions): AppAuthVerifier {
  if (!options.enabled || options.environment !== "development")
    throw new Error("Local development authentication is disabled outside development");
  return {
    id: "local-dev",
    localDevelopmentOnly: true,
    verify: () => Promise.resolve(options.principal),
  };
}

export interface PlatformInvokerVerifierOptions {
  /** The exact audience the platform requests for this app's drain endpoint. */
  readonly audience: string;
  /** The platform invoker service account. Tokens of any other identity are rejected. */
  readonly invokerEmail: string;
  /** Google's public keys by default. */
  readonly jwksUrl?: string | URL;
  /** Accepted issuers; Google's by default. */
  readonly issuers?: readonly string[];
  /** Test seam for local keys; production uses the remote key set. */
  readonly key?: Parameters<typeof jwtVerify>[1];
  readonly algorithms?: readonly string[];
}
export interface PlatformInvokerVerifier {
  readonly id: string;
  /** Resolves when the token is a current platform invoker token for this app; rejects otherwise. */
  verify(token: string): Promise<void>;
}

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";

/**
 * Verifies the provider OIDC token a queue task carries (Cloud Tasks `oidcToken`): issuer,
 * signature, exact app audience, verified invoker email and a short lifetime. It authorizes waking
 * this app's drain only, never an Embody action: it is not an Embody principal.
 */
export function platformInvokerVerifier(
  options: PlatformInvokerVerifierOptions,
): PlatformInvokerVerifier {
  if (!options.audience || !options.invokerEmail.includes("@"))
    throw new TypeError("Platform invoker verification needs an audience and invoker email");
  const key =
    options.key ??
    createRemoteJWKSet(new URL(options.jwksUrl ?? GOOGLE_JWKS), {
      cacheMaxAge: 60 * 60_000,
      cooldownDuration: 1000,
      timeoutDuration: 5000,
    });
  return {
    id: "platform-invoker",
    async verify(token: string): Promise<void> {
      try {
        const { payload } = await jwtVerify(token, key, {
          issuer: [...(options.issuers ?? GOOGLE_ISSUERS)],
          audience: options.audience,
          algorithms: [...(options.algorithms ?? ["RS256"])],
        });
        if (
          payload["email"] !== options.invokerEmail ||
          payload["email_verified"] !== true ||
          typeof payload.exp !== "number" ||
          typeof payload.iat !== "number" ||
          payload.exp - payload.iat > 3600
        )
          throw new UnauthenticatedError("Platform invoker identity is invalid");
      } catch (error) {
        if (error instanceof UnauthenticatedError) throw error;
        throw new UnauthenticatedError("Platform invoker token is invalid");
      }
    },
  };
}
