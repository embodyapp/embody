// The gateway service's PostgreSQL suites (apps/gateway, `test:postgres`) with zero skips allowed:
// operator provisioning, the hosted workspace gateway over a real platform store, and the upgrade
// of an older platform schema. They create roles and drop/create schemas, so they need their own
// disposable server: EMBODY_GATEWAY_TEST_DATABASE_URL is that server's administrator URL (loopback).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, evidence, main, requireVariables, runVitest } from "./verification.mjs";

await main("gateway-service", async () => {
  requireVariables(["EMBODY_GATEWAY_TEST_DATABASE_URL"]);
  const directory = await mkdtemp(join(tmpdir(), "embody-gateway-service-report-"));
  try {
    command("pnpm", ["--filter", "@embody/app-gateway...", "build"]);
    const report = join(directory, "tests.json");
    const counts = await runVitest(
      "pnpm",
      [
        "--filter",
        "@embody/app-gateway",
        "test:postgres",
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${report}`,
      ],
      report,
      { ...process.env, EMBODY_GATEWAY_POSTGRES_REQUIRED: "true" },
    );
    await evidence("gateway-service", "passed", counts);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
