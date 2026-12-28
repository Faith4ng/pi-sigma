/**
 * H5 spike (DESIGN-v2 §9, task "blocked 等待真人" step 1).
 *
 * THE question this exists to answer, with raw wire evidence and no inference:
 *
 *   when a *child* process reports `blocked` through herdr's own pi integration
 *   (`pane.report_agent`, which carries a free-text `message`), which field of
 *   the `pane.agent_status_changed` event does that text arrive in on the parent
 *   side — `state_labels.blocked`, `message`, or `title`?
 *
 * The existing read side (`runtime/modules/subagent/pane-runner.ts`, the `agentStatusChanged`
 * handler) only looks at `state_labels.blocked ?? title`. If the text lands
 * somewhere else, that chain has to be widened — and guessing here would ship a
 * waiting-state banner with an empty reason.
 *
 * Method: spawn a real pane child with `-e <herdr-agent-state.ts> -e
 * scripts/fixtures/blocked-probe.ts` — herdr's reporter plus a fixture that
 * either emits `pi.events.emit("herdr:blocked", …)` (mode `emit`) or opens a
 * real `ctx.ui.confirm()` dialog (mode `confirm`) — and print EVERY
 * `pane.agent_status_changed` event for that pane as complete, unmodified JSON,
 * plus the `agent get` record. Nothing is decoded by the runtime under test, so
 * the probe cannot inherit a bug from the code it is auditing.
 *
 *   node scripts/spike-blocked.ts            # emit mode (default)
 *   node scripts/spike-blocked.ts confirm    # real dialog, answered by the harness
 *
 * Only the tab this script creates is ever touched; it is closed on the way out.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  Herdr,
  HerdrSocket,
  decodeBlockedLabel,
  detectContext,
  toAgentName,
  toPaneLabel,
} from "../runtime/sigma/herdr.ts";
import {
  herdrStateIntegration,
  paneRunCommand,
  waitForPaneAgent,
} from "../runtime/modules/subagent/pane-runner.ts";

/**
 * The argv flag chooses the channel under test. `cycle` is the `done`-landmine
 *复现: the fixture pairs blocked-on/blocked-off TWICE so a one-off transition
 * can be told apart from a rule, and every observation is stamped with the
 * elapsed time it happened at.
 */
const mode = process.argv.slice(2).includes("confirm")
  ? "confirm"
  : process.argv.slice(2).includes("cycle")
    ? "cycle"
    : "emit";
const root = join("/tmp", `sigma-blocked-spike-${randomUUID().slice(0, 8)}`);
const sessionDir = join(root, "sessions");
mkdirSync(sessionDir, { recursive: true });

const workspace = realpathSync(join(import.meta.dirname, ".."));
const fixture = join(workspace, "scripts", "fixtures", "blocked-probe.ts");
const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "/tmp", ".pi", "agent");
const state = herdrStateIntegration(agentDir);
if (!state) {
  console.error(`FAIL: herdr state reporter not found under ${agentDir} — the spike has no channel to test`);
  process.exit(1);
}

const context = detectContext();
if (!context.available || !context.socketPath) {
  console.error(`FAIL: not inside herdr (${context.reason ?? "no socket"})`);
  process.exit(1);
}

const herdr = new Herdr(context);
const taskId = randomUUID();
const paneLabel = toPaneLabel("explorer", taskId.slice(0, 4));
const agentName = toAgentName("spike", taskId.slice(0, 4));

const { tab, pane } = herdr.createChildTab({
  label: paneLabel,
  cwd: "/tmp",
  env: { SIGMA_SPIKE_MODE: mode, SIGMA_SPIKE_HOLD_MS: "12000", PI_SIGMA_TASK_ID: taskId.slice(0, 8) },
});
console.log(`[spike] mode=${mode} tab=${tab.tab_id} pane=${pane.pane_id} reporter=${state}`);

const socket = new HerdrSocket(context.socketPath);
const events: any[] = [];
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
/** Raw CLI reads, never the runtime's own decoding: the field under audit is the
 * one the *parent* would read, so the parent's decoder must not be in the loop. */
function rawRead(argv: string[]): string {
  try {
    return execFileSync(process.env.HERDR_BIN_PATH || "herdr", argv, { encoding: "utf8", timeout: 10_000 }).trim();
  } catch (error: any) {
    return `ERROR: ${String(error?.message ?? error).split("\n").filter(Boolean).slice(-1)[0]}`;
  }
}
socket.on("event", (envelope: any) => {
  if (envelope?.event !== "pane_agent_status_changed") return;
  events.push({ at: stamp(), data: envelope.data });
  console.log(`[t+${stamp()} event] ${JSON.stringify(envelope.data)}`);
  // Every transition gets the parent-side snapshot read too: this is the
  // question "where does report_agent's `message` land in pane get", and
  // `agent explain` is herdr's own answer to "who decided this state".
  console.log(`[t+${stamp()} pane get ] ${rawRead(["pane", "get", pane.pane_id])}`);
  console.log(`[t+${stamp()} explain] ${rawRead(["agent", "explain", pane.pane_id, "--json"]).slice(0, 1200)}`);
});
await socket.connect();
socket.watch(pane.pane_id, tab.tab_id);
await socket.subscribe([{ type: "pane.agent_status_changed", pane_id: pane.pane_id }]);

const args = [
  "--no-extensions",
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "--session-dir",
  sessionDir,
  "--session-id",
  `spike-${taskId.slice(0, 8)}`,
  "--name",
  "sigma blocked spike",
  "--tools",
  "read,grep,find,ls",
  "-e",
  state,
  "-e",
  fixture,
];

// `pane run` like production does: herdr auto-detects pi and names it itself.
const shellReady = await herdr.runInPaneUntil(pane.pane_id, "true", { attempts: 6, timeoutMs: 2_500 });
if (!shellReady) {
  console.error("FAIL: child shell never reached its prompt");
  process.exit(1);
}
herdr.runInPane(pane.pane_id, paneRunCommand(args));

const readiness = await waitForPaneAgent(herdr, pane.pane_id, 60_000);
console.log(`[spike] readiness ${JSON.stringify({ ready: readiness.ready, observed: readiness.observed })}`);
const target = readiness.agent?.agent ?? pane.pane_id;

// Give the fixture time to report blocked (emit/cycle modes) / show the dialog
// (confirm mode), then answer it, then report the recovery.
const deadline = Date.now() + (mode === "cycle" ? 60_000 : 90_000);
let answered = false;
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  if (mode === "cycle") {
    // Two full on/off pairs must have elapsed: 24s of cycles + margin.
    if (events.filter((entry) => entry.data?.agent_status === "blocked").length >= 2
      && events.length >= 5 && Date.now() - t0 > 48_000) break;
    continue;
  }
  if (mode === "confirm" && !answered && events.some((entry) => entry.data?.agent_status === "blocked")) {
    console.log("[spike] blocked observed while a real dialog is open — answering it with Enter (herdr prompt)");
    try {
      await herdr.promptAsync(target, "y");
    } catch (error: any) {
      console.log(`[spike] answer failed: ${error?.message ?? error}`);
    }
    answered = true;
  }
  if (mode === "emit" && !answered && events.some((entry) => entry.data?.agent_status === "blocked")) {
    // Wait for the release event too.
    if (events.some((entry) => entry.data?.agent_status !== "blocked")) break;
  }
  if (mode === "confirm" && answered && events.some((entry) => entry.data?.agent_status !== "blocked")) break;
}

const agentRecord = await herdr.getAsync(target).catch(() => null);
console.log(`[agent get] ${JSON.stringify(agentRecord)}`);
console.log(`[pane read] ${JSON.stringify(herdr.readPane(pane.pane_id, 24).split("\n").filter((line) => line.includes("[fixture]")))}`);

const blockedEvents = events.filter((entry) => entry.data?.agent_status === "blocked").map((entry) => entry.data);
const first = blockedEvents[0];
const candidates = {
  "state_labels.blocked": first?.state_labels?.blocked,
  message: first?.message,
  title: first?.title,
};
console.log(`[verdict] blocked event count=${blockedEvents.length} candidates=${JSON.stringify(candidates)}`);
for (const [field, value] of Object.entries(candidates)) {
  if (typeof value !== "string" || !value) continue;
  const decoded = decodeBlockedLabel(value);
  console.log(`[verdict] ${field} -> kind=${decoded.kind ?? "null"} text=${JSON.stringify(decoded.text)}`);
}
const foundIn = Object.entries(candidates).find(([, value]) => typeof value === "string" && value.includes("fixture"))?.[0];
console.log(`[verdict] the reporter's message arrives in: ${foundIn ?? "NOWHERE (none of state_labels.blocked/message/title carried it)"}`);
console.log(`[verdict] current read chain (state_labels.blocked ?? title) sees it: ${Boolean(first?.state_labels?.blocked || (typeof first?.title === "string" && first.title.includes("fixture")))}`);
if (mode === "cycle") {
  console.log(`[cycle] full status sequence: ${JSON.stringify(events.map((entry) => `${entry.at}:${entry.data?.agent_status}`))}`);
  console.log(`[cycle] any non-status field ever populated on these events: ${JSON.stringify(events.map((entry) => Object.keys(entry.data ?? {})))}`);
}

socket.close();
try {
  herdr.quit(target);
} catch {
  /* already gone */
}
await new Promise((resolve) => setTimeout(resolve, 2_000));
herdr.owned.claimTab(tab.tab_id);
try {
  herdr.closeTab(tab.tab_id);
} catch (error: any) {
  console.log(`[cleanup] closeTab: ${error?.message ?? error}`);
}
process.exit(foundIn ? 0 : 1);
