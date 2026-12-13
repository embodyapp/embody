// The deployment target and the operator's deploy env file. This repository is public, so no
// project, region, service, identity or registry is hardcoded: each comes from the environment or,
// when unset there, from the env file (GATEWAY_ENV_FILE, default apps/gateway/deploy/.env.deploy,
// never committed). .env.example lists the names.
import { chmod, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { parseEnv } from "node:util";

export const envFile =
  process.env.GATEWAY_ENV_FILE ?? fileURLToPath(new URL("./.env.deploy", import.meta.url));

/** The env file's values (empty when it does not exist yet). */
export async function readEnvFile(path = envFile) {
  try {
    return parseEnv(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

/** Rewrites the env file (mode 0600) with `values`; refuses values it cannot quote. */
export async function writeEnvFile(values, path = envFile) {
  const lines = Object.entries(values).map(([key, value]) => {
    if (String(value).includes("'")) throw new Error(`${key} contains an unsupported quote`);
    return `${key}='${value}'`;
  });
  await writeFile(path, lines.join("\n") + "\n", { mode: 0o600 });
  await chmod(path, 0o600);
}

/** Returns a reader that fails clearly when a setting is missing (environment first, then the file). */
export function settings(fileEnv, path = envFile) {
  return (key) => {
    const value = (process.env[key] ?? fileEnv[key] ?? "").trim();
    if (!value)
      throw new Error(
        `Missing ${key}: set it in the environment or in ${path} (see apps/gateway/deploy/.env.example)`,
      );
    return value;
  };
}

/** A regular expression source that matches `value` literally. */
export const literal = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const isLoopback = (url) =>
  ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
