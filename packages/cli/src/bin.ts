#!/usr/bin/env node
import { relative, resolve } from "node:path";
import {
  findConfig,
  isWorkspaceRoot,
  locateConfig,
  readDevCredentials,
  runCli,
  runMcpConfig,
  runWorkspaceDev,
  startApp,
  startMcpBridge,
  startMcpProxy,
  watchDevServer,
} from "./index.js";
import { nearestWorkspace } from "./mcp-config.js";
import { buildViews, describeBuilt } from "./build.js";
import { createAppHost } from "@embody/host";
import { START_SQLITE_PATH } from "./start.js";
import { writeDockerfile } from "./dockerfile.js";
import { previewView, readFixtures } from "./preview.js";
import { writeFile } from "node:fs/promises";
import { loadApp } from "./config.js";
import { budgetOf, checkApp, formatCheck, type CheckReport } from "./check.js";
import { workspaceApps } from "./workspace.js";
import { compileManifest } from "@embody/core";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

async function waitForAbort(): Promise<void> {
  if (controller.signal.aborted) return;
  await new Promise<void>((resolve) =>
    controller.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}
const message = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;
const DEV_USAGE = "Usage: embody dev [config|dir] [--gateway] [--port <gateway port>]";

/** `embody dev`: one app with the inspector, or a workspace's apps behind a local gateway. */
async function dev(args: readonly string[]): Promise<number> {
  let target: string | undefined;
  let gateway = false;
  let port: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--gateway") gateway = true;
    else if (arg === "--port") {
      port = Number(args[index + 1]);
      index += 1;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        console.error(DEV_USAGE);
        return 2;
      }
    } else if (arg === "--help") {
      console.error(DEV_USAGE);
      return 0;
    } else if (!arg.startsWith("--") && target === undefined) target = arg;
    else {
      console.error(DEV_USAGE);
      return 2;
    }
  }
  const directory = resolve(target ?? ".");
  const workspace =
    !/\.(m?[jt]s)$/.test(directory) &&
    (await findConfig(directory)) === undefined &&
    (await isWorkspaceRoot(directory));
  if (workspace || gateway) {
    try {
      const running = await runWorkspaceDev(directory, {
        ...(workspace ? {} : { configs: [await locateConfig(target)] }),
        ...(port === undefined ? {} : { gatewayPort: port }),
        onError: (error) => console.error(message(error, "Development reload failed")),
      });
      await waitForAbort();
      await running.stop();
      return 0;
    } catch (error) {
      console.error(message(error, "Unable to start the local gateway"));
      return 1;
    }
  }
  if (port !== undefined) {
    console.error("--port applies to the local gateway (a workspace root or --gateway)");
    return 2;
  }
  const watcher = watchDevServer(
    target,
    (server) => {
      console.log(`Embody Host running on ${server.url}`);
      console.log(`Dev Inspector: ${server.url}/__inspector`);
      console.log("Registered Tools:");
      for (const name of server.targets) console.log(`  ${name}`);
    },
    (error) => console.error(message(error, "Development reload failed")),
  );
  await waitForAbort();
  await watcher.close();
  return 0;
}

/** `embody mcp --url <endpoint> [--token <token>]` or `embody mcp --dev [workspace]`. */
async function mcp(args: readonly string[]): Promise<number> {
  const usage =
    "Usage: embody mcp --url <endpoint> [--token <token>] | embody mcp --dev [workspace]";
  if (args.length === 1 && args[0] === "--help") {
    console.error(usage);
    return 0;
  }
  if (args[0] === "--dev") {
    if (args.length > 2) {
      console.error(usage);
      return 2;
    }
    try {
      const root = args[1] ? resolve(args[1]) : await nearestWorkspace(process.cwd());
      const credentials = await readDevCredentials(root);
      const proxy = await startMcpProxy({
        url: new URL("/mcp", credentials.gatewayUrl),
        token: credentials.token,
      });
      await waitForAbort();
      await proxy.close();
      return 0;
    } catch (error) {
      console.error(message(error, "Unable to connect to the local gateway"));
      return 1;
    }
  }
  let urlValue: string | undefined;
  let token = process.env["EMBODY_TOKEN"];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if ((flag !== "--url" && flag !== "--token") || !value || value.startsWith("--")) {
      console.error(usage);
      return 2;
    }
    if (flag === "--url") urlValue = value;
    else token = value;
  }
  if (!urlValue) {
    console.error(usage);
    return 2;
  }
  try {
    const bridge = await startMcpBridge({ url: new URL(urlValue), ...(token ? { token } : {}) });
    await waitForAbort();
    await bridge.close();
    return 0;
  } catch (error) {
    console.error(message(error, "Unable to start MCP bridge"));
    return 1;
  }
}

/** `embody start [config|dir]`: runs the app host until SIGINT or SIGTERM. */
async function start(args: readonly string[]): Promise<number> {
  if (args.length > 1 || args[0]?.startsWith("--")) {
    console.error("Usage: embody start [config|dir]");
    return args[0] === "--help" ? 0 : 2;
  }
  try {
    const runtime = await startApp(args[0], { handleSignals: false });
    await waitForAbort();
    await runtime.stop();
    return 0;
  } catch (error) {
    console.error(message(error, "Unable to start the app"));
    return 1;
  }
}

/** `embody build [config|dir]`: bundles the app's custom views and writes its Dockerfile. */
async function build(args: readonly string[]): Promise<number> {
  const dockerfile = !args.includes("--no-dockerfile");
  const rest = args.filter((arg) => arg !== "--no-dockerfile");
  if (rest.length > 1 || rest[0]?.startsWith("--")) {
    console.error("Usage: embody build [config|dir] [--no-dockerfile]");
    return rest[0] === "--help" ? 0 : 2;
  }
  try {
    const app = await loadApp(await locateConfig(rest[0]));
    const built = await buildViews(app);
    console.log(
      built.length === 0
        ? "No bundled views to build."
        : `Built ${built.length} view${built.length === 1 ? "" : "s"}:\n${describeBuilt(built, app.directory)}`,
    );
    if (dockerfile) {
      const written = await writeDockerfile(app.directory, app.port);
      const name = relative(app.directory, written.path);
      console.log(
        written.status === "kept"
          ? `${name} exists and was not generated by embody build; left unchanged.`
          : written.status === "written"
            ? `Wrote ${name}.`
            : `${name} is up to date.`,
      );
    }
    return 0;
  } catch (error) {
    console.error(message(error, "Build failed"));
    return 1;
  }
}

/**
 * `embody migrate [config|dir] [--org <id>]`: gives records written before the app declared
 * `concurrency`, `archivable`, `ordered` or `history` the fields those declarations own.
 */
async function migrate(args: readonly string[]): Promise<number> {
  const usage = "Usage: embody migrate [config|dir] [--org <organization id>]";
  let org: string | undefined;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help") {
      console.error(usage);
      return 0;
    }
    if (arg === "--org" && args[index + 1] !== undefined) {
      org = args[index + 1];
      index += 1;
    } else if (arg.startsWith("--")) {
      console.error(usage);
      return 2;
    } else positional.push(arg);
  }
  if (positional.length > 1) {
    console.error(usage);
    return 2;
  }
  try {
    const app = await loadApp(await locateConfig(positional[0]), {
      defaultSqlitePath: START_SQLITE_PATH,
    });
    // The same storage `embody start` opens: DATABASE_URL, else the app's SQLite file.
    const runtime = await createAppHost(app);
    try {
      // Single-tenant apps use their workspace as the organization; local runs use "local".
      const orgId = org ?? process.env["EMBODY_WORKSPACE_ID"] ?? "local";
      const report = await runtime.kernel.backfillEntities(orgId);
      const lines = Object.entries(report).map(
        ([target, counts]) => `${target}: ${counts.scanned} records, ${counts.updated} updated`,
      );
      console.log(
        lines.length === 0
          ? "Nothing to migrate: no entity declares server-owned fields."
          : `${app.appId} (organization ${orgId}):\n${lines.map((line) => `  ${line}`).join("\n")}`,
      );
    } finally {
      await runtime.stop();
    }
    return 0;
  } catch (error) {
    console.error(message(error, "Migration failed"));
    return 1;
  }
}

/** `embody preview <view>`: renders a view against fixture data on a throwaway database. */
async function preview(args: readonly string[]): Promise<number> {
  const usage =
    "Usage: embody preview <view> [--app <config|dir>] [--fixtures <file>] [--input <json>] [--format text|html|json] [--out <file>]";
  const values = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help") {
      console.error(usage);
      return 0;
    }
    if (arg.startsWith("--")) {
      const value = args[index + 1];
      if (!["--app", "--fixtures", "--input", "--format", "--out"].includes(arg) || !value) {
        console.error(usage);
        return 2;
      }
      values.set(arg, value);
      index += 1;
    } else positional.push(arg);
  }
  const format = values.get("--format") ?? "text";
  if (positional.length !== 1 || !["text", "html", "json"].includes(format)) {
    console.error(usage);
    return 2;
  }
  try {
    const app = await loadApp(await locateConfig(values.get("--app")));
    const input = values.has("--input")
      ? (JSON.parse(values.get("--input")!) as Record<string, unknown>)
      : undefined;
    const result = await previewView(app, {
      view: positional[0]!,
      fixtures: await readFixtures(app, values.get("--fixtures")),
      ...(input === undefined ? {} : { input }),
    });
    const output =
      format === "html"
        ? result.html
        : format === "json"
          ? `${JSON.stringify(result.props, null, 2)}\n`
          : result.text;
    const out = values.get("--out");
    if (out === undefined) process.stdout.write(output);
    else {
      await writeFile(resolve(out), output);
      console.log(`Wrote ${out}`);
    }
    return 0;
  } catch (error) {
    console.error(message(error, "Preview failed"));
    return 1;
  }
}

/** `embody test [config|dir]`: runs the conformance checks generated from declarations. */
async function test(args: readonly string[]): Promise<number> {
  const verbose = args.includes("--verbose");
  const rest = args.filter((arg) => arg !== "--verbose");
  if (rest.length > 1 || rest[0]?.startsWith("--")) {
    console.error("Usage: embody test [config|dir] [--verbose]");
    return rest[0] === "--help" ? 0 : 2;
  }
  try {
    const app = await loadApp(await locateConfig(rest[0]));
    // Loaded only for this command, so the CLI's other commands never depend on it.
    const { runConformance } = await import("@embody/testing");
    const report = await runConformance(app.plugins);
    for (const result of report.results)
      if (result.status !== "pass" || verbose)
        console.log(
          `${result.status === "pass" ? "ok  " : result.status === "fail" ? "FAIL" : "skip"} ${result.name}${result.detail ? `: ${result.detail}` : ""}`,
        );
    console.log(
      `${app.appId}: ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`,
    );
    return report.failed > 0 ? 1 : 0;
  } catch (error) {
    console.error(message(error, "Conformance run failed"));
    return 1;
  }
}

/** `embody check [config|dir] [--json]`: non-declarative lines, duplicate hooks and budgets. */
async function check(args: readonly string[]): Promise<number> {
  const json = args.includes("--json");
  const rest = args.filter((arg) => arg !== "--json");
  if (rest.length > 1 || rest[0]?.startsWith("--")) {
    console.error("Usage: embody check [config|dir] [--json]");
    return rest[0] === "--help" ? 0 : 2;
  }
  try {
    const directory = resolve(rest[0] ?? ".");
    const configs =
      !/\.(m?[jt]s)$/.test(directory) &&
      (await findConfig(directory)) === undefined &&
      (await isWorkspaceRoot(directory))
        ? await workspaceApps(directory)
        : [await locateConfig(rest[0])];
    const reports: CheckReport[] = [];
    for (const config of configs) {
      const app = await loadApp(config);
      const budget = await budgetOf(app.directory);
      reports.push(
        await checkApp({
          appId: app.appId,
          directory: app.directory,
          manifest: compileManifest(app.plugins),
          ...(budget === undefined ? {} : { budget }),
        }),
      );
    }
    console.log(json ? JSON.stringify(reports, null, 2) : reports.map(formatCheck).join("\n\n"));
    return reports.some((report) => report.overBudget) ? 1 : 0;
  } catch (error) {
    console.error(message(error, "Check failed"));
    return 1;
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === "dev") process.exitCode = await dev(rest);
else if (command === "start") process.exitCode = await start(rest);
else if (command === "build") process.exitCode = await build(rest);
else if (command === "migrate") process.exitCode = await migrate(rest);
else if (command === "preview") process.exitCode = await preview(rest);
else if (command === "test") process.exitCode = await test(rest);
else if (command === "check") process.exitCode = await check(rest);
else if (command === "mcp" && rest[0] !== "setup") process.exitCode = await mcp(rest);
else if (command === "mcp-config")
  process.exitCode = await runMcpConfig(rest, { stdout: process.stdout, stderr: process.stderr });
else process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
