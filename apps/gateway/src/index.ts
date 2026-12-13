// The gateway process. GATEWAY_PROFILE picks what it runs:
//   hosted     the workspace gateway service (./hosted.ts): credentials, catalog, releases and OAuth
//              members in the Postgres platform store; apps are reached only through the catalog.
//              The gateway image (apps/gateway/Dockerfile) sets this profile.
//   reference  (default) the reference/e2e gateway behind `pnpm gateway:dev` and the e2e compose
//              stack (./reference.ts): an in-memory registry with example identities.
//   mvp        the MVP platform gateway the M05 qualification fixture deploys (./reference.ts).
const profile = process.env["GATEWAY_PROFILE"] ?? "reference";
if (profile === "hosted") await import("./hosted.js");
else await import("./reference.js");
