import { afterEach, expect, it } from "vitest";
import { compileManifest, definePlugin, z, type EmbodyPlugin } from "@embody/core";
import { createTestHarness, type TestHarness } from "@embody/testing";
import {
  activityLog,
  attachments,
  checklists,
  comments,
  labels,
  preferences,
} from "../src/index.js";

const tracker = definePlugin({
  id: "tracker",
  version: "1.0.0",
  entities: {
    card: {
      schema: z.object({ title: z.string().min(1), status: z.string().default("todo") }),
      display: { title: "title" },
      concurrency: "revision",
    },
  },
});
const on = ["tracker.card"];
const harnesses: TestHarness[] = [];
afterEach(async () => Promise.all(harnesses.splice(0).map((harness) => harness.close())));
async function harness(...plugins: EmbodyPlugin[]): Promise<TestHarness> {
  const created = await createTestHarness({ plugins: [tracker, ...plugins] });
  harnesses.push(created);
  return created;
}
const card = async (h: TestHarness, title = "Ship it") =>
  (await h.call("tracker.card.create", { data: { title } })) as { id: string };

it("comments are append-only, attributed, ordered and deleted with their record", async () => {
  const h = await harness(comments({ on }));
  const { id } = await card(h);
  const first = (await h.call("comments.cardComment.create", {
    data: { cardId: id, body: "First" },
  })) as { id: string; data: Record<string, unknown> };
  await h.call("comments.cardComment.create", { data: { cardId: id, body: "Second" } });
  expect(first.data).toMatchObject({ sequence: 1, authorId: h.principal.actorId });
  await expect(
    h.call("comments.cardComment.update", { id: first.id, data: { body: "Edited" } }),
  ).rejects.toThrow(/append-only|not found/);
  await expect(
    h.call("comments.cardComment.create", {
      data: { cardId: "00000000-0000-4000-8000-000000000000", body: "Orphan" },
    }),
  ).rejects.toThrow(/does not exist|not found/i);
  await h.call("tracker.card.delete", { id });
  expect(await h.call("comments.cardComment.list", {})).toEqual([]);
});

it("the activity log records changes automatically and refuses entries by hand", async () => {
  const h = await harness(activityLog({ on }));
  const { id } = await card(h, "Draft");
  await h.call("tracker.card.update", { id, expectedRevision: 0, data: { title: "Final" } });
  await h.call("tracker.card.update", { id, expectedRevision: 1, data: { title: "Final" } });
  await h.call("tracker.card.delete", { id });
  const entries = (await h.call("activity.activity.list", { filter: { recordId: id } })) as {
    data: Record<string, unknown>;
  }[];
  expect(
    entries.map((entry) => [entry.data["change"], entry.data["fields"], entry.data["title"]]),
  ).toEqual([
    ["created", [], "Draft"],
    ["updated", ["title"], "Final"],
    ["deleted", [], "Final"],
  ]);
  expect(entries[0]!.data).toMatchObject({ authorId: h.principal.actorId, target: "tracker.card" });
  await expect(
    h.call("activity.activity.create", {
      data: { target: "tracker.card", recordId: id, change: "created" },
    }),
  ).rejects.toThrow(/automatically/);
});

it("preferences belong to the caller", async () => {
  const h = await harness(preferences());
  const other = h.asHuman("someone-else");
  await h.call("preferences.set", { key: "defaultBoard", value: { id: "b1" } });
  await other.call("preferences.set", { key: "defaultBoard", value: "theirs" });
  expect(await h.call("preferences.get", { key: "defaultBoard" })).toMatchObject({
    value: { id: "b1" },
  });
  expect(await other.call("preferences.get", { key: "defaultBoard" })).toMatchObject({
    value: "theirs",
  });
  await h.call("preferences.set", { key: "defaultBoard", value: { id: "b2" } });
  expect(await h.call("preferences.list", {})).toHaveLength(1);
  expect(await h.call("preferences.remove", { key: "defaultBoard" })).toEqual({ removed: true });
  expect(await h.call("preferences.get", { key: "defaultBoard" })).toBeNull();
  await expect(
    h.call("preferences.preference.create", {
      data: { ownerId: "someone-else", key: "defaultBoard", value: 1 },
    }),
  ).rejects.toThrow(/preferences.set/);
});

it("labels apply to a record once and go with either side", async () => {
  const h = await harness(labels({ on }));
  const { id } = await card(h);
  const label = (await h.call("labels.label.create", { data: { name: "Bug", color: "red" } })) as {
    id: string;
  };
  await expect(h.call("labels.label.create", { data: { name: "Bug" } })).rejects.toThrow(
    /already exists/,
  );
  await h.call("labels.cardLabel.create", { data: { cardId: id, labelId: label.id } });
  await expect(
    h.call("labels.cardLabel.create", { data: { cardId: id, labelId: label.id } }),
  ).rejects.toThrow(/already on this card/);
  await h.call("labels.label.delete", { id: label.id });
  expect(await h.call("labels.cardLabel.list", {})).toEqual([]);
});

it("attachments accept web links only and checklists keep manual order", async () => {
  const h = await harness(attachments({ on }), checklists({ on }));
  const { id } = await card(h);
  await h.call("attachments.cardAttachment.create", {
    data: { cardId: id, title: "Spec", url: "https://example.com/spec" },
  });
  await expect(
    h.call("attachments.cardAttachment.create", {
      data: { cardId: id, title: "Bad", url: "javascript:alert(1)" },
    }),
  ).rejects.toThrow();
  const a = (await h.call("checklists.cardChecklistItem.create", {
    data: { cardId: id, text: "A" },
  })) as { id: string };
  const b = (await h.call("checklists.cardChecklistItem.create", {
    data: { cardId: id, text: "B" },
  })) as { id: string };
  await h.call("checklists.cardChecklistItem.move", { id: b.id, beforeId: a.id });
  const items = (await h.call("checklists.cardChecklistItem.list", {
    filter: { cardId: id },
  })) as { data: { text: string } }[];
  expect(items.map((item) => item.data.text)).toEqual(["B", "A"]);
});

it("attachments appear in the manifest as references to the target", () => {
  const manifest = compileManifest([tracker, comments({ on }), labels({ on })]);
  expect(JSON.stringify(manifest.entities["comments.cardComment"])).toContain("tracker.card");
  expect(manifest.plugins.map((plugin) => plugin.id)).toEqual(["comments", "labels", "tracker"]);
  expect(() => comments({ on: ["card"] })).toThrow(/plugin.entity/);
  expect(() => comments({ on: [] })).toThrow(/at least one/);
});
