/**
 * P15-07 local test issuer: jose-generated keys, an in-process OIDC discovery document, JWKS and
 * userinfo endpoint, all served by an injected fetch. No real network.
 */
import { SignJWT, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import { vi } from "vitest";

export const ISSUER = "https://auth.example.test";
export const PUBLIC_URL = "https://gateway.example.test";
export const JWKS_URL = `${ISSUER}/oauth2/jwks`;
export const USERINFO_URL = `${ISSUER}/oauth2/userinfo`;
export const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
export const CIMD_CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

const es = await generateKeyPair("ES256", { extractable: true });
const rsa = await generateKeyPair("RS256", { extractable: true });
/** A key the issuer never published. */
const rogue = await generateKeyPair("ES256", { extractable: true });
const jwks = {
  keys: [
    { ...(await exportJWK(es.publicKey)), kid: "issuer-es", alg: "ES256", use: "sig" },
    { ...(await exportJWK(rsa.publicKey)), kid: "issuer-rsa", alg: "RS256", use: "sig" },
  ],
};

export const resourceOf = (workspace: string) => `${PUBLIC_URL}/w/${workspace}`;
export const metadataUrlOf = (workspace: string) =>
  `${PUBLIC_URL}/.well-known/oauth-protected-resource/w/${workspace}`;

export interface UserInfo {
  sub: string;
  email?: string;
  email_verified?: boolean;
}

export interface TokenOptions {
  readonly workspace: string;
  readonly sub?: string;
  readonly claims?: JWTPayload;
  /** Overrides `aud` (default: the workspace resource). */
  readonly aud?: string | string[];
  readonly iss?: string;
  /** Seconds from now; negative for an expired token. */
  readonly expiresIn?: number;
  readonly key?: "es" | "rsa" | "rogue";
  readonly omitSub?: boolean;
}

export function testIssuer() {
  /** Userinfo answers by bearer token subject; tests set who exists and what they claim. */
  const users = new Map<string, UserInfo>();
  const calls: string[] = [];
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    await Promise.resolve();
    if (url === DISCOVERY_URL)
      return Response.json({
        issuer: ISSUER,
        jwks_uri: JWKS_URL,
        userinfo_endpoint: USERINFO_URL,
        authorization_endpoint: `${ISSUER}/oauth2/authorize`,
        token_endpoint: `${ISSUER}/oauth2/token`,
      });
    if (url === JWKS_URL) return Response.json(jwks);
    if (url === USERINFO_URL) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const token = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
      const sub = token ? subjectOf(token) : undefined;
      const user = sub === undefined ? undefined : users.get(sub);
      return user ? Response.json(user) : new Response("", { status: 401 });
    }
    throw new Error(`Unexpected network call in OAuth test: ${url}`);
  };
  const fetch = vi.fn<typeof globalThis.fetch>(handler);
  const token = async (options: TokenOptions): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const key = options.key ?? "es";
    const pair = key === "rsa" ? rsa : key === "rogue" ? rogue : es;
    const jwt = new SignJWT({
      client_id: CIMD_CLIENT,
      scope: "openid profile email offline_access",
      ...options.claims,
    })
      .setProtectedHeader({
        alg: key === "rsa" ? "RS256" : "ES256",
        kid: key === "rsa" ? "issuer-rsa" : key === "rogue" ? "rogue-key" : "issuer-es",
        typ: "at+jwt",
      })
      .setIssuer(options.iss ?? ISSUER)
      .setAudience(options.aud ?? resourceOf(options.workspace))
      .setIssuedAt(now)
      .setExpirationTime(now + (options.expiresIn ?? 300))
      .setJti(crypto.randomUUID());
    if (!options.omitSub) jwt.setSubject(options.sub ?? "user_alice");
    return jwt.sign(pair.privateKey);
  };
  /** HS256 token signed with a shared secret (must always be refused). */
  const hs256 = (workspace: string, sub = "user_alice") =>
    new SignJWT({ client_id: CIMD_CLIENT })
      .setProtectedHeader({ alg: "HS256", kid: "issuer-es" })
      .setIssuer(ISSUER)
      .setAudience(resourceOf(workspace))
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("shared-secret-shared-secret-32by"));
  /** Unsigned `alg: none` token (must always be refused). */
  const none = (workspace: string, sub = "user_alice") => {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "none", typ: "JWT" })}.${part({
      iss: ISSUER,
      aud: resourceOf(workspace),
      sub,
      iat: now,
      exp: now + 300,
    })}.`;
  };
  const userinfoCalls = () => calls.filter((url) => url === USERINFO_URL).length;
  return { users, calls, fetch, token, hs256, none, userinfoCalls };
}

function subjectOf(token: string): string | undefined {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as { sub?: unknown };
    return typeof payload.sub === "string" ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

/** Parses `Bearer a="b", c="d"` into `{ scheme, params }`. */
export function parseChallenge(header: string | string[] | undefined): {
  scheme: string;
  params: Record<string, string>;
} {
  const value = Array.isArray(header) ? header.join(", ") : (header ?? "");
  const scheme = /^(\S+)/.exec(value)?.[1] ?? "";
  const params: Record<string, string> = {};
  for (const match of value.slice(scheme.length).matchAll(/([a-z_]+)="([^"]*)"/g))
    params[match[1]!] = match[2]!;
  return { scheme, params };
}
