/**
 * P15-07: OAuth resource-server support for the hosted workspace gateway (ADR 0006 Amendment 3).
 *
 * One issuer for every workspace; the workspace comes from the URL and is bound by the token
 * audience. Verification is stateless (discovery and JWKS are issuer configuration, cached);
 * membership is read from the store on every request by the caller of this module.
 */
import { createHash } from "node:crypto";
import {
  createRemoteJWKSet,
  customFetch,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
} from "jose";
import {
  ConflictError,
  ForbiddenError,
  UnauthenticatedError,
  UnavailableError,
} from "@embody/core";
import type { WorkspaceMember, WorkspaceMemberStore } from "./store.js";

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

const stripSlash = (value: string): string => (value.endsWith("/") ? value.slice(0, -1) : value);

/** `<publicUrl>/w/<workspace>`: the token audience (RFC 8707 resource) for one workspace. */
export function workspaceResource(publicUrl: string, workspaceId: string): string {
  return `${stripSlash(publicUrl)}/w/${workspaceId}`;
}

/** `<publicUrl>/.well-known/oauth-protected-resource/w/<workspace>` (RFC 9728 path form). */
export function protectedResourceMetadataUrl(publicUrl: string, workspaceId: string): string {
  return `${stripSlash(publicUrl)}/.well-known/oauth-protected-resource/w/${workspaceId}`;
}

/**
 * Stable, opaque actor id for an OAuth subject: `usr_` + the first 32 hex characters of
 * SHA-256(`${issuer}\n${subject}`). Never contains the email.
 */
export function oauthActorId(issuer: string, subject: string): string {
  return `usr_${createHash("sha256").update(`${issuer}\n${subject}`).digest("hex").slice(0, 32)}`;
}

/**
 * The delegation client label from verified token claims (`azp`, else `client_id`), made safe for
 * `delegatedAgentPrincipal`: an `https:` URL (Client ID Metadata Document) becomes its lowercased
 * hostname; a plain id matching `^[A-Za-z0-9._-]{1,200}$` is kept; anything else is undefined.
 */
export function oauthClientLabel(claims: {
  readonly azp?: unknown;
  readonly client_id?: unknown;
}): string | undefined {
  const value =
    typeof claims.azp === "string" && claims.azp.length > 0 ? claims.azp : claims.client_id;
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") {
      const host = url.hostname.toLowerCase();
      return /^[A-Za-z0-9._-]{1,200}$/.test(host) ? host : undefined;
    }
  } catch {
    // Not a URL: fall through to the plain-id rule.
  }
  return /^[A-Za-z0-9._-]{1,200}$/.test(value) ? value : undefined;
}

/** Validated, normalised options (publicUrl without trailing slash). */
export function normalizeOAuthOptions(options: WorkspaceOAuthOptions): WorkspaceOAuthOptions {
  let base: URL;
  try {
    base = new URL(options.publicUrl);
  } catch {
    throw new TypeError("OAuth publicUrl must be an absolute URL");
  }
  if (
    (base.protocol !== "https:" && base.protocol !== "http:") ||
    base.search !== "" ||
    base.hash !== "" ||
    options.publicUrl.includes("?") ||
    options.publicUrl.includes("#")
  )
    throw new TypeError("OAuth publicUrl must be an http(s) URL without query or fragment");
  let issuer: URL;
  try {
    issuer = new URL(options.issuer);
  } catch {
    throw new TypeError("OAuth issuer must be an absolute URL");
  }
  if (!(
    issuer.protocol === "https:" ||
    (issuer.protocol === "http:" &&
      (issuer.hostname === "localhost" || issuer.hostname === "127.0.0.1"))
  ))
    throw new TypeError("OAuth issuer must use https");
  return { ...options, publicUrl: stripSlash(options.publicUrl) };
}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
/**
 * True only for something that is structurally a JWT (three base64url segments whose header is a
 * JSON object with a string `alg`). Workspace keys never match, so they are never sent to the issuer.
 */
export function looksLikeJwt(token: string): boolean {
  if (!JWT_SHAPE.test(token)) return false;
  try {
    const header = JSON.parse(
      Buffer.from(token.slice(0, token.indexOf(".")), "base64url").toString("utf8"),
    ) as unknown;
    return (
      typeof header === "object" &&
      header !== null &&
      !Array.isArray(header) &&
      typeof (header as { alg?: unknown }).alg === "string"
    );
  } catch {
    return false;
  }
}

const NETWORK_TIMEOUT_MS = 5000;
const ALGORITHMS = ["RS256", "ES256", "PS256"];

interface DiscoveryDocument {
  readonly jwksUri: string;
  readonly userinfoEndpoint: string;
}

export interface VerifiedOAuthCaller {
  readonly member: WorkspaceMember;
  readonly claims: JWTPayload;
}

export interface OAuthVerifier {
  readonly options: WorkspaceOAuthOptions;
  /** Verifies the bearer for the URL workspace and resolves the member; throws 401/403/503. */
  authenticate(token: string, workspaceId: string): Promise<VerifiedOAuthCaller>;
}

const httpsUrl = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

export function createOAuthVerifier(
  rawOptions: WorkspaceOAuthOptions,
  members: WorkspaceMemberStore,
  clock: { now(): Date },
): OAuthVerifier {
  const options = normalizeOAuthOptions(rawOptions);
  const doFetch = options.fetch ?? globalThis.fetch;
  const issuer = options.issuer;
  const tolerance = options.clockToleranceSeconds ?? 60;
  let discovered: Promise<DiscoveryDocument> | undefined;
  let keys: ReturnType<typeof createRemoteJWKSet> | undefined;

  const discovery = (): Promise<DiscoveryDocument> => {
    discovered ??= (async () => {
      let response: Response;
      try {
        response = await doFetch(`${stripSlash(issuer)}/.well-known/openid-configuration`, {
          headers: { accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
        });
      } catch {
        throw new UnavailableError("Sign-in provider is unavailable");
      }
      if (!response.ok) throw new UnavailableError("Sign-in provider is unavailable");
      let doc: { issuer?: unknown; jwks_uri?: unknown; userinfo_endpoint?: unknown };
      try {
        doc = (await response.json()) as typeof doc;
      } catch {
        throw new UnavailableError("Sign-in provider is unavailable");
      }
      const jwksUri = options.jwksUrl ?? doc.jwks_uri;
      if (!doc || doc.issuer !== issuer || !httpsUrl(jwksUri) || !httpsUrl(doc.userinfo_endpoint))
        throw new UnavailableError("Sign-in provider is misconfigured");
      return { jwksUri, userinfoEndpoint: doc.userinfo_endpoint };
    })();
    // Failures are never cached.
    discovered.catch(() => {
      discovered = undefined;
    });
    return discovered;
  };

  const jwks = async () => {
    if (keys) return keys;
    const { jwksUri } = await discovery();
    keys ??= createRemoteJWKSet(new URL(jwksUri), {
      [customFetch]: doFetch,
      timeoutDuration: NETWORK_TIMEOUT_MS,
      cooldownDuration: 30000,
      cacheMaxAge: 600000,
    });
    return keys;
  };

  const verify = async (token: string, workspaceId: string): Promise<JWTPayload> => {
    const keySet = await jwks();
    const resource = workspaceResource(options.publicUrl, workspaceId);
    try {
      const { payload } = await jwtVerify(token, keySet, {
        issuer: [issuer, `${stripSlash(issuer)}/`],
        audience: [resource, `${resource}/`],
        algorithms: ALGORITHMS,
        clockTolerance: tolerance,
        requiredClaims: ["exp", "sub"],
        currentDate: clock.now(),
      });
      return payload;
    } catch (error) {
      if (
        error instanceof joseErrors.JWKSTimeout ||
        // The key set could not be fetched (non-200 from the JWKS endpoint).
        (error instanceof joseErrors.JOSEError && error.constructor === joseErrors.JOSEError)
      )
        throw new UnavailableError("Sign-in provider is unavailable");
      if (error instanceof joseErrors.JOSEError) throw new UnauthenticatedError();
      // Fetch failures while loading the key set surface as plain errors.
      throw new UnavailableError("Sign-in provider is unavailable");
    }
  };

  const notMember = (email?: string): ForbiddenError =>
    new ForbiddenError(
      email
        ? `You are signed in but not a member of this workspace. Ask a workspace admin to add ${email}.`
        : "You are signed in but not a member of this workspace. Ask a workspace admin to add you.",
    );

  const link = async (
    token: string,
    workspaceId: string,
    subject: string,
  ): Promise<WorkspaceMember> => {
    const { userinfoEndpoint } = await discovery();
    let response: Response;
    try {
      response = await doFetch(userinfoEndpoint, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
      });
    } catch {
      throw new UnavailableError("Sign-in provider is unavailable");
    }
    if (response.status === 401 || response.status === 403) throw new UnauthenticatedError();
    if (!response.ok) throw new UnavailableError("Sign-in provider is unavailable");
    let info: { sub?: unknown; email?: unknown; email_verified?: unknown };
    try {
      info = (await response.json()) as typeof info;
    } catch {
      throw new UnavailableError("Sign-in provider is unavailable");
    }
    // OIDC Core 5.3.2: the userinfo subject must match the token subject.
    if (!info || typeof info !== "object" || info.sub !== subject) throw notMember();
    if (info.email_verified !== true || typeof info.email !== "string") throw notMember();
    const email = info.email.trim().toLowerCase();
    const invite = await members.memberByEmail(workspaceId, issuer, email);
    if (!invite || invite.revoked || invite.subject !== null) throw notMember(email);
    try {
      return await members.putMember({ ...invite, subject }, invite.revision);
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      const now = await members.memberBySubject(workspaceId, issuer, subject);
      if (now && !now.revoked) return now;
      throw notMember(email);
    }
  };

  return {
    options,
    async authenticate(token, workspaceId) {
      const claims = await verify(token, workspaceId);
      const subject = claims.sub;
      if (typeof subject !== "string" || subject.length < 1 || subject.length > 255)
        throw new UnauthenticatedError();
      const existing = await members.memberBySubject(workspaceId, issuer, subject);
      if (existing?.revoked) throw notMember();
      const member = existing ?? (await link(token, workspaceId, subject));
      return { member, claims };
    },
  };
}
