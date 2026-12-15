import { expect, it } from "vitest";
import { runtimeVariables } from "../src/deploy-env.js";

const required = {
  DEMO_WORKSPACE_ID: "ws_test00001",
  PLATFORM_DATABASE_URL: "postgresql://embody_platform_runtime:p@db.example:6543/postgres",
  GATEWAY_JWT_SECRET: "k".repeat(64),
  GATEWAY_JWT_ISSUER: "test-gateway",
};
// The platform database is not on loopback, so its CA is part of the runtime configuration.
const ca = { DATABASE_CA_FILE: "/var/run/secrets/database-ca/ca.crt" };
// Other values that live in the same hosted env file and must never reach the gateway's secret.
const unrelated = {
  DEMO_OWNER_TOKEN: "owner-token",
  DEMO_AGENT_TOKEN: "agent-token",
  ADMIN_CONSOLE_TOKEN: "console",
  PLATFORM_DATABASE_PASSWORD: "p",
  ADMIN_DATABASE_URL: "postgresql://a",
  ADMIN_DATABASE_PASSWORD: "a",
  EMBODY_GATEWAY_URL: "https://gateway.example.com/w/ws_test00001",
  KANBAN_DATABASE_URL: "postgresql://k",
};
const oauth = {
  GATEWAY_PUBLIC_URL: "https://gateway.example.com",
  GATEWAY_OAUTH_ISSUER: "https://example-tenant.authkit.app",
};

it("uploads only the gateway variables (OAuth off when no issuer is set)", () => {
  expect(runtimeVariables({ ...required, ...ca, ...unrelated })).toEqual({ ...required, ...ca });
});

it("includes the OAuth variables that are set, and only those", () => {
  expect(runtimeVariables({ ...required, ...ca, ...unrelated, ...oauth })).toEqual({
    ...required,
    ...ca,
    ...oauth,
  });
  const full = {
    ...oauth,
    GATEWAY_OAUTH_JWKS_URL: "https://example-tenant.authkit.app/oauth2/jwks",
    GATEWAY_OAUTH_SCOPES: "openid email",
  };
  expect(runtimeVariables({ ...required, ...ca, ...full })).toEqual({
    ...required,
    ...ca,
    ...full,
  });
  // Empty values are left out rather than uploaded.
  expect(runtimeVariables({ ...required, ...ca, ...oauth, GATEWAY_OAUTH_SCOPES: "" })).toEqual({
    ...required,
    ...ca,
    ...oauth,
  });
});

it("refuses a missing required variable, naming it", () => {
  for (const key of Object.keys(required) as (keyof typeof required)[])
    expect(() => runtimeVariables({ ...required, ...ca, [key]: undefined }), key).toThrow(key);
});

it("validates the selected configuration before anything is uploaded", () => {
  expect(() =>
    runtimeVariables({ ...required, ...ca, GATEWAY_OAUTH_ISSUER: oauth.GATEWAY_OAUTH_ISSUER }),
  ).toThrow("GATEWAY_PUBLIC_URL");
  expect(() =>
    runtimeVariables({
      ...required,
      ...ca,
      ...oauth,
      GATEWAY_OAUTH_ISSUER: "http://example-tenant.authkit.app",
    }),
  ).toThrow("GATEWAY_OAUTH_ISSUER");
  expect(() => runtimeVariables({ ...required, ...ca, GATEWAY_JWT_SECRET: "short" })).toThrow(
    "GATEWAY_JWT_SECRET",
  );
  // A non-local platform database without its CA is refused before anything is uploaded.
  expect(() => runtimeVariables(required)).toThrow("DATABASE_CA_FILE");
});

it("uploads the call quota when set and validates it", () => {
  expect(runtimeVariables({ ...required, ...ca, GATEWAY_CALLS_PER_MINUTE: "240" })).toEqual({
    ...required,
    ...ca,
    GATEWAY_CALLS_PER_MINUTE: "240",
  });
  expect(() => runtimeVariables({ ...required, ...ca, GATEWAY_CALLS_PER_MINUTE: "0" })).toThrow(
    "GATEWAY_CALLS_PER_MINUTE",
  );
});
