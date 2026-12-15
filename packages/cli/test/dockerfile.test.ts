import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { GENERATED_DOCKERFILE_MARKER, generateDockerfile } from "../src/index.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const bin = join(packageRoot, "dist", "bin.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("generates an npm Dockerfile that installs, bundles views and runs embody start", () => {
  const dockerfile = generateDockerfile({ packageManager: "npm", lockfile: true });
  expect(dockerfile.startsWith(GENERATED_DOCKERFILE_MARKER)).toBe(true);
  expect(dockerfile).toContain("FROM node:24-alpine");
  expect(dockerfile).toContain("RUN npm ci");
  expect(dockerfile).toContain("RUN npx embody build --no-dockerfile");
  expect(dockerfile).toContain("RUN npm prune --omit=dev");
  expect(dockerfile).toContain("USER node");
  expect(dockerfile).toContain("EXPOSE 8080");
  expect(dockerfile).toContain('CMD ["node_modules/.bin/embody", "start"]');
  expect(dockerfile).toContain("/health");
});

it("falls back to npm install without a lockfile and honors pnpm and the app's port", () => {
  expect(generateDockerfile({ packageManager: "npm", lockfile: false })).toContain(
    "RUN npm install",
  );
  const pnpm = generateDockerfile({ packageManager: "pnpm", lockfile: true, port: 9090 });
  expect(pnpm).toContain("corepack enable");
  expect(pnpm).toContain("pnpm install --frozen-lockfile");
  expect(pnpm).toContain("pnpm prune --prod");
  expect(pnpm).toContain("EXPOSE 9090");
  expect(pnpm).toContain("127.0.0.1:9090/health");
});

it("keeps the image deterministic and rejects an unsupported node major", () => {
  expect(generateDockerfile({ packageManager: "npm", lockfile: true })).toBe(
    generateDockerfile({ packageManager: "npm", lockfile: true }),
  );
  expect(() =>
    generateDockerfile({ packageManager: "npm", lockfile: true, nodeMajor: 18 }),
  ).toThrow(/Node 22/);
});

async function app(files: Record<string, string> = {}): Promise<string> {
  const root = join(packageRoot, "temp", `docker-${randomUUID()}`);
  await mkdir(join(root, "src"), { recursive: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "@acme/docs",
      version: "1.0.0",
      type: "module",
      engines: { node: "^22.18.0 || ^24.0.0" },
    }),
  );
  await writeFile(
    join(root, "embody.config.ts"),
    'import { defineApp } from "@embody/host";\nimport plugin from "./src/plugin.js";\n\nexport default defineApp({ plugins: [plugin], port: 9191 });\n',
  );
  await writeFile(
    join(root, "src", "plugin.ts"),
    'import { definePlugin, z } from "@embody/core";\nexport default definePlugin({ id: "docs", version: "1.0.0", actions: { ping: { effect: "read", input: z.object({}), handler: () => ({}) } } });\n',
  );
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return root;
}

async function build(cwd: string, args: readonly string[] = []) {
  const child = spawn(process.execPath, [bin, "build", ...args], { cwd });
  let out = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (out += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  return { code, out };
}

it("embody build writes a Dockerfile and .dockerignore even when there are no views", async () => {
  const root = await app({ "package-lock.json": "{}" });
  const result = await build(root);
  expect(result.code).toBe(0);
  expect(result.out).toContain("Dockerfile");
  const dockerfile = await readFile(join(root, "Dockerfile"), "utf8");
  expect(dockerfile).toContain(GENERATED_DOCKERFILE_MARKER);
  expect(dockerfile).toContain("RUN npm ci");
  expect(dockerfile).toContain("EXPOSE 9191");
  expect(await readFile(join(root, ".dockerignore"), "utf8")).toContain("node_modules");
  // Running again is a no-op that keeps the file byte-identical.
  expect((await build(root)).code).toBe(0);
  expect(await readFile(join(root, "Dockerfile"), "utf8")).toBe(dockerfile);
});

it("embody build uses pnpm for a pnpm lockfile and never overwrites a hand-written Dockerfile", async () => {
  const pnpmRoot = await app({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
  expect((await build(pnpmRoot)).code).toBe(0);
  expect(await readFile(join(pnpmRoot, "Dockerfile"), "utf8")).toContain(
    "pnpm install --frozen-lockfile",
  );

  const custom = await app({ Dockerfile: "FROM scratch\n" });
  const result = await build(custom);
  expect(result.code).toBe(0);
  expect(result.out).toMatch(/Dockerfile.*not generated/);
  expect(await readFile(join(custom, "Dockerfile"), "utf8")).toBe("FROM scratch\n");
});

it("embody build --no-dockerfile skips the Dockerfile", async () => {
  const root = await app();
  const result = await build(root, ["--no-dockerfile"]);
  expect(result.code).toBe(0);
  await expect(readFile(join(root, "Dockerfile"), "utf8")).rejects.toThrow();
});
