import type { z } from "zod";

export type ActorType = "agent" | "human" | "system";

export interface Principal {
  readonly orgId: string;
  readonly actorId: string;
  readonly actorType: ActorType;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * Present when an agent acts on behalf of another subject, for example a model calling tools
   * through an MCP client for the signed-in person. `actorType` is then `agent`.
   */
  readonly delegation?: Delegation;
}

/** The subject an agent principal acts for. */
export interface Delegation {
  /** The human or system the credential was issued to. At most 200 characters. */
  readonly subjectId: string;
  readonly subjectType: "human" | "system";
  /** Verified client identifier (for example an OAuth client ID). At most 200 characters. */
  readonly client?: string;
}

const DELEGATION_LIMIT = 200;

/** Structural check for a delegation record; used by the kernel and token verifiers. */
export function isValidDelegation(value: unknown): value is Delegation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { subjectId, subjectType, client, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    typeof subjectId === "string" &&
    subjectId.length > 0 &&
    subjectId.length <= DELEGATION_LIMIT &&
    (subjectType === "human" || subjectType === "system") &&
    (client === undefined ||
      (typeof client === "string" && client.length > 0 && client.length <= DELEGATION_LIMIT))
  );
}

export interface EntityRecord<TData = Readonly<Record<string, unknown>>> {
  readonly id: string;
  readonly orgId: string;
  readonly entityType: string;
  readonly data: TData;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EntityListOptions<TData> {
  readonly filter?: Partial<TData>;
  readonly sort?: { readonly field: keyof TData & string; readonly direction: "asc" | "desc" };
  readonly limit?: number;
  readonly offset?: number;
}

export interface EntityBulkUpdate<TData> {
  readonly id: string;
  readonly data: Partial<TData>;
}

/** Options for {@link EntityStoreAccessor.listAll}. */
export interface EntityListAllOptions<TData> {
  readonly filter?: Partial<TData>;
  readonly sort?: { readonly field: keyof TData & string; readonly direction: "asc" | "desc" };
  /** Most records the caller accepts. Defaults to 1000, at most 10000. */
  readonly max?: number;
}

export interface EntityStoreAccessor<TData = Record<string, unknown>, TCreate = TData> {
  create(data: TCreate): Promise<EntityRecord<TData>>;
  get(id: string): Promise<EntityRecord<TData>>;
  /** Returns records in input order. Empty input is allowed; any missing record rejects the call. */
  getMany(ids: readonly string[]): Promise<readonly EntityRecord<TData>[]>;
  list(options?: EntityListOptions<TData>): Promise<readonly EntityRecord<TData>[]>;
  /**
   * Returns every matching record, reading pages of 100. Rejects with a conflict instead of
   * returning a truncated set when more than `max` records match.
   */
  listAll(options?: EntityListAllOptions<TData>): Promise<readonly EntityRecord<TData>[]>;
  update(id: string, data: Partial<TData>): Promise<EntityRecord<TData>>;
  /** Updates at least one unique ID atomically in input order using normal hooks and events. */
  updateMany(updates: readonly EntityBulkUpdate<TData>[]): Promise<readonly EntityRecord<TData>[]>;
  delete(id: string): Promise<EntityRecord<TData>>;
}

export interface ProgressUpdate {
  readonly percent?: number;
  readonly message: string;
}

/** Per-request controls for the transport-neutral action execution pipeline. */
export interface ExecutionOptions {
  readonly principal: Principal;
  readonly requestId?: string;
  readonly traceparent?: string;
  readonly signal?: AbortSignal;
  readonly progress?: (update: ProgressUpdate) => void;
  readonly audit?: (event: ExecutionAuditEvent) => void | Promise<void>;
}

export interface ExecutionAuditEvent {
  readonly target: string;
  readonly orgId: string;
  readonly actorId: string;
  readonly requestId?: string;
  readonly traceparent?: string;
  readonly durationMs: number;
  readonly outcome: "success" | "failure" | "cancelled";
  readonly errorCode?: string;
  /** The delegating subject when the actor is an agent acting on someone's behalf. */
  readonly subjectId?: string;
  readonly client?: string;
}

export interface KernelServices {
  get<T = unknown>(serviceKey: string): T;
}

declare const kernelContextBrand: unique symbol;

export interface KernelContext {
  /** @internal Constructed only by the kernel runtime. */
  readonly [kernelContextBrand]: true;
  readonly principal: Principal;
  readonly orgId: string;
  readonly requestId?: string;
  readonly traceparent?: string;
  readonly signal?: AbortSignal;
  readonly entities: Readonly<Record<string, EntityStoreAccessor<never>>>;
  readonly services: KernelServices;
  readonly events: {
    publish<T = unknown>(eventName: string, payload: T): Promise<void>;
  };
  progress(update: ProgressUpdate): void;
  can(action: string, resource?: string): Promise<boolean> | boolean;
}

/** A stored record's data as plain JSON, before or after a conversion. */
export type ConversionRecord = Readonly<Record<string, unknown>>;
/**
 * Turns every stored record of an entity from the previous shape into the new one (`up`) and,
 * optionally, back (`down`, which makes a rollback keep records written since the deploy).
 * Both must be pure and deterministic: they may run again for the same record after a crash,
 * and must return the record's complete new data.
 */
export interface EntityConversion {
  /**
   * Stable name, unique within the entity, 1-64 characters of `a-z0-9._-`. A conversion
   * with an ID the live app has not declared yet is pending for the next deploy. Never reuse or
   * change an ID, and keep declared conversions in order.
   */
  readonly id: string;
  readonly up: (data: ConversionRecord) => ConversionRecord | Promise<ConversionRecord>;
  readonly down?: (data: ConversionRecord) => ConversionRecord | Promise<ConversionRecord>;
}

/**
 * Who may perform a generated write. `never` forbids it for every caller, including plugin code;
 * an object requires every listed condition.
 */
export type EntityAccessRule =
  | "never"
  | {
      readonly actorType?: ActorType | readonly ActorType[];
      readonly role?: string;
    };

/** A state machine over one enum field. Every state named here must be a value of that enum. */
export interface EntityStatesDefinition<TField extends string = string> {
  readonly field: TField;
  /** Allowed moves. A state missing from this map has no outgoing transitions. */
  readonly transitions: Readonly<Record<string, readonly string[]>>;
  /** States a record may be created in. Defaults to every state. */
  readonly initial?: readonly string[];
  /** Fields that must be non-empty (not null, empty string or empty array) while in a state. */
  readonly requires?: Readonly<Record<string, readonly string[]>>;
  /** Fields reset to their default (or null) when a record enters a state. */
  readonly clears?: Readonly<Record<string, readonly string[]>>;
}

export interface EntityPolicyDefinition {
  readonly create?: EntityAccessRule;
  readonly update?: EntityAccessRule;
  readonly delete?: EntityAccessRule;
  /** Rules for entering particular states, checked in addition to `update`. */
  readonly transition?: Readonly<Record<string, EntityAccessRule>>;
}

export interface EntityDefinition<TSchema extends z.ZodObject = z.ZodObject> {
  /**
   * Conversions for records stored by earlier versions, oldest first. Required in the deploy
   * that renames or removes a field of this entity.
   */
  readonly conversions?: readonly EntityConversion[];
  readonly description?: string;
  readonly schema: TSchema;
  readonly indexes?: readonly (keyof z.output<TSchema> & string)[];
  readonly defaultSort?: {
    readonly field: keyof z.output<TSchema> & string;
    readonly direction: "asc" | "desc";
  };
  /** Presentation hints for generated views and tool descriptions. */
  readonly display?: {
    readonly title?: keyof z.output<TSchema> & string;
    readonly subtitle?: keyof z.output<TSchema> & string;
  };
  /** A state machine with a generated `transition` action. */
  readonly states?: EntityStatesDefinition<keyof z.output<TSchema> & string>;
  /**
   * `revision` adds a server-owned `revision` counter. Generated update, transition, move,
   * archive and restore actions then require the caller's last-read `expectedRevision`.
   */
  readonly concurrency?: "revision";
  /**
   * Manual ordering. Adds a server-owned `position`, appends new records to the end of their
   * group and generates a `move` action.
   */
  readonly ordered?: true | { readonly within?: keyof z.output<TSchema> & string };
  /**
   * Adds a server-owned `archived` flag with generated `archive` and `restore` actions. The
   * generated `list` hides archived records unless asked. `locksChildren` vetoes writes to records
   * that reference an archived record of this entity.
   */
  readonly archivable?: boolean | { readonly locksChildren?: boolean };
  /**
   * Append-only history attached to a parent field: updates and deletes are refused, and the
   * server assigns `authorId`, `authorType` and a per-parent `sequence`.
   */
  readonly history?: { readonly on: keyof z.output<TSchema> & string };
  readonly policy?: EntityPolicyDefinition;
}

/** Fields the framework adds to an entity's stored data, derived from its declarations. */
export type EntityServerFields<TDefinition> = (TDefinition extends {
  readonly concurrency: "revision";
}
  ? { readonly revision: number }
  : unknown) &
  (TDefinition extends { readonly ordered: true | object }
    ? { readonly position: number }
    : unknown) &
  (TDefinition extends { readonly archivable: true | object }
    ? { readonly archived: boolean }
    : unknown) &
  (TDefinition extends { readonly history: object }
    ? {
        readonly sequence: number;
        readonly authorId: string;
        readonly authorType: ActorType;
      }
    : unknown);

export type ActionInput<TInput extends z.ZodType> = z.ZodType extends TInput
  ? never
  : z.output<TInput>;
export type ActionResult<TOutput extends z.ZodType | undefined> = TOutput extends z.ZodType
  ? z.output<TOutput>
  : unknown;

export type ActionHandler<TInput extends z.ZodType, TOutput extends z.ZodType | undefined> = (
  input: ActionInput<TInput>,
  ctx: KernelContext,
) => Promise<ActionResult<TOutput>> | ActionResult<TOutput>;

/** `read` (no side effects), `write` (creates or changes state) or `destructive`. */
export type ActionEffect = "read" | "write" | "destructive";

export interface ActionDefinition<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType | undefined = z.ZodType | undefined,
> {
  /** Short human-readable name, at most 80 characters. */
  readonly title?: string;
  readonly description?: string;
  /**
   * `read` (no side effects), `write` or `destructive`. Clients use it for approval prompts and
   * read-only access. Undeclared actions are treated as `write`.
   */
  readonly effect?: ActionEffect;
  /** True when repeating the call with the same input has no additional effect. */
  readonly idempotent?: boolean;
  readonly input: TInput;
  readonly output?: TOutput;
  readonly handler: ActionHandler<TInput, TOutput>;
}

export type HookHandler<TPayload = unknown> = (
  payload: TPayload,
  ctx: KernelContext,
) => Promise<void> | void;

export interface DomainEvent<TPayload = unknown> {
  readonly id: string;
  readonly name: string;
  readonly orgId: string;
  readonly payload: TPayload;
  readonly occurredAt: string;
}

export type EventHandler<TPayload = unknown> = (
  event: DomainEvent<TPayload>,
  ctx: KernelContext,
) => Promise<void> | void;

export type WorkflowStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "compensating"
  | "compensated";
export type WorkflowStepStatus =
  | "blocked"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "compensating"
  | "compensated"
  | "compensation_failed";

export interface WorkflowRetryPolicy {
  /** Total attempts, including the first. */
  readonly maxAttempts: number;
  readonly backoffMs?: number;
}

export interface WorkflowStepContext<
  TInput = unknown,
  TOutputs extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> extends KernelContext {
  readonly workflowId: string;
  readonly input: Readonly<TInput>;
  readonly outputs: Readonly<TOutputs>;
  readonly attempt: number;
}

export type WorkflowStepHandler<
  TInput,
  TOutputs extends Readonly<Record<string, unknown>>,
  TOutput,
> = {
  bivarianceHack(context: WorkflowStepContext<TInput, TOutputs>): Promise<TOutput> | TOutput;
}["bivarianceHack"];
export type WorkflowCompensationHandler<
  TInput,
  TOutputs extends Readonly<Record<string, unknown>>,
  TOutput,
> = {
  bivarianceHack(
    output: TOutput,
    context: WorkflowStepContext<TInput, TOutputs>,
  ): Promise<void> | void;
}["bivarianceHack"];

export interface WorkflowStepDefinition<
  TInput = unknown,
  TOutputs extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TOutput = unknown,
> {
  readonly description?: string;
  readonly dependsOn?: readonly string[];
  readonly output?: z.ZodType<TOutput>;
  readonly retry?: WorkflowRetryPolicy;
  readonly timeoutMs?: number;
  /** A persisted delay before the step becomes claimable. */
  readonly delayMs?: number;
  readonly handler: WorkflowStepHandler<TInput, TOutputs, TOutput>;
  readonly compensate?: WorkflowCompensationHandler<TInput, TOutputs, TOutput>;
}

export interface WorkflowDefinition<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType | undefined = z.ZodType | undefined,
  TSteps extends Readonly<Record<string, WorkflowStepDefinition>> = Readonly<
    Record<string, WorkflowStepDefinition>
  >,
> {
  readonly description?: string;
  /** Stable workflow version. In-flight instances remain pinned to it. */
  readonly version: string;
  readonly input: TInput;
  readonly output?: TOutput;
  readonly steps: TSteps;
  /** Name of the step whose output is the workflow result. Defaults to the sole sink step. */
  readonly resultStep?: keyof TSteps & string;
  /** Stored JSON is limited and secrets must be redacted by this policy before persistence. */
  readonly redact?: (value: unknown, kind: "input" | "output") => unknown;
}

/** Preserves a workflow definition while contextually typing step input from its input schema. */
export function defineWorkflow<const TInput extends z.ZodType>(input: TInput) {
  return <
    const TSteps extends Readonly<Record<string, WorkflowStepDefinition<ActionInput<TInput>>>>,
  >(definition: {
    readonly description?: string;
    readonly version: string;
    readonly output?: z.ZodType;
    readonly steps: TSteps;
    readonly resultStep?: keyof TSteps & string;
    readonly redact?: (value: unknown, kind: "input" | "output") => unknown;
  }): typeof definition & { readonly input: TInput } => ({ ...definition, input });
}

/** Marks a workflow failure as terminal even when attempts remain. */
export class NonRetryableWorkflowError extends Error {}

export interface EmbodyPlugin<
  TConfig = unknown,
  TEntities extends Readonly<Record<string, EntityDefinition>> = Readonly<
    Record<string, EntityDefinition>
  >,
  TActions extends Readonly<Record<string, ActionDefinition>> = Readonly<
    Record<string, ActionDefinition>
  >,
> {
  readonly id: string;
  readonly version: string;
  readonly dependsOn?: readonly string[];
  readonly config?: TConfig;
  readonly services?: (ctx: KernelContext) => Readonly<Record<string, unknown>>;
  readonly entities?: TEntities;
  readonly actions?: TActions;
  readonly hooks?: Readonly<Record<string, HookHandler>>;
  readonly workflows?: Readonly<Record<string, WorkflowDefinition>>;
  readonly events?: Readonly<Record<string, EventHandler>>;
  readonly init?: (ctx: KernelContext) => Promise<void> | void;
}

export type CheckedActionDefinition<TAction> = TAction extends {
  readonly input: infer TInput extends z.ZodType;
  readonly output?: infer TOutput extends z.ZodType;
}
  ? TAction & {
      readonly handler: (
        input: z.output<TInput>,
        ctx: KernelContext,
      ) => Promise<z.output<TOutput>> | z.output<TOutput>;
    }
  : TAction extends { readonly input: infer TInput extends z.ZodType }
    ? TAction & {
        readonly handler: (input: z.output<TInput>, ctx: KernelContext) => unknown;
      }
    : never;

export type CheckedPluginDefinition<TPlugin> = TPlugin extends {
  readonly actions: infer TActions extends Readonly<Record<string, unknown>>;
}
  ? {
      readonly actions: {
        readonly [TName in keyof TActions]: CheckedActionDefinition<TActions[TName]>;
      };
    }
  : unknown;

export type TypedEntityContext<TEntities extends Readonly<Record<string, EntityDefinition>>> = Omit<
  KernelContext,
  "entities"
> & {
  readonly entities: {
    readonly [TName in keyof TEntities]: EntityStoreAccessor<
      TypedEntityData<TEntities[TName]>,
      TypedEntityCreateData<TEntities[TName]>
    >;
  };
};

/** Stored data of an entity: its schema output plus the fields its declarations add. */
export type TypedEntityData<TDefinition> =
  TDefinition extends EntityDefinition<infer TSchema>
    ? z.output<TSchema> & EntityServerFields<TDefinition>
    : never;

/** Data accepted by `create`: schema input (defaults optional) plus optional server fields. */
export type TypedEntityCreateData<TDefinition> =
  TDefinition extends EntityDefinition<infer TSchema>
    ? z.input<TSchema> & Partial<EntityServerFields<TDefinition>>
    : never;

export interface PluginHookRegistration {
  readonly key: string;
  readonly handler: HookHandler;
}

export interface PluginDefinitionHelpers<
  TEntities extends Readonly<Record<string, EntityDefinition>>,
> {
  action<TInput extends z.ZodType, TOutput extends z.ZodType>(
    this: void,
    definition: {
      readonly description?: string;
      readonly title?: string;
      readonly effect?: ActionEffect;
      readonly idempotent?: boolean;
      readonly input: TInput;
      readonly output: TOutput;
      readonly handler: (
        input: z.output<TInput>,
        ctx: TypedEntityContext<TEntities>,
      ) => Promise<z.output<TOutput>> | z.output<TOutput>;
    },
  ): {
    readonly description?: string;
    readonly title?: string;
    readonly effect?: ActionEffect;
    readonly idempotent?: boolean;
    readonly input: TInput;
    readonly output: TOutput;
    readonly handler: (
      input: z.output<TInput>,
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<z.output<TOutput>> | z.output<TOutput>;
  };
  action<TInput extends z.ZodType>(
    this: void,
    definition: {
      readonly description?: string;
      readonly title?: string;
      readonly effect?: ActionEffect;
      readonly idempotent?: boolean;
      readonly input: TInput;
      readonly handler: (input: z.output<TInput>, ctx: TypedEntityContext<TEntities>) => unknown;
    },
  ): {
    readonly description?: string;
    readonly title?: string;
    readonly effect?: ActionEffect;
    readonly idempotent?: boolean;
    readonly input: TInput;
    readonly handler: (input: z.output<TInput>, ctx: TypedEntityContext<TEntities>) => unknown;
  };
  beforeUpdate<TEntity extends keyof TEntities & string>(
    this: void,
    entity: TEntity,
    handler: (
      payload: {
        readonly current: EntityRecord<TypedEntityData<TEntities[TEntity]>>;
        readonly patch: Partial<TypedEntityData<TEntities[TEntity]>>;
      },
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<void> | void,
  ): PluginHookRegistration;
  afterUpdate<TEntity extends keyof TEntities & string>(
    this: void,
    entity: TEntity,
    handler: (
      payload: {
        readonly current: EntityRecord<TypedEntityData<TEntities[TEntity]>>;
        readonly updated: EntityRecord<TypedEntityData<TEntities[TEntity]>>;
      },
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<void> | void,
  ): PluginHookRegistration;
  /** Runs before a record is stored. `data` is the normalized object that will be persisted. */
  beforeCreate<TEntity extends keyof TEntities & string>(
    this: void,
    entity: TEntity,
    handler: (
      payload: { readonly data: TypedEntityData<TEntities[TEntity]> },
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<void> | void,
  ): PluginHookRegistration;
  afterCreate<TEntity extends keyof TEntities & string>(
    this: void,
    entity: TEntity,
    handler: (
      payload: { readonly record: EntityRecord<TypedEntityData<TEntities[TEntity]>> },
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<void> | void,
  ): PluginHookRegistration;
  beforeDelete<TEntity extends keyof TEntities & string>(
    this: void,
    entity: TEntity,
    handler: (
      payload: { readonly current: EntityRecord<TypedEntityData<TEntities[TEntity]>> },
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<void> | void,
  ): PluginHookRegistration;
  afterDelete<TEntity extends keyof TEntities & string>(
    this: void,
    entity: TEntity,
    handler: (
      payload: { readonly deleted: EntityRecord<TypedEntityData<TEntities[TEntity]>> },
      ctx: TypedEntityContext<TEntities>,
    ) => Promise<void> | void,
  ): PluginHookRegistration;
}

export interface PluginExtension {
  readonly actions?: Readonly<Record<string, unknown>>;
  readonly hooks?: readonly PluginHookRegistration[];
}

export type TypedPluginBase<
  TId extends string,
  TEntities extends Readonly<Record<string, EntityDefinition>>,
> = Omit<EmbodyPlugin, "id" | "entities" | "actions" | "hooks"> & {
  readonly id: TId;
  readonly entities: TEntities;
};

/**
 * Defines a plugin. The two-argument form provides typed action contexts and lifecycle hooks without
 * requiring callers to duplicate schema parsing or cast entity stores and hook payloads.
 */
export function definePlugin<
  const TId extends string,
  const TEntities extends Readonly<Record<string, EntityDefinition>>,
  const TExtension extends PluginExtension,
>(
  plugin: TypedPluginBase<TId, TEntities>,
  extend: (helpers: PluginDefinitionHelpers<TEntities>) => TExtension,
): EmbodyPlugin & TypedPluginBase<TId, TEntities> & Omit<TExtension, "hooks">;
export function definePlugin<const TPlugin extends EmbodyPlugin>(
  plugin: TPlugin & CheckedPluginDefinition<TPlugin>,
): TPlugin;
export function definePlugin(
  plugin: EmbodyPlugin,
  extend?: (
    helpers: PluginDefinitionHelpers<Readonly<Record<string, EntityDefinition>>>,
  ) => PluginExtension,
): EmbodyPlugin {
  if (extend === undefined) return plugin;
  const hook = (
    phase:
      | "beforeCreate"
      | "afterCreate"
      | "beforeUpdate"
      | "afterUpdate"
      | "beforeDelete"
      | "afterDelete",
    entity: string,
    handler: HookHandler<never>,
  ): PluginHookRegistration => ({
    key: `${plugin.id}.${entity}.${phase}`,
    handler: handler as HookHandler,
  });
  const extension = extend({
    action: ((definition: unknown) => definition) as PluginDefinitionHelpers<
      Readonly<Record<string, EntityDefinition>>
    >["action"],
    beforeCreate: (entity, handler) => hook("beforeCreate", entity, handler),
    afterCreate: (entity, handler) => hook("afterCreate", entity, handler),
    beforeUpdate: (entity, handler) => hook("beforeUpdate", entity, handler),
    afterUpdate: (entity, handler) => hook("afterUpdate", entity, handler),
    beforeDelete: (entity, handler) => hook("beforeDelete", entity, handler),
    afterDelete: (entity, handler) => hook("afterDelete", entity, handler),
  });
  return {
    ...plugin,
    ...(extension.actions === undefined
      ? {}
      : { actions: extension.actions as Readonly<Record<string, ActionDefinition>> }),
    ...(extension.hooks === undefined
      ? {}
      : { hooks: Object.fromEntries(extension.hooks.map(({ key, handler }) => [key, handler])) }),
  };
}
