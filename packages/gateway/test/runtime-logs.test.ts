import { describe, expect, it } from "vitest";
import { decodeCursor, logPage, newestFirst } from "../src/management.js";
import { cloudLoggingFilter, cloudLoggingProvider } from "../src/runtime-logs.js";

const base = {
  workspaceId: "ws_aaaaaaaa11111111",
  appId: "app_bbbbbbbb22222222",
  aliases: [],
  services: [],
  since: "2026-12-01T00:00:00.000Z",
};

function rawEntry(insertId: string, timestamp: string) {
  return {
    insertId,
    timestamp,
    severity: "INFO",
    resource: { type: "cloud_run_revision", labels: { service_name: "c-dep1" } },
    labels: {},
    jsonPayload: { event: "http.request", message: insertId },
  };
}

/** Mock Cloud Logging `entries:list` enforcing the filter bounds and fixed page chunks. */
function mockCloudLogging(allEntries: ReturnType<typeof rawEntry>[], serverPageSize: number) {
  let calls = 0;
  const fetcher: typeof fetch = (_input, init) => {
    calls += 1;
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "") as {
      filter: string;
      pageSize: number;
      pageToken?: string;
    };
    const ltMatch = /timestamp<"([^"]+)"/.exec(body.filter);
    const upperMs = ltMatch ? Date.parse(ltMatch[1]!) : Infinity;
    const gteMatch = /timestamp>="([^"]+)"/.exec(body.filter);
    const lowerMs = gteMatch ? Date.parse(gteMatch[1]!) : -Infinity;
    const matching = allEntries.filter((entry) => {
      const ms = Date.parse(entry.timestamp);
      return ms >= lowerMs && ms < upperMs;
    });
    const offset = body.pageToken ? Number(body.pageToken) : 0;
    const count = Math.min(body.pageSize, serverPageSize);
    const slice = matching.slice(offset, offset + count);
    const nextOffset = offset + slice.length;
    return Promise.resolve(
      Response.json({
        entries: slice,
        ...(nextOffset < matching.length ? { nextPageToken: String(nextOffset) } : {}),
      }),
    );
  };
  return { fetcher, calls: () => calls };
}

describe("cloudLoggingFilter paging", () => {
  it("bounds a later page by the end of the cursor's millisecond", () => {
    const filter = cloudLoggingFilter(
      { ...base, before: { time: "2026-12-09T12:00:00.123Z", id: "x" } },
      ["gateway"],
    );
    // Cloud Logging stores finer timestamps than the cursor; `<=` would skip siblings that
    // share the millisecond but sort later by microsecond.
    expect(filter).toContain('timestamp<"2026-12-09T12:00:00.124Z"');
    expect(filter).not.toContain("timestamp<=");
  });

  it("has no upper bound on the first page", () => {
    const filter = cloudLoggingFilter(base, ["gateway"]);
    expect(filter).not.toMatch(/timestamp</);
  });
});

describe("cloudLoggingProvider burst paging", () => {
  const queryBase = {
    ...base,
    services: [{ deploymentId: "dep_11111111", service: "c-dep1" }],
    signal: AbortSignal.timeout(5_000),
  };

  it("pages a same-millisecond burst and older entries without short pages or gaps", async () => {
    const sameMs = Array.from({ length: 10 }, (_, i) =>
      rawEntry(
        `burst-${String(i).padStart(2, "0")}`,
        `2026-12-09T12:00:00.500${String(999 - i * 50).padStart(3, "0")}Z`,
      ),
    );
    const older = Array.from({ length: 4 }, (_, i) =>
      rawEntry(`older-${i}`, `2026-12-09T12:00:00.${String(400 - i * 10).padStart(3, "0")}Z`),
    );
    const all = [...sameMs, ...older];
    const mock = mockCloudLogging(all, 4);
    const provider = cloudLoggingProvider({
      project: "example-project",
      gatewayServices: ["gateway"],
      accessToken: () => Promise.resolve("token"),
      fetch: mock.fetcher,
    });

    const collected: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i += 1) {
      const before = decodeCursor(cursor);
      const entries = await provider.query({
        ...queryBase,
        limit: 3,
        ...(before ? { before } : {}),
      });
      const page = logPage(entries, 3);
      pageSizes.push(page.entries.length);
      for (const entry of page.entries) collected.push(entry.id);
      cursor = page.nextCursor;
      if (!cursor) break;
    }

    const expectedOrder = [...all]
      .map((e) => ({ id: e.insertId, time: new Date(Date.parse(e.timestamp)).toISOString() }))
      .sort(newestFirst)
      .map((e) => e.id);
    expect(collected).toEqual(expectedOrder);
    expect(pageSizes).toEqual([3, 3, 3, 3, 2]);
  });

  it("drains out-of-order insertIds split across Cloud Logging pages in one millisecond", async () => {
    // Cloud Logging orders by microsecond timestamp, so smaller insertIds can appear on fetch 1
    // while larger insertIds in the same millisecond appear on fetch 2.
    const all = [
      rawEntry("a1", "2026-12-09T12:00:00.500900Z"),
      rawEntry("a2", "2026-12-09T12:00:00.500800Z"),
      rawEntry("a3", "2026-12-09T12:00:00.500700Z"),
      rawEntry("b1", "2026-12-09T12:00:00.500600Z"),
      rawEntry("b2", "2026-12-09T12:00:00.500500Z"),
      rawEntry("z9", "2026-12-09T12:00:00.500400Z"),
      rawEntry("old1", "2026-12-09T12:00:00.400000Z"),
    ];
    const mock = mockCloudLogging(all, 3);
    const provider = cloudLoggingProvider({
      project: "example-project",
      gatewayServices: ["gateway"],
      accessToken: () => Promise.resolve("token"),
      fetch: mock.fetcher,
    });

    const collected: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const before = decodeCursor(cursor);
      const page = logPage(
        await provider.query({
          ...queryBase,
          limit: 3,
          ...(before ? { before } : {}),
        }),
        3,
      );
      for (const entry of page.entries) collected.push(entry.id);
      cursor = page.nextCursor;
      if (!cursor) break;
    }

    expect(collected).toEqual(["z9", "b2", "b1", "a3", "a2", "a1", "old1"]);
  });

  it("stops after a single fetch when timestamps have distinct milliseconds", async () => {
    const all = Array.from({ length: 10 }, (_, i) =>
      rawEntry(`d-${i}`, `2026-12-09T12:00:00.${String(900 - i * 10).padStart(3, "0")}Z`),
    );
    const mock = mockCloudLogging(all, 20);
    const provider = cloudLoggingProvider({
      project: "example-project",
      gatewayServices: ["gateway"],
      accessToken: () => Promise.resolve("token"),
      fetch: mock.fetcher,
    });

    const entries = await provider.query({ ...queryBase, limit: 3 });
    expect(entries.map((e) => e.id)).toEqual(["d-0", "d-1", "d-2", "d-3"]);
    expect(mock.calls()).toBe(1);
  });

  it("caps provider fetches at five pages for an unbounded same-millisecond burst", async () => {
    const all = Array.from({ length: 40 }, (_, i) =>
      rawEntry(
        `cap-${String(i).padStart(2, "0")}`,
        `2026-12-09T12:00:00.500${String(999 - i).padStart(3, "0")}Z`,
      ),
    );
    const mock = mockCloudLogging(all, 4);
    const provider = cloudLoggingProvider({
      project: "example-project",
      gatewayServices: ["gateway"],
      accessToken: () => Promise.resolve("token"),
      fetch: mock.fetcher,
    });

    const entries = await provider.query({ ...queryBase, limit: 3 });
    expect(entries).toHaveLength(4);
    expect(mock.calls()).toBe(5);
  });
});
