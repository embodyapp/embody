import { afterEach, describe, expect, it } from "vitest";
import { definePlugin, Kernel, z } from "@embody/core";
import { SqliteStorage } from "@embody/storage";
import {
  createHost,
  redactLogText,
  structuredLogger,
  traceId,
  type EmbodyHost,
} from "../src/index.js";

// Logs card: structured runtime logs are allow-listed, redacted and correlated by request ID.

const SECRET = "planted-secret-value-9f8e7d6c";
const REQUEST = "0b6c1e5a-3f2d-4c1b-9a8e-7d6c5b4a3f2e";
const hosts: EmbodyHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

function capture() {
  const lines: Array<Record<string, unknown>> = [];
  const raw: string[] = [];
  return {
    lines,
    raw,
    write: (line: string) => {
      raw.push(line);
      lines.push(JSON.parse(line) as Record<string, unknown>);
    },
  };
}

describe("structuredLogger", () => {
  it("writes Cloud Logging fields, labels and the request's trace", () => {
    const out = capture();
    const log = structuredLogger({
      component: "gateway",
      project: "example-project",
      write: out.write,
    });
    log.write("ERROR", {
      event: "http.request",
      requestId: REQUEST,
      workspaceId: "ws_abcdef0123456789",
      appId: "cards",
      method: "POST",
      route: "/w/:workspace/api/execute/:appId/:target",
      status: 500,
      errorCode: "INTERNAL_ERROR",
      durationMs: 12.6,
    });
    expect(out.lines[0]).toMatchObject({
      severity: "ERROR",
      message: "http.request POST /w/:workspace/api/execute/:appId/:target 500 INTERNAL_ERROR",
      component: "gateway",
      requestId: REQUEST,
      durationMs: 13,
      "logging.googleapis.com/labels": {
        "embody.component": "gateway",
        "embody.requestId": REQUEST,
        "embody.workspaceId": "ws_abcdef0123456789",
        "embody.appId": "cards",
      },
      "logging.googleapis.com/trace": `projects/example-project/traces/${traceId(REQUEST)}`,
    });
    expect(traceId(REQUEST)).toBe("0b6c1e5a3f2d4c1b9a8e7d6c5b4a3f2e");
    expect(traceId("not-a-uuid")).toBeUndefined();
  });

  it("drops unknown and badly shaped fields, redacts detail and never throws", () => {
    const out = capture();
    const log = structuredLogger({ component: "app", write: out.write, known: () => [SECRET] });
    log.write("ERROR", {
      event: "http.request",
      requestId: "bad id with spaces",
      actorId: 'alice"; DROP',
      detail: `PostgresError: connect postgres://u:pw@db/x failed, password=hunter2hunter2 token=${"a".repeat(30)} value ${SECRET} Bearer abcdefghijklmnopqrstuvwxyz`,
      ...({ input: { secret: SECRET }, headers: { authorization: "Bearer x" } } as object),
    });
    const line = out.lines[0]!;
    expect(line["requestId"]).toBeUndefined();
    expect(line["actorId"]).toBeUndefined();
    expect(line["input"]).toBeUndefined();
    expect(line["headers"]).toBeUndefined();
    for (const leaked of ["hunter2hunter2", SECRET, "pw@db", "abcdefghijklmnopqrstuvwxyz"])
      expect(out.raw[0]).not.toContain(leaked);
    expect(String(line["detail"])).toContain("[REDACTED]");
    const broken = structuredLogger({
      component: "app",
      write: () => {
        throw new Error("stdout closed");
      },
    });
    expect(() => broken.write("INFO", { event: "x" })).not.toThrow();
    // An ID that equals a known secret drops the whole line.
    log.write("INFO", { event: "x", actorId: SECRET });
    expect(out.raw).toHaveLength(1);
    expect(redactLogText("ok emb_abcdefghijkl and sk-abcdefghijklmnopqrstuvwxyz")).toBe(
      "ok [REDACTED] and [REDACTED]",
    );
  });
});

describe("host request logs", () => {
  async function host() {
    const plugin = definePlugin({ id: "cards", version: "1.0.0", entities: {} }, (define) => ({
      actions: {
        ok: define.action({ input: z.object({ note: z.string() }), handler: () => ({ ok: true }) }),
        boom: define.action({
          input: z.object({ note: z.string() }),
          handler: () => {
            const error = new Error(
              `duplicate key value violates unique constraint "cards_pkey" password=${SECRET}`,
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
    const out = capture();
    const runtime = createHost({
      kernel,
      appId: "cards",
      version: "1.0.0",
      log: structuredLogger({ component: "app", write: out.write }),
      verifier: {
        id: "fixture",
        verify: () =>
          Promise.resolve({
            orgId: "ws_abcdef0123456789",
            actorId: "agent",
            actorType: "agent",
            roles: [],
            scopes: ["cards:*"],
          }),
      },
    });
    hosts.push(runtime);
    await runtime.start();
    const url = await runtime.app.listen({ port: 0, host: "127.0.0.1" });
    const call = (route: string, target: string) =>
      fetch(url + route, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-auth": "Bearer fixture",
          "x-request-id": REQUEST,
        },
        body: JSON.stringify({ protocolVersion: 1, target, input: { note: SECRET } }),
      });
    return { out, call, url };
  }

  it("a database error is logged with the gateway's request ID, its SQLSTATE and no payload", async () => {
    const { out, call } = await host();
    const response = await call("/execute", "cards.boom");
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { requestId: string } };
    expect(body.error.requestId).toBe(REQUEST);
    const line = out.lines.find((entry) => entry["status"] === 500)!;
    expect(line).toMatchObject({
      severity: "ERROR",
      event: "http.request",
      requestId: REQUEST,
      appId: "cards",
      orgId: "ws_abcdef0123456789",
      target: "cards.boom",
      route: "/execute",
      errorCode: "INTERNAL_ERROR",
      dbCode: "23505",
      "logging.googleapis.com/labels": {
        "embody.requestId": REQUEST,
        "embody.workspaceId": "ws_abcdef0123456789",
      },
    });
    expect(String(line["detail"])).toContain('violates unique constraint "cards_pkey"');
    for (const raw of out.raw) expect(raw).not.toContain(SECRET);
  });

  it("streams log their outcome too; health checks are not logged", async () => {
    const { out, call, url } = await host();
    await (await call("/execute/stream", "cards.boom")).text();
    await (await call("/execute", "cards.ok")).text();
    await fetch(`${url}/health`);
    expect(out.lines.map((line) => [line["route"], line["status"], line["severity"]])).toEqual([
      ["/execute/stream", 500, "ERROR"],
      ["/execute", 200, "INFO"],
    ]);
    for (const raw of out.raw) expect(raw).not.toContain(SECRET);
  });
});
