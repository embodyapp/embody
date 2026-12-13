/**
 * P15-07: shared memory/PostgreSQL conformance for `WorkspaceMemberStore`.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  newMember,
  type GatewayStore,
  type MemberWrite,
  type WorkspaceMemberStore,
} from "../src/index.js";

const ISSUER = "https://auth.example.test";
type Store = GatewayStore & WorkspaceMemberStore;

export function memberStoreConformance(name: string, factory: () => Promise<Store>): void {
  describe(name, () => {
    let store: Store;
    let workspace: string;
    beforeEach(async () => {
      store = await factory();
      workspace = `ws_${randomUUID().replaceAll("-", "")}`;
      await store.createWorkspace(workspace);
    });
    afterEach(async () => {
      await store.close();
    });
    const invite = (email = "alice@example.com", w = workspace): MemberWrite =>
      newMember({
        workspaceId: w,
        issuer: ISSUER,
        email,
        grants: [{ workspaceId: w, appId: "app_kanban0001", role: "app-caller" }],
      });
    const revision = async (w = workspace) => (await store.snapshot(w))!.workspace.revision;

    it("newMember builds an unlinked, unrevoked invite with a lowercased email", () => {
      const member = invite("  Alice@Example.COM ");
      expect(member).toMatchObject({
        workspaceId: workspace,
        issuer: ISSUER,
        subject: null,
        email: "alice@example.com",
        revoked: false,
      });
      expect(member.id).toMatch(/^mem_[a-z0-9]{8,64}$/);
      expect(invite().id).not.toBe(member.id);
    });

    it("creates, finds by email and lists members; reads are clones", async () => {
      const created = await store.putMember(invite(), null);
      expect(created.revision).toBe(1);
      expect(await store.memberByEmail(workspace, ISSUER, "alice@example.com")).toEqual(created);
      expect(await store.memberByEmail(workspace, "https://other.test", "alice@example.com")).toBe(
        null,
      );
      expect(await store.memberBySubject(workspace, ISSUER, "user_alice")).toBeNull();
      const listed = await store.listMembers(workspace);
      expect(listed).toEqual([created]);
      (listed[0] as { email: string }).email = "mutated@example.com";
      expect((await store.listMembers(workspace))[0]!.email).toBe("alice@example.com");
    });

    it("links a subject with CAS: exactly one of two concurrent links wins", async () => {
      const created = await store.putMember(invite(), null);
      const results = await Promise.allSettled([
        store.putMember({ ...created, subject: "user_alice" }, created.revision),
        store.putMember({ ...created, subject: "user_alice" }, created.revision),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected");
      expect(String(rejected?.reason)).toMatch(/conflict/i);
      expect(await store.memberBySubject(workspace, ISSUER, "user_alice")).toMatchObject({
        id: created.id,
        subject: "user_alice",
        revision: 2,
      });
    });

    it("a linked subject is immutable", async () => {
      const created = await store.putMember(invite(), null);
      const linked = await store.putMember({ ...created, subject: "user_alice" }, 1);
      await expect(store.putMember({ ...linked, subject: "user_bob" }, 2)).rejects.toThrow();
      await expect(store.putMember({ ...linked, subject: null }, 2)).rejects.toThrow();
      expect((await store.memberBySubject(workspace, ISSUER, "user_alice"))!.revision).toBe(2);
    });

    it("email is unique per workspace and issuer; subject is unique per workspace and issuer", async () => {
      await store.putMember(invite(), null);
      await expect(store.putMember(invite(), null)).rejects.toThrow(/exists|conflict/i);
      const bob = await store.putMember(invite("bob@example.com"), null);
      const carol = await store.putMember(invite("carol@example.com"), null);
      await store.putMember({ ...bob, subject: "user_shared" }, bob.revision);
      await expect(
        store.putMember({ ...carol, subject: "user_shared" }, carol.revision),
      ).rejects.toThrow(/exists|conflict/i);
      // Same email in another workspace is a different member.
      const other = `ws_${randomUUID().replaceAll("-", "")}`;
      await store.createWorkspace(other);
      await expect(store.putMember(invite("alice@example.com", other), null)).resolves.toBeTruthy();
    });

    it("revokes with CAS and lookups return the revoked record", async () => {
      const created = await store.putMember(invite(), null);
      const linked = await store.putMember({ ...created, subject: "user_alice" }, 1);
      await store.putMember({ ...linked, revoked: true }, linked.revision);
      await expect(store.putMember({ ...linked, revoked: true }, linked.revision)).rejects.toThrow(
        /conflict/i,
      );
      expect(await store.memberBySubject(workspace, ISSUER, "user_alice")).toMatchObject({
        revoked: true,
        revision: 3,
      });
    });

    it("member writes advance the workspace revision; failed writes do not", async () => {
      const before = await revision();
      const created = await store.putMember(invite(), null);
      expect(await revision()).toBe(before + 1);
      await expect(store.putMember(invite(), null)).rejects.toThrow();
      await expect(store.putMember({ ...created, revoked: true }, 7)).rejects.toThrow();
      expect(await revision()).toBe(before + 1);
    });

    it("is isolated by workspace", async () => {
      const created = await store.putMember(invite(), null);
      await store.putMember({ ...created, subject: "user_alice" }, 1);
      const other = `ws_${randomUUID().replaceAll("-", "")}`;
      await store.createWorkspace(other);
      expect(await store.memberBySubject(other, ISSUER, "user_alice")).toBeNull();
      expect(await store.memberByEmail(other, ISSUER, "alice@example.com")).toBeNull();
      expect(await store.listMembers(other)).toEqual([]);
    });

    it.each<[string, (w: string) => Partial<MemberWrite>]>([
      [
        "a grant for another workspace",
        () => ({
          grants: [{ workspaceId: "ws_elsewhere01", appId: "app_kanban0001", role: "app-caller" }],
        }),
      ],
      [
        "an unknown role",
        (w) => ({
          grants: [{ workspaceId: w, appId: "app_kanban0001", role: "owner" as "app-caller" }],
        }),
      ],
      ["an email that is not lowercased", () => ({ email: "Alice@example.com" })],
      ["an email without @", () => ({ email: "alice" })],
      ["an invalid id", () => ({ id: "member 1" })],
      ["an issuer that is not an absolute URL", () => ({ issuer: "workos" })],
      ["an empty subject", () => ({ subject: "" })],
    ])("rejects %s", async (_name, override) => {
      await expect(
        store.putMember({ ...invite(), ...override(workspace) }, null),
      ).rejects.toThrow();
      expect(await store.listMembers(workspace)).toEqual([]);
    });

    it("rejects members of a workspace that does not exist", async () => {
      const ghost = `ws_${randomUUID().replaceAll("-", "")}`;
      await expect(store.putMember(invite("alice@example.com", ghost), null)).rejects.toThrow(
        /not found/i,
      );
    });
  });
}
