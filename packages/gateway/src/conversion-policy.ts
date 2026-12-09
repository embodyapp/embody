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

/** The public, bounded text for a failure reason that names fields; undefined otherwise. */
export function fieldChangeDetail(reason: string | undefined): string | undefined {
  if (!reason?.startsWith(FIELD_CHANGE_REASON)) return undefined;
  const fields = reason
    .slice(FIELD_CHANGE_REASON.length)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, 300);
  return `Renamed or removed without a conversion: ${fields}`;
}
