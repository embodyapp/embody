import { describe, expect, it } from "vitest";
import { readConfig, requireExplicitIssuer } from "../src/config.js";

const base = {
  GATEWAY_JWT_SECRET: "a".repeat(32),
  DEMO_WORKSPACE_ID: "ws_test00001",
  KANBAN_DATABASE_URL: "postgresql://localhost/a",
  CRM_DATABASE_URL: "postgresql://localhost/b",
  PLATFORM_DATABASE_URL: "postgresql://localhost/p",
};

it("requires the hosted settings and rejects the legacy env credential list", () => {
  expect(() => readConfig({})).toThrow();
  expect(readConfig(base)).toMatchObject({
    workspaceId: "ws_test00001",
    platformUrl: "postgresql://localhost/p",
  });
  expect(() => readConfig({ ...base, DEMO_WORKSPACE_ID: "demo" })).toThrow("DEMO_WORKSPACE_ID");
  expect(() => readConfig({ ...base, PLATFORM_DATABASE_URL: undefined })).toThrow(
    "PLATFORM_DATABASE_URL",
  );
  expect(() => readConfig({ ...base, GATEWAY_CREDENTIALS_JSON: "[]" })).toThrow("no longer used");
});

// P15-07: OAuth sign-in for chat clients (claude.ai custom connectors). See docs/gateway-oauth-upgrade-plan.md.
describe("OAuth sign-in settings", () => {
  const publicUrl = "https://gateway.example.com";
  const issuer = "https://example-tenant.authkit.app";
  const oauth = { ...base, GATEWAY_PUBLIC_URL: publicUrl, GATEWAY_OAUTH_ISSUER: issuer };

  it("is off when no issuer is configured, even with a public URL", () => {
    expect(readConfig(base).oauth).toBeUndefined();
    expect(readConfig({ ...base, GATEWAY_PUBLIC_URL: publicUrl }).oauth).toBeUndefined();
    expect(readConfig({ ...base, GATEWAY_OAUTH_ISSUER: "" }).oauth).toBeUndefined();
  });

  it("is on with an issuer and the public URL; the issuer is kept exactly, the URL loses a trailing slash", () => {
    expect(readConfig(oauth).oauth).toEqual({ publicUrl, issuer });
    expect(readConfig({ ...oauth, GATEWAY_PUBLIC_URL: `${publicUrl}/` }).oauth).toEqual({
      publicUrl,
      issuer,
    });
    // Members are stored per issuer string, so the issuer is never normalised.
    expect(readConfig({ ...oauth, GATEWAY_OAUTH_ISSUER: `${issuer}/` }).oauth?.issuer).toBe(
      `${issuer}/`,
    );
  });

  it("reads the optional JWKS URL and scopes (space separated)", () => {
    const config = readConfig({
      ...oauth,
      GATEWAY_OAUTH_JWKS_URL: `${issuer}/oauth2/jwks`,
      GATEWAY_OAUTH_SCOPES: " openid  email\tprofile offline_access ",
    });
    expect(config.oauth).toEqual({
      publicUrl,
      issuer,
      jwksUrl: `${issuer}/oauth2/jwks`,
      scopes: ["openid", "email", "profile", "offline_access"],
    });
    expect(
      readConfig({ ...oauth, GATEWAY_OAUTH_JWKS_URL: "", GATEWAY_OAUTH_SCOPES: "" }).oauth,
    ).toEqual({ publicUrl, issuer });
  });

  it("requires the public URL when an issuer is set", () => {
    expect(() => readConfig({ ...base, GATEWAY_OAUTH_ISSUER: issuer })).toThrow(
      "GATEWAY_PUBLIC_URL",
    );
  });

  it("rejects public URLs that are not an https origin (http only on loopback)", () => {
    for (const bad of [
      "gateway.example.com",
      "ftp://embody.example",
      "http://embody.example",
      `${publicUrl}/w/ws_test00001`,
      `${publicUrl}?a=1`,
      `${publicUrl}#x`,
      "https://user:pass@embody.example",
    ])
      expect(() => readConfig({ ...oauth, GATEWAY_PUBLIC_URL: bad }), bad).toThrow(
        "GATEWAY_PUBLIC_URL",
      );
    expect(
      readConfig({ ...oauth, GATEWAY_PUBLIC_URL: "http://127.0.0.1:8080" }).oauth?.publicUrl,
    ).toBe("http://127.0.0.1:8080");
    expect(
      readConfig({ ...oauth, GATEWAY_PUBLIC_URL: "http://localhost:8080/" }).oauth?.publicUrl,
    ).toBe("http://localhost:8080");
  });

  it("rejects an issuer or JWKS URL that is not https (http only on loopback)", () => {
    for (const bad of [
      "example-tenant.authkit.app",
      "http://example-tenant.authkit.app",
      "https://x.example/?q=1",
    ])
      expect(() => readConfig({ ...oauth, GATEWAY_OAUTH_ISSUER: bad }), bad).toThrow(
        "GATEWAY_OAUTH_ISSUER",
      );
    expect(
      readConfig({ ...oauth, GATEWAY_OAUTH_ISSUER: "http://127.0.0.1:9000" }).oauth?.issuer,
    ).toBe("http://127.0.0.1:9000");
    expect(() =>
      readConfig({ ...oauth, GATEWAY_OAUTH_JWKS_URL: "http://example-tenant.authkit.app/jwks" }),
    ).toThrow("GATEWAY_OAUTH_JWKS_URL");
  });
});

it("requires an explicit issuer for per-app services on Cloud Run, and always for Admin", () => {
  expect(() => requireExplicitIssuer({ K_SERVICE: "kanban-service" }, "kanban")).toThrow(
    "GATEWAY_JWT_ISSUER",
  );
  expect(() =>
    requireExplicitIssuer({ K_SERVICE: "crm-service", GATEWAY_JWT_ISSUER: " " }, "crm"),
  ).toThrow("GATEWAY_JWT_ISSUER");
  expect(() => requireExplicitIssuer({}, "admin")).toThrow("GATEWAY_JWT_ISSUER");
  expect(() =>
    requireExplicitIssuer({ K_SERVICE: "crm-service", GATEWAY_JWT_ISSUER: "test-gateway" }, "crm"),
  ).not.toThrow();
  expect(() =>
    requireExplicitIssuer({ GATEWAY_JWT_ISSUER: "test-gateway" }, "admin"),
  ).not.toThrow();
  // A local Kanban or CRM process may use the framework's generic default.
  expect(() => requireExplicitIssuer({}, "kanban")).not.toThrow();
});

describe("database CA", () => {
  const remote = {
    ...base,
    PLATFORM_DATABASE_URL: "postgresql://embody_platform_runtime:p@db.example.test:5432/postgres",
  };

  it("needs none for a loopback database, and keeps an explicit file", () => {
    expect(readConfig(base)).not.toHaveProperty("caFile");
    expect(readConfig({ ...base, DATABASE_CA_FILE: "/tmp/ca.pem" }).caFile).toBe("/tmp/ca.pem");
  });

  it("is required for any other database: a PEM path, or the system trust store", () => {
    expect(() => readConfig(remote)).toThrow("DATABASE_CA_FILE");
    expect(
      readConfig({ ...remote, DATABASE_CA_FILE: "/var/run/secrets/database-ca/ca.crt" }).caFile,
    ).toBe("/var/run/secrets/database-ca/ca.crt");
    expect(readConfig({ ...remote, DATABASE_CA_FILE: "system" })).not.toHaveProperty("caFile");
  });
});

describe("workspace call quota", () => {
  it("is unset by default so the store applies its 60 a minute", () => {
    expect(readConfig(base).callsPerMinute).toBeUndefined();
    expect(readConfig({ ...base, GATEWAY_CALLS_PER_MINUTE: " " }).callsPerMinute).toBeUndefined();
  });
  it("reads GATEWAY_CALLS_PER_MINUTE as a positive integer", () => {
    expect(readConfig({ ...base, GATEWAY_CALLS_PER_MINUTE: "240" }).callsPerMinute).toBe(240);
    for (const bad of ["0", "-5", "1.5", "many"])
      expect(() => readConfig({ ...base, GATEWAY_CALLS_PER_MINUTE: bad })).toThrow(
        "GATEWAY_CALLS_PER_MINUTE",
      );
  });
});
