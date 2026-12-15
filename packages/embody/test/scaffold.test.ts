import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApp } from "create-embody-app";
import { afterEach, expect, it } from "vitest";

// The generated app gets this package as its installed `embody` dependency.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const cleanups: string[] = [];
afterEach(async () =>
  Promise.all(cleanups.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
);

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

it("a scaffolded app type-checks and runs with embody start, with no entry file or build", async () => {
  const destination = join(packageRoot, "temp", `scaffold-${randomUUID()}`, "starter-app");
  cleanups.push(join(destination, ".."));
  const app = await createApp({ name: "starter-app", destination, noInstall: true });
  await mkdir(join(app.directory, "node_modules"));
  await symlink(packageRoot, join(app.directory, "node_modules", "embody"), "dir");
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  await promisify(execFile)(process.execPath, [tsc, "-p", join(app.directory, "tsconfig.json")]);

  const port = await freePort();
  const child = spawn(process.execPath, [join(packageRoot, "bin", "embody.js"), "start"], {
    cwd: app.directory,
    env: { ...process.env, NODE_ENV: "development", PORT: String(port) },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  const exited = once(child, "exit") as Promise<[number | null]>;
  try {
    const deadline = Date.now() + 15_000;
    while (!output.includes(`127.0.0.1:${port}`)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(output);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as unknown;
    expect(health).toMatchObject({ appId: "starter-app", version: "0.1.0", ready: true });
  } finally {
    child.kill("SIGTERM");
  }
  expect((await exited)[0]).toBe(0);
  // Type-checking plus a cold `embody start` outruns vitest's 5 s default on loaded CI runners.
}, 60_000);
