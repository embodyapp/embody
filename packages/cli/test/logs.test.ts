import { describe, expect, it } from "vitest";
import { definePlugin, Kernel, z } from "@embody/core";
import { createHost, structuredLogger } from "@embody/host";
import { SqliteStorage } from "@embody/storage";
import { MemoryLogProvider, type DeploymentStages, type MemoryGatewayStore } from "@embody/gateway";
import { EXIT } from "../src/index.js";
import { APP, NAME, project, registration, topology } from "./topology.js";

// Logs card: one request ID traced through the CLI error, the gateway's line, the app's database
// error and the audit record; runtime logs stay workspace- and app-scoped, bounded and redacted.

const PLANTED = "logs-card-planted-secret-4b9d1e";

/** Stages that name each candidate `c-<deployment>` (its Cloud Run service) and promote it. */
const namedStages = (store: MemoryGatewayStore): DeploymentStages => {
  void store;
  return {
    provision: ({ deployment }) =>
      Promise.resolve({
        ok: true,
        candidate: {
          service: `c-${deployment.deploymentId.slice(4)}`,
          endpoint: "https://cards.example.com",
        },
      }),
    check: () => Promise.resolve({ ok: true }),
    promote: () => Promise.resolve({ ok: true, registration: registration() }),
  };
};

function headerRecord(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** A real app host behind the gateway; its log lines land under the active candidate's service. */
async function appHost(logs: MemoryLogProvider, now: () => Date, workspace: () => string) {
  const plugin = definePlugin({ id: "app", version: "0.1.0", entities: {} }, (define) => ({
    actions: {
      ping: define.action({
        input: z.object({}),
        handler: () => {
          const error = new Error(
            `duplicate key value violates unique constraint "cards_pkey" (password=${PLANTED})`,
          ) as Error & { code: string };
          error.name = "DatabaseError";
          error.code = "23505";
          throw error;
        },
      }),
    },
  }));
  const kernel = new Kernel({
    plugins: [plugin],
    storage: new SqliteStorage({ filename: ":memory:" }),
  });
  await kernel.boot();
  const state = { service: "unset" };
  const host = createHost({
    kernel,
    appId: NAME,
    version: "0.1.0",
    log: structuredLogger({
      component: "app",
      project: "example-project",
      now,
      write: (line) => logs.ingest(state.service, line),
    }),
    verifier: {
      id: "fixture",
      verify: () =>
        Promise.resolve({
          orgId: workspace(),
          actorId: "agent",
          actorType: "agent",
          roles: [],
          scopes: ["app:*"],
        }),
    },
  });
  await host.start();
  await host.app.ready();
  const contacted: string[] = [];
  const appFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    contacted.push(url.pathname);
    const response = await host.app.inject({
      method: (init?.method ?? "GET") as "POST",
      url: url.pathname,
      headers: headerRecord(init?.headers),
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    return new Response(response.body, {
      status: response.statusCode,
      headers: Object.entries(response.headers).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as [string, string]],
      ),
    });
  };
  return { appFetch, state, contacted, stop: () => host.stop() };
}

async function setup() {
  const logs = new MemoryLogProvider(["gateway"]);
  let workspace = "";
  let now = () => new Date();
  const app = await appHost(
    logs,
    () => now(),
    () => workspace,
  );
  const t = await topology({ logs, stages: namedStages, appFetch: app.appFetch });
  workspace = t.workspace;
  now = t.clock.now;
  t.forbid(PLANTED);
  const deployed = await t.run(["deploy", await project(), "--app", NAME, "--output", "json"]);
  expect(deployed.code).toBe(0);
  const { deploymentId } = JSON.parse(deployed.out) as { deploymentId: string };
  app.state.service = `c-${deploymentId.slice(4)}`;
  return { t, logs, app, deploymentId };
}

type Page = {
  entries: Array<Record<string, unknown> & { kind: string; id: string; time: string }>;
  nextCursor?: string;
  runtime?: string;
  consoleUrl?: string;
};

describe("logs card: one request ID from the CLI error to the gateway, the app and the audit", () => {
  it("finds the gateway line, the app's database error and the audit record, with a console link", async () => {
    const { t, logs, app, deploymentId } = await setup();
    const failed = await t.run([NAME, "ping"], { token: t.caller.token });
    expect(failed.code).not.toBe(0);
    const requestId = /\(request ([A-Za-z0-9_.:-]+)\)/.exec(failed.err)?.[1];
    expect(requestId, failed.err).toBeDefined();
    expect(app.contacted.length).toBeGreaterThan(0);

    // `embody logs --request` finds every side of that one request.
    const traced = await t.run(["logs", NAME, "--request", requestId!, "--output", "json"]);
    expect(traced.code, traced.err).toBe(0);
    const page = JSON.parse(traced.out) as Page;
    expect(page.runtime).toBe("included");
    const gateway = page.entries.filter((e) => e["source"] === "gateway");
    const appSide = page.entries.filter((e) => e["source"] === "app");
    const audit = page.entries.filter((e) => e.kind === "request");
    expect(audit).toEqual([
      // A host fault after admission may have committed: the audit says so (`unknown`).
      expect.objectContaining({ id: requestId, outcome: "unknown", errorCode: "INTERNAL_ERROR" }),
    ]);
    expect(gateway.length).toBeGreaterThan(0);
    expect(gateway.every((e) => e["requestId"] === requestId)).toBe(true);
    expect(appSide).toEqual([
      expect.objectContaining({
        requestId,
        severity: "ERROR",
        status: 500,
        errorCode: "INTERNAL_ERROR",
      }),
    ]);
    expect(String(appSide[0]!["message"])).toContain('violates unique constraint "cards_pkey"');
    expect(traced.out).not.toContain(PLANTED);
    // The console link opens the same filter in Cloud Logging (operator gateways only).
    const link = decodeURIComponent(page.consoleUrl ?? "");
    expect(link).toContain(`labels."embody.requestId"="${requestId}"`);
    expect(link).toContain(`resource.labels.service_name=("c-${deploymentId.slice(4)}")`);
    expect(link).toContain(`labels."embody.workspaceId"="${t.workspace}"`);

    // Human output names the link and every line; the trace field joins gateway and app lines.
    const human = await t.run(["logs", NAME, "--request", requestId!]);
    expect(human.err).toContain("Open in Cloud Logging:");
    expect(human.out).toContain(`req=${requestId}`);
    const traces = new Set(
      logs.lines
        .filter(
          (line) => typeof line.payload === "object" && line.payload["requestId"] === requestId,
        )
        .map((line) => line.service),
    );
    expect(traces).toEqual(new Set(["gateway", `c-${deploymentId.slice(4)}`]));

    // `embody audit` shows the call with its actor, and the operator's own log read.
    const audited = await t.run(["audit", NAME, "--request", requestId!, "--output", "json"], {
      token: t.operator.token,
    });
    expect(audited.code, audited.err).toBe(0);
    expect((JSON.parse(audited.out) as { entries: unknown[] }).entries).toEqual([
      expect.objectContaining({
        requestId,
        actorId: "alice",
        outcome: "unknown",
        errorCode: "INTERNAL_ERROR",
      }),
    ]);
    // A planted secret never appears in any stored log line.
    for (const line of logs.lines) expect(JSON.stringify(line)).not.toContain(PLANTED);
    await app.stop();
  });

  it("audit shows allowed, denied and failed calls with the right actor; only operators read it", async () => {
    const { t, app } = await setup();
    await t.run([NAME, "ping"], { token: t.caller.token });
    // Denied: the deployer may not disable the app.
    expect((await t.run(["apps", "disable", NAME])).code).toBe(EXIT.forbidden);
    // Allowed: the deployer reads logs.
    expect((await t.run(["logs", NAME])).code).toBe(0);
    const all = await t.run(["audit", NAME, "--limit", "200", "--output", "json"], {
      token: t.operator.token,
    });
    const entries = (
      JSON.parse(all.out) as {
        entries: Array<{ target: string; outcome: string; actorId?: string }>;
      }
    ).entries;
    const outcome = (target: string) =>
      entries.filter((e) => e.target === target).map((e) => [e.outcome, e.actorId]);
    expect(outcome("app.logs")).toContainEqual(["success", "alice"]);
    // Refused before admission: recorded under the permission that was missing.
    expect(outcome("app:disable")).toContainEqual(["denied", "alice"]);
    // The app-caller's failed action (a host fault: outcome unknown, never "success").
    expect(outcome("app.ping")).toContainEqual(["unknown", "alice"]);
    // Filters.
    const denied = await t.run(["audit", NAME, "--outcome", "denied", "--output", "json"], {
      token: t.operator.token,
    });
    expect(
      (JSON.parse(denied.out) as { entries: Array<{ outcome: string }> }).entries.every(
        (e) => e.outcome === "denied",
      ),
    ).toBe(true);
    // Deployers and app-callers cannot read the audit trail.
    expect((await t.run(["audit", NAME])).code).toBe(EXIT.forbidden);
    expect((await t.run(["audit", NAME], { token: t.caller.token })).code).toBe(EXIT.forbidden);
    await app.stop();
  });

  it("a foreign workspace, another app's operator and app-callers read no logs or audit", async () => {
    const { t, logs, app } = await setup();
    await t.run([NAME, "ping"], { token: t.caller.token });
    // A line in another workspace's labels from the gateway, and a forged line from another
    // service claiming this app: neither may show up.
    logs.ingest(
      "gateway",
      JSON.stringify({
        severity: "ERROR",
        time: t.clock.now().toISOString(),
        message: "foreign",
        requestId: "foreign-request",
        "logging.googleapis.com/labels": {
          "embody.workspaceId": "ws_foreign0000000000",
          "embody.appId": NAME,
          "embody.requestId": "foreign-request",
        },
      }),
    );
    logs.ingest(
      "c-someone-else",
      JSON.stringify({
        severity: "ERROR",
        time: t.clock.now().toISOString(),
        message: "forged",
        "logging.googleapis.com/labels": {
          "embody.workspaceId": t.workspace,
          "embody.appId": NAME,
        },
      }),
    );
    const own = JSON.parse(
      (await t.run(["logs", NAME, "--limit", "200", "--output", "json"])).out,
    ) as Page;
    expect(JSON.stringify(own)).not.toContain("foreign");
    expect(JSON.stringify(own)).not.toContain("forged");
    // App-caller: forbidden; another app's operator: not found; foreign workspace: not a credential.
    expect((await t.run(["logs", NAME], { token: t.caller.token })).code).toBe(EXIT.forbidden);
    expect((await t.run(["audit", NAME], { token: t.caller.token })).code).toBe(EXIT.forbidden);
    const other = await t.credential("operator", { appId: "app_other0000001" });
    expect((await t.run(["audit", APP], { token: other.token })).code).toBe(EXIT.notFound);
    expect((await t.run(["logs", APP], { token: other.token })).code).toBe(EXIT.notFound);
    const foreignWs = `ws_foreign${t.workspace.slice(3, 15)}`;
    await t.store.createWorkspace(foreignWs);
    const foreign = await t.credential("operator", { workspace: foreignWs });
    expect((await t.run(["audit", APP], { token: foreign.token })).code).toBe(EXIT.auth);
    expect((await t.run(["logs", APP], { token: foreign.token })).code).toBe(EXIT.auth);
    await app.stop();
  });

  it("pages runtime and platform entries together, bounded; a provider outage keeps platform records", async () => {
    const { t, logs, app, deploymentId } = await setup();
    for (let i = 0; i < 4; i += 1) await t.run([NAME, "ping"], { token: t.caller.token });
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = JSON.parse(
        (
          await t.run([
            "logs",
            NAME,
            "--limit",
            "3",
            "--output",
            "json",
            ...(cursor ? ["--cursor", cursor] : []),
          ])
        ).out,
      ) as Page;
      expect(page.entries.length).toBeLessThanOrEqual(3);
      for (const entry of page.entries) {
        expect(seen.has(`${entry.kind}:${entry.id}`)).toBe(false);
        seen.add(`${entry.kind}:${entry.id}`);
      }
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 50);
    expect(pages).toBeGreaterThan(2);
    expect([...seen].some((key) => key.startsWith("runtime:"))).toBe(true);
    expect([...seen].some((key) => key.startsWith("request:"))).toBe(true);
    // The deployment filter keeps only that candidate's lines and the deployment's own record.
    const scoped = JSON.parse(
      (
        await t.run([
          "logs",
          NAME,
          "--deployment",
          deploymentId,
          "--limit",
          "200",
          "--output",
          "json",
        ])
      ).out,
    ) as Page;
    expect(scoped.entries.length).toBeGreaterThan(1);
    expect(
      scoped.entries.every(
        (e) =>
          (e.kind === "deployment" && e.id === deploymentId) ||
          (e.kind === "runtime" && e["source"] === "app"),
      ),
    ).toBe(true);
    // Provider outage: platform records only, flagged, never a failure.
    logs.failNext = true;
    const degraded = await t.run(["logs", NAME, "--output", "json"]);
    expect(degraded.code).toBe(0);
    const page = JSON.parse(degraded.out) as Page;
    expect(page.runtime).toBe("unavailable");
    expect(page.entries.every((e) => e.kind !== "runtime")).toBe(true);
    expect(page.entries.length).toBeGreaterThan(0);
    // Server-side bounds on the new filters.
    for (const query of [
      "requestId=a%20b",
      "deploymentId=nope",
      `requestId=x&deploymentId=dep_${"a".repeat(24)}`,
    ]) {
      const response = await fetch(
        `${t.base}/v1/workspaces/${t.workspace}/apps/${APP}/logs?${query}`,
        {
          headers: { authorization: `Bearer ${t.deployer.token}` },
        },
      );
      expect(response.status, query).toBe(400);
    }
    await app.stop();
  });
});
