import { describe, expect, it } from "vitest";
import { cloudLoggingFilter } from "../src/runtime-logs.js";

const base = {
  workspaceId: "ws_aaaaaaaa11111111",
  appId: "app_bbbbbbbb22222222",
  aliases: [],
  services: [],
  since: "2026-12-01T00:00:00.000Z",
};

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
