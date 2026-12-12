/**
 * P15-07: OAuth resource-server support for the hosted workspace gateway (ADR 0006 Amendment 3).
 *
 * STUB: types and signatures only. Behaviour is specified in
 * docs/implementation-plan/p15-07-oauth-gateway-plan.md and pinned by test/oauth.test.ts.
 */
/* eslint-disable @typescript-eslint/no-unused-vars -- P15-07 stubs; remove with the stubs. */

/** Scopes advertised when `WorkspaceOAuthOptions.scopes` is omitted (what WorkOS grants today). */
export const DEFAULT_OAUTH_SCOPES: readonly string[] = Object.freeze([
  "openid",
  "profile",
  "email",
  "offline_access",
]);

export interface WorkspaceOAuthOptions {
  /** Absolute public base URL of the gateway (no query/fragment; a trailing slash is ignored). */
  readonly publicUrl: string;
  /** The single OAuth/OIDC issuer for every workspace (exact `iss`). */
  readonly issuer: string;
  /** JWKS URL; default: `jwks_uri` from `<issuer>/.well-known/openid-configuration`. */
  readonly jwksUrl?: string;
  /** Scopes advertised in metadata and challenges; default {@link DEFAULT_OAUTH_SCOPES}. */
  readonly scopes?: readonly string[];
  /** Used for issuer discovery, JWKS and userinfo only (never for app dispatch). */
  readonly fetch?: typeof fetch;
  /** Allowed `exp`/`nbf` clock skew; default 60 seconds. */
  readonly clockToleranceSeconds?: number;
}

/** `<publicUrl>/w/<workspace>`: the token audience (RFC 8707 resource) for one workspace. */
export function workspaceResource(_publicUrl: string, _workspaceId: string): string {
  throw new Error("P15-07: workspaceResource not implemented");
}

/** `<publicUrl>/.well-known/oauth-protected-resource/w/<workspace>` (RFC 9728 path form). */
export function protectedResourceMetadataUrl(_publicUrl: string, _workspaceId: string): string {
  throw new Error("P15-07: protectedResourceMetadataUrl not implemented");
}

/**
 * Stable, opaque actor id for an OAuth subject: `usr_` + the first 32 hex characters of
 * SHA-256(`${issuer}\n${subject}`). Never contains the email.
 */
export function oauthActorId(_issuer: string, _subject: string): string {
  throw new Error("P15-07: oauthActorId not implemented");
}

/**
 * The delegation client label from verified token claims (`azp`, else `client_id`), made safe for
 * `delegatedAgentPrincipal`: an `https:` URL (Client ID Metadata Document) becomes its lowercased
 * hostname; a plain id matching `^[A-Za-z0-9._-]{1,200}$` is kept; anything else is undefined.
 */
export function oauthClientLabel(_claims: {
  readonly azp?: unknown;
  readonly client_id?: unknown;
}): string | undefined {
  throw new Error("P15-07: oauthClientLabel not implemented");
}
