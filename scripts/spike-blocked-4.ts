/**
 * H5 spike, part 4 — which reporting channel actually carries a blocked *reason*
 * to the parent, tested against the live server.
 *
 * Background measured by parts 1-3:
 *   - `pane.agent_status_changed` delivered to the parent contained ONLY
 *     `{agent, agent_status, pane_id, workspace_id}` — no `message`, no
 *     `state_labels`, no `title`. So widening the read chain to
 *     `?? message ?? title` reads fields that are not on the wire.
 *   - the bundled schema *does* define `state_labels` on
 *     `PaneAgentStatusChangedEvent`, `AgentInfo` and `PaneInfo`, and
 *     `PaneReportAgentParams` has a `message` field. So the question is which
 *     *write* populates which *read*.
 *
 * Experiments, on a tab this script creates and closes:
 *   A. print the schema fragments that license each field;
 *   B. a *child* process sends `pane.report_agent {state:blocked,message}`
 *      (the payload herdr's own reporter uses) — does the text reach the parent?
 *   C. the same child sends `pane.report_metadata {state_labels.blocked}`;
 *   D. a *parent* process sends `pane.report_metadata` on a child pane
 *      (D21 proved herdr ignores a non-owner's *state* report — is metadata
 *      equally gated? decides whether a parent-side fallback is even possible).
 *
 *   node scripts/spike-blocked-4.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Herdr, HerdrSocket, detectContext, toPaneLabel } from "../runtime/sigma/herdr.ts";
import { paneRunCommand } from "../runtime/modules/subagent/pane-runner.ts";

const herdrBin = process.env.HERDR_BIN_PATH || "herdr";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function raw(argv: string[]): string {
  try {
    return execFileSync(herdrBin, argv, { encoding: "utf8", timeout: 20_000 }).trim();
  } catch (error: any) {
    return `ERROR: ${String(error?.message ?? error).split("\n").filter(Boolean).slice(-1)[0]}`;
  }
}
function record(argv: string[]): any {
  try {
    const parsed = JSON.parse(raw(argv));
    return parsed?.result ?? parsed;
  } catch {
    return null;
  }
}
function pick(obj: any, keys: string[]): string {
  if (!obj) return "(no record)";
  const out: string[] = [];
  for (const key of keys) {
    if (obj[key] !== undefined) out.push(`${key}=${JSON.stringify(obj[key])}`);
  }
  return out.join(" ") || "(none of those keys present)";
}

console.log("=== A. schema fragments ===");
const schemas = JSON.parse(raw(["api", "schema", "--json"]))?.schemas ?? {};
for (const [group, names] of [
  ["subscription_event", ["PaneAgentStatusChangedEvent"]],
  ["success_response", ["AgentInfo", "PaneInfo"]],
  ["request", ["PaneReportAgentParams", "PaneReportMetadataParams"]],
] as const) {
  for (const name of names) {
    const def = schemas[group]?.$defs?.[name];
    console.log(`--- ${group}.${name}\n${def ? JSON.stringify(def) : "MISSING"}`);
  }
}

const context = detectContext();
if (!context.available || !context.socketPath) {
  console.error(`FAIL: not inside herdr (${context.reason ?? "no socket"})`);
  process.exit(1);
}
const root = join("/tmp", `sigma-blocked-spike4-${randomUUID().slice(0, 8)}`);
mkdirSync(join(root, "sessions"), { recursive: true });
const workspace = realpathSync(join(import.meta.dirname, ".."));
const herdr = new Herdr(context);
const label = toPaneLabel("explorer", randomUUID().slice(0, 4));
const { tab, pane } = herdr.createChildTab({
  label,
  cwd: "/tmp",
  env: { SIGMA_SPIKE_NOTHING: "1" },
});
console.log(`\n=== pane ${pane.pane_id} / tab ${tab.tab_id} ===`);

const socket = new HerdrSocket(context.socketPath);
const seen: any[] = [];
socket.on("event", (envelope: any) => {
  if (envelope?.event !== "pane_agent_status_changed") return;
  seen.push(envelope.data);
  console.log(`[event] ${JSON.stringify(envelope.data)}`);
});
await socket.connect();
socket.watch(pane.pane_id, tab.tab_id);
await socket.subscribe([{ type: "pane.agent_status_changed", pane_id: pane.pane_id }]);

// ── D. parent-side metadata, before any child exists ───────────────────────
console.log("\n=== D. PARENT calls pane.report_metadata on this pane ===");
const parentSocket = new HerdrSocket(context.socketPath);
await parentSocket.connect();
try {
  const reply = await parentSocket.request("pane.report_metadata", {
    pane_id: pane.pane_id,
    source: "herdr:pi",
    state_labels: { blocked: "sigma:permission parent-metadata-label" },
    ttl_ms: 120_000,
  });
  console.log(`parent report_metadata REPLY: ${JSON.stringify(reply).slice(0, 400)}`);
} catch (error: any) {
  console.log(`parent report_metadata REJECTED: ${error?.message ?? error}`);
}
await sleep(1_500);
console.log(`D readback pane get: ${pick(record(["pane", "get", pane.pane_id]), ["state_labels", "terminal_title", "agent_status"])}`);
parentSocket.close();

// ── B/C. the same two calls from inside the pane's own process ─────────────
console.log("\n=== B/C. CHILD sends pane.report_agent(message) then pane.report_metadata(state_labels) ===");
const args = [
  "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
  "--session-dir", join(root, "sessions"),
  "--session-id", `spike4-${randomUUID().slice(0, 8)}`,
  "--name", "sigma blocked spike 4",
  "--tools", "read",
  "-e", join(workspace, "scripts", "fixtures", "blocked-reporter.ts"),
];
const shellReady = await herdr.runInPaneUntil(pane.pane_id, "true", { attempts: 6, timeoutMs: 2_500 });
console.log(`shell ready: ${shellReady}`);
herdr.runInPane(pane.pane_id, paneRunCommand(args));
await sleep(40_000);
console.log(`child stderr:\n${herdr.readPane(pane.pane_id, 250).split("\n").filter((line) => /\[fixture\]/.test(line)).join("\n")}`);
console.log(`B/C readback agent get: ${JSON.stringify(record(["agent", "get", pane.pane_id]))}`);
console.log(`B/C readback pane get : ${JSON.stringify(record(["pane", "get", pane.pane_id]))}`);
console.log(`B/C readback tab get  : ${JSON.stringify(record(["tab", "get", tab.tab_id]))}`);
console.log(`all agent_status_changed events seen: ${JSON.stringify(seen)}`);

socket.close();
try {
  herdr.quit(pane.pane_id);
} catch { /* already gone */ }
await sleep(2_000);
herdr.owned.claimTab(tab.tab_id);
try {
  herdr.closeTab(tab.tab_id);
} catch (error: any) {
  console.log(`cleanup: ${error?.message ?? error}`);
}
process.exit(0);
