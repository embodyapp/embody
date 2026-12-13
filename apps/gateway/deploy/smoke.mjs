// Smoke test of a workspace gateway URL (the hosted one, a no-traffic revision's tagged URL, or a
// local split stack), with DEMO_OWNER_TOKEN and DEMO_AGENT_TOKEN from the deploy env file
// (GATEWAY_ENV_FILE; configure-hosted.mjs `smoke-workspace` writes a separate one):
//   node apps/gateway/deploy/smoke.mjs https://<gateway-host>/w/<workspace-id> [--won-deal]
// Read-only unless --won-deal: then it also wins a new opportunity in CRM (owner token) and checks
// that its onboarding handoff exists when the call returns (CRM's outbox runs per request).
// The tools, resources and denied call it expects come from demo-catalog.mjs; SMOKE_TOOLS and
// SMOKE_RESOURCES (comma separated) replace them for another catalog.
import { URL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SMOKE_EXPECTATIONS } from "./demo-catalog.mjs";
import { readEnvFile } from "./deploy-target.mjs";

const env = await readEnvFile();
const url = process.argv[2];
const wonDeal = process.argv.includes("--won-deal");
const list = (value, fallback) =>
  value
    ? value
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : fallback;
const expectedTools = list(process.env.SMOKE_TOOLS, SMOKE_EXPECTATIONS.tools);
const expectedResources = list(process.env.SMOKE_RESOURCES, SMOKE_EXPECTATIONS.resources);
const fetch = globalThis.fetch;
let client;
const text = (result) => JSON.parse(result.content?.find((c) => c.type === "text")?.text ?? "null");
try {
  if (!url || !/^https?:\/\/[^/]+\/w\/ws_[a-z0-9]+$/.test(url))
    throw new Error("Pass the workspace URL, e.g. https://<gateway-host>/w/<workspace-id>");
  if ((await fetch(`${url}/api/catalog`)).status !== 401)
    throw new Error("Unauthenticated catalog was not denied");
  // Hosted routes authenticate before routing, so a missing route answers 401 or 404, never 2xx.
  if (![401, 404].includes((await fetch(`${url}/__inspector`)).status))
    throw new Error("Inspector unexpectedly accessible");
  for (const [label, token] of [
    ["owner", env.DEMO_OWNER_TOKEN],
    ["agent", env.DEMO_AGENT_TOKEN],
  ]) {
    if (!token) throw new Error(`Missing the ${label} token (DEMO_${label.toUpperCase()}_TOKEN)`);
    client = new Client(
      { name: "deployment-smoke", version: "1.0.0" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
          },
        },
      },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const { tools } = await client.listTools();
    const results = {};
    for (const name of expectedTools) {
      if (!tools.some((tool) => tool.name === name))
        throw new Error(`${label} missing expected tool ${name}`);
      const result = await client.callTool({ name, arguments: {} });
      if (result.isError)
        throw new Error(`${label} tool ${name} failed: ${JSON.stringify(result).slice(0, 300)}`);
      results[name] = result.structuredContent ?? text(result);
    }
    for (const uri of expectedResources)
      if (!(await client.readResource({ uri })).contents.length)
        throw new Error(`Missing resource ${uri}`);
    if (label === "agent") {
      if (tools.some((tool) => tool.name.endsWith("_delete")))
        throw new Error("Agent can discover destructive generated actions");
      if (!process.env.SMOKE_TOOLS) {
        const denied = await client.callTool(SMOKE_EXPECTATIONS.agentDenied);
        if (!denied.isError) throw new Error("Agent destructive call was not denied");
      }
    }
    const workspace = results["kanban__tracker_get_workspace"];
    const accounts = results["crm__relationships_account_list"];
    const boards = workspace?.boards?.length ?? workspace?.projects?.length ?? "?";
    const accountCount =
      accounts?.rows?.length ??
      accounts?.items?.length ??
      (Array.isArray(accounts) ? accounts.length : "?");
    console.log(
      `${label}: ${tools.length} tools; ${expectedTools.length} reads and ${expectedResources.length} GenUI resources passed` +
        (workspace || accounts ? `; boards ${boards}, CRM accounts ${accountCount}` : ""),
    );
    await client.close();
    client = undefined;
  }
  if (wonDeal) {
    const call = async (target, input) => {
      const response = await fetch(`${url}/api/execute/crm/${target}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.DEMO_OWNER_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(`${target}: ${JSON.stringify(body).slice(0, 300)}`);
      return body;
    };
    const stamp = new Date().toISOString().slice(0, 16);
    const account = await call("relationships.account.create", {
      data: { name: `Smoke check ${stamp}` },
    });
    const opportunity = await call("sales.opportunity.create", {
      data: {
        accountId: account.id,
        title: "Smoke check: hosted app",
        useCase: "Check that a won deal creates its onboarding handoff",
        ownerId: "smoke",
        currency: "USD",
        nextAction: "None (deployment smoke check)",
        nextActionAt: new Date().toISOString(),
      },
    });
    const contact = await call("relationships.contact.create", {
      data: {
        accountId: account.id,
        name: "Smoke buyer",
        email: "smoke@example.com",
        role: "buyer",
      },
    });
    await call("sales.opportunity.update", {
      id: opportunity.id,
      data: {
        decisionContactId: contact.id,
        evaluationGoal: "Deployment smoke check",
        evaluationEvidence: "Deployment smoke check",
        hostingScope: "Deployment smoke check",
        region: "n/a",
        proposedMonthlyMinor: 1,
      },
    });
    await call("sales.moveStage", {
      id: opportunity.id,
      expectedStage: "discovery",
      stage: "won",
      acceptedTermsReference: `smoke:${stamp}`,
    });
    const engagements = await call("success.engagement.list", {
      filter: { opportunityId: opportunity.id },
    });
    const rows = engagements.rows ?? engagements.items ?? engagements;
    if (!rows.some((r) => (r.data ?? r).opportunityId === opportunity.id))
      throw new Error("The won deal has no onboarding handoff");
    console.log(
      `Won deal: opportunity ${opportunity.id} has its onboarding handoff (account "Smoke check ${stamp}")`,
    );
  }
  console.log(
    `Smoke verification passed${wonDeal ? "; created one smoke-check account, contact, opportunity and onboarding" : "; no business records created"}.`,
  );
} catch (error) {
  console.error(`Smoke failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client?.close();
}
