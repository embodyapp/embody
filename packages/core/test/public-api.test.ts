import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("built public API", () => {
  it("is consumable through package exports under Node ESM", () => {
    const root = resolve(import.meta.dirname, "..");
    // Build into a throwaway copy of the package, never into packages/core/dist.
    // Other suites in the same Vitest run spawn child processes that import the
    // shared dist; tsc rewrites files in place, so a rebuild there lets those
    // children load half-written modules (missing-export SyntaxErrors).
    const directory = mkdtempSync(join(tmpdir(), "embody-core-public-api-"));
    try {
      const packageDirectory = join(directory, "node_modules", "@embody", "core");
      mkdirSync(packageDirectory, { recursive: true });
      copyFileSync(join(root, "package.json"), join(packageDirectory, "package.json"));
      symlinkSync(
        realpathSync(join(root, "node_modules", "zod")),
        join(directory, "node_modules", "zod"),
        "dir",
      );
      execFileSync(process.execPath, [
        resolve(root, "../../node_modules/typescript/bin/tsc"),
        "-p",
        resolve(root, "tsconfig.build.json"),
        "--outDir",
        join(packageDirectory, "dist"),
      ]);
      const script = join(directory, "index.mjs");
      copyFileSync(resolve(root, "../../test/fixtures/core-consumer/index.mjs"), script);

      expect(execFileSync(process.execPath, [script], { encoding: "utf8" })).toBe(
        "email/sendBatch\n",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
