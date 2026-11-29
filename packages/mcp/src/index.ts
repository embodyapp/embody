import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  McpError,
  ErrorCode,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  stableStringify,
  type ActionManifest,
  type AppManifest,
  type ProgressUpdate,
  type ViewManifest,
} from "@embody/core";
import { createHash } from "node:crypto";
import { getUiCapability, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { genUiResourceIntegrity, type GenUiResourceDefinition } from "@embody/genui";

export const MCP_PROTOCOL_VERSION = "2025-11-25";

export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}
export interface McpCatalogEntry {
  readonly appId: string;
  readonly target: string;
  readonly tool: McpTool;
  readonly view?: ViewManifest;
  readonly generation?: string;
}
export type McpExecutionEvent =
  | { readonly type: "progress"; readonly update: ProgressUpdate }
  | { readonly type: "result"; readonly value: unknown; readonly requestId?: string }
  | ({ readonly type: "error" } & McpErrorDetails);

/** Public, already-sanitized error information relayed to MCP clients. */
export interface McpErrorDetails {
  readonly message: string;
  /** Embody error code, e.g. `HOOK_VETO` or `VALIDATION_ERROR`. */
  readonly code?: string;
  readonly requestId?: string;
  readonly details?: readonly {
    readonly path: readonly (string | number)[];
    readonly message: string;
  }[];
  readonly retryAfterSeconds?: number;
}

/** Maps canonical dotted targets to MCP-safe, stable snake-case names. */
export function mcpTargetName(target: string): string {
  return target
    .split(".")
    .map((part) =>
      part
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toLowerCase(),
    )
    .join("_");
}

function tool(name: string, action: ActionManifest): McpTool {
  return {
    name,
    ...(action.description === undefined ? {} : { description: action.description }),
    inputSchema: action.inputSchema,
  };
}

/** Builds a catalog and rejects lossy name mappings before any tool is exposed. */
export function createMcpCatalog(
  apps: readonly {
    readonly appId: string;
    readonly manifest: AppManifest;
    readonly generation?: string;
  }[],
  scopedAppId?: string,
): readonly McpCatalogEntry[] {
  const entries: McpCatalogEntry[] = [];
  const names = new Set<string>();
  for (const app of apps) {
    if (scopedAppId !== undefined && app.appId !== scopedAppId) continue;
    for (const [target, action] of Object.entries(app.manifest.actions).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const mapped = mcpTargetName(target);
      const name = scopedAppId === undefined ? `${app.appId}__${mapped}` : mapped;
      if (names.has(name)) throw new Error(`MCP tool name collision: ${name}`);
      names.add(name);
      const view =
        action.presentation === undefined
          ? undefined
          : app.manifest.views?.[action.presentation.view];
      if (
        action.presentation !== undefined &&
        (view === undefined || !view.resourceUri.startsWith(`ui://${app.appId}/`))
      )
        throw new Error("MCP presentation binding is invalid");
      entries.push({
        appId: app.appId,
        target,
        tool: tool(name, action),
        ...(view === undefined
          ? {}
          : {
              view,
              generation:
                app.generation ??
                createHash("sha256").update(stableStringify(app.manifest)).digest("hex"),
            }),
      });
    }
  }
  return entries;
}

export function mcpError(message = "Tool execution failed"): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
/**
 * Builds an informative tool error: the message, one line per validation issue and a retry
 * hint, with the error code and request ID in `_meta` for programmatic clients.
 */
export function mcpErrorResult(error: McpErrorDetails): CallToolResult {
  const lines = [error.message];
  for (const issue of error.details ?? [])
    lines.push(`- ${issue.path.length > 0 ? issue.path.join(".") : "(input)"}: ${issue.message}`);
  if (error.retryAfterSeconds !== undefined)
    lines.push(`Retry after ${error.retryAfterSeconds} seconds.`);
  if (error.code === "INTERNAL_ERROR" && error.requestId !== undefined)
    lines.push(`Request ID: ${error.requestId}`);
  const meta = {
    ...(error.code === undefined ? {} : { "embody/errorCode": error.code }),
    ...(error.requestId === undefined ? {} : { "embody/requestId": error.requestId }),
  };
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    isError: true,
    ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }),
  };
}
export function mcpResult(value: unknown, requestId?: string): CallToolResult {
  return {
    ...(requestId === undefined ? {} : { _meta: { "embody/requestId": requestId } }),
    content: [{ type: "text", text: JSON.stringify(value) }],
    // MCP structured content must be an object. Keep text for older/plain clients and
    // preserve primitive/array results without inventing an incompatible wrapper.
    ...(value !== null && typeof value === "object" && !Array.isArray(value)
      ? { structuredContent: value as Record<string, unknown> }
      : {}),
  };
}
function structured(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

export interface McpHttpOptions<TContext> {
  /** Stateless requests need no replica-local session; recommended behind load balancers. */
  readonly sessionMode?: "stateful" | "stateless";
  /** Audit a rejected call without exposing entries omitted from the caller's catalog. */
  readonly rejectTool?: (context: TContext, name: string, scopedAppId?: string) => McpErrorDetails;
  /** Trusted static provider; resources are checked against the pinned manifest integrity. */
  readonly readResource?: (
    context: TContext,
    entry: McpCatalogEntry,
    signal: AbortSignal,
  ) => Promise<GenUiResourceDefinition>;
  readonly catalog: (context: TContext, scopedAppId?: string) => readonly McpCatalogEntry[];
  readonly execute: (
    context: TContext,
    entry: McpCatalogEntry,
    input: unknown,
    signal: AbortSignal,
  ) => AsyncIterable<McpExecutionEvent>;
}
export interface McpHttpRequest<TContext> {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly body?: unknown;
  readonly scopedAppId?: string;
  readonly identity: string;
  readonly context: TContext;
}
interface Session<TContext> {
  readonly server: Server;
  readonly transport: StreamableHTTPServerTransport;
  readonly identity: string;
  readonly scopedAppId?: string;
  context: TContext;
  readonly catalog: readonly McpCatalogEntry[];
}

/** Official-SDK Streamable HTTP adapter; stateful sessions pin identity and endpoint. */
export class McpHttpHandler<TContext> {
  private readonly sessions = new Map<string, Session<TContext>>();
  private readonly activeStateless = new Map<
    Server,
    {
      response: ServerResponse;
      close: () => Promise<void>;
    }
  >();
  private closing: Promise<void> | undefined;
  public constructor(private readonly options: McpHttpOptions<TContext>) {}

  public async handle(input: McpHttpRequest<TContext>): Promise<void> {
    if (this.closing) {
      if (!input.response.destroyed)
        this.jsonError(input.response, 503, -32_000, "MCP handler is shutting down");
      return;
    }
    const header = input.request.headers["mcp-session-id"];
    const sessionId = typeof header === "string" ? header : undefined;
    const stateless = this.options.sessionMode === "stateless";
    if (stateless && (input.response.destroyed || input.request.socket.destroyed)) return;
    if (stateless && input.request.method !== "POST") {
      input.response.writeHead(405, { allow: "POST" });
      input.response.end();
      return;
    }
    if (stateless && sessionId !== undefined) {
      this.jsonError(input.response, 400, -32_000, "Stateless MCP does not accept session IDs");
      return;
    }
    if (sessionId !== undefined) {
      const session = this.sessions.get(sessionId);
      if (
        !session ||
        session.identity !== input.identity ||
        session.scopedAppId !== input.scopedAppId
      ) {
        this.jsonError(input.response, 404, -32_001, "Session not found");
        return;
      }
      session.context = input.context;
      await session.transport.handleRequest(input.request, input.response, input.body);
      return;
    }
    const message = input.body as { method?: unknown } | undefined;
    if (!stateless && (input.request.method !== "POST" || message?.method !== "initialize")) {
      this.jsonError(input.response, 400, -32_000, "MCP session ID is required");
      return;
    }
    const transport = new StreamableHTTPServerTransport(
      stateless ? {} : { sessionIdGenerator: randomUUID },
    );
    const server = new Server(
      { name: "embody", version: "0.0.0" },
      {
        capabilities: {
          tools: { listChanged: !stateless },
          ...(this.options.readResource === undefined ? {} : { resources: {} }),
        },
      },
    );
    const session: Session<TContext> = {
      server,
      transport,
      identity: input.identity,
      ...(input.scopedAppId === undefined ? {} : { scopedAppId: input.scopedAppId }),
      context: input.context,
      catalog: structuredClone(this.options.catalog(input.context, input.scopedAppId)),
    };
    const supportsApps = () => {
      // ext-apps 1.7.5 narrows the SDK's optional extensions property under exactOptionalPropertyTypes.
      const { extensions, ...capabilities } = server.getClientCapabilities() ?? {};
      const capability: unknown = getUiCapability({
        ...capabilities,
        ...(extensions === undefined ? {} : { extensions }),
      });
      if (capability === null || typeof capability !== "object" || !("mimeTypes" in capability))
        return false;
      const mimeTypes: unknown = capability.mimeTypes;
      return (
        this.options.readResource !== undefined &&
        Array.isArray(mimeTypes) &&
        mimeTypes.length <= 16 &&
        mimeTypes.every(
          (mimeType: unknown) => typeof mimeType === "string" && mimeType.length <= 128,
        ) &&
        mimeTypes.includes(RESOURCE_MIME_TYPE)
      );
    };
    const pinned = (entry: McpCatalogEntry) =>
      session.catalog.some(
        (original) =>
          original.appId === entry.appId &&
          original.target === entry.target &&
          original.generation === entry.generation &&
          original.view?.integrity === entry.view?.integrity &&
          original.view?.resourceUri === entry.view?.resourceUri,
      );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.options.catalog(session.context, session.scopedAppId).map((entry) =>
        supportsApps() && entry.view !== undefined && pinned(entry)
          ? {
              ...entry.tool,
              _meta: {
                ui: { resourceUri: entry.view.resourceUri, visibility: ["model", "app"] },
              },
            }
          : entry.tool,
      ),
    }));
    if (this.options.readResource !== undefined) {
      server.setRequestHandler(ListResourcesRequestSchema, () => ({
        resources: supportsApps()
          ? [
              ...new Map(
                this.options
                  .catalog(session.context, session.scopedAppId)
                  .filter((entry) => entry.view !== undefined && pinned(entry))
                  .map((entry) => [
                    entry.view!.resourceUri,
                    {
                      uri: entry.view!.resourceUri,
                      name: entry.view!.id,
                      mimeType: RESOURCE_MIME_TYPE,
                    },
                  ]),
              ).values(),
            ]
          : [],
      }));
      server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
        const chosen = supportsApps()
          ? this.options
              .catalog(session.context, session.scopedAppId)
              .find(
                (candidate) =>
                  candidate.view?.resourceUri === request.params.uri && pinned(candidate),
              )
          : undefined;
        if (!chosen || !chosen.view)
          throw new McpError(ErrorCode.InvalidParams, "Resource not found or unavailable");
        const entry = structuredClone(chosen);
        try {
          const provided = await this.options.readResource!(session.context, entry, extra.signal);
          const metadata = provided.metadata;
          const resource = structuredClone({
            text: provided.text,
            ...(provided.mimeType === undefined ? {} : { mimeType: provided.mimeType }),
            ...(metadata === undefined ? {} : { metadata }),
          });
          const current = this.options
            .catalog(session.context, session.scopedAppId)
            .find(
              (candidate) =>
                candidate.appId === entry.appId &&
                candidate.target === entry.target &&
                candidate.generation === entry.generation &&
                candidate.view?.resourceUri === entry.view!.resourceUri &&
                candidate.view.integrity === entry.view!.integrity &&
                pinned(candidate),
            );
          if (
            !current ||
            extra.signal.aborted ||
            genUiResourceIntegrity(resource) !== entry.view!.integrity
          )
            throw new Error();
          return {
            contents: [
              {
                uri: entry.view!.resourceUri,
                mimeType: RESOURCE_MIME_TYPE,
                text: resource.text,
                ...(resource.metadata === undefined ? {} : { _meta: { ui: resource.metadata } }),
              },
            ],
          };
        } catch {
          throw new McpError(ErrorCode.InvalidParams, "Resource not found or unavailable");
        }
      });
    }
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const entry = this.options
        .catalog(session.context, session.scopedAppId)
        .find((candidate) => candidate.tool.name === request.params.name);
      if (!entry) {
        const error = this.options.rejectTool?.(
          session.context,
          request.params.name,
          session.scopedAppId,
        );
        return error ? mcpErrorResult(error) : mcpError("Tool not found or no longer authorized");
      }
      let terminal: CallToolResult | undefined;
      try {
        for await (const event of this.options.execute(
          session.context,
          entry,
          request.params.arguments ?? {},
          extra.signal,
        )) {
          if (event.type === "progress") {
            const token = request.params._meta?.progressToken;
            if (token !== undefined)
              await extra.sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken: token,
                  progress: event.update.percent ?? 0,
                  total: 100,
                  message: event.update.message,
                },
              });
          } else if (event.type === "result") {
            const result = mcpResult(event.value, event.requestId);
            if (stateless) {
              // Stateless (hosted) contract: object results carry structuredContent. Apps
              // capability cannot be negotiated without a session, so views never apply.
              terminal = result;
            } else {
              // Stateful contract: structuredContent only for an Apps host with the pinned view,
              // so ordinary clients see an unchanged text result (GenUI).
              const plain: CallToolResult = { ...result };
              delete plain.structuredContent;
              terminal =
                supportsApps() &&
                entry.view !== undefined &&
                pinned(entry) &&
                structured(event.value)
                  ? { ...plain, structuredContent: event.value }
                  : plain;
            }
          } else {
            terminal = mcpErrorResult(event);
          }
        }
        return terminal ?? mcpError("Remote stream ended without a result");
      } catch {
        if (extra.signal.aborted) return mcpError("Cancelled");
        return mcpError();
      }
    });
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId);
    };
    let closed: Promise<void> | undefined;
    const closeServer = () => (closed ??= server.close());
    if (stateless) {
      this.activeStateless.set(server, { response: input.response, close: closeServer });
      input.response.once("close", () => {
        this.activeStateless.delete(server);
        void closeServer();
      });
    }
    try {
      // Attach disconnect cleanup before any await; recheck after connection before dispatch.
      // SDK 1.x transport declarations are not exactOptionalPropertyTypes-compatible.
      await server.connect(transport as unknown as Transport);
      if (
        stateless &&
        (this.closing || input.response.destroyed || input.request.socket.destroyed)
      ) {
        this.activeStateless.delete(server);
        input.response.destroy();
        await closeServer();
        return;
      }
      await transport.handleRequest(input.request, input.response, input.body);
    } catch (error) {
      if (stateless) {
        this.activeStateless.delete(server);
        await closeServer();
      }
      throw error;
    }
    if (transport.sessionId) this.sessions.set(transport.sessionId, session);
  }

  public close(): Promise<void> {
    return (this.closing ??= this.dispose());
  }
  private async dispose(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.server.close()));
    this.sessions.clear();
    await Promise.all(
      [...this.activeStateless.values()].map(({ response, close }) => {
        // SDK close aborts handlers but does not necessarily terminate the HTTP response.
        // End request-owned streams too so clients do not wait until their own deadline.
        response.destroy();
        return close();
      }),
    );
    this.activeStateless.clear();
  }
  private jsonError(response: ServerResponse, status: number, code: number, message: string): void {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
  }
}
