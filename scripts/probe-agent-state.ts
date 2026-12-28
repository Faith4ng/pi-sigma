/**
 * D18 probe: does a pane child actually report `working` to herdr while it runs?
 *
 * The status lamp is NOT sigma's own signal — it is reported from inside the
 * child by herdr's pi integration (`<agentDir>/extensions/herdr-agent-state.ts`,
 * TUI-only). sigma starts every child with `--no-extensions`, so that one file
 * has to be re-added explicitly; if the probe fails, sigma silently owns a
 * supervision blind spot: herdr says `idle` while the child burns tokens, and
 * DESIGN-v2 §9 (blocked → notify a human) has no channel at all.
 *
 * It deliberately bypasses the sigma parent session and TaskManager: the only
 * thing under test is "a pane child + herdr", so it calls `runPaneChild()`
 * directly and reads `herdr tab list` over the CLI, stripping the `result`
 * envelope by hand (`{"result":{"tabs":[…]}}`) so the probe can never inherit a
 * bug — or a silent fallback — from runtime/sigma/herdr.ts.
 *
 *   node scripts/probe-agent-state.ts
 *
 * Assertions (all three must hold):
 *  1. the sampled tab's label starts with `\u03c3` (it really is a sigma child);
 *  2. its `agent_status` became `working` at least once during the turn;
 *  3. it fell back to `idle` after the run.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeChildPrompt } from "../runtime/modules/subagent/child-prompt.ts";
import {
  paneBackendAvailable,
  paneRunTarget,
  runPaneChild,
  sweepDeadChildTabs,
} from "../runtime/modules/subagent/pane-runner.ts";
import { Herdr, detectContext } from "../runtime/sigma/herdr.ts";

const herdrBin = process.env.HERDR_BIN_PATH || "herdr";
const context = detectContext();
const workspaceId = context.workspaceId ?? "";
const role = "explorer" as const;
const taskId = randomUUID();
const { agentName, label } = paneRunTarget(role, taskId);

/** Raw `herdr tab list`, `result` unwrapped. Nothing in this probe trusts the
 * runtime's own decoding, because that decoding is part of what is being tested. */
function rawTabs(): any[] {
  const stdout = execFileSync(
    herdrBin,
    ["tab", "list", ...(workspaceId ? ["--workspace", workspaceId] : [])],
    { encoding: "utf8", timeout: 15_000 },
  );
  let payload: any;
  try {
    payload = JSON.parse(stdout.trim() || "{}");
  } catch {
    console.error(`FAIL: \`herdr tab list\` is not JSON:\n${stdout.slice(0, 400)}`);
    process.exit(1);
  }
  return payload?.result?.tabs ?? payload?.tabs ?? [];
}

function tabByLabel(): any | undefined {
  return rawTabs().find((tab: any) => tab.label === label);
}

/** Raw `herdr agent list`, `result` unwrapped. Diagnostic only: the assertion
 * below is about the **tab**, because that is the lamp the user sees. */
function rawAgents(): any[] {
  const stdout = execFileSync(herdrBin, ["agent", "list"], { encoding: "utf8", timeout: 15_000 });
  let payload: any;
  try {
    payload = JSON.parse(stdout.trim() || "{}");
  } catch {
    return [];
  }
  return payload?.result?.agents ?? payload?.agents ?? [];
}

function agentRecord(): any | undefined {
  return rawAgents().find((agent: any) => (agent.name ?? agent.agent) === agentName);
}

/** herdr has used several field names/shapes for this across versions; take the
 * first non-empty one and print the raw tab record once so the shape is on file. */
function statusOf(tab: any): string {
  if (!tab) return "";
  const direct = tab.agent_status ?? tab.status ?? tab.state ?? tab.agents?.[0]?.agent_status ?? tab.agent?.agent_status
    ?? tab.panes?.[0]?.agent_status;
  return String(direct ?? "");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const gate = await paneBackendAvailable();
if (!gate.available) {
  console.error(`FAIL: pane backend unavailable (${gate.reason})`);
  process.exit(1);
}

const root = join("/tmp", `sigma-state-probe-${randomUUID().slice(0, 8)}`);
const workspace = realpathSync(join(import.meta.dirname, ".."));
const sessionDir = join(root, "sessions");
const scratchRoot = join(root, "scratch");
const parentSessionPath = join(root, "parent.jsonl");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(scratchRoot, { recursive: true });
writeFileSync(parentSessionPath, "{}\n", "utf8");

// Long enough that a real turn is still running when we poll: reading a 1k-line
// source file and enumerating its exports costs the model several seconds.
const task =
  "用 read 工具读取 runtime/sigma/herdr.ts 的前 260 行，然后按出现顺序列出其中所有 `export` 的符号名"
  + "（只列名字，最多 25 个）。不要使用除 read 以外的工具。";

console.log(`[probe] agent=${agentName} label=${label} workspace=${workspaceId || "(default)"} sessionDir=${sessionDir}`);
console.log(`[probe] tabs at start: ${JSON.stringify(rawTabs().map((tab: any) => `${tab.tab_id}=${tab.label}:${statusOf(tab)}`))}`);

const running = runPaneChild({
  role,
  prompt: task,
  // The same envelope contract as a managed dispatch (D17): the child must be
  // handed the manager's `childPrompt`, never the bare task text.
  childPrompt: makeChildPrompt(role, task, [], [workspace], scratchRoot),
  name: `${role}: probe agent state`,
  cwd: workspace,
  workspaceRoot: workspace,
  parentSessionPath,
  sessionDir,
  sessionId: randomUUID(),
  taskId,
  attemptId: taskId,
  scratchRoot,
  allowedReadRoots: [workspace, scratchRoot],
  allowedWriteRoots: [],
  blockedReadRoots: [],
  model: undefined,
  timeoutSeconds: 240,
  signal: new AbortController().signal,
});

let finished = false;
void running.then(
  () => {
    finished = true;
  },
  () => {
    finished = true;
  },
);

const samples: string[] = [];
const agentSamples: string[] = [];
let firstTab: any;
let firstAgent: any;
const watchDeadline = Date.now() + 240_000;
while (!finished && Date.now() < watchDeadline) {
  const tab = tabByLabel();
  if (tab) {
    if (!firstTab) {
      firstTab = tab;
      console.log(`[probe] tab record: ${JSON.stringify(tab)}`);
    }
    const status = statusOf(tab);
    if (status) samples.push(status);
  }
  const agent = agentRecord();
  if (agent) {
    if (!firstAgent) {
      firstAgent = agent;
      console.log(`[probe] agent record: ${JSON.stringify(agent)}`);
    }
    agentSamples.push(String(agent.agent_status ?? agent.status ?? ""));
  }
  await sleep(300);
}

const result = await running;
console.log(`[probe] run finished exit=${result.exitCode} failure=${result.failureKind ?? "none"} report=${JSON.stringify(result.report.slice(0, 60))}`);
console.log(`[probe] child stderr:\n${result.stderr.split("\n").map((line) => `  | ${line}`).join("\n")}`);

// The child stays alive (retained pane), so give the transition back to idle a
// few beats before declaring the lamp broken.
let finalStatus = "";
for (let attempt = 0; attempt < 30; attempt += 1) {
  finalStatus = statusOf(tabByLabel());
  if (finalStatus === "idle") break;
  await sleep(500);
}

const transitions = samples.filter((status, index) => status !== samples[index - 1]);
const agentTransitions = agentSamples.filter((status, index) => status !== agentSamples[index - 1]);
console.log(`[probe] sampled ${samples.length} tab statuses, transitions: ${JSON.stringify(transitions)}`);
console.log(`[probe] (cross-check) ${agentSamples.length} agent-list statuses: ${JSON.stringify(agentTransitions)}`);
console.log(`[probe] final status of ${label}: ${finalStatus || "(tab gone)"}`);
if (samples.length === 0) {
  console.log(
    "NOTE: `herdr tab list` never produced a status field for this tab, so the lamp cannot be read\n"
    + "     from it (raw record above). The agent-list cross-check above shows what herdr itself knows.",
  );
}

const labelOk = String(firstTab?.label ?? label).startsWith("\u03c3");
const workedOk = samples.includes("working");
const idleOk = finalStatus === "idle";

// ── cleanup: quit the child, then let the cross-process sweep take the tab ───
const herdr = new Herdr(context);
let tabId: string | undefined = firstTab?.tab_id;
if (herdr.available && !tabId) tabId = herdr.findTabByLabel(label)?.tab_id;
if (herdr.available && tabId) {
  try {
    herdr.quit(agentName);
  } catch {
    /* agent already exited */
  }
  await sleep(2_000);
  herdr.owned.claimTab(tabId);
  try {
    herdr.closeTab(tabId);
  } catch {
    /* already gone */
  } finally {
    herdr.owned.releaseTab(tabId);
  }
} else if (!herdr.available) {
  console.log("[cleanup] herdr unavailable; leaving the tab for sweepDeadChildTabs()");
}
const sweep = herdr.available ? sweepDeadChildTabs(herdr) : { closed: [], kept: [] };
console.log(`[cleanup] sweep=${JSON.stringify(sweep)}`);
console.log(`[cleanup] sigma tabs left: ${JSON.stringify(rawTabs().filter((tab: any) => /^[\u03c3\u2713\u21ba]/.test(String(tab.label ?? ""))).map((tab: any) => `${tab.tab_id}=${tab.label}`))}`);

const checks = [
  ["tab label carries the sigma mark (\u03c3)", labelOk, String(firstTab?.label ?? "tab never appeared")],
  ["agent_status became working during the turn", workedOk, JSON.stringify(transitions)],
  ["agent_status returned to idle afterwards", idleOk, finalStatus || "(tab gone)"],
] as const;
for (const [name, pass, evidence] of checks) console.log(`[${pass ? "ok" : "XX"}] ${name} — ${evidence}`);

const ok = labelOk && workedOk && idleOk;
console.log(`\n${ok ? "PASS" : "FAIL"} pane child reports its real state to herdr`);
if (!ok) {
  console.log(
    "hint: sigma starts children with `--no-extensions`; the lamp depends on\n"
    + "  <agentDir>/extensions/herdr-agent-state.ts being re-added by childExtensions().\n"
    + "  See the `herdr state reporter:` audit line in the child stderr above.",
  );
}
process.exit(ok ? 0 : 1);
