import {
  z,
  type ActionDefinition,
  type EmbodyPlugin,
  type EntityRecord,
  type EntityStoreAccessor,
  type HookHandler,
  type KernelContext,
} from "@embody/core";
import { internalWrites, veto } from "./attach.js";

interface PreferenceData {
  readonly ownerId: string;
  readonly key: string;
  readonly value: unknown;
}
const key = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/, "Keys use letters, digits, '.', '_' or '-'");

/**
 * Per-person settings, such as a default board. `preferences.get`, `set`, `remove` and `list`
 * always act on the caller's own preferences; values are any JSON up to 16 KB. Writes through
 * the generated CRUD actions are refused so nobody can change another person's settings.
 */
export function preferences(options: { readonly id?: string } = {}): EmbodyPlugin {
  const id = options.id ?? "preferences";
  const internal = internalWrites();
  const store = (ctx: KernelContext) =>
    ctx.entities["preference"] as unknown as EntityStoreAccessor<PreferenceData>;
  const mine = async (ctx: KernelContext, name: string) =>
    (await store(ctx).list({ filter: { ownerId: ctx.principal.actorId, key: name }, limit: 1 }))[0];
  const value = z.json().refine((json) => JSON.stringify(json).length <= 16_384, {
    message: "Preference values are limited to 16 KB of JSON",
  });
  const own = "Use preferences.set and preferences.remove; they act on your own preferences.";
  const hooks: Record<string, HookHandler> = {
    [`${id}.preference.beforeCreate`]: () => {
      if (!internal.active()) veto(own);
    },
    [`${id}.preference.beforeUpdate`]: () => {
      if (!internal.active()) veto(own);
    },
    [`${id}.preference.beforeDelete`]: () => {
      if (!internal.active()) veto(own);
    },
  };
  const view = (record: EntityRecord<PreferenceData>) => ({
    key: record.data.key,
    value: record.data.value,
    updatedAt: record.updatedAt,
  });
  const actions: Record<string, ActionDefinition> = {
    get: {
      title: "Get a preference",
      description: "Your own value for a preference key, or null when it is not set.",
      effect: "read",
      input: z.object({ key }),
      handler: async (input, ctx) => {
        const found = await mine(ctx, (input as { key: string }).key);
        return found === undefined ? null : view(found);
      },
    },
    list: {
      title: "List my preferences",
      effect: "read",
      input: z.object({}),
      handler: async (_input, ctx) =>
        (await store(ctx).listAll({ filter: { ownerId: ctx.principal.actorId }, max: 1000 })).map(
          view,
        ),
    },
    set: {
      title: "Set a preference",
      description: "Sets one of your own preferences, replacing any earlier value.",
      effect: "write",
      idempotent: true,
      input: z.object({ key, value }),
      handler: async (input, ctx) => {
        const { key: name, value: next } = input as { key: string; value: unknown };
        const found = await mine(ctx, name);
        return view(
          await internal.run(() =>
            found === undefined
              ? store(ctx).create({ ownerId: ctx.principal.actorId, key: name, value: next })
              : store(ctx).update(found.id, { value: next }),
          ),
        );
      },
    },
    remove: {
      title: "Remove a preference",
      effect: "write",
      idempotent: true,
      input: z.object({ key }),
      handler: async (input, ctx) => {
        const found = await mine(ctx, (input as { key: string }).key);
        if (found !== undefined) await internal.run(() => store(ctx).delete(found.id));
        return { removed: found !== undefined };
      },
    },
  };
  return {
    id,
    version: "0.1.0",
    entities: {
      preference: {
        description: "A person's own setting. Change it with preferences.set.",
        schema: z.object({ ownerId: z.string().min(1).max(200), key, value }),
        indexes: ["ownerId", "key"],
      },
    },
    hooks,
    actions,
  };
}
