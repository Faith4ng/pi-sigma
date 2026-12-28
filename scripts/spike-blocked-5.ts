/**
 * H5 spike, part 5 — the release side of the loop.
 *
 * Part 1 measured an alarming transition: a child that emitted
 * `herdr:blocked active=true` and then `active=false` went
 * `idle → blocked → **done**`, never back to `idle`. `done` is terminal for the
 * supervisor (`runtime/modules/subagent/pane-runner.ts` treats `idle|done` as "settle and read
 * the report"), so a released blocked episode that reports `done` with no report
 * in the transcript is a `missing_report` failure. Before wiring anything, this
 * finds out:
 *
 *   a) what herdr's CLI offers for getting a *keystroke* into a pane — the
 *      human's answer to a dialog must travel through something, and sigma must
 *      never be the one approving (parent has cancel rights only);
 *   b) what a real `ctx.ui.confirm()` in a child actually does to the reported
 *      state, both while open and after it is answered from outside.
 *
 *   node scripts/spike-blocked-5.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Herdr, HerdrSocket, detectContext, toPaneLabel } from "../runtime/sigma/herdr.ts";
import { herdrStateIntegration, paneRunCommand, waitForPaneAgent } from "../runtime/modules/subagent/pane-runner.ts";

const herdrBin = process.env.HERDR_BIN_PATH || "herdr";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function text(argv: string[]): string {
  try {
    return execFileSync(herdrBin, argv, { encoding: "utf8", timeout: 15_000 }).trim();
  } catch (error: any) {
    return `ERROR: ${String(error?.message ?? error).split("\n").slice(0, 4).join(" | ")}`;
  }
}

console.log("=== a) herdr input surface ===");
for (const argv of [["agent", "--help"], ["pane", "--help"]]) {
  console.log(`$ herdr ${argv.join(" ")}\n${text(argv)}\n`);
}
console.log("=== a2) agent prompt help ===");
console.log(text(["agent", "prompt", "--help"]));
console.log("=== a3) agent send/keys? ===");
for (const argv of [["agent", "send", "--help"], ["agent", "keys", "--help"], ["pane", "send", "--help"]]) {
  console.log(`$ herdr ${argv.join(" ")} -> ${text(argv).split("\n").slice(0, 4).join(" / ")}`);
}

const context = detectContext();
if (!context.available || !context.socketPath) {
  console.error(`FAIL: not inside herdr (${context.reason ?? "no socket"})`);
  process.exit(1);
}
const root = join("/tmp", `sigma-blocked-spike5-${randomUUID().slice(0, 8)}`);
mkdirSync(join(root, "sessions"), { recursive: true });
const workspace = realpathSync(join(import.meta.dirname, ".."));
const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "/tmp", ".pi", "agent");
const state = herdrStateIntegration(agentDir);
if (!state) {
  console.error("FAIL: no herdr state reporter");
  process.exit(1);
}

const herdr = new Herdr(context);
const label = toPaneLabel("explorer", randomUUID().slice(0, 4));
const { tab, pane } = herdr.createChildTab({ label, cwd: "/tmp", env: { SIGMA_SPIKE_MODE: "confirm" } });
const socket = new HerdrSocket(context.socketPath);
const seen: any[] = [];
socket.on("event", (envelope: any) => {
  if (envelope?.event !== "pane_agent_status_changed") return;
  seen.push(envelope.data);
  console.log(`[t+${((Date.now() - t0) / 1000).toFixed(1)}s event] ${JSON.stringify(envelope.data)}`);
});
const t0 = Date.now();
await socket.connect();
socket.watch(pane.pane_id, tab.tab_id);
await socket.subscribe([{ type: "pane.agent_status_changed", pane_id: pane.pane_id }]);

console.log(`\n=== b) real ctx.ui.confirm() in pane ${pane.pane_id} ===`);
const args = [
  "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
  "--session-dir", join(root, "sessions"),
  "--session-id", `spike5-${randomUUID().slice(0, 8)}`,
  "--name", "sigma blocked spike 5",
  "--tools", "read",
  "-e", state,
  "-e", join(workspace, "scripts", "fixtures", "blocked-probe.ts"),
];
await herdr.runInPaneUntil(pane.pane_id, "true", { attempts: 6, timeoutMs: 2_500 });
herdr.runInPane(pane.pane_id, paneRunCommand(args));
const readiness = await waitForPaneAgent(herdr, pane.pane_id, 60_000);
console.log(`readiness: ${JSON.stringify({ ready: readiness.ready, observed: readiness.observed })}`);
await sleep(12_000);
console.log(`screen while dialog is open:\n${herdr.readPane(pane.pane_id, 40).split("\n").map((line) => `  | ${line}`).join("\n")}`);
console.log(`agent get: ${JSON.stringify(JSON.parse(text(["agent", "get", pane.pane_id]) || "{}")?.result?.agent ?? null)}`);

console.log("\n--- answering with `herdr agent prompt <pane> y` (simulating the human's keystroke) ---");
console.log(`prompt reply: ${text(["agent", "prompt", pane.pane_id, "y"]).slice(0, 300)}`);
await sleep(15_000);
console.log(`screen after answer:\n${herdr.readPane(pane.pane_id, 40).split("\n").map((line) => `  | ${line}`).join("\n")}`);
console.log(`fixture lines:\n${herdr.readPane(pane.pane_id, 250).split("\n").filter((line) => /\[fixture\]/.test(line)).join("\n")}`);
console.log(`all events: ${JSON.stringify(seen)}`);

socket.close();
try {
  herdr.quit(pane.pane_id);
} catch { /* gone */ }
await sleep(2_000);
herdr.owned.claimTab(tab.tab_id);
try {
  herdr.closeTab(tab.tab_id);
} catch (error: any) {
  console.log(`cleanup: ${error?.message ?? error}`);
}
process.exit(0);
