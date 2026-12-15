import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  ActionDefinition,
  EmbodyPlugin,
  EntityStoreAccessor,
  ExecutionOptions,
  HookHandler,
  KernelContext,
  Principal,
  ProgressUpdate,
  DomainEvent,
  EventHandler,
  WorkflowStepContext,
} from "./contracts.js";
import { isValidDelegation } from "./contracts.js";
import {
  ConflictError,
  DependencyError,
  DuplicateRegistrationError,
  ForbiddenError,
  HookVetoError,
  InternalError,
  NotFoundError,
  UnavailableError,
  ValidationError,
} from "./errors.js";
import {
  backfillServerFields,
  compileEntity,
  generatedEntityActions,
  type BackfillCounts,
  type CompiledEntity,
  type DeadLetterRow,
  type EntityTransaction,
} from "./entities.js";
import { declarationHooks } from "./declarations.js";
import {
  DEAD_LETTER_LIMIT,
  compileManifest,
  type AppManifest,
  type AppMetadata,
} from "./manifest.js";
import { formatTarget } from "./target.js";
import { progressUpdateSchema } from "./protocol.js";
import {
  assertHostedWorkflowLimits,
  compileWorkflows,
  safeWorkflowValue,
  stepDefinition,
  workflowInputHash,
  type CompiledWorkflow,
  type WorkflowSnapshot,
  type WorkflowStepRecord,
} from "./workflows.js";

export type KernelState = "created" | "booting" | "ready" | "stopping" | "stopped" | "failed";
export type BootPhase =
  "resolve" | "schema" | "services" | "init" | "registries" | "manifest" | "start";

export interface KernelStorage {
  ensureSchema(): Promise<void>;
  transaction?<T>(orgId: string, callback: (tx: EntityTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
export interface KernelComponent {
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
export interface KernelOptions {
  readonly plugins: readonly EmbodyPlugin[];
  /**
   * `request-only`: no startup callbacks, background delivery or retained CRUD notifications.
   * `durable`: no startup callbacks or background components; events and workflows are woken by
   * queue tasks, and generated notifications are retained only when something handles them.
   */
  readonly profile?: KernelProfile;
  /** Optional app title, description and agent instructions included in the manifest. */
  readonly app?: AppMetadata;
  readonly storage: KernelStorage;
  readonly components?: readonly KernelComponent[];
  readonly principal?: Principal;
  readonly onPhase?: (phase: BootPhase) => void;
  readonly eventId?: () => string;
  readonly now?: () => Date;
}
export type KernelProfile = "reference" | "request-only" | "durable";
export interface HookTrace {
  readonly handlerId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly outcome: "success" | "veto" | "error";
}

const pluginId = /^[a-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/;
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Shared build/startup preflight. Does not inspect arbitrary module code or timers. */
export function assertRequestOnlyPlugins(plugins: readonly EmbodyPlugin[]): void {
  for (const plugin of plugins) {
    const declarations = plugin as EmbodyPlugin & Record<string, unknown>;
    for (const name of [
      "workflows",
      "events",
      "subscriptions",
      "schedules",
      "background",
      "capabilities",
    ]) {
      const value = declarations[name];
      if (
        value !== undefined &&
        (typeof value !== "object" || value === null || Object.keys(value).length > 0)
      )
        throw new DependencyError(
          `Request-only plugin ${plugin.id} does not support ${name}; remove the declaration or use reference mode`,
        );
    }
    if (plugin.init || plugin.services)
      throw new DependencyError(
        `Request-only plugin ${plugin.id} cannot run init/services startup callbacks; move work into actions`,
      );
  }
}

/** Steps per durable workflow; bounds the wakes one workflow transaction can need. */
export const DURABLE_WORKFLOW_MAX_STEPS = 50;

/**
 * Preflight for the hosted durable profile: workflows, event handlers and subscriptions are
 * allowed and must fit hosted limits; always-on declarations and startup callbacks are not.
 */
export function assertDurablePlugins(plugins: readonly EmbodyPlugin[]): void {
  for (const plugin of plugins) {
    const declarations = plugin as EmbodyPlugin & Record<string, unknown>;
    for (const name of ["schedules", "background", "capabilities"]) {
      const value = declarations[name];
      if (
        value !== undefined &&
        (typeof value !== "object" || value === null || Object.keys(value).length > 0)
      )
        throw new DependencyError(
          `Durable plugin ${plugin.id} does not support ${name}; use events or delayed workflow steps instead`,
        );
    }
    if (plugin.init || plugin.services)
      throw new DependencyError(
        `Durable plugin ${plugin.id} cannot run init/services startup callbacks; move work into actions`,
      );
    for (const [name, workflow] of Object.entries(plugin.workflows ?? {}))
      if (Object.keys(workflow.steps).length > DURABLE_WORKFLOW_MAX_STEPS)
        throw new DependencyError(
          `Durable workflow ${plugin.id}.${name} has more than ${DURABLE_WORKFLOW_MAX_STEPS} steps; split it into workflows that start each other`,
        );
  }
  assertHostedWorkflowLimits(plugins);
}

export function sortPlugins(plugins: readonly EmbodyPlugin[]): readonly EmbodyPlugin[] {
  const byId = new Map<string, EmbodyPlugin>();
  for (const plugin of plugins) {
    if (!pluginId.test(plugin.id)) throw new ValidationError(`Invalid plugin ID: ${plugin.id}`);
    if (!semver.test(plugin.version))
      throw new ValidationError(`Invalid plugin version: ${plugin.id}`);
    if (byId.has(plugin.id)) throw new DuplicateRegistrationError(`Duplicate plugin: ${plugin.id}`);
    byId.set(plugin.id, plugin);
  }
  for (const plugin of byId.values())
    for (const dependency of plugin.dependsOn ?? []) {
      if (!byId.has(dependency))
        throw new DependencyError(`Plugin ${plugin.id} depends on missing plugin ${dependency}`);
    }
  const result: EmbodyPlugin[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, path: readonly string[]): void => {
    if (visited.has(id)) return;
    if (visiting.has(id))
      throw new DependencyError(`Plugin dependency cycle: ${[...path, id].join(" -> ")}`);
    visiting.add(id);
    const plugin = byId.get(id)!;
    for (const dependency of [...(plugin.dependsOn ?? [])].sort()) visit(dependency, [...path, id]);
    visiting.delete(id);
    visited.add(id);
    result.push(plugin);
  };
  for (const id of [...byId.keys()].sort()) visit(id, []);
  return result;
}

class ServiceRegistry {
  private readonly values = new Map<string, { readonly owner: string; readonly value: unknown }>();
  public register(owner: string, name: string, value: unknown): void {
    const key = formatTarget([owner, name]);
    if (this.values.has(key)) throw new DuplicateRegistrationError(`Duplicate service: ${key}`);
    this.values.set(key, { owner, value });
  }
  public get<T>(requester: string, dependencies: readonly string[], key: string): T {
    const service = this.values.get(key);
    if (service === undefined)
      throw new DependencyError(`Plugin ${requester} requested unavailable service ${key}`);
    if (service.owner !== requester && !dependencies.includes(service.owner)) {
      throw new DependencyError(
        `Plugin ${requester} has not declared dependency on service owner ${service.owner}`,
      );
    }
    return service.value as T;
  }
}

function bootContext(
  registry: ServiceRegistry,
  plugin: EmbodyPlugin,
  principal: Principal,
): KernelContext {
  return {
    principal,
    orgId: principal.orgId,
    entities: {},
    services: { get: <T>(key: string) => registry.get<T>(plugin.id, plugin.dependsOn ?? [], key) },
    events: { publish: () => Promise.resolve() },
    progress: () => undefined,
    can: () => false,
  } as unknown as KernelContext;
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) freeze(item);
  }
  return value;
}

export class Kernel {
  public state: KernelState = "created";
  private bootPromise: Promise<void> | undefined;
  private sorted: readonly EmbodyPlugin[] = [];
  private readonly registry = new ServiceRegistry();
  private readonly started: KernelComponent[] = [];
  private cleaned = false;
  private readonly hooks = new Map<
    string,
    { readonly id: string; readonly handler: HookHandler }[]
  >();
  private readonly actions = new Map<string, ActionDefinition>();
  private readonly eventHandlers = new Map<
    string,
    { readonly id: string; readonly handler: EventHandler }[]
  >();
  private readonly entities = new Map<string, CompiledEntity>();
  private declarationHooks: ReturnType<typeof declarationHooks> = [];
  private readonly workflows = new Map<string, CompiledWorkflow>();
  private _manifest: AppManifest | undefined;

  public constructor(private readonly options: KernelOptions) {}
  public get profile(): KernelProfile {
    return this.options.profile ?? "reference";
  }
  public get manifest(): AppManifest {
    if (this._manifest === undefined)
      throw new DependencyError("Kernel manifest is unavailable before boot");
    return this._manifest;
  }
  public get plugins(): readonly EmbodyPlugin[] {
    return this.sorted;
  }
  public get workflowTargets(): readonly string[] {
    return [...this.workflows.keys()].sort();
  }
  public get actionTargets(): readonly string[] {
    return [...this.actions.keys()].sort();
  }
  /**
   * Whether a framework-generated event (CRUD or workflow lifecycle) is written to the outbox.
   * The durable profile writes one only when this app handles it, so writes nobody listens to
   * never wake the app. Events published by actions are always written.
   */
  public retainsGeneratedEvent(eventName: string): boolean {
    if (this.profile === "request-only") return false;
    if (this.profile === "durable") return this.eventHandlers.has(eventName);
    return true;
  }

  public boot(): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (this.bootPromise !== undefined) return this.bootPromise;
    if (this.state !== "created")
      return Promise.reject(new DependencyError(`Cannot boot kernel in ${this.state} state`));
    this.state = "booting";
    this.bootPromise = this.runBoot();
    return this.bootPromise;
  }
  public async stop(): Promise<void> {
    if (this.state === "stopped") return;
    if (this.state === "booting") await this.bootPromise;
    if (this.state !== "ready" && this.state !== "failed") {
      this.state = "stopped";
      return;
    }
    this.state = "stopping";
    await this.cleanup();
    this.state = "stopped";
  }
  /**
   * Gives one organization's records stored before an entity declared `concurrency`,
   * `archivable`, `ordered` or `history` the server-owned fields they lack (see
   * {@link backfillServerFields}). Idempotent; reports each affected entity's counts.
   */
  public async backfillEntities(orgId: string): Promise<Readonly<Record<string, BackfillCounts>>> {
    if (this.state !== "ready") throw new DependencyError("Kernel is not ready");
    const storage = this.options.storage;
    if (storage.transaction === undefined)
      throw new DependencyError("Storage does not support transactions");
    const report: Record<string, BackfillCounts> = {};
    for (const entity of [...this.entities.values()].sort((a, b) =>
      a.target < b.target ? -1 : 1,
    )) {
      if (entity.declarations.serverFields.length === 0) continue;
      report[entity.target] = await storage.transaction(orgId, (tx) =>
        backfillServerFields(entity, orgId, tx),
      );
    }
    return report;
  }

  /** Executes a registered action in an org-bound transaction. */
  public async execute(
    target: string,
    input: unknown,
    options: ExecutionOptions | Principal,
  ): Promise<unknown> {
    const execution = this.normalizeExecutionOptions(options);
    const startedAt = Date.now();
    let outcome: "success" | "failure" | "cancelled" = "failure";
    let errorCode: string | undefined;
    try {
      if (this.state !== "ready") throw new DependencyError("Kernel is not ready");
      this.assertPrincipal(execution.principal);
      this.throwIfAborted(execution.signal);
      const action = this.actions.get(target);
      if (action === undefined) throw new NotFoundError("Action was not found");
      const parsed = action.input.safeParse(input);
      if (!parsed.success)
        throw new ValidationError(
          "Action input is invalid",
          parsed.error.issues.map((issue) => ({
            path: issue.path.map(String),
            message: issue.message,
          })),
        );
      if (!execution.legacy && !this.scopeAllows(execution.principal.scopes, target))
        throw new ForbiddenError("Permission denied");
      const run = async (tx: EntityTransaction): Promise<unknown> => {
        this.throwIfAborted(execution.signal);
        const context = this.executionContext(execution.principal, tx, execution);
        const result = await action.handler(parsed.data as never, context);
        this.throwIfAborted(execution.signal);
        if (action.output === undefined) return result;
        const output = action.output.safeParse(result);
        if (output.success) return output.data;
        throw new InternalError("Action returned invalid output");
      };
      if (this.options.storage.transaction === undefined)
        throw new DependencyError("Storage does not support transactions");
      const result = await this.options.storage.transaction(execution.principal.orgId, run);
      outcome = "success";
      return result;
    } catch (error) {
      if (execution.signal?.aborted) outcome = "cancelled";
      errorCode = error instanceof Error && "code" in error ? String(error.code) : "INTERNAL_ERROR";
      throw error;
    } finally {
      await execution.audit?.({
        target,
        orgId: execution.principal.orgId,
        actorId: execution.principal.actorId,
        ...(execution.principal.delegation === undefined
          ? {}
          : {
              subjectId: execution.principal.delegation.subjectId,
              ...(execution.principal.delegation.client === undefined
                ? {}
                : { client: execution.principal.delegation.client }),
            }),
        ...(execution.requestId === undefined ? {} : { requestId: execution.requestId }),
        ...(execution.traceparent === undefined ? {} : { traceparent: execution.traceparent }),
        durationMs: Date.now() - startedAt,
        outcome,
        ...(errorCode === undefined ? {} : { errorCode }),
      });
    }
  }
  /** Executes one already-claimed durable step. The worker owns persistence transitions. */
  /**
   * Runs one claimed step. `signal` aborts cooperatively (cancellation or worker shutdown) and
   * `deadlineMs` caps the step together with its own `timeoutMs`; neither kills arbitrary code.
   */
  public async executeWorkflowStep(
    step: WorkflowStepRecord,
    snapshot: WorkflowSnapshot,
    tx: EntityTransaction,
    options: { readonly signal?: AbortSignal; readonly deadlineMs?: number } = {},
  ): Promise<unknown> {
    const workflow = this.workflows.get(snapshot.definition);
    if (workflow === undefined || workflow.definition.version !== snapshot.definitionVersion)
      throw new DependencyError(
        `Workflow definition ${snapshot.definition}@${snapshot.definitionVersion} must be retained`,
      );
    const principal = snapshot.principal;
    this.assertPrincipal(principal);
    const permission = `${workflow.target}.${step.name}`;
    if (!this.scopeAllows(principal.scopes, permission))
      throw new ForbiddenError("Workflow actor permission was revoked");
    const definition = stepDefinition(workflow, step.name);
    // The step sees one signal for cancellation, worker shutdown and its own time limit.
    const controller = new AbortController();
    const forward = (): void => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener("abort", forward, { once: true });
    const limit = Math.min(definition.timeoutMs ?? Infinity, options.deadlineMs ?? Infinity);
    const base = this.executionContext(principal, tx, { principal, signal: controller.signal });
    const outputs = Object.fromEntries(
      snapshot.steps
        .filter((item) => item.output !== undefined)
        .map((item) => [item.name, item.output]),
    );
    const context = Object.freeze({
      ...base,
      workflowId: snapshot.id,
      input: freeze(snapshot.input),
      outputs: freeze(outputs),
      attempt: step.attempt,
    }) as WorkflowStepContext;
    let result: unknown;
    try {
      if (step.status === "compensating") {
        if (definition.compensate === undefined) return undefined;
        const compensate = definition.compensate;
        await bounded(() => compensate(step.output, context), limit, controller);
        return undefined;
      }
      if (controller.signal.aborted) throw new UnavailableError("Workflow step cancelled");
      result = await bounded(() => definition.handler(context), limit, controller);
    } finally {
      options.signal?.removeEventListener("abort", forward);
    }
    const parsed = definition.output?.safeParse(result);
    if (parsed !== undefined && !parsed.success)
      throw new InternalError("Workflow step returned invalid output");
    const value = parsed?.data ?? result;
    if (step.name === workflow.resultStep && workflow.definition.output !== undefined) {
      const final = workflow.definition.output.safeParse(value);
      if (!final.success) throw new InternalError("Workflow returned invalid output");
      return safeWorkflowValue(
        workflow.definition.redact?.(final.data, "output") ?? final.data,
        "Workflow output",
      );
    }
    return safeWorkflowValue(
      workflow.definition.redact?.(value, "output") ?? value,
      "Workflow step output",
    );
  }

  /** Delivers an already-persisted event to this app's matching handlers in registration order. */
  public async handleEvent(event: DomainEvent, tx: EntityTransaction): Promise<void> {
    if (this.state !== "ready") throw new DependencyError("Kernel is not ready");
    const principal: Principal = {
      orgId: event.orgId,
      actorId: "event-worker",
      actorType: "system",
      roles: [],
      scopes: ["*"],
    };
    const context = this.executionContext(principal, tx, { principal });
    for (const entry of this.eventHandlers.get(event.name) ?? []) {
      const reservation = await tx.inbox?.reserve(event.id, entry.id);
      if (reservation?.state === "duplicate" || reservation?.state === "completed") continue;
      try {
        await entry.handler(event, context);
        await tx.inbox?.complete(event.id, entry.id);
      } catch (error) {
        await tx.inbox?.fail(event.id, entry.id, "Event handler failed");
        throw error;
      }
    }
  }
  public async runHooks(
    key: string,
    payload: unknown,
    context: KernelContext,
    now: () => number = Date.now,
  ): Promise<readonly HookTrace[]> {
    const trace: HookTrace[] = [];
    for (const entry of this.hooks.get(key) ?? []) {
      const startedAt = now();
      try {
        await entry.handler(payload, context);
        trace.push({ handlerId: entry.id, startedAt, endedAt: now(), outcome: "success" });
      } catch (error) {
        const outcome = error instanceof HookVetoError ? "veto" : "error";
        trace.push({ handlerId: entry.id, startedAt, endedAt: now(), outcome });
        if (error instanceof HookVetoError) throw error;
        throw new InternalError(`Hook ${entry.id} failed`, { cause: error });
      }
    }
    return trace;
  }

  private async runBoot(): Promise<void> {
    const principal = this.options.principal ?? {
      orgId: "system",
      actorId: "kernel",
      actorType: "system",
      roles: [],
      scopes: [],
    };
    try {
      this.phase("resolve");
      this.sorted = sortPlugins(this.options.plugins);
      if (this.options.profile === "request-only") {
        assertRequestOnlyPlugins(this.sorted);
        if (this.options.components?.length)
          throw new DependencyError("Request-only kernels cannot start background components");
      }
      if (this.options.profile === "durable") {
        assertDurablePlugins(this.sorted);
        if (this.options.components?.length)
          throw new DependencyError("Durable kernels cannot start background components");
      }
      for (const workflow of compileWorkflows(this.sorted))
        this.workflows.set(workflow.target, workflow);
      this.phase("schema");
      for (const plugin of this.sorted)
        for (const [name, definition] of Object.entries(plugin.entities ?? {})) {
          const entity = compileEntity(plugin.id, name, definition);
          this.entities.set(entity.target, entity);
        }
      // Resolve references now so a missing or ambiguous target fails boot, not the first write.
      this.declarationHooks = declarationHooks([...this.entities.values()]);
      await this.options.storage.ensureSchema();
      this.phase("services");
      const serviceOverrides = (
        this.options as KernelOptions & {
          readonly serviceOverrides?: Readonly<Record<string, unknown>>;
        }
      ).serviceOverrides;
      const availableServiceKeys = new Set<string>();
      for (const plugin of this.sorted) {
        const services = plugin.services?.(bootContext(this.registry, plugin, principal)) ?? {};
        for (const [name, value] of Object.entries(services)) {
          const key = formatTarget([plugin.id, name]);
          availableServiceKeys.add(key);
          this.registry.register(plugin.id, name, serviceOverrides?.[key] ?? value);
        }
      }
      for (const key of Object.keys(serviceOverrides ?? {}))
        if (!availableServiceKeys.has(key))
          throw new DependencyError(`Cannot override unavailable service ${key}`);
      this.phase("init");
      for (const plugin of this.sorted)
        await plugin.init?.(bootContext(this.registry, plugin, principal));
      this.phase("registries");
      this.registerDefinitions();
      this.phase("manifest");
      this._manifest = freeze(
        compileManifest(
          this.sorted,
          this.options.app === undefined ? {} : { app: this.options.app },
        ),
      );
      this.phase("start");
      for (const component of this.options.components ?? []) {
        await component.start?.();
        this.started.push(component);
      }
      this.state = "ready";
    } catch (error) {
      await this.cleanup();
      this.state = "failed";
      throw error;
    }
  }
  private phase(phase: BootPhase): void {
    this.options.onPhase?.(phase);
  }
  private registerDefinitions(): void {
    // Declarations run before plugin hooks, so plugin hooks see validated data.
    for (const { key, id, handler } of this.declarationHooks) {
      const handlers = this.hooks.get(key) ?? [];
      handlers.push({ id, handler });
      this.hooks.set(key, handlers);
    }
    for (const plugin of this.sorted) {
      for (const [hook, handler] of Object.entries(plugin.hooks ?? {})) {
        const handlers = this.hooks.get(hook) ?? [];
        handlers.push({ id: `${plugin.id}.${hook}`, handler });
        this.hooks.set(hook, handlers);
      }
      for (const [name, entity] of Object.entries(plugin.entities ?? {})) {
        const compiled = this.entities.get(formatTarget([plugin.id, name]))!;
        for (const [operation, action] of Object.entries(generatedEntityActions(compiled)))
          this.registerAction(formatTarget([plugin.id, name, operation]), action);
        // Keep schema compilation and registration coupled even if manifests are inspected alone.
        void entity;
      }
      for (const [name, action] of Object.entries(plugin.actions ?? {}))
        this.registerAction(formatTarget([plugin.id, name]), action);
      for (const [name] of Object.entries(plugin.workflows ?? {}))
        this.registerWorkflowActions(formatTarget([plugin.id, name]));
      for (const [name, handler] of Object.entries(plugin.events ?? {})) {
        const handlers = this.eventHandlers.get(name) ?? [];
        handlers.push({ id: `${plugin.id}.${name}`, handler });
        this.eventHandlers.set(name, handlers);
      }
      if (Object.keys(plugin.events ?? {}).length > 0)
        this.registerDeadLetterActions(plugin.id, Object.keys(plugin.events ?? {}));
    }
  }
  /**
   * M15 dead-letter controls for the events one plugin handles. Every operation runs in the
   * caller's tenant transaction (row-level security in PostgreSQL) and re-checks the tenant and
   * event name; a mismatch throws, rolling back anything the storage call changed.
   */
  private registerDeadLetterActions(pluginId: string, eventNames: readonly string[]): void {
    const target = formatTarget([pluginId, "deadLetters"]);
    const handled = new Set(eventNames);
    const outbox = (ctx: KernelContext) => {
      const tx = (ctx as KernelContext & { readonly transaction?: EntityTransaction }).transaction;
      const port = tx?.outbox;
      if (!port?.list || !port.retryDeadLetter || !port.purgeDeadLetter)
        throw new DependencyError("Storage does not support dead-letter controls");
      return port as Required<NonNullable<EntityTransaction["outbox"]>>;
    };
    const visible = (row: DeadLetterRow | null, ctx: KernelContext): row is DeadLetterRow =>
      row !== null && row.orgId === ctx.orgId && handled.has(row.eventName);
    const view = (row: DeadLetterRow) => ({
      id: row.id,
      eventName: row.eventName,
      occurredAt: row.occurredAt,
      attempts: row.attempts,
      ...(row.lastError === undefined ? {} : { lastError: row.lastError.slice(0, 500) }),
    });
    const id = z.object({ id: z.string().min(1).max(200) });
    this.registerAction(`${target}.list`, {
      input: z.object({ limit: z.number().int().min(1).max(DEAD_LETTER_LIMIT).optional() }),
      handler: async (request: { limit?: number }, ctx: KernelContext) => {
        const rows = await outbox(ctx).list({ status: "dead_letter", limit: DEAD_LETTER_LIMIT });
        return {
          deadLetters: rows
            .filter((row) => visible(row, ctx))
            .slice(0, request.limit ?? DEAD_LETTER_LIMIT)
            .map(view),
        };
      },
    });
    this.registerAction(`${target}.retry`, {
      input: id,
      handler: async (request: { id: string }, ctx: KernelContext) => {
        const now = (this.options.now?.() ?? new Date()).toISOString();
        const row = await outbox(ctx).retryDeadLetter(request.id, now);
        if (!visible(row, ctx)) throw new NotFoundError("Dead letter was not found");
        return { id: row.id, status: row.status };
      },
    });
    this.registerAction(`${target}.purge`, {
      input: id,
      handler: async (request: { id: string }, ctx: KernelContext) => {
        const row = await outbox(ctx).purgeDeadLetter(request.id);
        if (!visible(row, ctx)) throw new NotFoundError("Dead letter was not found");
        return { id: row.id, purged: true };
      },
    });
  }
  private registerWorkflowActions(target: string): void {
    const workflow = this.workflows.get(target)!;
    const id = z.uuid();
    const repository = (tx: EntityTransaction) => {
      if (tx.workflows === undefined)
        throw new DependencyError("Storage does not support workflows");
      return tx.workflows;
    };
    this.registerAction(`${target}.start`, {
      input: z.object({
        input: workflow.definition.input,
        idempotencyKey: z.string().min(1).max(200),
      }),
      handler: async (request, ctx) => {
        const requestValue = request as {
          readonly input: unknown;
          readonly idempotencyKey: string;
        };
        const tx = (ctx as KernelContext & { readonly transaction?: EntityTransaction })
          .transaction;
        if (!tx) throw new DependencyError("Workflow transaction unavailable");
        const now = (this.options.now?.() ?? new Date()).toISOString();
        const input = safeWorkflowValue(
          workflow.definition.redact?.(requestValue.input, "input") ?? requestValue.input,
          "Workflow input",
        );
        try {
          const started = await repository(tx).start({
            id: randomUUID(),
            orgId: ctx.orgId,
            definition: target,
            definitionVersion: workflow.definition.version,
            idempotencyKey: requestValue.idempotencyKey,
            inputHash: workflowInputHash(requestValue.input),
            input,
            principal: ctx.principal,
            now,
            steps: workflow.order.map((name) => {
              const definition = stepDefinition(workflow, name);
              return {
                id: randomUUID(),
                name,
                dependencies: definition.dependsOn ?? [],
                scheduledAt: new Date(
                  new Date(now).getTime() + (definition.delayMs ?? 0),
                ).toISOString(),
                compensatable: definition.compensate !== undefined,
              };
            }),
          });
          if (started.created && this.retainsGeneratedEvent(`${target}.started`))
            await ctx.events.publish(`${target}.started`, { workflowId: started.instance.id });
          return repository(tx).get(started.instance.id);
        } catch (error) {
          if (error instanceof Error && error.message === "WORKFLOW_IDEMPOTENCY_CONFLICT")
            throw new ConflictError("Idempotency key was used with different workflow input");
          throw error;
        }
      },
    });
    const control =
      (operation: "get" | "cancel" | "retry") =>
      async (request: { id: string }, ctx: KernelContext) => {
        const tx = (ctx as KernelContext & { readonly transaction?: EntityTransaction })
          .transaction;
        if (!tx) throw new DependencyError("Workflow transaction unavailable");
        const repo = repository(tx);
        const now = (this.options.now?.() ?? new Date()).toISOString();
        const value =
          operation === "get"
            ? await repo.get(request.id)
            : operation === "cancel"
              ? await repo.cancel(request.id, now)
              : await repo.retry(request.id, now);
        if (value === null) throw new NotFoundError("Workflow was not found");
        const eventName = `${target}.${operation === "get" ? "statused" : operation + "led"}`;
        if (this.retainsGeneratedEvent(eventName))
          await ctx.events.publish(eventName, { workflowId: request.id });
        return value;
      };
    this.registerAction(`${target}.status`, { input: z.object({ id }), handler: control("get") });
    this.registerAction(`${target}.cancel`, {
      input: z.object({ id }),
      handler: control("cancel"),
    });
    this.registerAction(`${target}.retry`, { input: z.object({ id }), handler: control("retry") });
  }
  private registerAction(target: string, action: ActionDefinition): void {
    if (this.actions.has(target))
      throw new DuplicateRegistrationError(`Duplicate action: ${target}`);
    this.actions.set(target, action);
  }
  private executionContext(
    principal: Principal,
    tx: EntityTransaction,
    execution: ExecutionOptions,
  ): KernelContext {
    const entities: Record<string, EntityStoreAccessor<never>> = {};
    for (const entity of this.entities.values()) {
      const lifecycle = {
        actor: { actorId: principal.actorId, actorType: principal.actorType },
        beforeCreate: (payload: unknown) =>
          this.runHooks(`${entity.target}.beforeCreate`, payload, context).then(() => undefined),
        afterCreate: (payload: unknown) =>
          this.runHooks(`${entity.target}.afterCreate`, payload, context).then(() => undefined),
        beforeUpdate: (payload: unknown) =>
          this.runHooks(`${entity.target}.beforeUpdate`, payload, context).then(() => undefined),
        afterUpdate: (payload: unknown) =>
          this.runHooks(`${entity.target}.afterUpdate`, payload, context).then(() => undefined),
        beforeDelete: (payload: unknown) =>
          this.runHooks(`${entity.target}.beforeDelete`, payload, context).then(() => undefined),
        afterDelete: (payload: unknown) =>
          this.runHooks(`${entity.target}.afterDelete`, payload, context).then(() => undefined),
        publish: (eventName: string, payload: unknown) => {
          if (!this.retainsGeneratedEvent(eventName)) {
            // Generated CRUD notifications nobody handles have zero retention, not delivery
            // semantics. Entity writes and synchronous hooks still share the original transaction.
            this.validateEvent(eventName, payload);
            return Promise.resolve();
          }
          return context.events.publish(eventName, payload);
        },
      };
      entities[entity.entityType] = entity.createStore(principal.orgId, {
        ...tx,
        lifecycle,
      }) as EntityStoreAccessor<never>;
    }
    const context = {
      principal,
      orgId: principal.orgId,
      ...(execution.requestId === undefined ? {} : { requestId: execution.requestId }),
      ...(execution.traceparent === undefined ? {} : { traceparent: execution.traceparent }),
      ...(execution.signal === undefined ? {} : { signal: execution.signal }),
      entities,
      transaction: tx,
      services: {
        get: <T>(key: string) =>
          this.registry.get<T>(
            "runtime",
            this.sorted.map(({ id }) => id),
            key,
          ),
      },
      events: {
        publish: async (eventName: string, payload: unknown) => {
          if (this.options.profile === "request-only")
            throw new DependencyError(
              "Request-only actions cannot publish events requiring delivery; use reference mode",
            );
          if (tx.outbox === undefined)
            throw new DependencyError("Storage transaction does not support outbox");
          this.validateEvent(eventName, payload);
          const id = this.options.eventId?.();
          await tx.outbox.enqueue(principal.orgId, {
            ...(id === undefined ? {} : { id }),
            eventName,
            payload,
            occurredAt: (this.options.now?.() ?? new Date()).toISOString(),
            ...(execution.requestId === undefined ? {} : { correlationId: execution.requestId }),
            producerPluginId: eventName.split(".")[0]!,
          });
        },
      },
      progress: (update: ProgressUpdate) => {
        const parsed = progressUpdateSchema.safeParse(update);
        if (!parsed.success) throw new ValidationError("Progress update is invalid");
        execution.progress?.({
          message: parsed.data.message,
          ...(parsed.data.percent === undefined ? {} : { percent: parsed.data.percent }),
        });
      },
      can: (action: string) => this.scopeAllows(principal.scopes, action),
    } as unknown as KernelContext;
    return context;
  }
  private validateEvent(eventName: string, payload: unknown): void {
    if (!/^[a-z][A-Za-z0-9_-]*(?:\.[a-z][A-Za-z0-9_-]*)+$/.test(eventName))
      throw new ValidationError("Event name is invalid");
    let encoded: string;
    try {
      encoded = JSON.stringify(payload, (_key, value: unknown) => {
        if (
          typeof value === "bigint" ||
          typeof value === "function" ||
          typeof value === "symbol" ||
          (typeof value === "number" && !Number.isFinite(value))
        )
          throw new TypeError("Unsupported JSON value");
        return value;
      });
    } catch {
      throw new ValidationError("Event payload must be JSON serializable");
    }
    if (encoded === undefined || Buffer.byteLength(encoded, "utf8") > 256 * 1024)
      throw new ValidationError("Event payload must be JSON serializable and at most 256 KiB");
  }
  private normalizeExecutionOptions(
    options: ExecutionOptions | Principal,
  ): ExecutionOptions & { readonly legacy: boolean } {
    if ("principal" in options) return { ...options, legacy: false };
    return { principal: options, legacy: true };
  }
  private assertPrincipal(principal: Principal): void {
    if (
      !principal ||
      typeof principal.orgId !== "string" ||
      !principal.orgId ||
      typeof principal.actorId !== "string" ||
      !principal.actorId ||
      !["agent", "human", "system"].includes(principal.actorType) ||
      !Array.isArray(principal.roles) ||
      !Array.isArray(principal.scopes) ||
      !principal.roles.every((role) => typeof role === "string") ||
      !principal.scopes.every((scope) => typeof scope === "string") ||
      (principal.delegation !== undefined &&
        (principal.actorType !== "agent" || !isValidDelegation(principal.delegation)))
    )
      throw new ValidationError("Principal is invalid");
  }
  private scopeAllows(scopes: readonly string[], target: string): boolean {
    const parts = target.split(".");
    return scopes.some((scope) => {
      if (scope === target || scope === parts.join(":")) return true;
      if (!scope.endsWith(":*")) return false;
      const prefix = scope.slice(0, -2).split(":");
      return prefix.length < parts.length && prefix.every((part, index) => part === parts[index]);
    });
  }
  private throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new UnavailableError("Execution cancelled");
  }
  private async cleanup(): Promise<void> {
    if (this.cleaned) return;
    this.cleaned = true;
    for (const component of [...this.started].reverse()) await component.stop?.();
    this.started.length = 0;
    await this.options.storage.close();
  }
}

/**
 * Runs a step until it settles. At its time limit or on abort the step is signalled, and this
 * still waits for it to settle, so a late write can never escape the step's transaction after
 * the worker records the outcome. A cancelled step that still succeeds returns its result so it
 * is compensated. Cancellation is cooperative, not a kill.
 */
async function bounded<T>(
  start: () => T | Promise<T>,
  limit: number,
  controller: AbortController,
): Promise<T> {
  const run = Promise.resolve().then(start);
  let reason: "timed out" | "cancelled" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    onAbort = () => {
      reason ??= "cancelled";
      resolve();
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    if (limit !== Infinity)
      timer = setTimeout(() => {
        reason = "timed out";
        controller.abort();
      }, limit);
  });
  try {
    const first = await Promise.race([
      run.then(
        (value) => ({ settled: true as const, value }),
        (error: unknown) => ({ settled: true as const, error }),
      ),
      stopped.then(() => ({ settled: false as const })),
    ]);
    if (first.settled && reason === undefined) {
      if ("error" in first) throw first.error;
      return first.value;
    }
    const late = await run.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
    // A cancelled step that still finished has done its effect: report it so it is compensated.
    if (reason === "cancelled" && late.ok) return late.value;
    throw new UnavailableError(`Workflow step ${reason ?? "cancelled"}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) controller.signal.removeEventListener("abort", onAbort);
  }
}
