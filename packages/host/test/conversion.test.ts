/* eslint-disable @typescript-eslint/require-await -- scripted async fakes */
import { request as httpRequest } from "node:http";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { describe, expect, it, vi } from "vitest";
import { Kernel, definePlugin, z, type EmbodyPlugin } from "@embody/core";
import { gatewayJwtVerifier, platformInvokerVerifier } from "@embody/auth";
import { ConversionError, SqliteStorage, type PostgresStorage } from "@embody/storage";

import { createConversionRunner, createHost } from "../src/index.js";

const AUDIENCE = "https://shop.example.run.app";
const CONTROLLER = "embody-controller@embody-test.iam.gserviceaccount.com";
const up = (data: Record<string, unknown>) => ({ ...data, name: data["title"] });
const plugin = (): EmbodyPlugin =>
  definePlugin({
    id: "shop",
    version: "1.0.0",
    entities: {
      card: {
        schema: z.object({ name: z.string() }),
        conversions: [
          {
            id: "one",
            up,
            down: (data: Record<string, unknown>) => ({ ...data, title: data["name"] }),
          },
          { id: "two", up },
        ],
      },
    },
  });

function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(
      new URL(path, url),
      { method: "POST", headers: { "content-type": "application/json", ...headers } },
      (response) => {
        let text = "";
        response.on("data", (chunk: Buffer) => (text += chunk.toString()));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
      },
    );
    request.once("error", reject);
    request.end(JSON.stringify(body));
  });
}
const token = async (key: CryptoKey, claims: Record<string, unknown> = {}) =>
  new SignJWT({ email: CONTROLLER, email_verified: true, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "google" })
    .setIssuer("https://accounts.google.com")
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);

describe("platform-only conversion endpoint", () => {
  it("accepts only the controller's platform token and never a gateway principal token", async () => {
    const google = await generateKeyPair("RS256");
    const attacker = await generateKeyPair("RS256");
    const gateway = await generateKeyPair("ES256");
    const run = vi.fn(() => Promise.resolve({ ok: true, result: {} }));
    const plugins = [plugin()];
    const kernel = new Kernel({
      plugins,
      storage: new SqliteStorage({ filename: ":memory:" }),
      profile: "request-only",
    });
    await kernel.boot();
    const host = createHost({
      kernel,
      verifier: gatewayJwtVerifier({
        issuer: "https://gateway.example",
        audience: "shop",
        key: (await exportJWK(gateway.publicKey)) as never,
        algorithms: ["ES256"],
      }),
      appId: "shop",
      version: "1.0.0",
      profile: "request-only",
      conversion: {
        verifier: platformInvokerVerifier({
          audience: AUDIENCE,
          invokerEmail: CONTROLLER,
          key: google.publicKey,
        }),
        run,
      },
    });
    await host.start();
    const url = await host.app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const gatewayToken = await new SignJWT({ orgId: "ws_test12345" })
        .setProtectedHeader({ alg: "ES256", kid: "gateway" })
        .setIssuer("https://gateway.example")
        .setAudience("shop")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(gateway.privateKey);
      for (const headers of [
        {},
        { "x-gateway-auth": `Bearer ${gatewayToken}` },
        { authorization: `Bearer ${gatewayToken}` },
        { authorization: `Bearer ${await token(attacker.privateKey)}` },
        {
          authorization: `Bearer ${await token(google.privateKey, { email: "other@x.iam.gserviceaccount.com" })}`,
        },
      ])
        expect(
          (await post(url, "/_embody/convert", { op: "purge", prefix: "x" }, headers)).status,
        ).toBe(401);
      expect(run).not.toHaveBeenCalled();
      const accepted = await post(
        url,
        "/_embody/convert",
        { op: "purge", prefix: "dep_x." },
        { authorization: `Bearer ${await token(google.privateKey)}` },
      );
      expect(accepted.status).toBe(200);
      expect(run).toHaveBeenCalledWith({ op: "purge", prefix: "dep_x." });
    } finally {
      await host.stop();
    }
  });

  it("is absent unless configured", async () => {
    const kernel = new Kernel({
      plugins: [plugin()],
      storage: new SqliteStorage({ filename: ":memory:" }),
      profile: "request-only",
    });
    await kernel.boot();
    const host = createHost({
      kernel,
      verifier: gatewayJwtVerifier({
        issuer: "https://gateway.example",
        audience: "shop",
        key: new TextEncoder().encode("x".repeat(32)),
        algorithms: ["HS256"],
      }),
      appId: "shop",
      version: "1.0.0",
      profile: "request-only",
    });
    await host.start();
    const url = await host.app.listen({ port: 0, host: "127.0.0.1" });
    try {
      expect((await post(url, "/_embody/convert", {})).status).toBe(404);
    } finally {
      await host.stop();
    }
  });
});

describe("conversion runner", () => {
  const calls: { op: string; steps: string[]; entityType?: string }[] = [];
  const storage = {
    conversions: {
      stage: async (plan: { steps: { id: string }[]; entityType: string }) => {
        calls.push({
          op: "stage",
          steps: plan.steps.map((s) => s.id),
          entityType: plan.entityType,
        });
        return { state: "ready", staged: 0 };
      },
      apply: async (plan: { steps: { id: string }[] }) => {
        calls.push({ op: "apply", steps: plan.steps.map((s) => s.id) });
        throw new ConversionError("boom with secret");
      },
      discard: async () => undefined,
      abandon: async () => undefined,
      purge: async () => undefined,
    },
  } as unknown as PostgresStorage;
  const run = createConversionRunner({ plugins: [plugin()], storage, orgId: "ws_test12345" });
  const base = { runId: "dep_x.shop.card.up", entity: "shop.card", conversions: ["one", "two"] };

  it("applies up in declared order and down reversed, on the stored entity name", async () => {
    await run({ ...base, op: "stage", direction: "up" });
    expect(calls.at(-1)).toEqual({ op: "stage", steps: ["one", "two"], entityType: "card" });
    await expect(run({ ...base, op: "stage", direction: "down" })).rejects.toThrow();
    await run({ ...base, conversions: ["one"], op: "stage", direction: "down" });
    expect(calls.at(-1)?.steps).toEqual(["one"]);
  });

  it("answers a failing conversion with a fixed code and rejects bad requests", async () => {
    expect(await run({ ...base, op: "apply", direction: "up" })).toEqual({
      ok: false,
      code: "CONVERSION_FAILED",
    });
    for (const bad of [
      { ...base, op: "stage", direction: "up", entity: "shop.nothing" },
      { ...base, op: "stage", direction: "up", conversions: ["missing"] },
      { ...base, op: "stage", direction: "up", extra: 1 },
      { op: "stage" },
      null,
    ])
      await expect(run(bad)).rejects.toThrow();
  });
});
