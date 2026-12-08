// M15 operator emergency stop (docs/mvp/MANAGEMENT.md#emergency-stop).
//
//   EMBODY_PLATFORM_URL=postgresql://… node scripts/platform-stop.mjs <ws_…|global> <on|off> <operator>
//
// `on` suspends deploys, rollouts, secret writes, deletes, app calls and deployment-controller
// work for one workspace (or every workspace with `global`). Nothing is deleted: status, logs,
// audit, disable and revocation stay available, and queued work resumes after `off`.
// The URL is read from the environment only, never from an argument, and never printed.
import { PostgresGatewayStore } from "../packages/gateway/dist/index.js";

const [scope, state, operator] = process.argv.slice(2);
const usage = "Usage: node scripts/platform-stop.mjs <ws_…|global> <on|off> <operator-id>";
if (
  !scope ||
  !(scope === "global" || /^ws_[a-z0-9]{8,64}$/.test(scope)) ||
  !["on", "off"].includes(state ?? "") ||
  !operator ||
  !/^[A-Za-z0-9_.@-]{1,200}$/.test(operator)
) {
  console.error(usage);
  process.exit(2);
}
const url = process.env.EMBODY_PLATFORM_URL;
if (!url) {
  console.error("Set EMBODY_PLATFORM_URL to the platform database (runtime role).");
  process.exit(2);
}
const store = new PostgresGatewayStore(url);
try {
  await store.setStop(scope, state === "on", operator, new Date());
  const probe = scope === "global" ? undefined : scope;
  const now = probe ? await store.stopped(probe) : state === "on";
  console.log(
    `Emergency stop ${state === "on" ? "ON" : "OFF"} for ${scope} by ${operator}${probe ? ` (workspace now ${now ? "suspended" : "running"})` : ""}.`,
  );
} finally {
  await store.close();
}
