import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  assertDurablePlugins,
  assertRequestOnlyPlugins,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  UnauthenticatedError,
  UnavailableError,
  executionRequestSchema,
  Kernel,
  stableStringify,
  toErrorEnvelope,
  z,
  type AppMetadata,
  type EmbodyPlugin,
  type Principal,
} from "@embody/core";
import type { EventEnvelope } from "@embody/core";
import {
  gatewayJwtVerifier,
  localDevVerifier,
  platformInvokerVerifier,
  type AppAuthVerifier,
  type PlatformInvokerVerifier,
} from "@embody/auth";
import { PostgresStorage, SqliteStorage, type StorageConnection } from "@embody/storage";
import {
  GENUI_MIME_TYPE,
  genUiResourceIntegrity,
  withDeclaredViews,
  type CollectionView,
  type GenUiDefinition,
  type GenUiTheme,
} from "@embody/genui";
import { compileHostPresentation, type HostPresentation } from "./presentation.js";
import { resolveAppDefinition } from "./conventions.js";

export {
  compileHostPresentation,
  type HostPresentation,
  type HostedGenUiResource,
} from "./presentation.js";
export {
  LOG_LABELS,
  errorDetail,
  redactLogText,
  severityFor,
  silentLogger,
  structuredLogger,
  traceId,
  type LogComponent,
  type LogFields,
  type LogSeverity,
  type StructuredLogger,
  type StructuredLoggerOptions,
} from "./log.js";
import { errorDetail, severityFor, structuredLogger, type StructuredLogger } from "./log.js";
export const GENUI_RESOURCE_READ_SCOPE = "@embody/genui:resource:read";
import { WorkflowWorker } from "./workflows.js";
import {
  cloudTasksWakeQueue,
  createDurableDrain,
  wakingStorage,
  type DrainResult,
  type WakeQueue,
} from "./durable.js";
import { authenticateTask } from "./tasks.js";
import { createConversionRunner } from "./conversion.js";
export { createConversionRunner, type ConversionReply } from "./conversion.js";
import {
  DeliveryWorker,
  DirectEventTransport,
  OutboxWorker,
  StaticEventDirectory,
  parseDeliveryRequest,
  signDelivery,
} from "./events.js";

export { WorkflowWorker, type WorkflowWorkerOptions } from "./workflows.js";
export {
  appIdFromName,
  resolveAppDefinition,
  type AppConventionFields,
  type ResolveAppOptions,
} from "./conventions.js";
export {
  MAX_TASK_TOKEN_BYTES,
  MemoryTaskQueue,
  authenticateTask,
  cloudTasksQueue,
  deterministicTaskName,
  type CloudTasksQueueOptions,
  type QueueTask,
  type TaskQueue,
} from "./tasks.js";
export {
  cloudTasksWakeQueue,
  createDurableDrain,
  drainRequestSchema,
  DurableDrain,
  DURABLE_LIMITS,
  MemoryWakeQueue,
  metadataAccessToken,
  wakingStorage,
  type CloudTasksWakeQueueOptions,
  type CreateDurableDrainOptions,
  type DrainAuditRecord,
  type DrainRequest,
  type DrainResult,
  type DurableDrainOptions,
  type WakeQueue,
  type WakeTask,
  type WakingStorageOptions,
} from "./durable.js";
export {
  DeliveryWorker,
  DirectEventTransport,
  OutboxWorker,
  StaticEventDirectory,
  parseDeliveredEvent,
  parseDeliveryRequest,
  signDelivery,
  signEvent,
  type Clock,
  type DeliveryWorkerOptions,
  type DirectEventTransportOptions,
  type EventDestination,
  type EventDirectory,
  type EventTransport,
  type OutboxWorkerOptions,
} from "./events.js";

export interface HostOptions {
  readonly kernel: Kernel;
  readonly verifier: AppAuthVerifier;
  readonly appId: string;
  readonly version: string;
  readonly environment?: "development" | "production";
  readonly bodyLimit?: number;
  readonly requestTimeoutMs?: number;
  readonly profile?: "reference" | "request-only" | "durable";
  readonly concurrency?: number;
  readonly sseBufferBytes?: number;
  readonly sseKeepaliveMs?: number;
  /**
   * Durable profile: the platform-only drain endpoint and recovery after inbound requests.
   * The verifier accepts the queue's platform invoker token, never a gateway principal token.
   */
  readonly durable?: {
    readonly verifier: PlatformInvokerVerifier;
    readonly drain: (body: unknown) => Promise<DrainResult>;
    readonly recover: (orgId: string) => Promise<unknown>;
  };
  readonly presentation?: HostPresentation;
  /**
   * Structured request and error logs (one JSON line each, Cloud Logging shape) correlated by the
   * gateway's `x-request-id`. Absent: no request logs.
   */
  readonly log?: StructuredLogger;
  /**
   * Hosted only: the platform-only conversion endpoint. The verifier accepts the deployment
   * controller's token, never a gateway principal token.
   */
  readonly conversion?: {
    readonly verifier: PlatformInvokerVerifier;
    readonly run: (body: unknown) => Promise<unknown>;
  };
  /** Enables authenticated direct event reception. The shared secret is per producer deployment. */
  readonly eventDelivery?: {
    readonly storage: StorageConnection;
    readonly secret: string;
    readonly authorize?: (event: EventEnvelope) => boolean | Promise<boolean>;
  };
}
export interface EmbodyHost {
  readonly app: FastifyInstance;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface RegistrationClientOptions {
  readonly gatewayUrl: string;
  readonly appId: string;
  readonly version: string;
  readonly endpoint: string;
  readonly healthCheckUrl: string;
  readonly manifest: Kernel["manifest"];
  readonly secret: string;
  readonly fetch?: typeof fetch;
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
  readonly heartbeatIntervalMs?: number;
  /** Injected for deterministic bounded-jitter retry tests. */
  readonly random?: () => number;
}
/** Gateway registration with an injectable scheduler for deterministic host tests. */
export function createRegistrationClient(options: RegistrationClientOptions) {
  const fetcher = options.fetch ?? fetch;
  const schedule = options.setInterval ?? setInterval;
  const cancel = options.clearInterval ?? clearInterval;
  const defer = options.setTimeout ?? setTimeout;
  const cancelDeferred = options.clearTimeout ?? clearTimeout;
  const random = options.random ?? Math.random;
  let timer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  let attempts = 0;
  const manifestHash = createHash("sha256").update(stableStringify(options.manifest)).digest("hex");
  const send = async (path: string, body: unknown): Promise<Response> =>
    fetcher(new URL(path, options.gatewayUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${options.secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const register = async (): Promise<void> => {
    const response = await send("/register", {
      protocolVersion: 1,
      appId: options.appId,
      version: options.version,
      endpoint: options.endpoint,
      healthCheckUrl: options.healthCheckUrl,
      manifest: options.manifest,
      manifestHash,
    });
    if (!response.ok) throw new Error(`Gateway registration failed (${response.status})`);
    attempts = 0;
  };
  const scheduleRetry = (): void => {
    if (stopped || retryTimer !== undefined) return;
    const base = Math.min(30_000, 250 * 2 ** Math.min(attempts++, 7));
    const delay = Math.round(base * (0.5 + random()));
    retryTimer = defer(() => {
      retryTimer = undefined;
      void register().catch(scheduleRetry);
    }, delay);
  };
  const heartbeat = (): void => {
    void send("/heartbeat", { protocolVersion: 1, appId: options.appId, generation: manifestHash })
      .then((response) => {
        if (response.status === 404) return register();
        if (!response.ok) throw new Error("Gateway heartbeat failed");
        return undefined;
      })
      .catch(scheduleRetry);
  };
  return {
    manifestHash,
    register,
    start: async (): Promise<void> => {
      stopped = false;
      try {
        await register();
      } catch {
        scheduleRetry();
      }
      timer = schedule(heartbeat, options.heartbeatIntervalMs ?? 30_000);
    },
    stop: (): void => {
      stopped = true;
      if (timer !== undefined) cancel(timer);
      if (retryTimer !== undefined) cancelDeferred(retryTimer);
      timer = undefined;
      retryTimer = undefined;
    },
  };
}

function bearer(value: string | undefined): string {
  const match = /^Bearer\s+(.+)$/i.exec(value ?? "");
  if (!match?.[1]) throw new UnauthenticatedError("Gateway authentication is required");
  return match[1];
}

/** Creates the remote application HTTP surface. It accepts only gateway-authenticated requests. */
export function createHost(options: HostOptions): EmbodyHost {
  const environment = options.environment ?? "production";
  // Both hosted profiles share deadlines and have no keepalive or background timers.
  const requestOnly = options.profile === "request-only" || options.profile === "durable";
  if (options.profile === "request-only") {
    if (options.kernel.profile !== "request-only")
      throw new Error("Request-only hosts require a request-only kernel");
    assertRequestOnlyPlugins(options.kernel.plugins);
    if (options.eventDelivery) throw new Error("Request-only hosts cannot expose event ingress");
  }
  if (options.profile === "durable") {
    if (options.kernel.profile !== "durable")
      throw new Error("Durable hosts require a durable kernel");
    assertDurablePlugins(options.kernel.plugins);
    if (options.eventDelivery) throw new Error("Durable hosts cannot expose legacy event ingress");
    if (options.durable === undefined)
      throw new Error("Durable hosts require a drain verifier and runtime");
  } else if (options.durable !== undefined)
    throw new Error("Only durable hosts expose the drain endpoint");
  const durable = options.durable;
  // MD12: after any inbound request, re-enqueue overdue work this tenant can see. Bounded and
  // best effort; a failure never fails the request.
  const recover = async (orgId: string): Promise<void> => {
    if (durable === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        durable.recover(orgId),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
        }),
      ]);
    } catch {
      // The next request retries.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  if (environment === "production" && options.verifier.localDevelopmentOnly)
    throw new Error("Local development verifier cannot run in production");
  const app = Fastify({
    bodyLimit: options.bodyLimit ?? 1_048_576,
    requestTimeout: requestOnly ? 60_000 : (options.requestTimeoutMs ?? 30_000),
    connectionTimeout: requestOnly ? 60_000 : 0,
  });
  let accepting = false;
  let active = 0;
  const requestStarted = new WeakMap<object, number>();
  const remaining = (request: object) =>
    Math.max(0, 60_000 - (Date.now() - (requestStarted.get(request) ?? Date.now())));
  const maximum = options.concurrency ?? 100;
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    return payload;
  });
  // What the request log line says about a request beyond its route and status.
  interface Logged {
    orgId?: string;
    target?: string;
    error?: unknown;
    /** A hijacked SSE reply: its HTTP status is 200 whatever its terminal event said. */
    streamed?: boolean;
  }
  const logged = new WeakMap<object, Logged>();
  const note = (request: object, value: Logged) =>
    logged.set(request, { ...logged.get(request), ...value });
  const logRequest = (request: FastifyRequest, status: number, requestId: string) => {
    if (!options.log || request.routeOptions.url === "/health") return;
    const context = logged.get(request) ?? {};
    const failed = context.error !== undefined;
    const code = failed
      ? toErrorEnvelope(context.error, requestId, "production").body.error.code
      : undefined;
    options.log.write(severityFor(status), {
      event: "http.request",
      requestId,
      appId: options.appId,
      method: request.method,
      ...(request.routeOptions.url ? { route: request.routeOptions.url } : {}),
      status,
      durationMs: Date.now() - (requestStarted.get(request) ?? Date.now()),
      ...(context.orgId ? { orgId: context.orgId } : {}),
      ...(context.target ? { target: context.target } : {}),
      ...(code ? { errorCode: code } : {}),
      // Only server faults carry the error's class and message (redacted by the logger).
      ...(failed && status >= 500 ? errorDetail(context.error) : {}),
    });
  };
  app.addHook("onResponse", async (request, reply) => {
    const context = logged.get(request);
    const status =
      context?.streamed && context.error !== undefined
        ? toErrorEnvelope(context.error, "-", "production").status
        : reply.statusCode;
    logRequest(request, status, String(reply.getHeader("x-request-id")));
  });
  app.addHook("onRequest", async (request, reply) => {
    requestStarted.set(request, Date.now());
    const requestId =
      typeof request.headers["x-request-id"] === "string"
        ? request.headers["x-request-id"]
        : randomUUID();
    reply.header("x-request-id", requestId);
  });
  app.setErrorHandler((error, request, reply) => {
    const requestId = String(reply.getHeader("x-request-id") ?? request.id);
    note(request, { error });
    const response = toErrorEnvelope(error, requestId, environment);
    void reply.status(response.status).send(response.body);
  });
  app.get("/health", () => ({
    appId: options.appId,
    version: options.version,
    live: true,
    ready: accepting && options.kernel.state === "ready",
  }));
  const authenticateExecution = async (request: {
    headers: Record<string, string | string[] | undefined>;
  }) => {
    const gatewayAuth = request.headers["x-gateway-auth"];
    const verification = options.verifier.verify(
      bearer(typeof gatewayAuth === "string" ? gatewayAuth : undefined),
    );
    if (!requestOnly) return verification;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        verification,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new UnavailableError("Authentication deadline exceeded")),
            Math.min(30_000, remaining(request)),
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const presentation = options.presentation;
  if (presentation?.manifest.views !== undefined) {
    const resourceRequest = z.strictObject({
      protocolVersion: z.literal(1),
      uri: z.string().min(1).max(256),
      generation: z.string().regex(/^[a-f0-9]{64}$/),
    });
    app.post("/genui/resources/read", async (request, reply) => {
      if (!accepting || options.kernel.state !== "ready") throw new UnavailableError();
      const principal = await authenticateExecution(request);
      if (!principal.scopes.includes(GENUI_RESOURCE_READ_SCOPE)) throw new ForbiddenError();
      const parsed = resourceRequest.safeParse(request.body);
      if (!parsed.success) throw new BadRequestError();
      const purpose = z
        .strictObject({ uri: z.string(), generation: z.string() })
        .safeParse(principal.metadata?.["genuiResource"]);
      if (
        !purpose.success ||
        purpose.data.uri !== parsed.data.uri ||
        purpose.data.generation !== parsed.data.generation
      )
        throw new ForbiddenError();
      if (parsed.data.generation !== presentation.generation) throw new NotFoundError();
      const view = Object.values(presentation.manifest.views ?? {}).find(
        (candidate) => candidate.resourceUri === parsed.data.uri,
      );
      if (!view) throw new NotFoundError();
      let resource;
      try {
        const provided = presentation.readResource(parsed.data.uri, parsed.data.generation);
        if (provided === undefined) throw new Error();
        const metadata = provided.metadata;
        resource = structuredClone({
          uri: provided.uri,
          mimeType: provided.mimeType,
          text: provided.text,
          ...(metadata === undefined ? {} : { metadata }),
        });
        if (
          resource.uri !== parsed.data.uri ||
          resource.mimeType !== GENUI_MIME_TYPE ||
          genUiResourceIntegrity(resource) !== view.integrity
        )
          throw new Error();
      } catch {
        throw new UnavailableError("Presentation resource is unavailable");
      }
      const etag = `"${view.integrity}"`;
      reply.header("etag", etag).header("cache-control", "private, max-age=31536000, immutable");
      if (request.headers["if-none-match"] === etag) return reply.status(304).send();
      return resource;
    });
  }
  app.post("/execute", async (request, reply) => {
    if (!accepting || options.kernel.state !== "ready") throw new UnavailableError();
    if (active >= maximum) {
      reply.header("retry-after", "1");
      throw new RateLimitedError();
    }
    const parsed = executionRequestSchema.safeParse(request.body);
    if (!parsed.success) throw new BadRequestError();
    active++;
    let principal: Principal;
    try {
      principal = await authenticateExecution(request);
    } catch (error) {
      active--;
      throw error;
    }
    note(request, { orgId: principal.orgId, target: parsed.data.target });
    const controller = new AbortController();
    const abort = () => controller.abort();
    const close = () => {
      if (!reply.raw.writableEnded) abort();
    };
    request.raw.once("aborted", abort);
    reply.raw.once("close", close);
    if (request.raw.aborted || reply.raw.destroyed || (requestOnly && remaining(request) === 0))
      abort();
    const timer = requestOnly ? setTimeout(abort, Math.min(30_000, remaining(request))) : undefined;
    try {
      const execution = options.kernel
        .execute(parsed.data.target, parsed.data.input, {
          principal,
          requestId: String(reply.getHeader("x-request-id")),
          ...(typeof request.headers["traceparent"] === "string"
            ? { traceparent: request.headers["traceparent"] }
            : {}),
          signal: controller.signal,
        })
        .finally(() => {
          active--;
        });
      if (!requestOnly) return await execution;
      const cancelled = new Promise<never>((_resolve, reject) => {
        const fail = () =>
          reject(new UnavailableError("Execution cancelled or action deadline exceeded"));
        if (controller.signal.aborted) fail();
        else controller.signal.addEventListener("abort", fail, { once: true });
      });
      return await Promise.race([execution, cancelled]);
    } finally {
      await recover(principal.orgId);
      if (timer !== undefined) clearTimeout(timer);
      request.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", close);
    }
  });
  const eventDelivery = options.eventDelivery;
  if (eventDelivery !== undefined)
    app.post("/events/deliver", async (request) => {
      const delivery = parseDeliveryRequest(request.body);
      if (delivery.destinationAppId !== options.appId)
        throw new UnauthenticatedError("Event destination is invalid");
      const provided = request.headers["x-embody-event-signature"];
      const expected = signDelivery(delivery, eventDelivery.secret);
      if (
        typeof provided !== "string" ||
        provided.length !== expected.length ||
        !timingSafeEqual(Buffer.from(provided), Buffer.from(expected))
      )
        throw new UnauthenticatedError("Event signature is invalid");
      if ((await eventDelivery.authorize?.(delivery.event)) === false)
        throw new UnauthenticatedError("Event producer or organization is not trusted");
      await eventDelivery.storage.transaction(delivery.event.orgId, (tx) =>
        options.kernel.handleEvent(delivery.event, tx),
      );
      return { accepted: true };
    });
  const conversion = options.conversion;
  if (conversion !== undefined)
    app.post("/_embody/convert", async (request) => {
      await authenticateTask(request.headers, conversion.verifier);
      if (!accepting || options.kernel.state !== "ready") throw new UnavailableError();
      return conversion.run(request.body);
    });
  if (durable !== undefined)
    app.post("/_embody/drain", async (request, reply) => {
      // Only the queue's platform invoker token is accepted here; gateway principal tokens
      // (X-Gateway-Auth) are ignored and never authorize a drain. Callers learn nothing else
      // about this host before they authenticate.
      await authenticateTask(request.headers, durable.verifier);
      if (!accepting || options.kernel.state !== "ready") throw new UnavailableError();
      if (active >= maximum) {
        reply.header("retry-after", "1");
        throw new RateLimitedError();
      }
      active++;
      try {
        const result = await durable.drain(request.body);
        if (result.retry) {
          reply.header("retry-after", "5");
          void reply.status(503);
        }
        return result;
      } finally {
        active--;
      }
    });
  app.post("/execute/stream", async (request, reply) => {
    if (!accepting || options.kernel.state !== "ready") throw new UnavailableError();
    if (active >= maximum) {
      reply.header("retry-after", "1");
      throw new RateLimitedError();
    }
    const parsed = executionRequestSchema.safeParse(request.body);
    if (!parsed.success) throw new BadRequestError();
    active++;
    let principal: Principal;
    try {
      principal = await authenticateExecution(request);
    } catch (error) {
      active--;
      throw error;
    }
    note(request, { orgId: principal.orgId, target: parsed.data.target });
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once("aborted", abort);
    if (request.raw.aborted || reply.raw.destroyed || (requestOnly && remaining(request) === 0))
      abort();
    note(request, { streamed: true });
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-request-id": String(reply.getHeader("x-request-id")),
    });
    let percent = -Infinity;
    let terminal = false;
    let buffered = 0;
    let pumping: Promise<void> | undefined;
    const queue: string[] = [];
    const pump = async (): Promise<void> => {
      while (queue.length > 0 && !reply.raw.destroyed) {
        const message = queue.shift()!;
        buffered -= Buffer.byteLength(message);
        if (!reply.raw.write(message))
          await new Promise<void>((resolve) => {
            reply.raw.once("drain", resolve);
            reply.raw.once("close", resolve);
          });
      }
      if (reply.raw.destroyed) queue.length = 0;
    };
    const startPump = (): void => {
      if (pumping !== undefined) return;
      pumping = pump().finally(() => {
        pumping = undefined;
        if (queue.length > 0) startPump();
      });
    };
    const enqueue = (message: string): void => {
      if (terminal || reply.raw.destroyed) return;
      buffered += Buffer.byteLength(message);
      if (buffered > (options.sseBufferBytes ?? 64 * 1024)) {
        controller.abort();
        throw new UnavailableError("Progress stream exceeded its buffer");
      }
      queue.push(message);
      startPump();
    };
    const flush = async (): Promise<void> => {
      while (pumping !== undefined || queue.length > 0) {
        startPump();
        await pumping;
      }
    };
    const write = (event: string, data: unknown): void =>
      enqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const close = () => {
      if (!terminal) controller.abort();
    };
    reply.raw.once("close", close);
    const keepalive = requestOnly
      ? undefined
      : setInterval(() => enqueue(": keepalive\n\n"), options.sseKeepaliveMs ?? 15_000);
    const timer = requestOnly ? setTimeout(abort, Math.min(30_000, remaining(request))) : undefined;
    try {
      const execution = options.kernel
        .execute(parsed.data.target, parsed.data.input, {
          principal,
          requestId: String(reply.getHeader("x-request-id")),
          signal: controller.signal,
          progress: (update) => {
            if (update.percent !== undefined && update.percent < percent)
              throw new BadRequestError("Progress percent must not decrease");
            if (update.percent !== undefined) percent = update.percent;
            write("progress", update);
          },
        })
        .finally(() => {
          active--;
        });
      const cancelled = requestOnly
        ? new Promise<never>((_resolve, reject) => {
            const fail = () =>
              reject(new UnavailableError("Execution cancelled or action deadline exceeded"));
            if (controller.signal.aborted) fail();
            else controller.signal.addEventListener("abort", fail, { once: true });
          })
        : undefined;
      const result = await (cancelled ? Promise.race([execution, cancelled]) : execution);
      write("result", result);
    } catch (error) {
      note(request, { error });
      const response = toErrorEnvelope(error, String(reply.getHeader("x-request-id")), environment);
      write("error", response.body);
    } finally {
      if (keepalive !== undefined) clearInterval(keepalive);
      if (timer !== undefined) clearTimeout(timer);
      await recover(principal.orgId);
      await flush();
      terminal = true;
      request.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", close);
      reply.raw.end();
    }
  });
  return {
    app,
    start() {
      accepting = true;
      return Promise.resolve();
    },
    async stop() {
      accepting = false;
      await app.close();
    },
  };
}

export interface AppDefinition {
  readonly genui?: GenUiDefinition;
  /**
   * Lowercase letters, digits and hyphens. Defaults to the nearest `package.json` name without
   * its npm scope, then the directory name (`resolveAppDefinition`).
   */
  readonly appId?: string;
  /** Defaults to the nearest `package.json` version, then `0.0.0`. */
  readonly version?: string;
  readonly plugins: readonly EmbodyPlugin[];
  /** Listening port when `PORT` is unset. Default 8080 (`embody dev` assigns its own). */
  readonly port?: number;
  /**
   * Reference-profile SQLite file when neither `DATABASE_FILE` nor `DATABASE_URL` is set.
   * Default `.embody/app.sqlite`. Ignored by the hosted profile, which needs PostgreSQL.
   */
  readonly sqlitePath?: string;
  /**
   * Declared views. Present (even `{}`), it adds a list and a detail view for every entity, and
   * each `collection(...)` here becomes a view of its own; all are generated read actions under
   * the `views` plugin, bound to the prebuilt document view.
   */
  readonly views?: Readonly<Record<string, CollectionView>>;
  /** Design tokens for the generated views. */
  readonly theme?: GenUiTheme;
  /** Human-readable name shown by MCP clients, at most 80 characters. */
  readonly title?: string;
  /** Plain-text summary of what the app does, at most 500 characters. */
  readonly description?: string;
  /** Plain-text usage notes for agents, at most 2,048 characters. */
  readonly instructions?: string;
  /**
   * Hosted durable profile: event names this app publishes for other apps. Build admission
   * (M11) records them in the artifact manifest; the gateway relay (M21) accepts only these.
   * Local publishing to the app's own handlers does not need a declaration.
   */
  readonly publishes?: readonly string[];
}

/** Extracts the optional manifest metadata from an app definition. */
export function appMetadataOf(definition: {
  readonly title?: string;
  readonly description?: string;
  readonly instructions?: string;
}): AppMetadata | undefined {
  const metadata = {
    ...(definition.title === undefined ? {} : { title: definition.title }),
    ...(definition.description === undefined ? {} : { description: definition.description }),
    ...(definition.instructions === undefined ? {} : { instructions: definition.instructions }),
  };
  return Object.keys(metadata).length === 0 ? undefined : metadata;
}

/** Preserves literal app configuration while checking the public host contract. */
export function defineApp<const TApp extends AppDefinition>(app: TApp): TApp {
  return app;
}

const appEnvironmentSchema = z.object({
  NODE_ENV: z.enum(["development", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  DATABASE_FILE: z.string().min(1).default(".embody/app.sqlite"),
  DATABASE_URL: z.url().optional(),
  GATEWAY_URL: z.url().optional(),
  GATEWAY_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(250).max(300_000).default(30_000),
  PUBLIC_URL: z.url().optional(),
  GATEWAY_REGISTRATION_SECRET: z.string().min(16).optional(),
  GATEWAY_JWT_ISSUER: z.string().min(1).optional(),
  GATEWAY_JWT_SECRET: z.string().min(32).optional(),
  EMBODY_HOST_PROFILE: z.enum(["reference", "hosted"]).default("reference"),
  /** Hosted only: `durable` adds queue-woken events and workflows (M20). */
  EMBODY_HOSTED_PROFILE: z.enum(["request-only", "durable"]).default("request-only"),
  EMBODY_WAKE_QUEUE: z.string().min(1).optional(),
  EMBODY_DRAIN_URL: z.url().optional(),
  EMBODY_DRAIN_AUDIENCE: z.url().optional(),
  EMBODY_DRAIN_INVOKER_EMAIL: z.email().optional(),
  /** Hosted: the deployment controller's token audience (this app's URL) and identity. */
  EMBODY_CONVERT_AUDIENCE: z.url().optional(),
  EMBODY_CONVERT_INVOKER_EMAIL: z.email().optional(),
  EMBODY_WORKSPACE_ID: z
    .string()
    .regex(/^ws_[a-z0-9]{8,64}$/)
    .optional(),
  GATEWAY_JWKS_URL: z.url().optional(),
  EMBODY_EVENT_SECRET: z.string().min(16).optional(),
  EMBODY_EVENT_DESTINATIONS: z.string().min(2).optional(),
  TRUST_INSECURE_HTTP: z.enum(["true", "false"]).default("false"),
  /** Structured request logs on stdout: on by default for hosted apps, `json` to opt in. */
  EMBODY_LOG: z.enum(["json", "off"]).optional(),
  /** GCP project for `logging.googleapis.com/trace` (set by the platform on candidates). */
  EMBODY_LOG_PROJECT: z
    .string()
    .regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/)
    .optional(),
});

export type AppEnvironment = z.output<typeof appEnvironmentSchema>;

export interface AppHostRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Durable profile only: replaces the Cloud Tasks queue built from the environment, for tests
   * and local development. Production uses the environment's queue.
   */
  readonly wakeQueue?: WakeQueue;
  readonly storage?: StorageConnection;
  readonly verifier?: AppAuthVerifier;
  readonly developmentPrincipal?: Principal;
  readonly host?: string;
}

export interface AppHostRuntime {
  readonly app: FastifyInstance;
  readonly kernel: Kernel;
  /** Authoritative metadata used for gateway registration; contains no resource or action data. */
  readonly manifest: Kernel["manifest"];
  readonly generation: string;
  readonly environment: AppEnvironment;
  readonly url: string | undefined;
  /** Deterministic worker hooks for tests and operational drains. */
  tickEvents(): Promise<void>;
  tickWorkflows(): Promise<void>;
  start(): Promise<string>;
  stop(): Promise<void>;
}

/** Validates the conventional app environment and fails closed in production. */
export function parseAppEnvironment(input: NodeJS.ProcessEnv = process.env): AppEnvironment {
  const parsed = appEnvironmentSchema.safeParse(input);
  if (!parsed.success) throw new Error(`Invalid Embody app environment: ${parsed.error.message}`);
  const env = parsed.data;
  if (env.EMBODY_EVENT_DESTINATIONS && !env.EMBODY_EVENT_SECRET)
    throw new Error("EMBODY_EVENT_DESTINATIONS requires EMBODY_EVENT_SECRET");
  if (env.EMBODY_HOST_PROFILE === "hosted") {
    if (
      env.NODE_ENV !== "production" ||
      !env.EMBODY_WORKSPACE_ID ||
      !env.GATEWAY_JWT_ISSUER ||
      !env.GATEWAY_JWKS_URL ||
      env.GATEWAY_JWT_SECRET ||
      input["GATEWAY_JWT_PRIVATE_KEY"] ||
      input["GATEWAY_PLATFORM_DATABASE_URL"]
    )
      throw new Error(
        "Hosted apps require production, workspace, issuer and public JWKS; no signing secret",
      );
    if (!env.GATEWAY_JWKS_URL.startsWith("https:")) throw new Error("Hosted JWKS requires HTTPS");
    if (!env.DATABASE_URL || !/^postgres(?:ql)?:\/\//.test(env.DATABASE_URL))
      throw new Error("Hosted request-only apps require PostgreSQL DATABASE_URL");
    if (env.GATEWAY_URL || env.PUBLIC_URL || env.GATEWAY_REGISTRATION_SECRET)
      throw new Error(
        "Hosted request-only apps cannot register or heartbeat; remove reference gateway registration settings",
      );
    if (input["DATABASE_FILE"])
      throw new Error(
        "Hosted request-only apps cannot use SQLite/local persistence; remove DATABASE_FILE",
      );
    if (env.EMBODY_EVENT_SECRET || env.EMBODY_EVENT_DESTINATIONS)
      throw new Error("Hosted apps do not expose legacy shared-secret event ingress");
  }
  const drainSettings = [
    env.EMBODY_WAKE_QUEUE,
    env.EMBODY_DRAIN_URL,
    env.EMBODY_DRAIN_AUDIENCE,
    env.EMBODY_DRAIN_INVOKER_EMAIL,
  ];
  if (env.EMBODY_HOST_PROFILE === "hosted" && env.EMBODY_HOSTED_PROFILE === "durable") {
    if (drainSettings.some((value) => value === undefined))
      throw new Error(
        "Durable apps require EMBODY_WAKE_QUEUE, EMBODY_DRAIN_URL, EMBODY_DRAIN_AUDIENCE and EMBODY_DRAIN_INVOKER_EMAIL",
      );
    if (
      ![env.EMBODY_DRAIN_URL, env.EMBODY_DRAIN_AUDIENCE].every((url) => url!.startsWith("https:"))
    )
      throw new Error("Durable drain URL and audience require HTTPS");
  } else if (
    drainSettings.some((value) => value !== undefined) ||
    input["EMBODY_HOSTED_PROFILE"] === "durable"
  )
    throw new Error(
      "Wake queue and drain settings require EMBODY_HOST_PROFILE=hosted and EMBODY_HOSTED_PROFILE=durable",
    );
  if (env.NODE_ENV === "production") {
    const secrets = [
      env.GATEWAY_REGISTRATION_SECRET,
      env.GATEWAY_JWT_SECRET,
      env.EMBODY_EVENT_SECRET,
    ].filter((value): value is string => value !== undefined);
    if (secrets.some((value) => /^(change-?me|secret|password|development|default)/i.test(value)))
      throw new Error("Production rejects default or development secrets");
    if (!env.DATABASE_URL) throw new Error("Production requires DATABASE_URL (PostgreSQL)");
    if (
      env.EMBODY_HOST_PROFILE === "reference" &&
      (!env.GATEWAY_URL || !env.PUBLIC_URL || !env.GATEWAY_REGISTRATION_SECRET)
    )
      throw new Error(
        "Production requires GATEWAY_URL, PUBLIC_URL, and GATEWAY_REGISTRATION_SECRET",
      );
    if (
      !env.GATEWAY_JWT_ISSUER ||
      (env.EMBODY_HOST_PROFILE === "reference" && !env.GATEWAY_JWT_SECRET)
    )
      throw new Error("Production requires gateway JWT configuration");
    if (
      env.TRUST_INSECURE_HTTP !== "true" &&
      [env.GATEWAY_URL, env.PUBLIC_URL].some((value) => value?.startsWith("http:"))
    )
      throw new Error("Production remote endpoints require HTTPS unless TRUST_INSECURE_HTTP=true");
  }
  return env;
}

function parseEventDestinations(
  serialized: string | undefined,
): Readonly<Record<string, readonly { appId: string; endpoint: string }[]>> {
  if (serialized === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error("EMBODY_EVENT_DESTINATIONS must be valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("EMBODY_EVENT_DESTINATIONS must be an object");
  const result: Record<string, { appId: string; endpoint: string }[]> = {};
  for (const [eventName, destinations] of Object.entries(value)) {
    if (!eventName.includes(".") || !Array.isArray(destinations))
      throw new Error("EMBODY_EVENT_DESTINATIONS contains an invalid event mapping");
    const appIds = new Set<string>();
    result[eventName] = destinations.map((destination) => {
      if (
        destination === null ||
        typeof destination !== "object" ||
        Array.isArray(destination) ||
        typeof (destination as Record<string, unknown>)["appId"] !== "string" ||
        typeof (destination as Record<string, unknown>)["endpoint"] !== "string"
      )
        throw new Error("EMBODY_EVENT_DESTINATIONS contains an invalid destination");
      const appId = (destination as { appId: string }).appId;
      const endpoint = (destination as { endpoint: string }).endpoint;
      if (!/^[a-z][a-z0-9-]{0,62}$/.test(appId) || appIds.has(appId))
        throw new Error("Event destination app IDs must be valid and unique");
      appIds.add(appId);
      const url = new URL(endpoint);
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        (url.pathname !== "/" && url.pathname !== "") ||
        url.search ||
        url.hash
      )
        throw new Error("Event destination endpoint must be an HTTP(S) origin");
      return { appId, endpoint: url.origin };
    });
  }
  return result;
}

/**
 * Assembles storage, kernel, authentication, HTTP hosting, gateway registration, event workers,
 * and cleanup using one conventional interface. Explicit adapters can be injected for tests and
 * custom deployments.
 */
export async function createAppHost(
  app: AppDefinition,
  options: AppHostRuntimeOptions = {},
): Promise<AppHostRuntime> {
  const definition = withDeclaredViews(resolveAppDefinition(app));
  if (
    definition.port !== undefined &&
    (!Number.isInteger(definition.port) || definition.port < 0 || definition.port > 65535)
  )
    throw new Error("port must be an integer from 0 to 65535");
  const input = options.env ?? process.env;
  const parsed = parseAppEnvironment(input);
  const environment: AppEnvironment = {
    ...parsed,
    ...(input["PORT"] === undefined && definition.port !== undefined
      ? { PORT: definition.port }
      : {}),
    ...(input["DATABASE_FILE"] === undefined && definition.sqlitePath !== undefined
      ? { DATABASE_FILE: definition.sqlitePath }
      : {}),
  };
  const hosted = environment.EMBODY_HOST_PROFILE === "hosted";
  const durable = hosted && environment.EMBODY_HOSTED_PROFILE === "durable";
  if (hosted) {
    if (options.verifier) throw new Error("Hosted authentication cannot be overridden");
    if (![22, 24].includes(Number(process.versions.node.split(".")[0])))
      throw new Error("Hosted runtime requires Node 22.x or 24.x");
    if (durable) assertDurablePlugins(definition.plugins);
    else assertRequestOnlyPlugins(definition.plugins);
    if (options.storage)
      throw new Error("Hosted storage cannot be overridden; use runtime PostgreSQL credentials");
  }
  if (options.wakeQueue !== undefined && !durable)
    throw new Error("A wake queue applies only to the hosted durable profile");
  let storage = options.storage;
  if (storage === undefined && environment.DATABASE_URL)
    storage = new PostgresStorage(
      {
        connectionString: environment.DATABASE_URL,
        ...(hosted
          ? {
              max: 5,
              statement_timeout: 30_000,
              idle_in_transaction_session_timeout: 30_000,
              idleTimeoutMillis: 1_000,
            }
          : {}),
      },
      { schemaMode: environment.EMBODY_HOST_PROFILE === "hosted" ? "verify" : "migrate" },
    );
  const wakeQueue = durable
    ? (options.wakeQueue ??
      cloudTasksWakeQueue({
        queue: environment.EMBODY_WAKE_QUEUE!,
        url: environment.EMBODY_DRAIN_URL!,
        audience: environment.EMBODY_DRAIN_AUDIENCE!,
        invokerEmail: environment.EMBODY_DRAIN_INVOKER_EMAIL!,
      }))
    : undefined;
  const postgres = storage instanceof PostgresStorage ? storage : undefined;
  if (storage !== undefined && wakeQueue !== undefined)
    storage = wakingStorage(storage, { appId: definition.appId, queue: wakeQueue });
  if (storage === undefined) {
    const filename =
      environment.DATABASE_FILE === ":memory:"
        ? environment.DATABASE_FILE
        : resolve(environment.DATABASE_FILE);
    if (filename !== ":memory:") await mkdir(dirname(filename), { recursive: true });
    storage = new SqliteStorage({ filename });
  }
  const metadata = appMetadataOf(definition);
  const kernel = new Kernel({
    plugins: definition.plugins,
    profile: durable ? "durable" : hosted ? "request-only" : "reference",
    storage,
    ...(metadata === undefined ? {} : { app: metadata }),
  });
  await kernel.boot();
  let presentation: HostPresentation;
  try {
    presentation = compileHostPresentation(definition, kernel.manifest);
  } catch (error) {
    await kernel.stop();
    throw error;
  }
  const { manifest, generation } = presentation;
  let verifier = options.verifier;
  if (environment.EMBODY_HOST_PROFILE === "hosted") {
    verifier = gatewayJwtVerifier({
      issuer: environment.GATEWAY_JWT_ISSUER!,
      audience: definition.appId,
      workspaceId: environment.EMBODY_WORKSPACE_ID!,
      jwksUrl: environment.GATEWAY_JWKS_URL!,
      algorithms: ["ES256"],
      ...(definition.genui === undefined ? {} : { maxTokenAgeSeconds: 60 }),
    });
  }
  if (verifier === undefined && environment.NODE_ENV === "development") {
    verifier = localDevVerifier({
      enabled: true,
      environment: "development",
      principal: options.developmentPrincipal ?? {
        orgId: "local",
        actorId: "local-developer",
        actorType: "human",
        roles: ["developer"],
        scopes: definition.plugins.map((plugin) => `${plugin.id}:*`),
      },
    });
  }
  if (verifier === undefined) {
    const { GATEWAY_JWT_ISSUER: issuer, GATEWAY_JWT_SECRET: secret } = environment;
    if (!issuer || !secret) throw new Error("Missing production gateway JWT configuration");
    verifier = gatewayJwtVerifier({
      issuer,
      audience: definition.appId,
      key: new TextEncoder().encode(secret),
      algorithms: ["HS256"],
      ...(definition.genui === undefined ? {} : { maxTokenAgeSeconds: 60 }),
    });
  }
  const eventDestinations = parseEventDestinations(environment.EMBODY_EVENT_DESTINATIONS);
  const eventTransport = environment.EMBODY_EVENT_SECRET
    ? new DirectEventTransport({
        directory: new StaticEventDirectory(eventDestinations),
        secret: environment.EMBODY_EVENT_SECRET,
      })
    : undefined;
  // Durable workers never start: a drain runs one bounded batch when a wake task arrives.
  const drain =
    wakeQueue === undefined
      ? undefined
      : createDurableDrain({
          appId: definition.appId,
          storage,
          kernel,
          queue: wakeQueue,
          audit: (record) => {
            process.stdout.write(`${JSON.stringify({ type: "embody.drain", ...record })}\n`);
          },
        });
  const host = createHost({
    kernel,
    verifier,
    appId: definition.appId,
    version: definition.version,
    environment: environment.NODE_ENV,
    profile: durable ? "durable" : hosted ? "request-only" : "reference",
    ...(drain === undefined
      ? {}
      : {
          durable: {
            verifier: platformInvokerVerifier({
              audience: environment.EMBODY_DRAIN_AUDIENCE!,
              invokerEmail: environment.EMBODY_DRAIN_INVOKER_EMAIL!,
            }),
            drain: (body: unknown) => drain.drain(body),
            recover: (orgId: string) => drain.recover(orgId),
          },
        }),
    ...(hosted &&
    postgres !== undefined &&
    environment.EMBODY_WORKSPACE_ID !== undefined &&
    environment.EMBODY_CONVERT_AUDIENCE !== undefined &&
    environment.EMBODY_CONVERT_INVOKER_EMAIL !== undefined
      ? {
          conversion: {
            verifier: platformInvokerVerifier({
              audience: environment.EMBODY_CONVERT_AUDIENCE,
              invokerEmail: environment.EMBODY_CONVERT_INVOKER_EMAIL,
            }),
            run: createConversionRunner({
              plugins: definition.plugins,
              storage: postgres,
              orgId: environment.EMBODY_WORKSPACE_ID,
            }),
          },
        }
      : {}),
    requestTimeoutMs: hosted ? 60_000 : 30_000,
    ...((hosted && environment.EMBODY_LOG !== "off") || environment.EMBODY_LOG === "json"
      ? {
          log: structuredLogger({
            component: "app",
            ...(environment.EMBODY_LOG_PROJECT ? { project: environment.EMBODY_LOG_PROJECT } : {}),
          }),
        }
      : {}),
    ...(definition.genui === undefined ? {} : { presentation }),
    ...(environment.EMBODY_EVENT_SECRET
      ? { eventDelivery: { storage, secret: environment.EMBODY_EVENT_SECRET } }
      : {}),
  });
  const workflowWorker = hosted ? undefined : new WorkflowWorker({ storage, kernel });
  const outboxWorker = hosted
    ? undefined
    : new OutboxWorker({
        storage,
        kernel,
        producerAppId: definition.appId,
        ...(eventTransport ? { transport: eventTransport } : {}),
        maxAttempts: 5,
      });
  const deliveryWorker = eventTransport
    ? new DeliveryWorker({ storage, transport: eventTransport, maxAttempts: 5 })
    : undefined;
  const registration =
    environment.GATEWAY_URL && environment.PUBLIC_URL && environment.GATEWAY_REGISTRATION_SECRET
      ? createRegistrationClient({
          gatewayUrl: environment.GATEWAY_URL,
          appId: definition.appId,
          version: definition.version,
          endpoint: environment.PUBLIC_URL,
          healthCheckUrl: new URL("/health", environment.PUBLIC_URL).toString(),
          manifest,
          heartbeatIntervalMs: environment.GATEWAY_HEARTBEAT_INTERVAL_MS,
          secret: environment.GATEWAY_REGISTRATION_SECRET,
        })
      : undefined;
  let address: string | undefined;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    registration?.stop();
    await workflowWorker?.stop();
    await outboxWorker?.stop();
    await deliveryWorker?.stop();
    try {
      await host.stop();
    } finally {
      // Kernel owns storage cleanup, including adapters constructed by this factory.
      await kernel.stop();
    }
  };
  return {
    app: host.app,
    kernel,
    manifest,
    generation,
    environment,
    get url() {
      return address;
    },
    async tickEvents(): Promise<void> {
      if (durable) throw new Error("Durable mode drains only when a wake task arrives");
      if (hosted) throw new Error("Request-only mode has no event delivery/drain");
      await outboxWorker?.tick();
      await deliveryWorker?.tick();
    },
    async tickWorkflows(): Promise<void> {
      if (durable) throw new Error("Durable mode drains only when a wake task arrives");
      if (hosted) throw new Error("Request-only mode has no workflow worker");
      await workflowWorker?.tick();
    },
    async start(): Promise<string> {
      if (address !== undefined) return address;
      try {
        await host.start();
        address = await host.app.listen({
          port: environment.PORT,
          host: options.host ?? (environment.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1"),
        });
        await registration?.start();
        await workflowWorker?.start();
        await outboxWorker?.start();
        await deliveryWorker?.start();
        return address;
      } catch (error) {
        await stop();
        throw error;
      }
    },
    stop,
  };
}

export interface RunAppOptions extends AppHostRuntimeOptions {
  /** Receives the listening URL; defaults to printing it on stdout. */
  readonly onListening?: (url: string) => void;
  /** Stop on SIGINT and SIGTERM (default true). */
  readonly handleSignals?: boolean;
}

/**
 * Starts an app host the conventional way: create, listen, report the URL and stop cleanly on
 * SIGINT or SIGTERM. `embody start` uses it, so apps need no entry file of their own.
 */
export async function runApp(
  definition: AppDefinition,
  options: RunAppOptions = {},
): Promise<AppHostRuntime> {
  const { onListening, handleSignals = true, ...hostOptions } = options;
  const runtime = await createAppHost(definition, hostOptions);
  const url = await runtime.start();
  (onListening ?? ((value: string) => console.log(value)))(url);
  if (handleSignals) {
    const close = (): void => {
      void runtime.stop().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  }
  return runtime;
}
