import { AsyncLocalStorage } from "node:async_hooks";
import { HookVetoError, type EmbodyPlugin, type EntityDefinition } from "@embody/core";

/** Options every attaching plugin takes. */
export interface AttachOptions {
  /** Entities to attach to, as `plugin.entity` targets (for example `tracker.card`). */
  readonly on: readonly string[];
  /** This plugin's ID. Each plugin has a default; set it to use one plugin twice. */
  readonly id?: string;
}

/** One target an attaching plugin adds entities and hooks to. */
export interface AttachTarget {
  /** `plugin.entity`. */
  readonly target: string;
  readonly plugin: string;
  readonly entity: string;
  /** The reference field the attached entity uses for this target: `<entity>Id`. */
  readonly field: string;
}

const TARGET = /^[a-z][a-z0-9-]{0,62}\.[a-zA-Z][a-zA-Z0-9_-]{0,62}$/;
const capital = (value: string) => `${value[0]!.toUpperCase()}${value.slice(1)}`;

/** Parses and checks `on`, refusing duplicates and two targets with the same entity name. */
export function attachTargets(kind: string, on: readonly string[]): readonly AttachTarget[] {
  if (on.length === 0) throw new Error(`${kind}: \`on\` needs at least one plugin.entity target`);
  const seen = new Set<string>();
  return on.map((target) => {
    if (!TARGET.test(target)) throw new Error(`${kind}: ${target} is not a plugin.entity target`);
    const [plugin, entity] = target.split(".") as [string, string];
    if (seen.has(entity))
      throw new Error(`${kind}: two targets share the entity name ${entity}; use two plugins`);
    seen.add(entity);
    return { target, plugin, entity, field: `${entity}Id` };
  });
}

/** `card` + `Comment` → `cardComment`: the attached entity's name for a target. */
export function attachedName(target: AttachTarget, suffix: string): string {
  return `${target.entity}${capital(suffix)}`;
}

/** The plugin IDs an attaching plugin depends on. */
export function dependencies(targets: readonly AttachTarget[]): readonly string[] {
  return [...new Set(targets.map((target) => target.plugin))].sort();
}

/**
 * Tracks writes a plugin makes from its own hooks, so its `beforeCreate` can refuse the same
 * write through the generated action (for example a caller forging an activity entry).
 */
export function internalWrites(): {
  run<T>(callback: () => Promise<T>): Promise<T>;
  readonly active: () => boolean;
} {
  const storage = new AsyncLocalStorage<true>();
  return {
    run: (callback) => storage.run(true, callback),
    active: () => storage.getStore() === true,
  };
}

export function veto(message: string): never {
  throw new HookVetoError(message);
}

/** A plugin built from generated entities and hooks, with its attachments recorded. */
export function attachingPlugin(options: {
  readonly id: string;
  readonly targets: readonly AttachTarget[];
  readonly entities: Readonly<Record<string, EntityDefinition>>;
  readonly hooks?: EmbodyPlugin["hooks"];
  readonly actions?: EmbodyPlugin["actions"];
}): EmbodyPlugin {
  return {
    id: options.id,
    version: "0.1.0",
    dependsOn: dependencies(options.targets),
    entities: options.entities,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    ...(options.actions === undefined ? {} : { actions: options.actions }),
  };
}
