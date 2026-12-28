/**
 * H5 spike, part 2 — where can the *reason* for a blocked state live at all?
 *
 * Part 1 (`scripts/spike-blocked.ts`) measured that `pane.agent_status_changed`
 * carries nothing but `{agent, agent_status, pane_id, workspace_id}`: herdr's
 * reporter `message` is not forwarded on the event, so widening the parent's
 * read chain to `?? message ?? title` would read fields that do not exist.
 *
 * This script finds out what *is* available:
 *
 *   a) the raw `pane.report_agent` / `pane.report_metadata` request schemas
 *      (`herdr api schema --json`) — what a child is even allowed to send;
 *   b) the raw `agent get` / `pane get` / `api snapshot` records for the child's
 *      own pane, sampled while the child is blocked, i.e. the parent-side read
 *      path the supervisor already uses on every poll;
 *   c) whether a child-process `pane.report_metadata` with
 *      `state_labels.blocked` (the D21 owner rule may or may not apply to
 *      metadata) lands anywhere the parent can read it.
 *
 *   node scripts/spike-blocked-2.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Herdr, HerdrSocket, detectContext, toAgentName, toPaneLabel } from "../runtime/sigma/herdr.ts";
import { herdrStateIntegration, paneRunCommand, waitForPaneAgent } from "../runtime/modules/subagent/pane-runner.ts";

const herdrBin = process.env.HERDR_BIN_PATH || "herdr";

function raw(argv: string[]): string {
  try {
    return execFileSync(herdrBin, argv, { encoding: "utf8", timeout: 15_000 }).trim();
  } catch (error: any) {
    return `ERROR: ${String(error?.message ?? error).split("\n")[0]}`;
  }
}

console.log("=== a) wire schema: what may a child report? ===");
const schemaText = raw(["api", "schema", "--json"]);
try {
  const parsed = JSON.parse(schemaText);
  const methods = parsed?.methods ?? parsed?.result?.methods ?? parsed;
  const interesting = Object.keys(methods ?? {}).filter((key) => /report|metadata/i.test(key));
  console.log(`schema methods matching report|metadata: ${JSON.stringify(interesting)}`);
  console.log(`pane.report_agent    : ${JSON.stringify(methods?.["pane.report_agent"])}`);
  console.log(`pane.report_metadata : ${JSON.stringify(methods?.["pane.report_metadata"])}`);
} catch {
  console.log(`schema is not JSON (${schemaText.slice(0, 300)})`);
}

const context = detectContext();
if (!context.available || !context.socketPath) {
  console.error(`FAIL: not inside herdr (${context.reason ?? "no socket"})`);
  process.exit(1);
}
const root = join("/tmp", `sigma-blocked-spike2-${randomUUID().slice(0, 8)}`);
const sessionDir = join(root, "sessions");
mkdirSync(sessionDir, { recursive: true });
const workspace = realpathSync(join(import.meta.dirname, ".."));
const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "/tmp", ".pi", "agent");
const state = herdrStateIntegration(agentDir);
if (!state) {
  console.error("FAIL: no herdr state reporter installed");
  process.exit(1);
}

const herdr = new Herdr(context);
const taskId = randomUUID();
const label = toPaneLabel("explorer", taskId.slice(0, 4));
const { tab, pane } = herdr.createChildTab({
  label,
  cwd: "/tmp",
  env: { SIGMA_SPIKE_MODE: "emit", SIGMA_SPIKE_HOLD_MS: "45000" },
});
console.log(`\n=== b) live records while the child is blocked (pane ${pane.pane_id}) ===`);

const socket = new HerdrSocket(context.socketPath);
const seen: any[] = [];
socket.on("event", (envelope: any) => {
  if (envelope?.event === "pane_agent_status_changed") seen.push(envelope.data);
});
await socket.connect();
socket.watch(pane.pane_id, tab.tab_id);
await socket.subscribe([{ type: "pane.agent_status_changed", pane_id: pane.pane_id }]);

const args = [
  "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
  "--session-dir", sessionDir,
  "--session-id", `spike2-${taskId.slice(0, 8)}`,
  "--name", "sigma blocked spike 2",
  "--tools", "read,grep,find,ls",
  "-e", state,
  "-e", join(workspace, "scripts", "fixtures", "blocked-probe.ts"),
];
await herdr.runInPaneUntil(pane.pane_id, "true", { attempts: 6, timeoutMs: 2_500 });
herdr.runInPane(pane.pane_id, paneRunCommand(args));
const readiness = await waitForPaneAgent(herdr, pane.pane_id, 60_000);
console.log(`readiness: ${JSON.stringify({ ready: readiness.ready, observed: readiness.observed, snapshot: readiness.agent })}`);

let dumpedBlocked = false;
let dumpedAfter = false;
const deadline = Date.now() + 90_000;
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  const isBlocked = seen.some((data) => data?.agent_status === "blocked");
  if (isBlocked && !dumpedBlocked) {
    dumpedBlocked = true;
    console.log("--- BLOCKED sample (raw CLI output, no runtime decoding) ---");
    console.log(`agent get <paneId>  : ${raw(["agent", "get", pane.pane_id])}`);
    console.log(`agent get pi        : ${raw(["agent", "get", "pi"])}`);
    console.log(`pane get <paneId>   : ${raw(["pane", "get", pane.pane_id])}`);
    console.log(`tab get <tabId>     : ${raw(["tab", "get", tab.tab_id])}`);
    const snap = raw(["api", "snapshot"]);
    let filtered = snap;
    try {
      const parsed = JSON.parse(snap);
      const box = parsed?.result ?? parsed;
      filtered = JSON.stringify({
        focused_tab_id: box?.focused_tab_id,
        panes: (box?.panes ?? []).filter((item: any) => item?.pane_id === pane.pane_id),
        agents: (box?.agents ?? []).filter((item: any) => item?.pane_id === pane.pane_id),
        tabs: (box?.tabs ?? []).filter((item: any) => item?.tab_id === tab.tab_id),
      });
    } catch { /* keep raw */ }
    console.log(`api snapshot (ours) : ${filtered}`);
  }
  if (dumpedBlocked && !seen.some((data) => data?.agent_status === "blocked")) {
    if (!dumpedAfter) {
      dumpedAfter = true;
      console.log("--- AFTER release ---");
      console.log(`agent get <paneId>  : ${raw(["agent", "get", pane.pane_id])}`);
      console.log(`pane get <paneId>   : ${raw(["pane", "get", pane.pane_id])}`);
    }
    break;
  }
}
console.log(`\nevents: ${JSON.stringify(seen)}`);
socket.close();
try {
  herdr.quit(pane.pane_id);
} catch { /* gone */ }
await new Promise((resolve) => setTimeout(resolve, 2_000));
herdr.owned.claimTab(tab.tab_id);
try {
  herdr.closeTab(tab.tab_id);
} catch (error: any) {
  console.log(`cleanup: ${error?.message ?? error}`);
}
process.exit(0);
