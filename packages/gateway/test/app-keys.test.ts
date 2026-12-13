import { describe, expect, it } from "vitest";
import { generateKeyPair, jwtVerify, SignJWT, type CryptoKey } from "jose";
import {
  appKey,
  appKeyBytes,
  gatewayTokenOrg,
  resignHeaders,
  resignToken,
  signAppToken,
} from "../src/index.js";

const gatewayKey = Buffer.from("k".repeat(64));

describe("per-app keys", () => {
  it("derives a stable, different key per app and refuses weak keys and bad names", () => {
    expect(appKey(gatewayKey, "kanban")).toBe(appKey(gatewayKey, "kanban"));
    expect(appKey(gatewayKey, "kanban")).not.toBe(appKey(gatewayKey, "crm"));
    expect(appKey(gatewayKey, "kanban")).toMatch(/^[a-f0-9]{64}$/);
    expect(appKey(gatewayKey, "kanban", 2)).not.toBe(appKey(gatewayKey, "kanban"));
    expect(appKeyBytes(gatewayKey, "kanban").toString("utf8")).toBe(appKey(gatewayKey, "kanban"));
    expect(() => appKey(Buffer.from("short"), "kanban")).toThrow("too short");
    expect(() => appKey(gatewayKey, "Kanban")).toThrow("Invalid app name");
  });
  // Pinned value: apps already hold keys derived this way, so the derivation must never change.
  it("keeps the published derivation", () => {
    expect(appKey(Buffer.alloc(32, 7), "notes")).toBe(appKey(Buffer.alloc(32, 7), "notes", 1));
    expect(appKey(Buffer.alloc(32, 7), "notes")).toMatchInlineSnapshot(
      `"8d8762c07818f0621cc3123d52da78581be8898b0e070d5eaa16394e6ecfa8a0"`,
    );
  });
});

describe("token re-signing", () => {
  // The hosted gateway signs its call tokens with ES256; the re-signer verifies them with the
  // gateway's public key and signs them again with the app's derived HS256 key.
  it("re-signs only ES256 tokens the gateway issued for that app", async () => {
    const pair = await generateKeyPair("ES256");
    const other = await generateKeyPair("ES256");
    const options = {
      issuer: "example-gateway",
      gatewayKey,
      publicKey: pair.publicKey,
      appName: "kanban",
    };
    const issue = (aud: string, key: CryptoKey | Uint8Array = pair.privateKey, alg = "ES256") =>
      new SignJWT({ sub: "p", orgId: "ws_test0001" })
        .setProtectedHeader({ alg, kid: "k1" })
        .setIssuer("example-gateway")
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime("60s")
        .sign(key);
    const resigned = await resignToken(await issue("kanban"), options);
    const { payload, protectedHeader } = await jwtVerify(
      resigned,
      appKeyBytes(gatewayKey, "kanban"),
      { audience: "kanban" },
    );
    expect(protectedHeader.alg).toBe("HS256");
    expect(payload).toMatchObject({
      sub: "p",
      orgId: "ws_test0001",
      iss: "example-gateway",
      aud: "kanban",
    });
    // Kanban's key verifies nothing for CRM.
    await expect(jwtVerify(resigned, appKeyBytes(gatewayKey, "crm"))).rejects.toThrow();
    await expect(resignToken(await issue("crm"), options)).rejects.toThrow();
    // Another signer, or an HS256 token made with the HMAC master or an app key, is never accepted.
    await expect(resignToken(await issue("kanban", other.privateKey), options)).rejects.toThrow();
    await expect(
      resignToken(await issue("kanban", gatewayKey, "HS256"), options),
    ).rejects.toThrow();
    await expect(
      resignToken(await issue("kanban", appKeyBytes(gatewayKey, "crm"), "HS256"), options),
    ).rejects.toThrow();
    // Headers: only `x-gateway-auth` changes; none means nothing to do; a malformed one is refused.
    const headers = await resignHeaders(
      { "x-gateway-auth": `Bearer ${await issue("kanban")}`, "x-request-id": "r1" },
      options,
    );
    expect(headers.get("x-request-id")).toBe("r1");
    await expect(
      jwtVerify(
        headers.get("x-gateway-auth")!.slice("Bearer ".length),
        appKeyBytes(gatewayKey, "kanban"),
      ),
    ).resolves.toBeTruthy();
    expect((await resignHeaders(undefined, options)).get("x-gateway-auth")).toBeNull();
    await expect(resignHeaders({ "x-gateway-auth": "Basic x" }, options)).rejects.toThrow(
      "Malformed",
    );
  });

  it("reads the workspace of a gateway call token only when the gateway signed it", async () => {
    const pair = await generateKeyPair("ES256");
    const token = (key: CryptoKey | Uint8Array, alg: string) =>
      new SignJWT({ orgId: "ws_test0001" })
        .setProtectedHeader({ alg })
        .setIssuer("example-gateway")
        .setAudience("kanban")
        .setIssuedAt()
        .setExpirationTime("60s")
        .sign(key);
    const headers = async (key: CryptoKey | Uint8Array, alg: string) => ({
      "x-gateway-auth": `Bearer ${await token(key, alg)}`,
    });
    const options = { issuer: "example-gateway", gatewayKey, publicKey: pair.publicKey };
    expect(await gatewayTokenOrg(await headers(pair.privateKey, "ES256"), options)).toBe(
      "ws_test0001",
    );
    expect(await gatewayTokenOrg(await headers(gatewayKey, "HS256"), options)).toBeNull();
    expect(await gatewayTokenOrg({}, options)).toBeNull();
  });

  it("signs a short-lived token for an app's own route with that app's key only", async () => {
    const token = await signAppToken({
      issuer: "test-gateway",
      gatewayKey,
      appName: "bookings",
      workspaceId: "ws_test0001",
      audience: "bookings:records",
      purpose: "records",
    });
    const { payload } = await jwtVerify(token, appKeyBytes(gatewayKey, "bookings"), {
      issuer: "test-gateway",
      audience: "bookings:records",
    });
    expect(payload).toMatchObject({
      orgId: "ws_test0001",
      actorId: "embody-publish",
      actorType: "system",
    });
    expect(payload.exp! - payload.iat!).toBe(60);
    await expect(jwtVerify(token, appKeyBytes(gatewayKey, "time-off"))).rejects.toThrow();
    await expect(jwtVerify(token, gatewayKey)).rejects.toThrow();
  });
});
