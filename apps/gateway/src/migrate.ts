import { readFileSync } from "node:fs";
import { databaseCaFile } from "./config.js";
import { provisionPlatform } from "./provision.js";

// Platform schema migration, the gateway image's maintenance entry (`node dist/src/migrate.js`,
// for example as a one-off job). Never run by the serving gateway, whose role has table DML only.
//   PLATFORM_ADMIN_DATABASE_URL  a role that may create roles and schemas (the database administrator)
//   PLATFORM_RUNTIME_PASSWORD    password for a new embody_platform_runtime role (an existing role keeps its own)
//   DATABASE_CA_FILE             the database CA (PEM path, or `system`); required for a non-local database
// Idempotent: re-running it upgrades an existing platform schema additively. Prints no secret.
const adminUrl = process.env["PLATFORM_ADMIN_DATABASE_URL"];
const password = process.env["PLATFORM_RUNTIME_PASSWORD"];
try {
  if (!adminUrl || !/^postgres(ql)?:/.test(adminUrl))
    throw new Error("PLATFORM_ADMIN_DATABASE_URL is required");
  if (!password || password.length < 16)
    throw new Error("PLATFORM_RUNTIME_PASSWORD must contain at least 16 characters");
  const host = new URL(adminUrl).hostname;
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(host);
  const caFile = databaseCaFile(process.env, adminUrl);
  await provisionPlatform(
    {
      connectionString: adminUrl,
      connectionTimeoutMillis: 15_000,
      ssl: local
        ? false
        : { rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, "utf8") } : {}) },
    },
    password,
  );
  console.log("Platform schema ready; the runtime role has table DML only. No secret printed.");
} catch (error) {
  console.error(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
