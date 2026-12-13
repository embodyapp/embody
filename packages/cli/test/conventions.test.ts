import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, expect, it } from "vitest";
import { mcpClientConfig, runCli, runMcpConfig, workspaceApps } from "../src/index.js";

// App fixtures live inside this package so they resolve the workspace's built @embody packages.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const bin = join(packageRoot, "dist", "bin.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function fixture(): Promise<string> {
  const root = join(packageRoot, "temp", `conventions-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A declarative app: `embody.config.ts` plus one plugin file, imported with a `.js` specifier. */
async function writeApp(
  directory: string,
  name: string,
  options: { greeting?: string; config?: string } = {},
): Promise<void> {
  await mkdir(join(directory, "src"), { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: `@acme/${name}`, version: "1.2.3", type: "module" }),
  );
  await writeFile(
    join(directory, "embody.config.ts"),
    `import { defineApp } from "@embody/host";\nimport plugin from "./src/plugin.js";\n\nexport default defineApp({ plugins: [plugin]${options.config ?? ""} });\n`,
  );
  await writePlugin(directory, name, options.greeting ?? `hello ${name}`);
}

async function writePlugin(directory: string, id: string, greeting: string): Promise<void> {
  await writeFile(
    join(directory, "src", "plugin.ts"),
    `import { definePlugin, z } from "@embody/core";\n\nconst greeting: string = ${JSON.stringify(greeting)};\n\nexport default definePlugin({\n  id: "${id}",\n  version: "1.0.0",\n  actions: { ping: { effect: "read", input: z.object({}), handler: () => ({ greeting }) } },\n});\n`,
  );
}

interface Running {
  readonly child: ChildProcess;
  output(): string;
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<RegExpExecArray>;
  stop(): Promise<number | null>;
  exit(): Promise<number | null>;
}

function run(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Running {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: { ...process.env, NODE_ENV: "development", ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  const exited = once(child, "exit") as Promise<[number | null]>;
  const exit = async () => (await exited)[0];
  const running: Running = {
    child,
    output: () => output,
    async waitFor(pattern, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const match = pattern.exec(output);
        if (match) return match;
        if (child.exitCode !== null) throw new Error(`Exited early:\n${output}`);
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pattern}:\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    async stop() {
      if (child.exitCode === null) child.kill("SIGTERM");
      return exit();
    },
    exit,
  };
  cleanups.push(async () => {
    await running.stop();
  });
  return running;
}

it("embody start runs a TypeScript config with inferred app ID, version and database", async () => {
  const root = await fixture();
  await writeApp(root, "orders");
  const port = await freePort();
  const started = run(["start"], root, { PORT: String(port) });
  await started.waitFor(new RegExp(`http://127\\.0\\.0\\.1:${port}`));
  const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as unknown;
  expect(health).toMatchObject({ appId: "orders", version: "1.2.3", ready: true });
  expect((await stat(join(root, ".embody", "app.sqlite"))).isFile()).toBe(true);
  expect(await started.stop()).toBe(0);
});

it("embody dev loads embody.config.ts without a build and reloads edited plugin sources", async () => {
  const root = await fixture();
  const port = await freePort();
  await writeApp(root, "notes", { config: `, port: ${port}` });
  const dev = run(["dev"], root);
  await dev.waitFor(/Registered Tools:\n {2}notes\.ping/);
  const ping = async () =>
    (await (
      await fetch(`http://127.0.0.1:${port}/__inspector/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "notes.ping", input: {} }),
      })
    ).json()) as unknown;
  expect(await ping()).toEqual({ greeting: "hello notes" });
  expect((await stat(join(root, ".embody", "dev.sqlite"))).isFile()).toBe(true);
  await writePlugin(root, "notes", "edited");
  await dev.waitFor(/Embody Host running[\s\S]*Embody Host running/);
  expect(await ping()).toEqual({ greeting: "edited" });
  expect(await dev.stop()).toBe(0);
});

it("embody dev at a workspace root serves every app behind a local gateway with generated credentials", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "pnpm-workspace.yaml"),
    "packages:\n  - 'apps/*'\n  - \"!apps/ignored\"\n",
  );
  const [gatewayPort, notesPort] = [await freePort(), await freePort()];
  await writeApp(join(root, "apps", "notes"), "notes", { config: `, port: ${notesPort}` });
  await writeApp(join(root, "apps", "tasks"), "tasks", {
    config: `, port: ${await freePort()}, sqlitePath: "data/tasks.sqlite"`,
  });
  // A plugin ID that differs from the app ID: the owner needs both scopes.
  await writePlugin(join(root, "apps", "tasks"), "todo", "hello tasks");
  await writeApp(join(root, "apps", "ignored"), "ignored");
  await mkdir(join(root, "apps", "not-an-app"));
  expect(await workspaceApps(root)).toEqual([
    join(root, "apps", "notes", "embody.config.ts"),
    join(root, "apps", "tasks", "embody.config.ts"),
  ]);

  const dev = run(["dev", "--port", String(gatewayPort)], root);
  await dev.waitFor(/CLI credentials/);
  expect(dev.output()).toContain(`notes            http://127.0.0.1:${notesPort}`);
  const credentialsPath = join(root, ".embody", "dev-cli.env");
  expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);
  const credentials = await readFile(credentialsPath, "utf8");
  const token = /EMBODY_TOKEN='([a-f0-9]{64})'/.exec(credentials)?.[1];
  expect(credentials).toContain(`EMBODY_GATEWAY_URL='http://127.0.0.1:${gatewayPort}'`);
  expect(token).toBeDefined();
  expect(dev.output()).not.toContain(token!);
  expect(await readFile(join(root, ".embody", ".gitignore"), "utf8")).toBe("*\n");
  // Separate databases per app; a declared sqlitePath resolves against the app directory.
  expect((await stat(join(root, "apps", "notes", ".embody", "dev.sqlite"))).isFile()).toBe(true);
  expect((await stat(join(root, "apps", "tasks", "data", "tasks.sqlite"))).isFile()).toBe(true);

  // The CLI reaches both apps through the gateway with the generated owner credential.
  const cache = join(root, "cache");
  const cli = async (args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(args, {
      env: {
        EMBODY_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}`,
        EMBODY_TOKEN: token!,
        EMBODY_CACHE_DIR: cache,
        EMBODY_CONFIG: join(root, "missing.json"),
      },
      io: {
        stdin: process.stdin,
        stdout: { write: (chunk: string) => ((stdout += chunk), true) } as never,
        stderr: { write: (chunk: string) => ((stderr += chunk), true) } as never,
      },
    });
    return { code, stdout, stderr };
  };
  expect(await cli(["apps", "list", "--output", "json"])).toMatchObject({ code: 0 });
  expect(JSON.parse((await cli(["apps", "list", "--output", "json"])).stdout)).toEqual(
    expect.arrayContaining(["notes", "tasks"]),
  );
  expect(JSON.parse((await cli(["tasks", "ping", "--output", "json"])).stdout)).toEqual({
    greeting: "hello tasks",
  });

  // An MCP client started from `embody mcp-config` output reads the rotating credential itself.
  let configText = "";
  expect(
    await runMcpConfig(["claude-code", "--dir", root], {
      stdout: { write: (chunk: string) => ((configText += chunk), true) } as never,
      stderr: { write: () => true } as never,
    }),
  ).toBe(0);
  expect(configText).not.toContain(token!);
  const server = (
    JSON.parse(configText) as {
      mcpServers: { embody: { command: string; args: string[] } };
    }
  ).mcpServers.embody;
  expect(server.command).toBe(process.execPath);
  expect(server.args.slice(1)).toEqual(["mcp", "--dev", root]);
  // Under the test runner this module is the TypeScript source; launch the built CLI instead.
  expect(server.args[0]).toMatch(/bin\.js$/);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: server.command,
      args: [bin, ...server.args.slice(1)],
      stderr: "ignore",
    }),
  );
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["notes__notes_ping", "tasks__todo_ping"]));
    const result = await client.callTool({ name: "notes__notes_ping", arguments: {} });
    expect(JSON.stringify(result.content)).toContain("hello notes");

    // Editing one app's plugin restarts only that app; the gateway keeps routing to it.
    await writePlugin(join(root, "apps", "notes"), "notes", "reloaded");
    await dev.waitFor(/Reloaded notes/);
    expect(JSON.parse((await cli(["notes", "ping", "--output", "json"])).stdout)).toEqual({
      greeting: "reloaded",
    });
  } finally {
    await client.close();
  }
  expect(await dev.stop()).toBe(0);
});

it("embody dev rejects two workspace apps with the same app ID", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
  await writeApp(join(root, "apps", "a"), "same");
  await writeApp(join(root, "apps", "b"), "same");
  const dev = run(["dev", "--port", String(await freePort())], root);
  expect(await dev.exit()).toBe(1);
  expect(dev.output()).toContain('share the app ID "same"');
});

it("embody mcp-config prints stdio configs without credentials for each supported client", async () => {
  const options = { root: "/work/space", command: "/bin/node", script: "/cli/bin.js" };
  const args = ["/cli/bin.js", "mcp", "--dev", "/work/space"];
  expect(JSON.parse(mcpClientConfig({ ...options, client: "claude-desktop" }).text)).toEqual({
    mcpServers: { embody: { command: "/bin/node", args } },
  });
  expect(JSON.parse(mcpClientConfig({ ...options, client: "cursor", name: "local" }).text)).toEqual(
    { mcpServers: { local: { command: "/bin/node", args } } },
  );
  expect(JSON.parse(mcpClientConfig({ ...options, client: "vscode" }).text)).toEqual({
    servers: { embody: { type: "stdio", command: "/bin/node", args } },
  });
  expect(mcpClientConfig({ ...options, client: "codex" }).text).toBe(
    '[mcp_servers.embody]\ncommand = "/bin/node"\nargs = ["/cli/bin.js", "mcp", "--dev", "/work/space"]\n',
  );
  expect(() => mcpClientConfig({ ...options, client: "codex", name: "bad name" })).toThrow(
    /--name/,
  );
  let stderr = "";
  const io = {
    stdout: { write: () => true } as never,
    stderr: { write: (chunk: string) => ((stderr += chunk), true) } as never,
  };
  expect(await runMcpConfig(["unknown-client"], io)).toBe(2);
  expect(stderr).toContain("claude-code|claude-desktop|codex|cursor|vscode");
});

it("embody build bundles custom views into hash-pinned HTML, and hosts refuse unbuilt ones", async () => {
  const root = await fixture();
  await writeApp(root, "viewer");
  await writeFile(
    join(root, "src", "board.mjs"),
    'document.querySelector("main").textContent = "Board ready";\n',
  );
  await writeFile(
    join(root, "embody.config.ts"),
    `import { definePlugin, z } from "@embody/core";\nimport { defineApp } from "@embody/host";\nimport { bundledView } from "@embody/genui";\nimport plugin from "./src/plugin.js";\n\nexport default {\n  ...defineApp({ plugins: [plugin] }),\n  genui: {\n    views: { board: bundledView({ entry: new URL("./src/board.mjs", import.meta.url), version: "1.0.0", props: z.object({}), fallback: "text", title: "Board", css: "main { color: rebeccapurple }" }) },\n    actions: {},\n  },\n};\n`,
  );
  const unbuilt = run(["start"], root, { PORT: "0" });
  await unbuilt.waitFor(/not bundled yet; run embody build/);
  expect(await unbuilt.exit()).toBe(1);

  const build = run(["build"], root);
  expect(await build.exit()).toBe(0);
  expect(build.output()).toContain("board");
  const html = await readFile(join(root, "dist", "views", "src-board.html"), "utf8");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
  const digest = (await import("node:crypto")).createHash("sha256").update(script).digest("base64");
  expect(html).toContain(`script-src 'sha256-${digest}'`);
  expect(script).toContain("Board ready");
  expect(html).toContain("<style>main { color: rebeccapurple }</style></head>");
  expect(html).toContain("font-src data:");
  expect(await readFile(join(root, "dist", "views", "THIRD-PARTY-LICENSES.txt"), "utf8")).not.toBe(
    "",
  );
});

it("embody test runs the conformance checks generated from an app's declarations", async () => {
  const root = await fixture();
  await writeApp(root, "deals");
  await writeFile(
    join(root, "src", "plugin.ts"),
    `import { definePlugin, z } from "@embody/core";\n\nexport default definePlugin({\n  id: "deals",\n  version: "1.0.0",\n  entities: {\n    deal: {\n      schema: z.object({ name: z.string().min(1), stage: z.enum(["open", "won", "lost"]).default("open"), lossReason: z.string().nullable().default(null) }),\n      states: { field: "stage", transitions: { open: ["won", "lost"], won: [], lost: ["open"] }, initial: ["open"], requires: { lost: ["lossReason"] } },\n    },\n  },\n});\n`,
  );
  const passing = run(["test"], root);
  expect(await passing.exit()).toBe(0);
  expect(passing.output()).toMatch(/deals: \d+ passed, 0 failed/);
  // A hook that contradicts the declared transitions is reported.
  await writeFile(
    join(root, "src", "plugin.ts"),
    (await readFile(join(root, "src", "plugin.ts"), "utf8")).replace(
      "  entities: {",
      '  hooks: { "deals.deal.beforeUpdate": () => { throw new Error("Deals are frozen"); } },\n  entities: {',
    ),
  );
  const failing = run(["test"], root);
  expect(await failing.exit()).toBe(1);
  expect(failing.output()).toContain("FAIL deals.deal states: open → won is allowed");
});

it("embody check counts non-declarative lines, flags duplicate hooks and enforces budgets", async () => {
  const root = await fixture();
  await writeApp(root, "crm");
  await writeFile(
    join(root, "src", "plugin.ts"),
    `import { definePlugin, z } from "@embody/core";\n\nexport default definePlugin({\n  id: "crm",\n  version: "1.0.0",\n  entities: {\n    account: { schema: z.object({ name: z.string() }) },\n    contact: { schema: z.object({ accountId: z.string(), name: z.string() }) },\n  },\n  hooks: {\n    "crm.contact.beforeCreate": async (payload, ctx) => {\n      const { data } = payload as { data: { accountId: string } };\n      await ctx.entities["account"]!.get(data.accountId);\n    },\n  },\n});\n`,
  );
  await writeFile(join(root, "src", "theme.css"), "main {\n  color: red;\n}\n");
  await writeFile(join(root, "src", "plugin.test.ts"), "throw new Error('tests do not count');\n");
  const report = run(["check", "--json"], root);
  expect(await report.exit()).toBe(0);
  const [app] = JSON.parse(report.output()) as {
    appId: string;
    lines: number;
    files: { path: string; lines: number }[];
    duplicates: { hook: string; suggestion: string }[];
  }[];
  expect(app!.appId).toBe("crm");
  expect(app!.files).toEqual(
    expect.arrayContaining([
      { path: join("src", "plugin.ts"), lines: 4 },
      { path: join("src", "theme.css"), lines: 3 },
    ]),
  );
  expect(app!.files.some((file) => file.path.includes("test"))).toBe(false);
  expect(app!.duplicates).toEqual([
    expect.objectContaining({
      hook: "crm.contact.beforeCreate",
      suggestion: expect.stringContaining("declare it with ref()") as string,
    }),
  ]);
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as object;
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ ...packageJson, embody: { check: { budget: 5 } } }),
  );
  const over = run(["check"], root);
  expect(await over.exit()).toBe(1);
  expect(over.output()).toContain("crm: 7 non-declarative lines (budget 5, OVER)");
});

it("the CLI loads optional tooling on demand, so its other commands start without it", async () => {
  const { readdir } = await import("node:fs/promises");
  const dist = join(packageRoot, "dist");
  const imported = new Set<string>();
  for (const file of (await readdir(dist)).filter((name) => name.endsWith(".js")))
    for (const match of (await readFile(join(dist, file), "utf8")).matchAll(
      /^import [^;]*? from "([^.][^"]*)";/gms,
    ))
      imported.add(
        match[1]!
          .split("/")
          .slice(0, match[1]!.startsWith("@") ? 2 : 1)
          .join("/"),
      );
  for (const lazy of ["@embody/testing", "@embody/gateway", "typescript", "esbuild"])
    expect(imported).not.toContain(lazy);
});

it("startLocalGateway overrides an app's port and database without touching its own", async () => {
  const root = await fixture();
  const declared = await freePort();
  await writeApp(join(root, "apps", "notes"), "notes", { config: `, port: ${declared}` });
  const [gatewayPort, port] = [await freePort(), await freePort()];
  const database = join(root, "override.sqlite");
  const script = join(root, "start.mjs");
  await writeFile(
    script,
    `import { startLocalGateway } from ${JSON.stringify(join(packageRoot, "dist", "index.js"))};\n` +
      `const gateway = await startLocalGateway({ configs: [${JSON.stringify(join(root, "apps", "notes", "embody.config.ts"))}], gatewayPort: ${gatewayPort}, overrides: { notes: { port: ${port}, sqlitePath: ${JSON.stringify(database)} } } });\n` +
      `console.log(JSON.stringify(gateway.apps));\nawait gateway.stop();\n`,
  );
  const child = spawn(process.execPath, [script], { cwd: root });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  const [code] = (await once(child, "exit")) as [number];
  expect(code, output).toBe(0);
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual([
    expect.objectContaining({
      appId: "notes",
      url: `http://127.0.0.1:${port}`,
      sqlitePath: database,
    }),
  ]);
  expect((await stat(database)).isFile()).toBe(true);
  await expect(stat(join(root, "apps", "notes", ".embody", "dev.sqlite"))).rejects.toThrow();
});
