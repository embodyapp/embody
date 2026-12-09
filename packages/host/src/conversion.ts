import { BadRequestError, formatTarget, z, type EmbodyPlugin } from "@embody/core";
import { ConversionError, type PostgresStorage } from "@embody/storage";

/**
 * The platform-only conversion endpoint of a hosted app. The platform's deployment controller
 * drives it (`op` by `op`) so the author's `up`/`down` functions run in the app's own process
 * with the app runtime's own database permissions; it holds no platform authority and the
 * controller learns only counts and a fixed failure code.
 */
const purgeSchema = z.strictObject({
  op: z.literal("purge"),
  /** Every unapplied run whose ID starts with this (a deployment ID plus a dot). */
  prefix: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
});
const requestSchema = z.strictObject({
  op: z.enum(["stage", "apply", "discard", "abandon"]),
  /** Names the run (the deployment ID, plus the direction for a reverse run). */
  runId: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
  /** `plugin.entity`, as in the manifest. */
  entity: z.string().min(3).max(200),
  direction: z.enum(["up", "down"]),
  /** Conversion IDs in the order the release declares them. A `down` run applies them reversed. */
  conversions: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/))
    .min(1)
    .max(100),
  batchSize: z.number().int().min(1).max(5_000).optional(),
  deadlineMs: z.number().int().min(0).max(25_000).optional(),
  maxChanges: z.number().int().min(0).max(100_000).optional(),
});

export type ConversionReply =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: "CONVERSION_FAILED" };

export function createConversionRunner(options: {
  readonly plugins: readonly EmbodyPlugin[];
  readonly storage: PostgresStorage;
  /** The hosted app's single workspace. */
  readonly orgId: string;
}): (body: unknown) => Promise<ConversionReply> {
  return async (body) => {
    const purge = purgeSchema.safeParse(body);
    if (purge.success) {
      await options.storage.conversions.purge(options.orgId, purge.data.prefix);
      return { ok: true, result: {} };
    }
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestError();
    const request = parsed.data;
    let definition: NonNullable<EmbodyPlugin["entities"]>[string] | undefined;
    let entityType: string | undefined;
    for (const plugin of options.plugins)
      for (const [name, candidate] of Object.entries(plugin.entities ?? {}))
        if (formatTarget([plugin.id, name]) === request.entity) {
          definition = candidate;
          entityType = name;
        }
    if (!definition || !entityType) throw new BadRequestError();
    const declared = new Map((definition.conversions ?? []).map((c) => [c.id, c]));
    const ordered =
      request.direction === "up" ? request.conversions : [...request.conversions].reverse();
    const steps = ordered.map((id) => {
      const conversion = declared.get(id);
      const apply = request.direction === "up" ? conversion?.up : conversion?.down;
      if (!conversion || !apply) throw new BadRequestError();
      return { id, apply };
    });
    const plan = { runId: request.runId, orgId: options.orgId, entityType, steps };
    const conversions = options.storage.conversions;
    try {
      switch (request.op) {
        case "stage":
          return {
            ok: true,
            result: await conversions.stage(plan, {
              ...(request.batchSize === undefined ? {} : { batchSize: request.batchSize }),
              ...(request.deadlineMs === undefined ? {} : { deadlineMs: request.deadlineMs }),
            }),
          };
        case "apply":
          return {
            ok: true,
            result: await conversions.apply(
              plan,
              request.maxChanges === undefined ? {} : { maxChanges: request.maxChanges },
            ),
          };
        case "discard":
          await conversions.discard(plan);
          return { ok: true, result: {} };
        case "abandon":
          await conversions.abandon(plan);
          return { ok: true, result: {} };
      }
    } catch (error) {
      if (error instanceof ConversionError) return { ok: false, code: "CONVERSION_FAILED" };
      throw error;
    }
  };
}
