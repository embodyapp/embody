import { dirname, resolve } from "node:path";
import { cliScript } from "./config.js";
import { isWorkspaceRoot } from "./workspace.js";

/** MCP clients `embody mcp-config` prints configuration for. */
export const MCP_CLIENTS = ["claude-code", "claude-desktop", "codex", "cursor", "vscode"] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

export const MCP_CONFIG_USAGE = `Usage: embody mcp-config <${MCP_CLIENTS.join("|")}> [--dir <workspace>] [--name <server>]`;

export interface McpConfigOptions {
  readonly client: McpClient;
  /** The workspace whose `embody dev` the client connects to. */
  readonly root: string;
  /** Server name in the client's config. Default `embody`. */
  readonly name?: string;
  /** Command and script that start the CLI. Default: this Node and this CLI's script. */
  readonly command?: string;
  readonly script?: string;
}

/** Where each client keeps its MCP configuration, for the printed hint. */
const LOCATIONS: Readonly<Record<McpClient, string>> = {
  "claude-code": "Save as .mcp.json in your project (or merge into it).",
  "claude-desktop":
    "Merge into claude_desktop_config.json (Settings → Developer → Edit Config), then restart Claude Desktop.",
  codex: "Append to ~/.codex/config.toml.",
  cursor: "Save as .cursor/mcp.json in your project (or ~/.cursor/mcp.json).",
  vscode: "Save as .vscode/mcp.json in your project.",
};

/**
 * The client configuration that launches `embody mcp --dev <root>`: a stdio server that reads the
 * workspace's rotating local credential at launch, so the config itself holds no secret.
 */
export function mcpClientConfig(options: McpConfigOptions): { text: string; hint: string } {
  const name = options.name ?? "embody";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name))
    throw new Error("--name must be letters, digits, '-' or '_'");
  const command = options.command ?? process.execPath;
  const args = [options.script ?? cliScript(), "mcp", "--dev", resolve(options.root)];
  const hint = `${LOCATIONS[options.client]} Keep \`embody dev\` running at ${resolve(options.root)}; the config holds no credential.`;
  if (options.client === "codex") {
    const toml = (value: string) => JSON.stringify(value);
    return {
      text: `[mcp_servers.${name}]\ncommand = ${toml(command)}\nargs = [${args.map(toml).join(", ")}]\n`,
      hint,
    };
  }
  const server = { command, args };
  const config =
    options.client === "vscode"
      ? { servers: { [name]: { type: "stdio", ...server } } }
      : {
          mcpServers: {
            [name]: options.client === "claude-code" ? { type: "stdio", ...server } : server,
          },
        };
  return { text: `${JSON.stringify(config, null, 2)}\n`, hint };
}

/** The nearest workspace root at or above `start`, else `start` itself. */
export async function nearestWorkspace(start: string): Promise<string> {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (await isWorkspaceRoot(directory)) return directory;
    if (dirname(directory) === directory) return resolve(start);
  }
}

/** `embody mcp-config <client> [--dir <workspace>] [--name <server>]`. */
export async function runMcpConfig(
  argv: readonly string[],
  io: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream },
): Promise<number> {
  const [client, ...rest] = argv;
  const values: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!;
    const value = rest[index + 1];
    if ((flag !== "--dir" && flag !== "--name") || !value || value.startsWith("--")) {
      io.stderr.write(`${MCP_CONFIG_USAGE}\n`);
      return 2;
    }
    values[flag.slice(2)] = value;
  }
  if (!MCP_CLIENTS.includes(client as McpClient)) {
    io.stderr.write(`${MCP_CONFIG_USAGE}\n`);
    return client === "--help" ? 0 : 2;
  }
  try {
    const root = values["dir"] ? resolve(values["dir"]) : await nearestWorkspace(process.cwd());
    const { text, hint } = mcpClientConfig({
      client: client as McpClient,
      root,
      ...(values["name"] ? { name: values["name"] } : {}),
    });
    io.stdout.write(text);
    io.stderr.write(`${hint}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : "Invalid options"}\n`);
    return 2;
  }
}
