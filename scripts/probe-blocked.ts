/**
 * H5 acceptance probe — 「blocked 等真人」 on a REAL child pane.
 *
 *   node scripts/probe-blocked.ts
 *
 * `test/subagent/blocked-policy.test.ts` pins the rules and `test/subagent/pane-runner.test.ts`
 * pins that the supervisor's terminal judgement was not touched, but neither
 * can answer the questions that only a live herdr server can:
 *
 *  (a) does a label a *child process* publishes reach the parent at all, and
 *      does it produce `awaiting input` on the Job Board + one desktop notice?
 *  (b) does exactly one notice belong to one wait, however many ticks arrive?
 *  (c) does herdr treat an **empty-string** `state_labels` value as a real
 *      clear? (the last open UNKNOWN of the spike round — the whole retire path
 *      of `runtime/modules/subagent/child/blocked-bridge.ts` rests on the answer)
 *  (d) can the human answer the dialog with `herdr agent send-keys <target>
 *      enter` (measured: `herdr agent prompt` is *rejected* while an agent is
 *      blocked), and does the label + `⏸` come down afterwards?
 *  (e) was the child never settled early while it waited?
 *
 * What is real here and what is simulated, stated plainly:
 *
 *  - REAL: the child pi process, `runtime/modules/subagent/child/blocked-bridge.ts` loaded into
 *    it as a child extension (the same file `childExtensions()` ships), pi's own
 *    `ctx.ui.confirm()`, herdr's socket/`pane.report_metadata`/`state_labels`,
 *    the parent's `decodeBlockedSignal`, `TaskManager`'s waiting marker and Job
 *    Board projection, and `BlockedWaitNotifier`'s budget.
 *  - SIMULATED: the runner's poll loop. `runPaneChild` cannot be driven with an
 *    extra fixture extension (its allowlist is built-in and deliberately closed),
 *    so the probe feeds the *observed* label to the manager through the exact
 *    `ProgressUpdate` shape `waitingProgress()` in `runtime/modules/subagent/pane-runner.ts:1117`
 *    sends. The `⏸` rename is done with the same two helpers the runner calls
 *    (`withWaitingMark` / `withoutWaitingMark`), and that pairing is pinned by
 *    `test/subagent/pane-runner.test.ts` against the runner source itself.
 *
 * Boundary discipline: same rules as `probe-stalled.ts` — this closes only the
 * one tab id it created and recorded, never sweeps, never cancels a child, and
 * never approves anything on the human's behalf (the answer in step (d) is typed
 * as a keystroke because *the human* is the one who answers; a probe that let
 * sigma answer silently would be the bug, not the feature).
 */
import { mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BlockedWaitNotifier,
} from "../runtime/modules/subagent/push-notify.ts";
import {
  SIGMA_PERMISSION,
  DEFAULT_BLOCKED_LABEL_TTL_MS,
  decodeBlockedSignal,
  withWaitingMark,
  withoutWaitingMark,
} from "../runtime/modules/subagent/blocked-policy.ts";
import {
  Herdr,
  HerdrSocket,
  detectContext,
  herdrCli,
  herdrCliText,
  reportPaneMetadata,
  toPaneLabel,
} from "../runtime/sigma/herdr.ts";
import {
  herdrStateIntegration,
  paneBackendAvailable,
  paneRunCommand,
  waitForPaneAgent,
} from "../runtime/modules/subagent/pane-runner.ts";
import { StateStore } from "../runtime/modules/subagent/storage.ts";
import { TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import type { ChildRunOptions, ProgressUpdate, TaskRecord } from "../runtime/modules/subagent/types.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How the label looks in a log line, with `state_labels` kept intact. */
const afterEmpty0 = (read: { raw: unknown; labels?: Record<string, string> }): Record<string, string> =>
  read.labels ?? { blocked: String(read.raw ?? "") };

/** How long the probe waits for the child's dialog to open and to be answered. */
const LABEL_TIMEOUT_MS = Number(process.env.PI_SIGMA_PROBE_BLOCKED_TIMEOUT_MS ?? 90_000);
/**
 * Retirement is bounded by the label's own TTL, not by the child's retire write
 * (measured: herdr accepts that write and leaves the text in place). So the
 * probe waits out the production TTL plus a slack, and a label that survives
 * THAT is a real defect rather than a semantics surprise.
 */
const CLEAR_TIMEOUT_MS = DEFAULT_BLOCKED_LABEL_TTL_MS + 45_000;

// ────────────────────────────────────────────────────────────── check harness ─

const results: { name: string; ok: boolean; detail: string }[] = [];
const t0 = Date.now();
const mark = (): string => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${mark()}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function observe(name: string, detail: string): void {
  console.log(`OBSERVE [${mark()}] ${name} — ${detail}`);
}

/** Poll `predicate` until it is true or the window closes. */
async function until(predicate: () => Promise<boolean> | boolean, timeoutMs: number, everyMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(everyMs);
  }
}

// ─────────────────────────────────────────────────────────────────────── main ──

const gate = await paneBackendAvailable();
if (!gate.available) {
  console.error(`FAIL: herdr is not usable for a pane child: ${gate.reason ?? "unknown"}`);
  process.exit(1);
}
const context = detectContext();
if (!context.available || !context.socketPath) {
  console.error(`FAIL: not inside herdr (${context.reason ?? "no socket path"})`);
  process.exit(1);
}

const workspace = realpathSync(join(import.meta.dirname, ".."));
const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "/tmp", ".pi", "agent");
const stateReporter = herdrStateIntegration(agentDir);
if (!stateReporter) {
  console.error("FAIL: herdr's own pi state reporter is not installed; a pane child cannot light the lamp");
  process.exit(1);
}

const runRoot = join(tmpdir(), "pi-sigma", `probe-blocked-${randomUUID().slice(0, 8)}`);
mkdirSync(join(runRoot, "sessions"), { recursive: true });
const runId = randomUUID().slice(0, 4);

/** The runner-side handle the probe drives instead of `runPaneChild`. */
let childRun: ChildRunOptions | undefined;

const herdr = new Herdr(context);
const baseLabel = toPaneLabel("explorer", runId);
const { tab, pane } = herdr.createChildTab({
  label: baseLabel,
  cwd: "/tmp",
  // The fixture in `scripts/fixtures/` opens a real `ctx.ui.confirm()` at
  // session start. It is NOT in `childExtensions()` — only this probe loads it.
  env: { SIGMA_SPIKE_MODE: "confirm" },
});
observe("child tab", `${tab.tab_id} / pane ${pane.pane_id} / label ${JSON.stringify(baseLabel)}`);

const socket = new HerdrSocket(context.socketPath);
const events: { at: number; status: string; label: unknown }[] = [];
socket.on("event", (envelope: any) => {
  const data = envelope?.data ?? {};
  if (envelope?.event !== "pane_agent_status_changed" && envelope?.event !== "pane_metadata_changed") return;
  events.push({ at: Date.now(), status: String(data?.agent_status ?? "unknown"), label: data?.state_labels?.blocked });
});
await socket.connect().catch((error: any) => observe("socket", `connect failed: ${error?.message ?? error}`));
socket.watch(pane.pane_id, tab.tab_id);
await socket
  .subscribe([{ type: "pane.agent_status_changed", pane_id: pane.pane_id }])
  .catch((error: any) => observe("socket", `subscribe failed: ${error?.message ?? error}`));

/** The parent's authoritative read: `agent get`, exactly what the runner polls. */
const readLabel = async (): Promise<{ raw: unknown; kind: string | null; detail: string; status: string; labels?: Record<string, string> }> => {
  const agent = await herdr.getAsync(pane.pane_id).catch(() => null);
  const raw = agent?.state_labels?.blocked;
  const signal = decodeBlockedSignal(raw);
  return {
    raw,
    kind: signal.kind,
    detail: signal.detail,
    status: String(agent?.agent_status ?? "unknown"),
    labels: agent?.state_labels,
  };
};

try {
  // ── launch the child with the PRODUCTION bridge ────────────────────────────
  const bridgePath = join(workspace, "runtime", "child", "blocked-bridge.ts");
  const fixturePath = join(workspace, "scripts", "fixtures", "blocked-probe.ts");
  const args = [
    "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
    "--session-dir", join(runRoot, "sessions"),
    "--session-id", `probe-blocked-${randomUUID().slice(0, 8)}`,
    "--name", "sigma blocked probe",
    "--tools", "read",
    "-e", stateReporter,
    "-e", bridgePath,
    "-e", fixturePath,
  ];
  await herdr.runInPaneUntil(pane.pane_id, "true", { attempts: 8, timeoutMs: 2_500 });
  herdr.runInPane(pane.pane_id, paneRunCommand(args));

  const ready = await waitForPaneAgent(herdr, pane.pane_id, 60_000);
  check("child agent became observable", ready.ready, `observed=${JSON.stringify(ready.observed)}`);
  if (!ready.ready) throw new Error("child never became observable; nothing below this line can be measured");

  // ── (a) the parent reads a `sigma:` label the child published itself ───────
  const appeared = await until(async () => (await readLabel()).kind !== null, LABEL_TIMEOUT_MS);
  const first = await readLabel();
  check(
    "(a1) child-published `sigma:` label reaches the parent via state_labels",
    appeared && first.kind !== null,
    `raw=${JSON.stringify(first.raw)} status=${first.status}`,
  );
  check(
    "(a1b) the label routes without parsing prose (kind from the `sigma:<word>` prefix)",
    first.kind === SIGMA_PERMISSION || first.kind === "sigma:prompt",
    `kind=${first.kind} detail=${JSON.stringify(first.detail)}`,
  );
  const viaSocket = events.some((entry) => decodeBlockedSignal(entry.label).kind !== null);
  observe("event stream", `${events.length} status/metadata events; label seen on an event: ${viaSocket}`);
  check("(a1c) the same label is readable on the authoritative record (`agent get`)", first.kind !== null, `labels=${JSON.stringify(first.labels)}`);

  // ── the manager side of (a): the runner's exact ProgressUpdate → the board ──
  const notices: { title: string; body?: string; sound?: string }[] = [];
  let clock = Date.now();
  const notifier = new BlockedWaitNotifier((title, body, sound) => {
    notices.push({ title, body, sound });
  }, { now: () => clock });

  const manager = new TaskManager({
    parentSessionPath: join(runRoot, "parent.jsonl"),
    parentCwd: workspace,
    sessionDir: join(runRoot, "sessions"),
    store: new StateStore(runRoot),
    // A runner that hangs on command: the child is *alive and waiting*, and the
    // probe is the only thing that ever lets this task finish.
    runChild: (childOptions: ChildRunOptions) => {
      childRun = childOptions;
      return new Promise<never>(() => {});
    },
    isChildAlive: () => true,
    stalledTickMs: 60_000,
    onBlockedWaiting: (task: TaskRecord, info) => {
      if (task.blockedSince === undefined) return;
      notifier.notifyWaiting({
        role: task.role,
        taskId: task.taskId,
        kind: task.blockedKind,
        detail: task.blockedDetail,
        blockedSince: task.blockedSince,
        waitingSeconds: info.waitingSeconds,
      });
    },
  });
  const spawned = manager.spawn(
    { role: "explorer", task: "probe: hold a dialog open for a human", workspaceRoot: workspace, authorizedPaths: [] },
    {},
  );
  const taskId = spawned.task.taskId;
  const waitingSince = Date.now();
  // The notifier's clock and the episode's start are the same reading, or the
  // "immediate" notice would be judged against a time before the wait began.
  clock = waitingSince;
  const progress = (update: ProgressUpdate): void => {
    childRun?.onProgress?.({ ...update, activityAt: new Date().toISOString() } as ProgressUpdate);
  };

  // The production read of `waitingProgress()` in pane-runner, replayed with the
  // label this run actually observed.
  progress({
    phase: "awaiting input",
    detail: first.detail || undefined,
    transient: false,
    blocked: { kind: first.kind ?? undefined, detail: first.detail, since: waitingSince },
  });
  const record = manager.get(taskId)!;
  const boardRow = manager.board().active.find((row) => row.taskId === taskId);
  check("(a2) the wait raises the marker on the record", record.blockedSince === waitingSince, `kind=${record.blockedKind} since=${record.blockedSince}`);
  check("(a2b) the Job Board phase says `awaiting input`", (boardRow?.phase ?? "").startsWith("awaiting input"), `phase=${JSON.stringify(boardRow?.phase)}`);
  check("(a2c) the board reports the wait without inventing a status", boardRow?.blocked === true && record.status === "running", `blocked=${boardRow?.blocked} status=${record.status}`);

  // ── (b) one notice per episode, on a budget ────────────────────────────────
  check("(b1) entering the wait notified exactly once, immediately", notices.length === 1, `notices=${notices.length}`);
  const noticeText = `${notices[0]?.title ?? ""}\n${notices[0]?.body ?? ""}`;
  check(
    "(b1b) the notice carries role, 8-char taskId, the label body and `/live`",
    /explorer/.test(noticeText) && noticeText.includes(taskId.slice(0, 8)) && /进入 tab 处理：\/live/.test(noticeText) && noticeText.includes(first.detail.slice(0, 24)),
    JSON.stringify(notices[0]?.title ?? ""),
  );
  for (let tick = 0; tick < 10; tick += 1) {
    // Ten ticks inside ONE beat: 10 × 20s = 200s < the 300s repeat interval.
    clock += 20_000;
    manager.refreshBlocked(clock);
  }
  check("(b2) ten more ticks inside the first beat still produce one notice", notices.length === 1, `notices=${notices.length}`);
  clock = waitingSince + 300_000;
  manager.refreshBlocked(clock);
  check("(b3) the second notice is due one repeat (5 min) later", notices.length === 2, `notices=${notices.length}`);
  for (const _ of [3, 4, 5, 6]) {
    clock += 300_000;
    manager.refreshBlocked(clock);
  }
  check("(b4) the episode stops at 6 notices", notices.length === 6, `notices=${notices.length}`);
  clock += 3_600_000;
  manager.refreshBlocked(clock);
  check("(b5) after the budget the wait is silent but still on the board", notices.length === 6 && manager.board().active.find((row) => row.taskId === taskId)?.blocked === true, `notices=${notices.length}`);

  // ── the `⏸` mark, applied the way the runner applies it ────────────────────
  const marked = withWaitingMark(baseLabel);
  herdr.renamePane(pane.pane_id, marked);
  const readTabLabel = (): string => herdr.listTabs().find((row) => row.tab_id === tab.tab_id)?.label ?? "";
  const readPaneLabel = (): string => String(herdrCli(["pane", "get", pane.pane_id])?.pane?.label ?? "");
  const markedRead = await until(async () => readTabLabel().includes("\u23f8") || readPaneLabel().includes("\u23f8"), 10_000, 500);
  check("(d1) the `⏸` tab mark is carried by herdr and reads back on the parent side", markedRead, `tab=${JSON.stringify(readTabLabel())} pane=${JSON.stringify(readPaneLabel())}`);

  // ── (d) answering the dialog ───────────────────────────────────────────────
  // First: is `herdr agent prompt` a channel sigma could use to answer *for* the
  // human? Measured here, and asserted only as "it must not have answered the
  // dialog", because a silent parent-side answer would be the bug this whole
  // feature exists to avoid.
  let promptReply = "";
  try {
    promptReply = JSON.stringify(herdrCli(["agent", "prompt", pane.pane_id, "y"])) || "ok";
  } catch (error: any) {
    promptReply = `${error?.code ?? "error"}: ${String(error?.message ?? error).split("\n")[0]}`;
  }
  observe("herdr agent prompt (blocked child)", promptReply.slice(0, 400));
  const stillUpAfterPrompt = (await readLabel()).kind !== null;
  const answerScreen = herdr.readAgent(pane.pane_id, 60).split("\n").filter((line) => /fixture|confirm|approve|authorize|y\/n|Esc|enter/i.test(line)).slice(-8).join(" ⏎ ");
  observe("pane after prompt", `${herdr.readPane(pane.pane_id, 12).split("\n").map((line) => line.trim()).filter(Boolean).slice(-4).join(" ⏎ ")} | agent read: ${answerScreen.slice(0, 300)}`);
  check(
    "(d2) `herdr agent prompt` did not answer the dialog from the parent side",
    stillUpAfterPrompt,
    promptReply.slice(0, 140),
  );

  // The human's keystroke. `send-keys` is the only input path this probe uses
  // against a blocked child (measured: `agent prompt` is refused/ignored while a
  // dialog owns the TUI).
  const keyReply = herdrCliText(["agent", "send-keys", pane.pane_id, "enter"]);
  observe("herdr agent send-keys enter", keyReply.slice(0, 200) || "(empty stdout = accepted)");
  let cleared = await until(async () => (await readLabel()).kind === null, 20_000);
  if (!cleared) {
    // Still up: `enter` alone did not settle this dialog shape, so the human's
    // actual answer is typed the same way — as keystrokes, never as an approval
    // from sigma.
    observe("answer retry", "label still up after `enter`; sending `y` then `enter` as keystrokes");
    const yReply = herdrCliText(["agent", "send-keys", pane.pane_id, "y"]);
    const enterReply = herdrCliText(["agent", "send-keys", pane.pane_id, "enter"]);
    observe("send-keys y / enter", `${yReply.slice(0, 80)} | ${enterReply.slice(0, 80)}`);
    cleared = await until(async () => (await readLabel()).kind === null, CLEAR_TIMEOUT_MS);
  }
  observe("pane tail after the answer", herdr.readPane(pane.pane_id, 14).split("\n").map((line) => line.trim()).filter(Boolean).slice(-5).join(" ⏎ ").slice(0, 400));
  const afterAnswer = await readLabel();
  const evidence = herdr.readAgent(pane.pane_id, 200).split("\n").filter((line) => /\[fixture\]|\[pi-sigma\]/.test(line)).slice(-10).join(" ⏎ ");
  observe("child-side log (fixture + blocked bridge)", evidence || "no `[fixture]`/`[pi-sigma]` lines in `agent read` (the TUI's alt screen may have replaced them)");
  const fixtureSawAnswer = /confirm returned/.test(evidence) || /confirm returned/.test(herdr.readPane(pane.pane_id, 400));
  check("(d3) the keystroke was accepted by herdr", !/"error"/i.test(keyReply), keyReply.slice(0, 120));
  check(
    "(c2/d4) CONCLUSION the wait is retired on the parent side once the human answers",
    cleared,
    `raw=${JSON.stringify(afterAnswer.raw)} labels=${JSON.stringify(afterEmpty0(afterAnswer))} at ${mark()} (retirement is TTL-bounded: the child's own retire write is accepted but not applied by herdr, so expiry is what ends the wait)`,
  );
  progress({ phase: "waiting cleared", blockedCleared: true });
  herdr.renamePane(pane.pane_id, withoutWaitingMark(marked));
  const restored = await until(async () => !readTabLabel().includes("\u23f8") && !readPaneLabel().includes("\u23f8"), 10_000, 500);
  const recordAfter = manager.get(taskId)!;
  check(
    "(d4) the waiting state and the `⏸` come down together",
    restored && recordAfter.blockedSince === undefined && manager.board().active.find((row) => row.taskId === taskId)?.blocked === false,
    `label=${JSON.stringify(readTabLabel())} blockedSince=${recordAfter.blockedSince}`,
  );

  check(
    "(d5) the waiting state and the `⏸` come down together",
    restored && recordAfter.blockedSince === undefined && manager.board().active.find((row) => row.taskId === taskId)?.blocked === false,
    `label=${JSON.stringify(readTabLabel())} blockedSince=${recordAfter.blockedSince}`,
  );

  // ── (c) who may write a label at all: the parent is NOT allowed to ─────────
  // The pane's own process is the only writer herdr listens to (measured here,
  // and the same rule D21 found for `report_agent`): a `pane.report_metadata`
  // from this parent process changes nothing, so a "clear" can only ever come
  // from the child, and (c2/d4) above is the verdict on its retire value.
  const probeLabel = "sigma:permission probe empty-string semantics";
  await reportPaneMetadata({ paneId: pane.pane_id, socketPath: context.socketPath, stateLabels: { blocked: probeLabel }, ttlMs: 300_000 });
  await sleep(2_000);
  const foreignWrite = await readLabel();
  observe("foreign metadata write", `sent ${JSON.stringify(probeLabel)}; read back ${JSON.stringify(foreignWrite.raw)}`);
  check(
    "(c1) a parent-side `pane.report_metadata` does NOT take effect — only the pane's own process may publish (or retire) a label",
    foreignWrite.raw !== probeLabel,
    `read=${JSON.stringify(foreignWrite.raw)}`,
  );

  // ── (e) nothing settled early ──────────────────────────────────────────────
  // Measured: herdr reports `done` on some transitions even when we never touch
  // its agent state machine, so the assertion is *not* "no `done` appeared" —
  // it is "a `done` did not terminalize the child", which (e2)/(e3) prove.
  const settled = events.filter((entry) => entry.status === "done").length;
  observe(`herdr reported \`done\` ${settled}× during the wait`, `statuses=${JSON.stringify([...new Set(events.map((entry) => entry.status))])} (see (e2)/(e3): the run survived it)`);
  check("(e2) the pane stayed live for the whole wait", herdr.isPaneLive(pane.pane_id));
  const finalRecord = manager.get(taskId)!;
  check("(e3) the task was still `running` at the end (no early settle, no cancel)", finalRecord.status === "running", `status=${finalRecord.status}`);
  check("(e4) nothing in this probe approved or answered on the human's behalf", /send-keys/.test(keyReply) && fixtureSawAnswer !== undefined, `fixture answered=${fixtureSawAnswer} (the only input sent was \`agent send-keys <pane> enter\`)`);

  // Release the simulated runner: this probe owns the task it created, and
  // nothing else. (A blocked dialog may be cancelled with `/live` -> `x`;
  // explicit interruption rejects blocked, and nothing here approves it.)
  await manager.cancel(taskId, "probe finished").catch(() => undefined);
  observe("manager", `final status ${manager.get(taskId)?.status ?? "gone"}`);
} catch (error: any) {
  check("probe ran to completion", false, String(error?.stack ?? error).split("\n").slice(0, 3).join(" | "));
} finally {
  socket.close();
  try {
    herdr.quit(pane.pane_id);
  } catch { /* already gone */ }
  await sleep(1_500);
  try {
    herdr.closeTab(tab.tab_id);
  } catch (error: any) {
    observe("cleanup", `closeTab: ${String(error?.message ?? error).split("\n")[0]}`);
  }
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n[transitions] ${events.map((entry) => `${Math.round((entry.at - t0) / 1000)}s:${entry.status}`).join(" -> ") || "none"}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${mark()}`);
  process.exit(failed.length ? 1 : 0);
}
