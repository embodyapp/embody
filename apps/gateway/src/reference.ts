import {
  createGateway,
  createWorkspaceGateway,
  PostgresGatewayStore,
  GatewayRegistry,
  AuthChain,
  apiKeyProvider,
  hashApiKey,
  hostedSigningIdentity,
  cloudRunInvocationToken,
  structuredLogger,
  type GatewayTokenOptions,
} from "@embody/gateway";
import type { Principal } from "@embody/core";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required gateway environment variable: ${name}`);
  return value;
};
// The reference/e2e gateway (`reference`, the default) and the MVP platform gateway that the M05
// qualification fixture deploys (`mvp`; it was called `hosted` before the hosted workspace gateway
// moved into this app, see ./hosted.ts). Selected by ./index.ts.
const profile = process.env["GATEWAY_PROFILE"] ?? "reference";
const token =
  profile === "mvp"
    ? await hostedSigningIdentity({
        issuer: required("GATEWAY_JWT_ISSUER"),
        kid: required("GATEWAY_JWT_KID"),
        privateKeyPem: required("GATEWAY_JWT_PRIVATE_KEY"),
        publicKeys: (
          JSON.parse(required("GATEWAY_JWT_PUBLIC_JWKS")) as NonNullable<
            GatewayTokenOptions["publicJwks"]
          >
        ).keys,
      })
    : {
        issuer: process.env["GATEWAY_JWT_ISSUER"] ?? "embody-e2e-gateway",
        key: new TextEncoder().encode(required("GATEWAY_JWT_SECRET")),
      };
const environment =
  process.env["NODE_ENV"] === "production" ? ("production" as const) : ("development" as const);
function referenceGateway() {
  const principal: Principal = {
    orgId: process.env["E2E_ORG_ID"] ?? "e2e-org",
    actorId: process.env["E2E_ACTOR_ID"] ?? "e2e-agent",
    actorType: "agent",
    roles: ["developer"],
    scopes: (process.env["E2E_SCOPES"] ?? "kanban:*,email:*").split(",").filter(Boolean),
  };
  const apiKey = required("GATEWAY_API_KEY");
  const secondApiKey = process.env["E2E_SECOND_API_KEY"];
  const registry = new GatewayRegistry({
    allowPrivateEndpoints: true,
    ttlMs: Number(process.env["GATEWAY_REGISTRY_TTL_MS"] ?? 90_000),
    credentials: {
      kanban: required("KANBAN_REGISTRATION_SECRET"),
      email: required("EMAIL_REGISTRATION_SECRET"),
    },
  });
  const app = createGateway({
    registry,
    token,
    environment,
    auth: new AuthChain([
      apiKeyProvider([
        { id: "primary", hash: hashApiKey(apiKey), principal },
        ...(secondApiKey
          ? [
              {
                id: "other-org",
                hash: hashApiKey(secondApiKey),
                principal: {
                  ...principal,
                  orgId: "e2e-other-org",
                  actorId: "other-agent",
                  scopes: ["kanban:*"],
                },
              },
            ]
          : []),
      ]),
    ]),
  });
  app.get("/health", () => ({ live: true, registeredApps: registry.snapshot().length }));
  return app;
}
if (profile !== "reference" && profile !== "mvp") throw new Error("Unknown GATEWAY_PROFILE");
const store =
  profile === "mvp"
    ? new PostgresGatewayStore(required("GATEWAY_PLATFORM_DATABASE_URL"))
    : undefined;
// OAuth sign-in for chat clients is on only when an issuer is configured (mvp profile only).
const oauthIssuer = process.env["GATEWAY_OAUTH_ISSUER"];
const oauth = oauthIssuer
  ? {
      publicUrl: required("GATEWAY_PUBLIC_URL"),
      issuer: oauthIssuer,
      ...(process.env["GATEWAY_OAUTH_JWKS_URL"]
        ? { jwksUrl: process.env["GATEWAY_OAUTH_JWKS_URL"] }
        : {}),
      ...(process.env["GATEWAY_OAUTH_SCOPES"]
        ? { scopes: process.env["GATEWAY_OAUTH_SCOPES"].split(/\s+/).filter(Boolean) }
        : {}),
    }
  : undefined;
const app = store
  ? createWorkspaceGateway({
      store,
      token,
      environment,
      invocationToken: cloudRunInvocationToken({
        serviceAccountEmail: required("GATEWAY_SERVICE_ACCOUNT_EMAIL"),
      }),
      // Request, error and audit lines for Cloud Logging, labelled by request, workspace and app.
      log: structuredLogger({
        component: "gateway",
        ...(process.env["EMBODY_GCP_PROJECT"]
          ? { project: process.env["EMBODY_GCP_PROJECT"] }
          : {}),
      }),
      ...(oauth ? { oauth } : {}),
    })
  : referenceGateway();
if (store) app.addHook("onClose", () => store.close());
if (process.env["EMBODY_M05_REVISION_PROBE"] === "true") {
  app.addHook("onRequest", (_request, reply, done) => {
    reply.raw.setHeader("x-embody-gateway-revision", required("K_REVISION"));
    done();
  });
}
// No auto-migration or credential bootstrap as runtime; provision separately with maintenance authority.
const port = Number(process.env["PORT"] ?? 4000);
const address = await app.listen({ port, host: process.env["HOST"] ?? "0.0.0.0" });
console.log(`Gateway listening at ${address} (${profile})`);
const close = () => void app.close();
process.once("SIGINT", close);
process.once("SIGTERM", close);
