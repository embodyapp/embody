// What the hosted demo workspace's operator credentials may do: the catalog apps they are granted
// and their scopes (configure-hosted.mjs `credentials` and `smoke-workspace`), and what smoke.mjs
// expects to find. These describe the demo apps (Kanban and CRM, built in the apps repository), not
// a deployment: no project, service or workspace is named here. Another catalog replaces this file.
import { DEFAULT_CATALOG_IDS } from "../dist/src/service.js";

/** Catalog apps the owner and agent credentials are granted (Kanban, CRM and the control plane). */
export const CREDENTIAL_APPS = Object.values(DEFAULT_CATALOG_IDS);

export const OWNER_SCOPES = [
  "kanban:*",
  "crm:*",
  "tracker:*",
  "relationships:*",
  "pipeline:*",
  "workspace:*",
  "sales:*",
  "success:*",
];

/** The agent's safe (read and non-destructive) actions, per app. */
const SAFE = {
  kanban: [
    "tracker.getBoard",
    "tracker.getWorkspace",
    "tracker.getTaskContext",
    "tracker.getCard",
    "tracker.createBoard",
    "tracker.prepareBoard",
    "tracker.createCard",
    "tracker.moveCard",
    "tracker.moveTask",
    "tracker.addComment",
    "tracker.task.get",
    "tracker.task.list",
    "tracker.project.get",
    "tracker.project.list",
    "tracker.comment.get",
    "tracker.comment.list",
  ],
  crm: [
    "pipeline.getWorkspace",
    "pipeline.quickAdd",
    "pipeline.saveLead",
    "workspace.getWorkbench",
    "relationships.account.get",
    "relationships.account.list",
    "relationships.contact.get",
    "relationships.contact.list",
    "relationships.activity.get",
    "relationships.activity.list",
  ],
};
export const AGENT_SCOPES = Object.entries(SAFE).flatMap(([app, targets]) =>
  targets.flatMap((target) => [`${app}:${target}`, target.replaceAll(".", ":")]),
);

/** smoke.mjs defaults: tools both credentials must list and call, GenUI resources, a denied call. */
export const SMOKE_EXPECTATIONS = {
  tools: [
    "kanban__tracker_get_board",
    "crm__pipeline_get_workspace",
    "kanban__tracker_get_workspace",
    "crm__relationships_account_list",
  ],
  resources: ["ui://kanban/board@2.0.0", "ui://crm/crm@1.0.0"],
  agentDenied: {
    name: "kanban__tracker_project_delete",
    arguments: { id: "00000000-0000-4000-8000-000000000001" },
  },
};
