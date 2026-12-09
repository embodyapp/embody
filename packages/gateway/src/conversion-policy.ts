import type { AppManifest } from "@embody/core";

/** Prefix of the operator-facing failure reason that carries the changed fields. */
export const FIELD_CHANGE_REASON = "FIELD_CHANGE_NEEDS_CONVERSION:";

const propertiesOf = (schema: unknown): string[] => {
  const properties = (schema as { properties?: unknown } | null | undefined)?.properties;
  return properties && typeof properties === "object" ? Object.keys(properties) : [];
};

/**
 * A release may rename or remove a field of an entity only together with a conversion for its
 * stored records. A removed property (a rename is a removal plus an addition) needs at least one
 * conversion the live release did not declare yet. Returns the refusal reason naming the
 * `entity.field` pairs, or null. Entities the live release lacks, and new fields, are free.
 */
export function conversionRefusal(
  live: Pick<AppManifest, "entities"> | undefined,
  next: Pick<AppManifest, "entities">,
): string | null {
  if (!live) return null;
  const missing: string[] = [];
  for (const [target, before] of Object.entries(live.entities)) {
    const after = next.entities[target];
    if (!after) continue;
    const kept = new Set(propertiesOf(after.schema));
    const removed = propertiesOf(before.schema).filter((field) => !kept.has(field));
    if (!removed.length) continue;
    const known = new Set((before.conversions ?? []).map((conversion) => conversion.id));
    if ((after.conversions ?? []).some((conversion) => !known.has(conversion.id))) continue;
    for (const field of removed) missing.push(`${target}.${field}`);
  }
  return missing.length ? `${FIELD_CHANGE_REASON}${missing.sort().join(",")}` : null;
}

/** Prefix of the failure reason of a conversion function that threw. */
export const CONVERSION_FAILED_REASON = "CONVERSION_FAILED:";

export interface PendingConversion {
  readonly entity: string;
  /** IDs the live release has not applied, in the order the new release declares them. */
  readonly conversions: readonly string[];
}
/** Conversions the new release declares that the live one did not, per entity that has data. */
export function pendingConversions(
  live: Pick<AppManifest, "entities"> | undefined,
  next: Pick<AppManifest, "entities">,
): PendingConversion[] {
  if (!live) return [];
  const pending: PendingConversion[] = [];
  for (const [entity, after] of Object.entries(next.entities)) {
    const before = live.entities[entity];
    if (!before) continue;
    const known = new Set((before.conversions ?? []).map((conversion) => conversion.id));
    const fresh = (after.conversions ?? [])
      .map((conversion) => conversion.id)
      .filter((id) => !known.has(id));
    if (fresh.length) pending.push({ entity, conversions: fresh });
  }
  return pending.sort((a, b) => (a.entity < b.entity ? -1 : 1));
}
export interface RollbackSpan extends PendingConversion {
  readonly reversible: boolean;
}
/**
 * Conversions the live release applied that the rollback target does not know, per entity, in
 * the live release's declared order. Empty when the target reads the stored data as it is.
 */
export function rollbackSpan(
  current: Pick<AppManifest, "entities"> | undefined,
  target: Pick<AppManifest, "entities"> | undefined,
): RollbackSpan[] {
  if (!current || !target) return [];
  const span: RollbackSpan[] = [];
  for (const [entity, now] of Object.entries(current.entities)) {
    const before = target.entities[entity];
    if (!before) continue;
    const known = new Set((before.conversions ?? []).map((conversion) => conversion.id));
    const applied = (now.conversions ?? []).filter((conversion) => !known.has(conversion.id));
    if (applied.length)
      span.push({
        entity,
        conversions: applied.map((conversion) => conversion.id),
        reversible: applied.every((conversion) => conversion.reversible),
      });
  }
  return span.sort((a, b) => (a.entity < b.entity ? -1 : 1));
}

/** Names one conversion run of one deployment; `purgePrefix` matches all of its runs. */
export const conversionRunId = (deploymentId: string, entity: string, direction: "up" | "down") =>
  `${deploymentId}.${entity}.${direction}`;
export const conversionPurgePrefix = (deploymentId: string) => `${deploymentId}.`;

/** The public, bounded text for a failure reason that names fields; undefined otherwise. */
export function fieldChangeDetail(reason: string | undefined): string | undefined {
  if (reason?.startsWith(CONVERSION_FAILED_REASON)) {
    const entity = reason
      .slice(CONVERSION_FAILED_REASON.length)
      .replace(/[^\x20-\x7e]/g, "?")
      .slice(0, 200);
    return `A conversion of ${entity} failed; the stored data was not changed`;
  }
  if (!reason?.startsWith(FIELD_CHANGE_REASON)) return undefined;
  const fields = reason
    .slice(FIELD_CHANGE_REASON.length)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, 300);
  return `Renamed or removed without a conversion: ${fields}`;
}
