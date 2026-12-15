import { describe, expect, it } from "vitest";
import { MemoryGatewayStore } from "../src/index.js";
import { storeConformance } from "./store-conformance.js";
storeConformance("memory gateway store", () => Promise.resolve(new MemoryGatewayStore()));

describe("per-workspace call quota", () => {
  const record = (requestId: string, orgId: string) => ({
    requestId,
    orgId,
    actorId: "alice",
    appId: "kanban",
    target: "kanban.ping",
    outcome: "unknown" as const,
    durationMs: 0,
  });
  const run = async (callsPerMinute: number | undefined, attempts: number) => {
    const store = new MemoryGatewayStore({
      credentials: {},
      ...(callsPerMinute === undefined ? {} : { callsPerMinute }),
    });
    await store.createWorkspace("ws_quota0001");
    let admitted = 0;
    for (let i = 0; i < attempts; i++) {
      await store.admit(record(`r-${i}`, "ws_quota0001")).then(
        () => (admitted += 1),
        () => undefined,
      );
      await store.complete({ ...record(`r-${i}`, "ws_quota0001"), outcome: "success" });
    }
    return admitted;
  };
  it("defaults to 60 calls a minute", async () => {
    expect(await run(undefined, 70)).toBe(60);
  });
  it("honours a configured limit, higher or lower", async () => {
    expect(await run(5, 10)).toBe(5);
    expect(await run(100, 120)).toBe(100);
  });
  it("rejects an invalid limit", () => {
    for (const bad of [0, -1, 1.5, Number.NaN])
      expect(() => new MemoryGatewayStore({ credentials: {}, callsPerMinute: bad })).toThrow(
        "callsPerMinute",
      );
  });
});
