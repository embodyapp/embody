import type { PoolClient } from "pg";

/**
 * Converting the stored records of one entity while the previous release keeps serving them.
 *
 * Converted copies are staged next to the live rows (reserved entity types no plugin can name),
 * so the live data is never half converted: a conversion that fails at any point leaves every
 * live record exactly as it was. Staging reads the live rows only, never its own output, so a
 * record is converted once however often a batch is retried. `apply` then takes a short write
 * lock, converts what changed since it was staged, and replaces the live data of every record in
 * one transaction. Nothing here needs a schema migration or DDL, so it runs with the app
 * runtime's own database permissions.
 */

type Json = Readonly<Record<string, unknown>>;

export interface ConversionStep {
  readonly id: string;
  readonly apply: (data: Json) => Json | Promise<Json>;
}
export interface ConversionPlan {
  /** Names the run; use the deployment ID (and the direction for a reverse run). */
  readonly runId: string;
  readonly orgId: string;
  /** The stored entity type, for example `kanban.card`. */
  readonly entityType: string;
  /** Applied to each record in order. */
  readonly steps: readonly ConversionStep[];
}
export interface ConversionProgress {
  /** `staging`: scanning the live rows; `ready`: only catching up with writes; `applied`: done. */
  readonly state: "staging" | "ready" | "applied";
  /** Records converted and staged by this call. */
  readonly staged: number;
}
export type ConversionApplyResult =
  | { readonly applied: true; readonly converted: number; readonly replay: boolean }
  | { readonly applied: false; readonly reason: "NOT_READY" | "TOO_MANY_CHANGES" };

export class ConversionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConversionError";
  }
}

const RUN_TYPE = "$conv-run";
const stageType = (runId: string) => `$conv-stage:${runId}`;
const MAX_RECORD_BYTES = 1_000_000;
const RUN_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

interface RunDocument {
  readonly runId: string;
  readonly entityType: string;
  readonly steps: readonly string[];
  readonly state: "staging" | "ready" | "applied";
  readonly cursor: string | null;
  readonly staged: number;
  readonly converted?: number;
}

function validate(plan: ConversionPlan): void {
  if (!RUN_ID.test(plan.runId)) throw new RangeError("Invalid conversion run ID");
  if (!plan.steps.length) throw new RangeError("A conversion run needs at least one step");
  if (!plan.entityType || plan.entityType.startsWith("$"))
    throw new RangeError("Invalid entity type");
}

async function convert(plan: ConversionPlan, data: Json): Promise<Json> {
  let current = data;
  for (const step of plan.steps) {
    let next: unknown;
    try {
      next = await step.apply(structuredClone(current));
    } catch {
      throw new ConversionError(`Conversion ${step.id} failed`);
    }
    if (typeof next !== "object" || next === null || Array.isArray(next))
      throw new ConversionError(`Conversion ${step.id} must return an object`);
    current = next as Json;
  }
  if (JSON.stringify(current).length > MAX_RECORD_BYTES)
    throw new ConversionError("A converted record is too large");
  return current;
}

const CHANGED = `SELECT e.id, e.data, md5(e.data::text) AS digest
  FROM embody_entities e
  LEFT JOIN embody_entities s
    ON s.id = md5($3 || ':' || e.id::text)::uuid AND s.org_id = $1 AND s.entity_type = $4
  WHERE e.org_id = $1 AND e.entity_type = $2
    AND (s.id IS NULL OR s.data->>'d' <> md5(e.data::text))
  ORDER BY e.id LIMIT $5`;
const UPSERT = `INSERT INTO embody_entities (id, org_id, entity_type, data, created_at, updated_at)
  VALUES (md5($1 || ':' || $2)::uuid, $3, $4, $5::jsonb, now(), now())
  ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`;

export class EntityConversions {
  public constructor(
    private readonly withClient: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>,
  ) {}

  private async begin(client: PoolClient, orgId: string): Promise<void> {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_org', $1, true)", [orgId]);
  }

  private async load(client: PoolClient, plan: ConversionPlan, create: boolean) {
    if (create)
      await client.query(
        `INSERT INTO embody_entities (id, org_id, entity_type, data, created_at, updated_at)
        VALUES (md5($1)::uuid, $2, $3, $4::jsonb, now(), now()) ON CONFLICT (id) DO NOTHING`,
        [
          `run:${plan.runId}`,
          plan.orgId,
          RUN_TYPE,
          JSON.stringify({
            runId: plan.runId,
            entityType: plan.entityType,
            steps: plan.steps.map((step) => step.id),
            state: "staging",
            cursor: null,
            staged: 0,
          } satisfies RunDocument),
        ],
      );
    const row = (
      await client.query<{ data: RunDocument }>(
        "SELECT data FROM embody_entities WHERE id = md5($1)::uuid AND org_id = $2 AND entity_type = $3 FOR UPDATE",
        [`run:${plan.runId}`, plan.orgId, RUN_TYPE],
      )
    ).rows[0];
    if (!row) return null;
    const run = row.data;
    if (
      run.entityType !== plan.entityType ||
      run.steps.join("\n") !== plan.steps.map((step) => step.id).join("\n")
    )
      throw new ConversionError("Conversion run ID already names a different run");
    return run;
  }

  private async save(client: PoolClient, plan: ConversionPlan, run: RunDocument): Promise<void> {
    await client.query(
      "UPDATE embody_entities SET data = $4::jsonb, updated_at = now() WHERE id = md5($1)::uuid AND org_id = $2 AND entity_type = $3",
      [`run:${plan.runId}`, plan.orgId, RUN_TYPE, JSON.stringify(run)],
    );
  }

  private async stageRows(
    client: PoolClient,
    plan: ConversionPlan,
    rows: readonly { id: string; data: Json; digest: string }[],
  ): Promise<void> {
    for (const row of rows)
      await client.query(UPSERT, [
        plan.runId,
        row.id,
        plan.orgId,
        stageType(plan.runId),
        JSON.stringify({ r: row.id, d: row.digest, v: await convert(plan, row.data) }),
      ]);
  }

  /**
   * Converts and stages up to `deadlineMs` worth of records, in batches that each commit with
   * their progress. Safe to call again after any failure; it resumes. Live data is not touched.
   */
  public async stage(
    plan: ConversionPlan,
    options: { readonly batchSize?: number; readonly deadlineMs?: number } = {},
  ): Promise<ConversionProgress> {
    validate(plan);
    const batch = Math.min(Math.max(options.batchSize ?? 500, 1), 5_000);
    const until = Date.now() + (options.deadlineMs ?? 20_000);
    let staged = 0;
    for (;;) {
      const result = await this.withClient(async (client) => {
        await this.begin(client, plan.orgId);
        const run = (await this.load(client, plan, true))!;
        if (run.state === "applied") {
          await client.query("COMMIT");
          return { done: true, state: run.state, count: 0 };
        }
        let rows: { id: string; data: Json; digest: string }[];
        if (run.state === "staging")
          rows = (
            await client.query<{ id: string; data: Json; digest: string }>(
              `SELECT id, data, md5(data::text) AS digest FROM embody_entities
              WHERE org_id = $1 AND entity_type = $2 AND ($3::uuid IS NULL OR id > $3::uuid)
              ORDER BY id LIMIT $4`,
              [plan.orgId, plan.entityType, run.cursor, batch],
            )
          ).rows;
        else
          rows = (
            await client.query<{ id: string; data: Json; digest: string }>(CHANGED, [
              plan.orgId,
              plan.entityType,
              plan.runId,
              stageType(plan.runId),
              batch,
            ])
          ).rows;
        await this.stageRows(client, plan, rows);
        const scanned = run.state === "staging" && rows.length < batch;
        const next: RunDocument = {
          ...run,
          state: scanned ? "ready" : run.state,
          cursor: run.state === "staging" && rows.length ? rows[rows.length - 1]!.id : run.cursor,
          staged: run.staged + rows.length,
        };
        await this.save(client, plan, next);
        await client.query("COMMIT");
        return {
          done: next.state === "ready" && run.state === "ready" && rows.length === 0,
          state: next.state,
          count: rows.length,
        };
      });
      staged += result.count;
      if (result.done || Date.now() >= until)
        return { state: result.state, staged } satisfies ConversionProgress;
    }
  }

  /**
   * Replaces the live data of every record with its converted copy in one transaction, under a
   * short write lock. Records written since they were staged are converted first (at most
   * `maxChanges`; more means "stage again, then retry"). Applying twice is a no-op.
   */
  public async apply(
    plan: ConversionPlan,
    options: { readonly maxChanges?: number; readonly lockTimeoutMs?: number } = {},
  ): Promise<ConversionApplyResult> {
    validate(plan);
    const maxChanges = options.maxChanges ?? 2_000;
    return this.withClient(async (client) => {
      await this.begin(client, plan.orgId);
      await client.query(
        `SET LOCAL lock_timeout = '${Math.trunc(options.lockTimeoutMs ?? 5_000)}ms'`,
      );
      await client.query("SET LOCAL statement_timeout = '120s'");
      await client.query("LOCK TABLE embody_entities IN SHARE ROW EXCLUSIVE MODE");
      const run = await this.load(client, plan, false);
      if (!run || run.state === "staging") {
        await client.query("ROLLBACK");
        return { applied: false, reason: "NOT_READY" } satisfies ConversionApplyResult;
      }
      if (run.state === "applied") {
        await client.query("COMMIT");
        return { applied: true, converted: run.converted ?? 0, replay: true };
      }
      const changed = (
        await client.query<{ id: string; data: Json; digest: string }>(CHANGED, [
          plan.orgId,
          plan.entityType,
          plan.runId,
          stageType(plan.runId),
          maxChanges + 1,
        ])
      ).rows;
      if (changed.length > maxChanges) {
        await client.query("ROLLBACK");
        return { applied: false, reason: "TOO_MANY_CHANGES" } satisfies ConversionApplyResult;
      }
      await this.stageRows(client, plan, changed);
      const updated = await client.query(
        `UPDATE embody_entities e SET data = s.data->'v'
        FROM embody_entities s
        WHERE s.org_id = $1 AND s.entity_type = $3 AND e.org_id = $1 AND e.entity_type = $2
          AND e.id = (s.data->>'r')::uuid`,
        [plan.orgId, plan.entityType, stageType(plan.runId)],
      );
      await this.save(client, plan, {
        ...run,
        state: "applied",
        converted: updated.rowCount ?? 0,
      });
      await client.query("COMMIT");
      return { applied: true, converted: updated.rowCount ?? 0, replay: false };
    });
  }

  /** Abandons a run that was not applied: deletes its staged copies and its run record. */
  public async abandon(plan: ConversionPlan): Promise<void> {
    await this.discard(plan);
    await this.withClient(async (client) => {
      await this.begin(client, plan.orgId);
      await client.query(
        `DELETE FROM embody_entities WHERE id = md5($1)::uuid AND org_id = $2 AND entity_type = $3
          AND data->>'state' <> 'applied'`,
        [`run:${plan.runId}`, plan.orgId, RUN_TYPE],
      );
      await client.query("COMMIT");
    });
  }

  /**
   * Removes every unapplied run whose ID starts with `prefix` and its staged copies (a failed or
   * cancelled deployment). Applied runs keep their record so a replay stays a no-op.
   */
  public async purge(orgId: string, prefix: string): Promise<void> {
    if (!RUN_ID.test(prefix)) throw new RangeError("Invalid conversion run prefix");
    for (;;) {
      const removed = await this.withClient(async (client) => {
        await this.begin(client, orgId);
        const result = await client.query(
          `DELETE FROM embody_entities WHERE id IN (SELECT id FROM embody_entities
            WHERE org_id = $1 AND starts_with(entity_type, $2) LIMIT 1000)`,
          [orgId, `$conv-stage:${prefix}`],
        );
        await client.query("COMMIT");
        return result.rowCount ?? 0;
      });
      if (removed === 0) break;
    }
    await this.withClient(async (client) => {
      await this.begin(client, orgId);
      await client.query(
        `DELETE FROM embody_entities WHERE org_id = $1 AND entity_type = $2
          AND starts_with(data->>'runId', $3) AND data->>'state' <> 'applied'`,
        [orgId, RUN_TYPE, prefix],
      );
      await client.query("COMMIT");
    });
  }

  /** Deletes the staged copies after `apply`. The run record stays, so a replay is a no-op. */
  public async discard(plan: ConversionPlan): Promise<void> {
    validate(plan);
    for (;;) {
      const removed = await this.withClient(async (client) => {
        await this.begin(client, plan.orgId);
        const result = await client.query(
          `DELETE FROM embody_entities WHERE id IN (SELECT id FROM embody_entities
            WHERE org_id = $1 AND entity_type = $2 LIMIT 1000)`,
          [plan.orgId, stageType(plan.runId)],
        );
        await client.query("COMMIT");
        return result.rowCount ?? 0;
      });
      if (removed === 0) return;
    }
  }
}
