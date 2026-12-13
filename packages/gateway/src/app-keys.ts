import { hkdfSync, randomBytes } from "node:crypto";
import { jwtVerify, SignJWT, type CryptoKey } from "jose";
import { issueGatewayToken } from "./index.js";

/**
 * Per-app token keys. The workspace gateway signs every call to an app with a short-lived token;
 * instead of handing the gateway's one key to every app, the gateway re-signs each token with a
 * key derived for that app alone. An app holds only its own key, so it can't mint tokens another
 * app (or another app's records endpoint) would accept.
 *
 * The derived key is 64 hex characters, used as text (apps read `GATEWAY_JWT_SECRET` from the
 * environment), so the key bytes are the UTF-8 bytes of that text, as the framework expects.
 */
export const APP_KEY_VERSION = 1;
export function appKey(gatewayKey: Uint8Array, appName: string, version = APP_KEY_VERSION): string {
  if (gatewayKey.byteLength < 32) throw new Error("The gateway signing key is too short");
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(appName)) throw new Error(`Invalid app name ${appName}`);
  return Buffer.from(
    hkdfSync("sha256", gatewayKey, `embody-app-key-v${version}`, `app:${appName}`, 32),
  ).toString("hex");
}
export const appKeyBytes = (gatewayKey: Uint8Array, appName: string): Buffer =>
  Buffer.from(appKey(gatewayKey, appName), "utf8");

// The hosted gateway signs its call tokens with ES256 (a private key that never leaves the
// process); `publicKey` is its verification key. Only ES256 is ever accepted here, so the HMAC
// master and the apps' derived keys can't be used to forge a token for re-signing. Forwarded
// tokens are signed with the app's own derived HS256 key, which the apps already hold.

export interface ResignOptions {
  readonly issuer: string;
  readonly gatewayKey: Uint8Array;
  readonly appName: string;
  readonly publicKey: CryptoKey;
}

/**
 * Checks a token the gateway issued for `appName` with the gateway's ES256 public key (signature,
 * issuer, audience, age) and signs the same claims again with that app's own key. A token for
 * another app, an expired one or a forged one is refused, so the gateway never forwards it.
 */
export async function resignToken(token: string, options: ResignOptions): Promise<string> {
  const { payload } = await jwtVerify(token, options.publicKey, {
    issuer: options.issuer,
    audience: options.appName,
    algorithms: ["ES256"],
    maxTokenAge: "60s",
    requiredClaims: ["iat", "exp"],
  });
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .sign(appKeyBytes(options.gatewayKey, options.appName));
}

/** Request headers in any shape `new Headers()` takes. */
export type HeaderInit = ConstructorParameters<typeof Headers>[0];

/** Rewrites the `x-gateway-auth` header of an outgoing request (any `Headers` init shape). */
export async function resignHeaders(headers: HeaderInit, options: ResignOptions): Promise<Headers> {
  const next = new Headers(headers);
  const value = next.get("x-gateway-auth");
  if (!value) return next;
  const token = /^Bearer (.+)$/.exec(value)?.[1];
  if (!token) throw new Error("Malformed gateway token");
  next.set("x-gateway-auth", `Bearer ${await resignToken(token, options)}`);
  return next;
}

/**
 * The workspace a gateway-issued call token is for, verified with the gateway's ES256 public key
 * (any app as audience); null when the request carries none or it doesn't verify. The gateway
 * uses it to find the called app in that workspace's catalog.
 */
export async function gatewayTokenOrg(
  headers: HeaderInit,
  options: Omit<ResignOptions, "appName">,
): Promise<string | null> {
  const token = /^Bearer (.+)$/.exec(new Headers(headers).get("x-gateway-auth") ?? "")?.[1];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, options.publicKey, {
      issuer: options.issuer,
      algorithms: ["ES256"],
      maxTokenAge: "60s",
      requiredClaims: ["iat", "exp"],
    });
    const { orgId } = payload as { orgId?: unknown };
    return typeof orgId === "string" ? orgId : null;
  } catch {
    return null;
  }
}

/**
 * A short-lived token for one of an app's own routes (its records or manifest endpoint), signed
 * with that app's derived key, as a control plane calls a published app directly. `audience` is
 * the route's audience (for example `recordsAudience(appName)`).
 */
export function signAppToken(options: {
  readonly issuer: string;
  readonly gatewayKey: Uint8Array;
  readonly appName: string;
  readonly workspaceId: string;
  readonly audience: string;
  /** Prefix of the request id, e.g. `records` or `manifest`. */
  readonly purpose: string;
  /** Default `embody-publish`. */
  readonly actorId?: string;
  /** Default 60. */
  readonly ttlSeconds?: number;
}): Promise<string> {
  return issueGatewayToken(
    {
      orgId: options.workspaceId,
      actorId: options.actorId ?? "embody-publish",
      actorType: "system",
      roles: [],
      scopes: [],
    },
    options.audience,
    `${options.purpose}-${randomBytes(6).toString("hex")}`,
    {
      issuer: options.issuer,
      key: appKeyBytes(options.gatewayKey, options.appName),
      ttlSeconds: options.ttlSeconds ?? 60,
    },
  );
}
