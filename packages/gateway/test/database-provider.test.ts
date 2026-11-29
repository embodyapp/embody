import { describe, expect, it } from "vitest";
import { z } from "@embody/core";
import {
  DatabaseProviderConfigError,
  PostgresAppDatabase,
  appResourceNames,
  cloudSqlDatabase,
  databaseProviderFromConfig,
  neonDatabase,
  neonEndpoints,
  postgresDatabase,
  type ConditionedProjectGrant,
} from "../src/index.js";

const signal = new AbortController().signal;
const NEON = "ep-cool-river-123456.us-east-2.aws.neon.tech";
const POOLED = "ep-cool-river-123456-pooler.us-east-2.aws.neon.tech";
const CONNECTION = "embody-cloud:us-central1:embody";
const recorder = () => {
  const grants: ConditionedProjectGrant[] = [];
  return {
    grants,
    iam: {
      addConditionedProjectMember: (grant: ConditionedProjectGrant) => {
        grants.push(grant);
        return Promise.resolve();
      },
    },
  };
};

describe("PD2 database provider seam: Cloud SQL adapter (MD05 default)", () => {
  const sql = cloudSqlDatabase({ connection: CONNECTION });
  it("keeps the M13 runtime URL, socket attachment and conditioned connector grant", async () => {
    const url = new URL(sql.runtimeUrl("embody_db", "embody_rt", "p4ss/w0rd"));
    expect(url.hostname).toBe("localhost");
    expect(url.username).toBe("embody_rt");
    expect(decodeURIComponent(url.password)).toBe("p4ss/w0rd");
    expect(url.searchParams.get("host")).toBe(`/cloudsql/${CONNECTION}`);
    expect(sql.runtimeAttachment()).toEqual({
      volumes: [{ name: "cloudsql", cloudSqlInstance: { instances: [CONNECTION] } }],
      volumeMounts: [{ name: "cloudsql", mountPath: "/cloudsql" }],
    });
    const { grants, iam } = recorder();
    await sql.authorizeRuntime("rt@embody-cloud.iam.gserviceaccount.com", iam, signal);
    expect(grants).toEqual([
      {
        role: "roles/cloudsql.client",
        member: "serviceAccount:rt@embody-cloud.iam.gserviceaccount.com",
        condition: {
          title: "embody app runtimes: shared instance only",
          expression: 'resource.name == "projects/embody-cloud/instances/embody"',
        },
      },
    ]);
  });
  it("routes the platform's DSN through the socket unless the socket is disabled", () => {
    const dsn = "postgresql://embody_provisioner:x@127.0.0.1:5432/postgres";
    expect(new URL(sql.connectionUrl(dsn, "migration")).searchParams.get("host")).toBe(
      `/cloudsql/${CONNECTION}`,
    );
    expect(
      cloudSqlDatabase({ connection: CONNECTION, platformSocket: false }).connectionUrl(
        dsn,
        "runtime",
      ),
    ).toBe(dsn);
    expect(() => cloudSqlDatabase({ connection: "not a connection" })).toThrow(
      DatabaseProviderConfigError,
    );
  });
});

describe("PD2 database provider seam: Neon adapter", () => {
  const neon = neonDatabase({ host: NEON });
  it("derives direct and pooled endpoints from either form", () => {
    expect(neonEndpoints(NEON)).toEqual({ direct: NEON, pooled: POOLED });
    expect(neonEndpoints(POOLED)).toEqual({ direct: NEON, pooled: POOLED });
    for (const bad of ["db.example.com", "ep-x.neon.tech.evil.com", "127.0.0.1"])
      expect(() => neonEndpoints(bad)).toThrow(DatabaseProviderConfigError);
  });
  it("serves runtimes on the pooled endpoint with verified TLS and never attaches or grants IAM", async () => {
    const url = new URL(neon.runtimeUrl("embody_db", "embody_rt", "p4ss/w0rd"));
    expect(z.string().url().safeParse(url.href).success).toBe(true);
    expect(url.hostname).toBe(POOLED);
    expect(url.pathname).toBe("/embody_db");
    expect(url.username).toBe("embody_rt");
    expect(decodeURIComponent(url.password)).toBe("p4ss/w0rd");
    expect(url.searchParams.get("sslmode")).toBe("verify-full");
    expect(neon.runtimeAttachment()).toBeUndefined();
    const { grants, iam } = recorder();
    await neon.authorizeRuntime("rt@p.iam.gserviceaccount.com", iam, signal);
    expect(grants).toEqual([]);
    expect(
      new URL(neonDatabase({ host: NEON, pooled: false }).runtimeUrl("d", "r", "p")).hostname,
    ).toBe(NEON);
  });
  it("sends migrations to the direct endpoint and serving traffic to the pooler, keeping credentials", () => {
    const dsn = `postgresql://embody_provisioner:s3cret@${POOLED}:5432/postgres?sslmode=require&host=/x`;
    const migration = new URL(neon.connectionUrl(dsn, "migration"));
    expect(migration.hostname).toBe(NEON);
    expect(migration.port).toBe("");
    expect(migration.username).toBe("embody_provisioner");
    expect(migration.password).toBe("s3cret");
    expect(migration.pathname).toBe("/postgres");
    expect([...migration.searchParams.entries()]).toEqual([["sslmode", "verify-full"]]);
    expect(new URL(neon.connectionUrl(dsn, "runtime")).hostname).toBe(POOLED);
    // Idempotent.
    expect(neon.connectionUrl(neon.connectionUrl(dsn, "migration"), "migration")).toBe(
      migration.href,
    );
  });
  it("PostgresAppDatabase stores the provider's runtime URL in the app secret", () => {
    const database = new PostgresAppDatabase({
      provisionerUrl: `postgresql://embody_provisioner:x@${NEON}/postgres`,
      provider: neon,
      migrations: [],
      runtimeFunctions: [],
    });
    const names = appResourceNames("emb", "ws_aaaaaaaa", "app_bbbbbbbb");
    const url = new URL(database.runtimeUrl(names, "p4ssw0rd-p4ssw0rd-p4ssw0rd"));
    expect(url.hostname).toBe(POOLED);
    expect(url.pathname).toBe(`/${names.database}`);
    expect(
      () =>
        new PostgresAppDatabase({
          provisionerUrl: "postgresql://x@y/z",
          migrations: [],
          runtimeFunctions: [],
        }),
    ).toThrow(TypeError);
  });
});

describe("PD2 provider selection is configuration only", () => {
  it("selects each adapter from environment, refusing unknown or incomplete configuration", () => {
    expect(databaseProviderFromConfig({ EMBODY_SQL_CONNECTION: CONNECTION }).kind).toBe("cloudsql");
    expect(
      databaseProviderFromConfig({ EMBODY_DATABASE_PROVIDER: "neon", EMBODY_NEON_HOST: NEON }).kind,
    ).toBe("neon");
    expect(
      databaseProviderFromConfig({
        EMBODY_DATABASE_PROVIDER: "postgres",
        EMBODY_DATABASE_RUNTIME_HOST: "127.0.0.1:5432",
      }).runtimeUrl("d", "r", "p"),
    ).toBe(postgresDatabase({ runtimeHost: "127.0.0.1:5432" }).runtimeUrl("d", "r", "p"));
    const pooledOff = databaseProviderFromConfig({
      EMBODY_DATABASE_PROVIDER: "neon",
      EMBODY_NEON_HOST: NEON,
      EMBODY_NEON_POOLED: "false",
    });
    expect(new URL(pooledOff.runtimeUrl("d", "r", "p")).hostname).toBe(NEON);
    for (const env of [
      {},
      { EMBODY_DATABASE_PROVIDER: "supabase" },
      { EMBODY_DATABASE_PROVIDER: "neon" },
      { EMBODY_DATABASE_PROVIDER: "cloudsql" },
    ])
      expect(() => databaseProviderFromConfig(env)).toThrow(DatabaseProviderConfigError);
  });
});
