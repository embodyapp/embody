// Framework registry for the build recipe: serves the bundled @embody tarballs (and the
// unscoped `embody` umbrella), on loopback, for the trusted fetch step. Every other package
// comes from the public registry with lockfile integrity. A lockfile pinned to any other
// framework build fails integrity checks.
//
// By default only the @embody scope is pointed here, and nothing else is served. With
// `proxy: true` (recipe v2, where the unscoped `embody` name cannot be routed by scope) this
// registry is pnpm's default registry and forwards every request it does not serve to the
// public registry unchanged.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const { Buffer, URL, fetch } = globalThis;

const UPSTREAM = "https://registry.npmjs.org";
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;

async function forward(request, response) {
  const chunks = [];
  let size = 0;
  if (request.method !== "GET" && request.method !== "HEAD")
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) return void response.writeHead(413).end();
      chunks.push(chunk);
    }
  const headers = {};
  for (const name of ["accept", "content-type", "user-agent"])
    if (request.headers[name]) headers[name] = request.headers[name];
  // Only the path travels: the upstream host is fixed.
  const upstream = await fetch(`${UPSTREAM}${request.url ?? "/"}`, {
    method: request.method,
    headers,
    ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    redirect: "follow",
  });
  const bytes = Buffer.from(await upstream.arrayBuffer());
  response
    .writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
    })
    .end(bytes);
}

/** `framework` entries: { name, version, integrity, file } with `file` relative to `dir`. */
export async function startFrameworkRegistry(dir, framework, options = {}) {
  const byName = new Map(framework.map((p) => [p.name, p]));
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://registry.invalid");
      const path = decodeURIComponent(url.pathname).replace(/^\//, "");
      const tarball =
        /^((?:@embody\/)?[a-z0-9-]+)\/-\/[a-z0-9-]+-(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)\.tgz$/.exec(
          path,
        );
      if (request.method === "GET" && tarball && byName.has(tarball[1])) {
        const pkg = byName.get(tarball[1]);
        if (pkg.version !== tarball[2]) return void response.writeHead(404).end();
        const bytes = await readFile(join(dir, pkg.file));
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
        return;
      }
      const pkg = byName.get(path);
      if (request.method === "GET" && pkg) {
        const base = `http://${request.headers.host}`;
        const body = {
          name: pkg.name,
          "dist-tags": { latest: pkg.version },
          versions: {
            [pkg.version]: {
              ...pkg.manifest,
              name: pkg.name,
              version: pkg.version,
              dist: {
                integrity: pkg.integrity,
                tarball: `${base}/${pkg.name}/-/${pkg.name.replace(/^@embody\//, "")}-${pkg.version}.tgz`,
              },
            },
          },
        };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
        return;
      }
      // The framework is served from the bundle or not at all, never from the public registry.
      if (options.proxy && !/^(@embody\/|embody(\/|$))/.test(path))
        return forward(request, response);
      response.writeHead(404).end();
    })().catch(() => response.writeHead(500).end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
