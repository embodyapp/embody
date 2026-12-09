/* eslint-disable @typescript-eslint/require-await -- scripted async fakes */
import { describe, expect, it } from "vitest";
import { definePlugin, z, type EmbodyPlugin } from "@embody/core";
import { createConversionRunner } from "@embody/host";
import { ConversionError, type PostgresStorage } from "@embody/storage";

import {
  createWorkspaceGateway,
  deploymentStatus,
  newCredential,
  type ConversionDriver,
} from "../src/index.js";
import { APP, WS, releaseHarness } from "./release-fixture.js";
import { signingIdentity } from "./signing-fixture.js";
import { credentialInput } from "./store-conformance.js";

const up = ({ title, ...rest }: Record<string, unknown>) => ({ ...rest, name: title });
const down = ({ name, ...rest }: Record<string, unknown>) => ({ ...rest, title: name });
const card = (conversions?: EmbodyPlugin["entities"]) =>
  definePlugin({
    id: "app",
    version: "0.1.0",
    entities: conversions as never,
    actions: { ping: { effect: "read", input: z.object({}), handler: () => ({ ok: true }) } },
  });
const v1 = () => card({ card: { schema: z.object({ title: z.string() }) } });
const v2 = () =>
  card({
    card: {
      schema: z.object({ name: z.string() }),
      conversions: [{ id: "title-to-name", up, down }],
    },
  });

/**
 * The real host conversion endpoint (request validation, entity and step resolution) over a
 * scripted storage, so the requests the controller sends are checked against the host's schema.
 */
function scripted(
  plugins: readonly EmbodyPlugin[],
  script: {
    stage?: () => unknown;
    apply?: () => unknown;
    fail?: "stage" | "apply";
  } = {},
) {
  const calls: { op: string; steps?: string[]; runId?: string; prefix?: string }[] = [];
  let staged = 0;
  const steps = (plan: { steps: { id: string }[] }) => plan.steps.map((step) => step.id);
  const storage = {
    conversions: {
      stage: async (plan: { runId: string; steps: { id: string }[] }) => {
        calls.push({ op: "stage", runId: plan.runId, steps: steps(plan) });
        if (script.fail === "stage") throw new ConversionError("boom");
        return script.stage?.() ?? { state: "ready", staged: staged++ === 0 ? 3 : 0 };
      },
      apply: async (plan: { runId: string; steps: { id: string }[] }) => {
        calls.push({ op: "apply", runId: plan.runId, steps: steps(plan) });
        return script.apply?.() ?? { applied: true, converted: 3, replay: false };
      },
      discard: async (plan: { runId: string }) =>
        void calls.push({ op: "discard", runId: plan.runId }),
      abandon: async () => undefined,
      purge: async (_org: string, prefix: string) => void calls.push({ op: "purge", prefix }),
    },
  } as unknown as PostgresStorage;
  const run = createConversionRunner({ plugins, storage, orgId: WS });
  const driver: ConversionDriver = {
    send: async (_endpoint, request) => await run(request),
  };
  return { driver, calls };
}

describe("running conversions in a deploy", () => {
  it("stages while the old release serves, then applies right before the promotion", async () => {
    const { driver, calls } = scripted([v2()]);
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    expect(first.state).toBe("active");
    const second = await h.deploy([v2()]);
    expect(second.state).toBe("active");
    const ops = calls.map((call) => call.op);
    // Staging repeats until nothing is left, then one refresh and the atomic apply.
    expect(ops.slice(0, 2)).toEqual(["stage", "stage"]);
    expect(ops.slice(-3)).toEqual(["stage", "apply", "discard"]);
    expect(calls.every((call) => call.steps?.join() !== "x")).toBe(true);
    expect(calls.find((call) => call.op === "apply")).toMatchObject({
      runId: `${second.deploymentId}.app.card.up`,
      steps: ["title-to-name"],
    });
    expect((await h.store.releaseHistory(WS, APP, 5)).map((r) => r.appVersion)).toEqual([2, 1]);
  });

  it("a conversion that fails leaves the previous release serving and takes no version", async () => {
    const { driver, calls } = scripted([v2()], { fail: "stage" });
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    const failed = await h.deploy([v2()]);
    expect(failed).toMatchObject({
      state: "failed",
      error: "CHECK_FAILED",
      reason: "CONVERSION_FAILED:app.card",
    });
    expect(deploymentStatus(failed).error?.detail).toBe(
      "A conversion of app.card failed; the stored data was not changed",
    );
    expect(calls.some((call) => call.op === "apply")).toBe(false);
    expect((await h.catalog()).activeRelease).toBe(first.releaseId);
    expect((await h.store.releaseHistory(WS, APP, 5)).map((r) => r.appVersion)).toEqual([1]);
    // The failed deployment's staged copies are purged with its candidate.
    expect(calls.at(-1)).toMatchObject({ op: "purge", prefix: `${failed.deploymentId}.` });
  });

  it("asks to catch up instead of converting when too much changed, then succeeds", async () => {
    let applies = 0;
    const { driver, calls } = scripted([v2()], {
      apply: () =>
        applies++ === 0
          ? { applied: false, reason: "TOO_MANY_CHANGES" }
          : { applied: true, converted: 3, replay: false },
    });
    const h = await releaseHarness({ conversions: driver });
    await h.deploy([v1()]);
    const second = await h.deploy([v2()]);
    expect(second.state).toBe("active");
    expect(calls.filter((call) => call.op === "apply")).toHaveLength(2);
  });

  it("refuses to convert for a promotion that can no longer happen", async () => {
    const { driver, calls } = scripted([v2()]);
    const h = await releaseHarness({ conversions: driver });
    await h.deploy([v1()]);
    h.state.plugins = [v2()];
    const a = await h.submit(await h.submission());
    const b = await h.submit(await h.submission());
    await h.run();
    const states = [(await h.reload(a))!.state, (await h.reload(b))!.state].sort();
    expect(states).toEqual(["active", "failed"]);
    // The loser stopped before any conversion was applied for a promotion that could not happen.
    expect(calls.filter((call) => call.op === "apply")).toHaveLength(1);
  });

  it("without a conversion driver a release that needs one is refused", async () => {
    const h = await releaseHarness();
    await h.deploy([v1()]);
    const refused = await h.deploy([v2()]);
    expect(refused).toMatchObject({ state: "failed", reason: "CONVERSIONS_UNAVAILABLE" });
  });
});

async function rollbackGateway(h: Awaited<ReturnType<typeof releaseHarness>>) {
  const issued = newCredential({
    ...credentialInput(WS),
    grants: [{ workspaceId: WS, appId: APP, role: "deployer" }],
  });
  await h.store.putCredential(issued.credential, null);
  const gateway = createWorkspaceGateway({
    store: h.store,
    token: signingIdentity,
    clock: h.clock,
    deployments: { queue: h.queue },
  });
  const rollback = (releaseId: string, extra: Record<string, unknown> = {}) =>
    h.catalog().then((app) =>
      gateway.inject({
        method: "POST",
        url: `/v1/workspaces/${WS}/apps/${APP}/rollback`,
        headers: { authorization: `Bearer ${issued.token}` },
        payload: {
          version: 1,
          workspaceId: WS,
          appId: APP,
          operation: "rollback",
          expectedGeneration: app.generation,
          releaseId,
          ...extra,
        },
      }),
    );
  return { gateway, rollback };
}
const idOf = (response: { json(): unknown }) =>
  (response.json() as { deploymentId: string }).deploymentId;
const v2NoDown = () =>
  card({
    card: {
      schema: z.object({ name: z.string() }),
      conversions: [{ id: "title-to-name", up }],
    },
  });

describe("rolling back over a conversion", () => {
  it("records the snapshot taken right before the conversion on the converting release", async () => {
    const { driver } = scripted([v2()]);
    const h = await releaseHarness({ conversions: driver });
    await h.deploy([v1()]);
    const db = h.database.databases.get(h.names.database)!;
    db.rows.set("card-1", '{"title":"before"}');
    const second = await h.deploy([v2()]);
    const [latest, first] = await h.store.releaseHistory(WS, APP, 5);
    expect(latest!.snapshotId).toBe(`snap_${second.deploymentId}`);
    expect(first!.snapshotId).toBeUndefined();
    expect(db.snapshots.get(latest!.snapshotId!)!.rows.get("card-1")).toBe('{"title":"before"}');
  });

  it("option A: converts back with the live release's down, in its own candidate, and keeps the data", async () => {
    const { driver, calls } = scripted([v2()]);
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    await h.deploy([v2()]);
    const live = await h.catalog();
    calls.length = 0;
    const { gateway, rollback } = await rollbackGateway(h);
    const accepted = await rollback(first.releaseId!);
    expect(accepted.statusCode).toBe(202);
    await h.run();
    const done = (await h.store.deployment(WS, APP, idOf(accepted)))!;
    expect(done).toMatchObject({ state: "active", rollbackMode: "reverse" });
    expect(calls.find((call) => call.op === "apply")).toMatchObject({
      runId: `${done.deploymentId}.app.card.down`,
      steps: ["title-to-name"],
    });
    expect((await h.catalog()).activeRelease).toBe(done.releaseId);
    expect(live.activeRelease).not.toBe(done.releaseId);
    await gateway.close();
  });

  it("without a down only the snapshot option is offered, and it must be confirmed", async () => {
    const { driver } = scripted([v2NoDown()]);
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    await h.deploy([v2NoDown()]);
    const { gateway, rollback } = await rollbackGateway(h);
    const refused = await rollback(first.releaseId!);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({
      code: "ROLLBACK_INCOMPATIBLE",
      detail: expect.stringContaining("snapshot"),
    });
    const reverse = await rollback(first.releaseId!, { mode: "reverse" });
    expect(reverse.json().error.detail).toContain("app.card");
    const unconfirmed = await rollback(first.releaseId!, { mode: "snapshot" });
    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json().error.detail).toContain("Confirm");
    await gateway.close();
  });

  it("option B: restores the snapshot, losing what was written since, and creates a new version", async () => {
    const { driver } = scripted([v2NoDown()]);
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    const db = h.database.databases.get(h.names.database)!;
    db.rows.set("card-1", '{"title":"before the deploy"}');
    await h.deploy([v2NoDown()]);
    db.rows.set("card-1", '{"name":"converted"}');
    db.rows.set("card-2", '{"name":"written after the deploy"}');
    const { gateway, rollback } = await rollbackGateway(h);
    const accepted = await rollback(first.releaseId!, { mode: "snapshot", confirmDataLoss: true });
    expect(accepted.statusCode).toBe(202);
    await h.run();
    const done = (await h.store.deployment(WS, APP, idOf(accepted)))!;
    expect(done).toMatchObject({ state: "active", rollbackMode: "snapshot" });
    expect([...db.rows]).toEqual([["card-1", '{"title":"before the deploy"}']]);
    const history = await h.store.releaseHistory(WS, APP, 5);
    expect(history[0]).toMatchObject({ appVersion: 3, rollbackOf: first.releaseId });
    await gateway.close();
  });

  it("a snapshot that has expired fails the rollback and leaves the data and the live release", async () => {
    const { driver } = scripted([v2NoDown()]);
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    await h.deploy([v2NoDown()]);
    const db = h.database.databases.get(h.names.database)!;
    db.rows.set("card-9", '{"name":"live"}');
    const live = await h.catalog();
    const { gateway, rollback } = await rollbackGateway(h);
    const accepted = await rollback(first.releaseId!, { mode: "snapshot", confirmDataLoss: true });
    db.snapshots.clear();
    await h.run();
    const done = (await h.store.deployment(WS, APP, idOf(accepted)))!;
    expect(done).toMatchObject({
      state: "failed",
      error: "ROLLBACK_INCOMPATIBLE",
      reason: "SNAPSHOT_MISSING",
    });
    expect([...db.rows]).toEqual([["card-9", '{"name":"live"}']]);
    expect((await h.catalog()).activeRelease).toBe(live.activeRelease);
    await gateway.close();
  });

  it("a rollback that needs no data change takes no mode", async () => {
    const { driver } = scripted([v2()]);
    const h = await releaseHarness({ conversions: driver });
    const first = await h.deploy([v1()]);
    await h.deploy([card({ card: { schema: z.object({ title: z.string() }) } })]);
    const { gateway, rollback } = await rollbackGateway(h);
    const accepted = await rollback(first.releaseId!);
    expect(accepted.statusCode).toBe(202);
    await h.run();
    expect((await h.store.deployment(WS, APP, idOf(accepted)))!).toMatchObject({ state: "active" });
    await gateway.close();
  });
});
