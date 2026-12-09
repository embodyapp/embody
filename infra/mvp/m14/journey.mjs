// M14 journey cases: a user drives the PACKED CLI (spawned binary, protected profiles) against a
// hosted gateway after the operator provisioned the workspace, reserved two apps and issued
// keys. Shared by the local runner (`pnpm test:m14`) and the live suite: everything
// topology-specific comes in through `t`.
//
// `t` = {
//   cli(args, { profile?, stdin?, env?, interruptWhen? }) → { code, out, err },
//   names: { cards, flow }, appIds: { cards, flow }, workspace, root, edge?,
//   projects: { cards, flow, variant(base, kind) → dir },   kinds: v2 | v3 | broken | malformed
//   profiles: { deployer, caller, edge, stale },
//   pause(appId), resume(appId), coldTimeoutSeconds?, tasks() → wake tasks | null,
//   mcpClient(configFile) → { tools(): names[], call(name, args) → result },
//   secrets: string[], scan() → text to search for secrets (logs, audit, objects),
//   conversions?: true when the topology's controller can run conversions (adds M14.d cases),
// }
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const { setTimeout } = globalThis;

export const M14_CASES = Object.freeze([
  "M14.a.deploy-returns-id",
  "M14.a.reconnect-by-id",
  "M14.a.discover",
  "M14.a.crud",
  "M14.a.durable-workflow",
  "M14.a.interrupt-keeps-running",
  "M14.a.cancel-fenced",
  "M14.a.rollback",
  "M14.a.mcp-setup",
  "M14.b.malformed-source",
  "M14.b.build-failure",
  "M14.b.missing-scope",
  "M14.b.stale-key",
  "M14.b.cold-timeout",
  "M14.c.workspace-prefixes",
  "LOGS.trace-request",
  "LOGS.audit",
  "LOGS.isolation",
  "M14.c.no-secrets",
]);

/** Only when the topology can run conversions (`t.conversions`): the live suite. */
export const M14_CONVERSION_CASES = Object.freeze([
  "M14.d.conversion-refused",
  "M14.d.convert-deploy",
  "M14.d.rollback-reverse",
  "M14.d.convert-nodown",
  "M14.d.rollback-snapshot",
]);

const json = (text) => JSON.parse(text.trim().split("\n").at(-1));
/** Generated CRUD returns entity records: fields live under `data`. */
const title = (text) => json(text).data?.title;

export async function runM14Journey(t) {
  const cases = {};
  const record = async (id, run) => {
    const started = Date.now();
    try {
      const details = (await run()) ?? {};
      cases[id] = { pass: true, ms: Date.now() - started, ...details };
    } catch (error) {
      cases[id] = { pass: false, ms: Date.now() - started, error: String(error?.message ?? error) };
    }
  };
  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const outputs = [];
  const cli = async (args, options = {}) => {
    const result = await t.cli(args, options);
    outputs.push(result.out, result.err);
    return result;
  };
  const cards = t.names.cards;
  const flow = t.names.flow;
  let first;
  let firstRelease;
  let cardId;

  await record("M14.a.deploy-returns-id", async () => {
    const result = await cli(
      ["deploy", t.projects.cards, "--app", cards, "--no-wait", "--output", "json"],
      { profile: t.profiles.deployer },
    );
    expect(result.code === 0, `deploy --no-wait exited ${result.code}: ${result.err}`);
    first = json(result.out);
    expect(/^dep_/.test(first.deploymentId), "no deployment ID");
    expect(
      result.err.includes(`embody deployments status ${first.deploymentId}`),
      "no resume hint",
    );
    return { deploymentId: first.deploymentId, state: first.state };
  });

  await record("M14.a.reconnect-by-id", async () => {
    expect(first, "no deployment to reconnect to");
    // A fresh process: nothing local survives but the ID.
    const replay = await cli(
      ["deploy", t.projects.cards, "--app", cards, "--no-wait", "--output", "json"],
      { profile: t.profiles.deployer },
    );
    expect(json(replay.out).deploymentId === first.deploymentId, "rerun did not resume");
    const waited = await cli(
      ["deployments", "status", first.deploymentId, "--app", cards, "--wait", "--output", "json"],
      { profile: t.profiles.deployer },
    );
    expect(waited.code === 0, `status --wait exited ${waited.code}: ${waited.err}`);
    const status = json(waited.out);
    expect(status.state === "active" && /^rel_/.test(status.releaseId), "not active");
    firstRelease = status.releaseId;
    return { releaseId: status.releaseId, resumedSameId: true };
  });

  await record("M14.a.discover", async () => {
    const list = await cli(["apps", "list", "--output", "json"], { profile: t.profiles.caller });
    expect(list.code === 0, `apps list exited ${list.code}: ${list.err}`);
    expect(JSON.parse(list.out).includes(cards), "deployed app not discovered");
    const status = await cli(["apps", "status", "--output", "json"], {
      profile: t.profiles.deployer,
    });
    const apps = JSON.parse(status.out).apps;
    expect(
      apps.some((app) => app.name === cards && app.activeReleaseId) &&
        apps.some((app) => app.name === flow),
      "apps status missing apps",
    );
    const inspect = await cli(["apps", "inspect", cards], { profile: t.profiles.caller });
    expect(inspect.code === 0 && inspect.out.includes("app.card.create"), "inspect failed");
    return { apps: apps.length };
  });

  await record("M14.a.crud", async () => {
    const run = (args) => cli([cards, ...args, "--output", "json"], { profile: t.profiles.caller });
    const created = await run(["card", "create", "--title", "First card"]);
    expect(created.code === 0, `create exited ${created.code}: ${created.err}`);
    cardId = json(created.out).id;
    expect(cardId, "no record ID");
    const got = await run(["card", "get", cardId]);
    expect(title(got.out) === "First card", "get mismatch");
    const updated = await run(["card", "update", cardId, "--title", "Renamed"]);
    expect(updated.code === 0 && title(updated.out) === "Renamed", "update failed");
    const extra = await run(["card", "create", "--title", "Second card"]);
    const extraId = json(extra.out).id;
    const deleted = await run(["card", "delete", extraId]);
    expect(deleted.code === 0, `delete exited ${deleted.code}`);
    const listed = await run(["card", "list"]);
    const items = json(listed.out).items ?? json(listed.out);
    expect(
      Array.isArray(items) && items.length === 1 && items[0].id === cardId,
      "list after delete is wrong",
    );
    return { operations: 6 };
  });

  await record("M14.a.durable-workflow", async () => {
    const deployed = await cli(["deploy", t.projects.flow, "--app", flow, "--output", "json"], {
      profile: t.profiles.deployer,
    });
    expect(deployed.code === 0, `durable deploy exited ${deployed.code}: ${deployed.err}`);
    const startedAt = Date.now();
    const started = await cli([flow, "followUp", "start", "--json", "--output", "json"], {
      profile: t.profiles.caller,
      stdin: JSON.stringify({ input: { title: "Journey" }, idempotencyKey: "m14-journey-0001" }),
    });
    expect(started.code === 0, `workflow start exited ${started.code}: ${started.err}`);
    const instance = json(started.out);
    expect(instance.id && instance.status, "no workflow instance");
    const status = await cli([flow, "followUp", "status", instance.id, "--output", "json"], {
      profile: t.profiles.caller,
    });
    expect(status.code === 0, `workflow status exited ${status.code}: ${status.err}`);
    const read = json(status.out);
    expect(read.id === instance.id && typeof read.status === "string", "status mismatch");
    const tasks = await t.tasks();
    // The delayed step's wake task (the scaffold delays it one hour) was created before the start
    // committed (MD12): due about an hour after the start, not a lease or retention task.
    const dueSoon = (tasks ?? []).filter((task) => {
      const due = Date.parse(task.scheduleTime) - startedAt;
      return due >= 55 * 60_000 && due <= 65 * 60_000;
    });
    expect(Array.isArray(tasks) && dueSoon.length >= 1, "no wake task for the delayed step");
    return {
      releaseId: json(deployed.out).releaseId,
      instanceStatus: read.status,
      wakeTasks: dueSoon.length,
    };
  });

  await record("M14.a.interrupt-keeps-running", async () => {
    const dir = await t.projects.variant(t.projects.cards, "v2");
    const interrupted = await cli(["deploy", dir, "--app", cards, "--output", "json"], {
      profile: t.profiles.deployer,
      interruptWhen: (stderr) => /Submitted deployment dep_/.test(stderr),
    });
    expect(interrupted.code === 130, `Ctrl-C exited ${interrupted.code}: ${interrupted.err}`);
    expect(interrupted.err.includes("NOT cancelled"), "no continue-on-server notice");
    const id = /Submitted deployment (dep_[a-z0-9]+)/.exec(interrupted.err)?.[1];
    expect(id, "no ID before the interrupt");
    const waited = await cli(
      ["deployments", "status", id, "--app", cards, "--wait", "--output", "json"],
      { profile: t.profiles.deployer },
    );
    expect(waited.code === 0, `the interrupted deployment did not finish: ${waited.err}`);
    // Data survives the update.
    const got = await cli([cards, "card", "get", cardId, "--output", "json"], {
      profile: t.profiles.caller,
    });
    expect(got.code === 0 && title(got.out) === "Renamed", "data lost across the update");
    return { deploymentId: id, finalState: json(waited.out).state };
  });

  await record("M14.a.cancel-fenced", async () => {
    const dir = await t.projects.variant(t.projects.cards, "v3");
    const submitted = await cli(["deploy", dir, "--app", cards, "--no-wait", "--output", "json"], {
      profile: t.profiles.deployer,
    });
    const id = json(submitted.out).deploymentId;
    const cancelled = await cli(["deployments", "cancel", id, "--app", cards, "--output", "json"], {
      profile: t.profiles.deployer,
    });
    expect(cancelled.code === 0, `cancel exited ${cancelled.code}: ${cancelled.err}`);
    const fence = json(cancelled.out).cancellationFence;
    expect(json(cancelled.out).state === "cancelled", "not cancelled");
    const again = await cli(["deployments", "cancel", id, "--app", cards, "--output", "json"], {
      profile: t.profiles.deployer,
    });
    expect(again.code === 0 && json(again.out).cancellationFence === fence, "fence advanced");
    const waited = await cli(["deployments", "status", id, "--app", cards, "--wait"], {
      profile: t.profiles.deployer,
    });
    expect(waited.code === 9, `cancelled wait exited ${waited.code}`);
    const list = await cli([cards, "card", "list", "--output", "json"], {
      profile: t.profiles.caller,
    });
    expect(list.code === 0, "previous release stopped serving after cancel");
    return { deploymentId: id, fence };
  });

  await record("M14.a.rollback", async () => {
    expect(firstRelease, "no first release to roll back to");
    const back = await cli(["rollback", cards, firstRelease, "--output", "json"], {
      profile: t.profiles.deployer,
    });
    expect(back.code === 0, `rollback exited ${back.code}: ${back.err}`);
    const status = json(back.out);
    expect(status.state === "active" && status.releaseId !== firstRelease, "not a new release");
    const app = await cli(["apps", "status", cards, "--output", "json"], {
      profile: t.profiles.deployer,
    });
    expect(JSON.parse(app.out).activeReleaseId === status.releaseId, "not the active release");
    // Route rollback keeps the data.
    const got = await cli([cards, "card", "get", cardId, "--output", "json"], {
      profile: t.profiles.caller,
    });
    expect(got.code === 0 && title(got.out) === "Renamed", "data changed by rollback");
    return { rolledBackTo: firstRelease, newRelease: status.releaseId };
  });

  await record("M14.a.mcp-setup", async () => {
    const file = join(t.scratch, `mcp-${Date.now()}.json`);
    const setup = await cli(["mcp", "setup", "--app", cards, "--write", file], {
      profile: t.profiles.caller,
    });
    expect(setup.code === 0, `mcp setup exited ${setup.code}: ${setup.err}`);
    expect(((await stat(file)).mode & 0o777) === 0o600, "config file not private");
    const config = JSON.parse(await readFile(file, "utf8")).mcpServers.embody;
    expect(config.url.endsWith(`/w/${t.workspace}/mcp/${cards}`), "wrong MCP URL");
    const client = await t.mcpClient(file);
    try {
      const tools = await client.tools();
      expect(
        tools.some((name) => name.includes("card")),
        "no app tools listed",
      );
      const result = await client.call(
        tools.find((name) => /card.*list|list.*card/.test(name)),
        {},
      );
      expect(!result.isError, "MCP list call failed");
    } finally {
      await client.close();
    }
    return { url: config.url.replace(t.root, "<gateway>") };
  });

  await record("M14.b.malformed-source", async () => {
    const dir = await t.projects.variant(t.projects.cards, "malformed");
    const result = await cli(["deploy", dir, "--app", cards], { profile: t.profiles.deployer });
    expect(result.code === 2, `malformed source exited ${result.code}`);
    expect(/Packaging failed: embody\.config\.ts/.test(result.err), "not actionable");
    return { exit: result.code, message: result.err.trim().split("\n")[0] };
  });

  await record("M14.b.build-failure", async () => {
    const dir = await t.projects.variant(t.projects.cards, "broken");
    const result = await cli(["deploy", dir, "--app", cards, "--output", "json"], {
      profile: t.profiles.deployer,
    });
    expect(result.code === 8, `build failure exited ${result.code}: ${result.err}`);
    expect(json(result.out).error?.code === "BUILD_FAILED", "not BUILD_FAILED");
    expect(result.err.includes("pnpm install --frozen-lockfile && pnpm build"), "no fix-it hint");
    const list = await cli([cards, "card", "list"], { profile: t.profiles.caller });
    expect(list.code === 0, "previous release stopped serving after a failed build");
    return { exit: result.code };
  });

  await record("M14.b.missing-scope", async () => {
    const result = await cli(["deploy", t.projects.cards, "--app", cards], {
      profile: t.profiles.caller,
    });
    expect(result.code === 4, `caller deploy exited ${result.code}`);
    expect(result.err.includes("deployer credential"), "not actionable");
    return { exit: result.code };
  });

  await record("M14.b.stale-key", async () => {
    const deploy = await cli(["deploy", t.projects.cards, "--app", cards], {
      profile: t.profiles.stale,
    });
    const list = await cli(["apps", "list"], { profile: t.profiles.stale });
    expect(deploy.code === 3 && list.code === 3, `stale key exited ${deploy.code}/${list.code}`);
    expect(deploy.err.includes("new key"), "not actionable");
    return { exits: [deploy.code, list.code] };
  });

  // Local: the serving container is frozen and the CLI waits 3 s. Live: Cloud Run cannot be
  // frozen, so the deadline is set below any round trip to the gateway (`t.coldTimeoutSeconds`);
  // the CLI's behaviour (exit 7, actionable note, no replay) is the same either way.
  const coldSeconds = t.coldTimeoutSeconds ?? 3;
  await record("M14.b.cold-timeout", async () => {
    await t.pause(t.appIds.cards);
    let slow;
    try {
      slow = await cli([cards, "card", "list", "--request-timeout", String(coldSeconds)], {
        profile: t.profiles.caller,
      });
    } finally {
      await t.resume(t.appIds.cards);
    }
    expect(slow.code === 7, `cold timeout exited ${slow.code}: ${slow.err}`);
    expect(slow.err.includes("may be starting from zero"), "not actionable");
    // Allow the resumed instance to answer again.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const after = await cli([cards, "card", "list"], { profile: t.profiles.caller });
    expect(after.code === 0, "app did not recover");
    return { exit: slow.code, deadlineSeconds: coldSeconds };
  });

  await record("M14.c.workspace-prefixes", async () => {
    const forms = [
      { label: "workspace URL", args: [], profile: t.profiles.deployer },
      { label: "root + profile workspace", args: [], profile: t.profiles.caller },
      ...(t.profiles.edge ? [{ label: "reverse proxy", args: [], profile: t.profiles.edge }] : []),
    ];
    for (const form of forms) {
      const result = await cli(["apps", "status", ...form.args, "--output", "json"], {
        profile: form.profile,
      });
      expect(result.code === 0, `${form.label}: apps status exited ${result.code}`);
      expect(JSON.parse(result.out).workspaceId === t.workspace, `${form.label}: workspace`);
    }
    const flag = await cli(["apps", "status", "--workspace", t.workspace], {
      profile: t.profiles.deployer,
      env: { EMBODY_GATEWAY_URL: t.root },
    });
    expect(flag.code === 0, "--workspace with a root URL failed");
    if (t.profiles.edge) {
      const crud = await cli([cards, "card", "list"], { profile: t.profiles.edge });
      expect(crud.code === 0, "CRUD through the reverse-proxy prefix failed");
    }
    return { forms: forms.map((form) => form.label).concat("--workspace flag") };
  });

  // Logs card: the request ID printed with an error finds the audit record and (where the
  // topology reads a provider, `t.runtimeLogs`) the gateway's and the app's lines in Cloud Logging.
  let tracedRequest;
  await record("LOGS.trace-request", async () => {
    const missing = "00000000-0000-4000-8000-000000000000";
    const failed = await cli([cards, "card", "get", missing], { profile: t.profiles.caller });
    expect(failed.code !== 0, "a missing record did not fail");
    tracedRequest = /\(request ([A-Za-z0-9_.:-]+)\)/.exec(failed.err)?.[1];
    expect(tracedRequest, `no request ID in the error: ${failed.err.slice(0, 200)}`);
    const deadline = Date.now() + (t.logWaitMs ?? 0);
    let page;
    for (;;) {
      const traced = await cli(
        ["logs", cards, "--request", tracedRequest, "--limit", "200", "--output", "json"],
        { profile: t.profiles.deployer },
      );
      expect(traced.code === 0, `logs --request exited ${traced.code}: ${traced.err}`);
      page = JSON.parse(traced.out);
      const sources = new Set(page.entries.map((e) => e.source ?? e.kind));
      const complete =
        sources.has("request") &&
        (!t.runtimeLogs || (sources.has("gateway") && sources.has("app")));
      if (complete || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    const audit = page.entries.filter((e) => e.kind === "request");
    expect(
      audit.length === 1 && audit[0].id === tracedRequest && audit[0].outcome === "failure",
      `audit entry: ${JSON.stringify(audit)}`,
    );
    const gateway = page.entries.filter((e) => e.source === "gateway");
    const app = page.entries.filter((e) => e.source === "app");
    if (t.runtimeLogs) {
      expect(page.runtime === "included", `runtime logs ${page.runtime}`);
      expect(gateway.length > 0, "no gateway line for the request");
      expect(
        app.some((e) => e.requestId === tracedRequest && e.status >= 400 && e.errorCode),
        `no app error line: ${JSON.stringify(app).slice(0, 300)}`,
      );
      expect(
        decodeURIComponent(page.consoleUrl ?? "").includes(tracedRequest),
        "no console link for the request",
      );
    }
    return {
      requestId: tracedRequest,
      runtime: page.runtime,
      gatewayLines: gateway.length,
      appLines: app.length,
      appError: app.find((e) => e.errorCode)?.errorCode,
      consoleLink: Boolean(page.consoleUrl),
    };
  });

  await record("LOGS.audit", async () => {
    expect(tracedRequest, "no traced request");
    const audit = await cli(["audit", cards, "--request", tracedRequest, "--output", "json"], {
      profile: t.profiles.operator,
    });
    expect(audit.code === 0, `audit exited ${audit.code}: ${audit.err}`);
    const [entry] = JSON.parse(audit.out).entries;
    expect(
      entry?.requestId === tracedRequest &&
        entry.actorId === "m14-user" &&
        entry.outcome === "failure",
      `audit record: ${JSON.stringify(entry)}`,
    );
    // Denied: the deployer may not disable; the refusal is itself audited.
    const disable = await cli(["apps", "disable", cards], { profile: t.profiles.deployer });
    expect(disable.code === 4, `deployer disable exited ${disable.code}`);
    const denied = await cli(["audit", cards, "--outcome", "denied", "--output", "json"], {
      profile: t.profiles.operator,
    });
    const deniedEntries = JSON.parse(denied.out).entries;
    expect(
      deniedEntries.some((e) => e.target === "app:disable" && e.actorId === "m14-user"),
      "denied disable not audited",
    );
    const all = await cli(["audit", cards, "--limit", "200", "--output", "json"], {
      profile: t.profiles.operator,
    });
    const outcomes = new Set(JSON.parse(all.out).entries.map((e) => e.outcome));
    expect(outcomes.has("success") && outcomes.has("failure"), `outcomes ${[...outcomes]}`);
    return { outcomes: [...outcomes].sort(), denied: deniedEntries.length };
  });

  await record("LOGS.isolation", async () => {
    const deployerAudit = await cli(["audit", cards], { profile: t.profiles.deployer });
    const callerLogs = await cli(["logs", cards], { profile: t.profiles.caller });
    const callerAudit = await cli(["audit", cards], { profile: t.profiles.caller });
    expect(
      [deployerAudit.code, callerLogs.code, callerAudit.code].every((code) => code === 4),
      `exits ${[deployerAudit.code, callerLogs.code, callerAudit.code]}`,
    );
    // A foreign workspace's operator key against this workspace is not a credential here.
    const foreignLogs = await cli(["logs", t.appIds.cards], { profile: t.profiles.foreign });
    const foreignAudit = await cli(["audit", t.appIds.cards], { profile: t.profiles.foreign });
    expect(
      foreignLogs.code === 3 && foreignAudit.code === 3,
      `foreign exits ${foreignLogs.code}/${foreignAudit.code}`,
    );
    // Nothing of another workspace in this app's logs.
    const page = JSON.parse(
      (
        await cli(["logs", cards, "--limit", "200", "--output", "json"], {
          profile: t.profiles.deployer,
        })
      ).out,
    );
    expect(page.workspaceId === t.workspace, "wrong workspace page");
    expect(!JSON.stringify(page).includes(t.foreignWorkspace), "foreign workspace in logs");
    return { refused: 5 };
  });

  if (t.conversions) {
    const deployer = { profile: t.profiles.deployer };
    const caller = { profile: t.profiles.caller };
    const app = async () =>
      JSON.parse((await cli(["apps", "status", cards, "--output", "json"], deployer)).out);
    const releases = async () =>
      JSON.parse((await cli(["apps", "releases", cards, "--output", "json"], deployer)).out)
        .releases;
    const get = async (id) => {
      const result = await cli([cards, "card", "get", id, "--output", "json"], caller);
      return result.code === 0 ? json(result.out).data : null;
    };
    const create = async (flag, value) => {
      const result = await cli([cards, "card", "create", flag, value, "--output", "json"], caller);
      expect(result.code === 0, `create exited ${result.code}: ${result.err}`);
      return json(result.out).id;
    };
    const ids = [];
    let before;
    let converted;
    let newId;
    let nodown;

    await record("M14.d.conversion-refused", async () => {
      for (const name of ["Alpha", "Beta", "Gamma"]) ids.push(await create("--title", name));
      before = await app();
      const dir = await t.projects.variant(t.projects.cards, "rename");
      const result = await cli(["deploy", dir, "--app", cards, "--output", "json"], deployer);
      expect(result.code === 8, `rename without a conversion exited ${result.code}`);
      expect(
        result.err.includes("app.card.title") && result.err.includes("without a conversion"),
        `the field was not named: ${result.err}`,
      );
      const after = await app();
      expect(
        after.activeReleaseId === before.activeReleaseId &&
          after.activeVersion === before.activeVersion,
        "the refused deploy changed the app or took a version",
      );
      expect((await get(cardId))?.title === "Renamed", "data touched by a refused deploy");
      return { version: before.activeVersion };
    });

    await record("M14.d.convert-deploy", async () => {
      const dir = await t.projects.variant(t.projects.cards, "convert");
      const result = await cli(["deploy", dir, "--app", cards, "--output", "json"], deployer);
      expect(result.code === 0, `conversion deploy exited ${result.code}: ${result.err}`);
      converted = await app();
      expect(converted.activeVersion === before.activeVersion + 1, "not the next version");
      for (const id of [cardId, ...ids]) {
        const data = await get(id);
        expect(data?.name && !("title" in data), `record ${id} not converted`);
      }
      expect((await get(cardId)).name === "Renamed", "converted value changed");
      return { version: converted.activeVersion, records: ids.length + 1 };
    });

    await record("M14.d.rollback-reverse", async () => {
      newId = await create("--name", "Written under the new version");
      const back = await cli(
        ["rollback", cards, String(before.activeVersion), "--output", "json"],
        deployer,
      );
      expect(back.code === 0, `reverse rollback exited ${back.code}: ${back.err}`);
      const after = await app();
      expect(after.activeVersion === converted.activeVersion + 1, "not a new version");
      expect((await get(cardId))?.title === "Renamed", "old record not in the old shape");
      expect(
        (await get(newId))?.title === "Written under the new version",
        "a record written since the deploy was lost or not converted back",
      );
      const top = (await releases())[0];
      expect(
        top.restoredVersion === before.activeVersion,
        "history does not name the restored version",
      );
      return { version: after.activeVersion, restored: top.restoredVersion };
    });

    await record("M14.d.convert-nodown", async () => {
      const dir = await t.projects.variant(t.projects.cards, "convert-nodown");
      const result = await cli(["deploy", dir, "--app", cards, "--output", "json"], deployer);
      expect(result.code === 0, `conversion deploy exited ${result.code}: ${result.err}`);
      nodown = await app();
      expect((await releases())[0].snapshot === true, "no snapshot recorded on the release");
      expect((await get(newId))?.name === "Written under the new version", "not converted");
      return { version: nodown.activeVersion };
    });

    await record("M14.d.rollback-snapshot", async () => {
      const lostId = await create("--name", "Written after the snapshot");
      const target = String(nodown.activeVersion - 1);
      const refused = await cli(["rollback", cards, target, "--output", "json"], deployer);
      expect(
        refused.code === 6 &&
          /ROLLBACK_INCOMPATIBLE/.test(refused.err) &&
          /snapshot/.test(refused.err),
        `rollback without a down was not refused with guidance: ${refused.code} ${refused.err}`,
      );
      const unconfirmed = await cli(["rollback", cards, target, "--snapshot"], deployer);
      expect(
        unconfirmed.code === 2 && /lost/.test(unconfirmed.err),
        `snapshot rollback did not state the loss: ${unconfirmed.code} ${unconfirmed.err}`,
      );
      expect((await get(lostId))?.name, "the data changed before confirmation");
      const done = await cli(
        ["rollback", cards, target, "--snapshot", "--confirm-data-loss", "--output", "json"],
        deployer,
      );
      expect(done.code === 0, `snapshot rollback exited ${done.code}: ${done.err}`);
      const after = await app();
      expect(after.activeVersion === nodown.activeVersion + 1, "not a new version");
      expect((await get(cardId))?.title === "Renamed", "data not restored");
      expect((await get(newId))?.title, "a record from before the conversion was lost");
      expect((await get(lostId)) === null, "a record written after the snapshot survived");
      const top = (await releases())[0];
      expect(top.restoredVersion === Number(target), "history does not name the restored version");
      return { version: after.activeVersion, restored: top.restoredVersion };
    });
  }

  await record("M14.c.no-secrets", async () => {
    const haystack = `${outputs.join("\n")}\n${await t.scan()}`;
    const leaked = t.secrets.filter((secret) => haystack.includes(secret));
    expect(leaked.length === 0, `${leaked.length} secret(s) appeared in output or logs`);
    return { checkedBytes: haystack.length, secrets: t.secrets.length };
  });

  const expected = t.conversions ? [...M14_CASES, ...M14_CONVERSION_CASES] : M14_CASES;
  const pass = expected.every((id) => cases[id]?.pass);
  return { pass, cases };
}
