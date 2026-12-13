// Operator tool for P15-07 OAuth members: add, list and revoke people by email.
//
//   node apps/gateway/deploy/members.mjs add    --workspace <workspace> --email a@b.c --app <app id> [--app …] [--role app-caller]
//   node apps/gateway/deploy/members.mjs list   --workspace <workspace>
//   node apps/gateway/deploy/members.mjs revoke --workspace <workspace> --email a@b.c
//
// `add` without --app grants the apps in MEMBER_DEFAULT_APPS (comma-separated catalog app ids), if
// set. Reads PLATFORM_DATABASE_URL, GATEWAY_OAUTH_ISSUER and DATABASE_CA_FILE from the deploy env
// file (GATEWAY_ENV_FILE); the issuer must be the exact string the gateway runs with. Uses the
// platform runtime role (it has DML on the member table); no admin password. Never prints
// subjects or tokens.
import { openPlatformStore } from "@embody/gateway";
import { databaseCaFile, runMembersCommand } from "../dist/src/service.js";
import { readEnvFile } from "./deploy-target.mjs";

const env = { ...(await readEnvFile()), ...process.env };
let store;
try {
  for (const key of ["PLATFORM_DATABASE_URL", "GATEWAY_OAUTH_ISSUER"])
    if (!env[key]) throw new Error(`${key} is missing from the env file`);
  const argv = process.argv.slice(2);
  const defaults = (env.MEMBER_DEFAULT_APPS ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (argv[0] === "add" && !argv.includes("--app"))
    for (const app of defaults) argv.push("--app", app);
  store = await openPlatformStore(
    env.PLATFORM_DATABASE_URL,
    databaseCaFile(env, env.PLATFORM_DATABASE_URL),
    {
      allowPrivateEndpoints: false,
    },
  );
  await runMembersCommand(argv, {
    store,
    issuer: env.GATEWAY_OAUTH_ISSUER,
    print: (line) => console.log(line),
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await store?.close();
}
