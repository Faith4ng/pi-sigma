/**
 * H1 smoke harness for the herdr pane runner. Exercises the exact primitives
 * pi-sigma v2 depends on, end to end, against the live herdr server — and only
 * ever touches the tab it creates.
 *
 *   node scripts/probe-herdr.ts [--no-prompt] [--keep] [--notify]
 *
 *   --no-prompt  plumbing only (no model call)
 *   --keep       leave the child tab open so a human can look at it
 *   --notify     also fire a herdr notification (proves the notify path)
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import {
  Herdr,
  HerdrSocket,
  SUPPORTED_HERDR_PROTOCOLS,
  decodeBlockedLabel,
  detectContext,
  encodeBlockedLabel,
  isSupportedProtocol,
  status,
  toAgentName,
  toPaneLabel,
} from "../runtime/sigma/herdr.ts";

const args = process.argv.slice(2);
const DO_PROMPT = !args.includes("--no-prompt");
const KEEP = args.includes("--keep");
const NOTIFY = args.includes("--notify");
const ROOT = "/tmp/sigma-h1";
const SESSIONS = `${ROOT}/sessions`;

const results: { name: string; ok: boolean; detail: string }[] = [];
const t0 = Date.now();
const mark = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${mark()}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function readLastAssistant(sessionFile: string): { text: string; entries: number } {
  if (!existsSync(sessionFile)) return { text: "", entries: 0 };
  const lines = readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
  let text = "";
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      const joined = blocks
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text)
        .join("\n")
        .trim();
      if (joined) text = joined;
    }
  }
  return { text, entries: lines.length };
}

async function main(): Promise<void> {
  mkdirSync(SESSIONS, { recursive: true });

  const context = detectContext();
  check("herdr context", context.available, context.available ? `pane=${context.paneId}` : context.reason ?? "");
  if (!context.available) {
    console.log("ABORT: not running inside herdr");
    process.exit(1);
  }

  const serverStatus = status();
  check(
    "protocol gate",
    serverStatus.serverRunning && isSupportedProtocol(serverStatus.serverProtocol),
    `server=${serverStatus.serverVersion} protocol=${serverStatus.serverProtocol} compatible=${serverStatus.compatible} supported=${SUPPORTED_HERDR_PROTOCOLS.join("/")}`,
  );

  const herdr = new Herdr(context);
  const taskId = Math.random().toString(16).slice(2, 6);
  const agentName = toAgentName("probe", taskId);
  const sessionId = `sigma-h1-${taskId}`;
  const label = toPaneLabel("explorer", taskId);

  // --- spawn: dedicated full-screen tab, never stealing UI focus -----------
  const { tab, pane } = herdr.createChildTab({
    label,
    cwd: "/tmp",
    env: { PI_SIGMA_TASK_ID: taskId, PI_SIGMA_ROLE: "explorer" },
  });
  check("tab create", Boolean(tab.tab_id && pane.pane_id), `tab=${tab.tab_id} pane=${pane.pane_id} focused=${(pane as unknown as { focused?: boolean }).focused}`);

  // `focused_tab_id` from the snapshot is the only trustworthy UI-focus signal;
  // the per-pane `focused` field means "focused within its own tab" (修正④).
  const focusedTab = herdr.focusedTabId();
  check("user focus untouched", focusedTab === context.tabId, `focused_tab=${focusedTab} ours=${tab.tab_id}`);

  const { agent: started, argv } = await herdr.startAgentAsync({
    name: agentName,
    paneId: pane.pane_id,
    timeoutMs: 60_000,
    args: [
      "--no-extensions",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--session-dir",
      SESSIONS,
      "--session-id",
      sessionId,
      "--name",
      "sigma h1 probe",
      "--tools",
      "read,grep,find,ls",
      "-e",
      `${process.env.HOME}/.pi/agent/extensions/herdr-agent-state.ts`,
    ],
  });
  check("agent ready gate", started.interactive_ready === true, `status=${started.agent_status} name=${agentName}`);
  check(
    "sandbox argv echoed",
    argv.includes("--tools") && argv.some((a) => a === "read,grep,find,ls"),
    `${argv.length} argv entries, name-arg="${argv[argv.indexOf("--name") + 1]}"`,
  );
  check(
    "herdr reports session path",
    Boolean(started.agent_session?.value),
    started.agent_session?.value ?? "none",
  );

  // --- events: subscribe, watch, then verify replay filtering -------------
  const socket = new HerdrSocket(context.socketPath);
  const seen: { event: string; status?: string; pane_id?: string }[] = [];
  let ignored = 0;
  let staleDropped = 0;
  socket.on("event", (event: any) => {
    seen.push({ event: event.event, status: event.data?.agent_status, pane_id: event.data?.pane_id });
  });
  socket.on("ignored_event", () => {
    ignored += 1;
  });
  socket.on("stale_event", () => {
    staleDropped += 1;
  });
  await socket.connect();
  // The watch list is the ONLY real replay guard: measured that the server
  // accepts `pane_id` in a subscription but does not enforce it, and on connect
  // drains a backlog of other sessions' `pane_exited` / old `tab_closed`.
  socket.watch(pane.pane_id);
  socket.prime(pane.pane_id, started.state_change_seq);
  await socket.subscribe([{ type: "pane.agent_status_changed", pane_id: pane.pane_id }]);
  check("socket subscribe + watch", true, `primed seq=${started.state_change_seq}`);

  if (DO_PROMPT) {
    // Must be async: a sync herdr call would block the event loop for the whole
    // child turn and starve the subscription (measured, §14 修正⑨).
    const promptResult = await herdr.promptAsync(
      agentName,
      "只回复一行：PROBE-OK 后跟一个 1-10 的整数",
      { wait: true, timeoutMs: 90_000 },
    );
    // Yield once so buffered socket data is drained before we assert.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const finalStatus = promptResult.agent?.agent_status;
    check("prompt settles", finalStatus === "idle" || finalStatus === "done", `status=${finalStatus}`);

    // readAgent must not go through the JSON decoder: measured plain-text output.
    const screen = herdr.readAgent(agentName, 40);
    check("agent read returns text", typeof screen === "string" && screen.length > 0, `${screen.length} chars`);
    check(
      "liveness confirm (snapshot)",
      herdr.isPaneLive(pane.pane_id) === true && herdr.isPaneLive("wA:p99999") === false,
      `pane=${pane.pane_id}`,
    );

    const sessionFile = promptResult.agent?.agent_session?.value ?? started.agent_session?.value ?? "";
    const { text, entries } = readLastAssistant(sessionFile);
    check("report readable from jsonl", entries > 0 && text.length > 0, `entries=${entries} reply="${text.slice(0, 40)}"`);
    check(
      "event stream observed",
      seen.some((e) => e.status === "working") && seen.some((e) => e.status === "idle" || e.status === "done"),
      seen.map((e) => `${e.event.replace("pane_", "")}:${e.status ?? "-"}`).join(" → ") || "nothing",
    );
    check(
      "replay guard: only watched pane delivered",
      seen.every((e) => e.pane_id === pane.pane_id),
      `delivered=${seen.length} ignored_foreign=${ignored}`,
    );
    check("stale guard silent", staleDropped === 0, `stale=${staleDropped}`);
  } else {
    console.log(`[${mark()}] skipping prompt (--no-prompt)`);
  }

  // --- blocked label round-trip (pure local codec) ------------------------
  const encoded = encodeBlockedLabel("sigma:permission", "write /tmp/forbidden.md\nneeds approval");
  const decoded = decodeBlockedLabel(encoded);
  check(
    "blocked label codec",
    decoded.kind === "sigma:permission" && !decoded.text.includes("\n"),
    `${decoded.kind} / "${decoded.text}"`,
  );

  // --- teardown -----------------------------------------------------------
  if (NOTIFY) herdr.notify("sigma H1 probe", label, "done");
  herdr.renamePane(pane.pane_id, toPaneLabel("explorer", taskId, "✓"));
  check("rename finished pane", true, toPaneLabel("explorer", taskId, "✓"));

  if (KEEP) {
    console.log(`[${mark()}] --keep: leaving ${tab.tab_id} open (agent ${agentName})`);
  } else {
    herdr.quit(agentName);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    herdr.closeTab(tab.tab_id);
    check("tab closed", !herdr.listAgents().some((a) => a.pane_id === pane.pane_id), `owned=${JSON.stringify(herdr.owned.list())}`);
  }
  socket.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${mark()}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error("PROBE CRASHED:", error?.message ?? error);
  process.exit(1);
});
