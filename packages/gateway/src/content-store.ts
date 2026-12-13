import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** `sha256:<hex>` of bytes. */
export const sha256Digest = (bytes: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/**
 * Content-addressed store: specs, bundles and manifests are kept once, by digest, and never
 * change. Locally a directory (`sha256/ab/<hex>`); in a cloud the same layout in a bucket.
 * Release-log rows keep the digest, not the bytes. (Not the build `ArtifactStore`, which tracks
 * M11 build artifacts in the platform database.)
 */
export interface ContentStore {
  put(bytes: string | Uint8Array): Promise<{ digest: string; uri: string }>;
  get(digest: string): Promise<Buffer | null>;
  /** Deletes blobs not in `keep` and older than `olderThanMs`. Returns the digests deleted. */
  sweep(keep: ReadonlySet<string>, olderThanMs: number): Promise<string[]>;
}
const hex = (digest: string) => {
  const match = /^sha256:([a-f0-9]{64})$/.exec(digest);
  if (!match) throw new Error("Invalid digest");
  return match[1]!;
};
export function fileContentStore(root: string): ContentStore {
  const path = (digest: string) => {
    const h = hex(digest);
    return join(root, "sha256", h.slice(0, 2), h);
  };
  return {
    async put(bytes) {
      const digest = sha256Digest(bytes);
      const file = path(digest);
      await mkdir(join(file, ".."), { recursive: true });
      try {
        await stat(file);
      } catch {
        await writeFile(`${file}.tmp`, bytes, { mode: 0o600 });
        await rename(`${file}.tmp`, file);
      }
      return { digest, uri: `blob://${digest.replace(":", "/")}` };
    },
    async get(digest) {
      try {
        return await readFile(path(digest));
      } catch {
        return null;
      }
    },
    async sweep(keep, olderThanMs) {
      const removed: string[] = [];
      const base = join(root, "sha256");
      let prefixes: string[] = [];
      try {
        prefixes = await readdir(base);
      } catch {
        return removed;
      }
      for (const prefix of prefixes)
        for (const name of await readdir(join(base, prefix))) {
          if (!/^[a-f0-9]{64}$/.test(name)) continue;
          const digest = `sha256:${name}`;
          if (keep.has(digest)) continue;
          const info = await stat(join(base, prefix, name));
          if (Date.now() - info.mtimeMs < olderThanMs) continue;
          await rm(join(base, prefix, name), { force: true });
          removed.push(digest);
        }
      return removed;
    },
  };
}

/**
 * Digest of a built app's directory (every file's relative path and bytes, sorted), so a release
 * changes exactly when the code that runs changes.
 */
export async function treeDigest(dir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (
        entry.isFile() &&
        !entry.name.endsWith(".map") &&
        !entry.name.endsWith(".tsbuildinfo")
      )
        files.push(full);
    }
  };
  await walk(dir);
  const hash = createHash("sha256");
  for (const file of files.map((f) => relative(dir, f).split(sep).join("/")).sort()) {
    hash
      .update(file)
      .update("\0")
      .update(await readFile(join(dir, file)))
      .update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}
