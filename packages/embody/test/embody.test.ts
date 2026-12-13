import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import * as embody from "../src/index.js";
import * as cli from "../src/cli.js";
import * as testing from "../src/testing.js";
import * as plugins from "../src/plugins.js";

it("re-exports core, host and GenUI from one entry point", () => {
  for (const name of ["definePlugin", "z", "defineApp", "runApp", "defineView"])
    expect(embody).toHaveProperty(name);
  expect(testing).toHaveProperty("createTestHarness");
  expect(cli).toHaveProperty("startApp");
  expect(plugins).toHaveProperty("comments");
});

it("re-exports each GenUI subpath for browser bundles", async () => {
  const document = await import("embody/genui/document");
  const payload = await import("embody/genui/payload");
  expect(document).toHaveProperty("parseGenUiDocument");
  expect(payload).toHaveProperty("resolveGenUiPayload");
});

it("ships the embody command", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      new URL("../bin/embody.js", import.meta.url).pathname,
      "mcp-config",
      "cursor",
      "--dir",
      "/tmp",
    ],
    { encoding: "utf8" },
  );
  expect(JSON.parse(stdout)).toMatchObject({
    mcpServers: { embody: { args: expect.arrayContaining(["mcp", "--dev", "/tmp"]) } },
  });
});
