/**
 * H1-b acceptance harness: drives the pane runner end to end.
 *
 *   node scripts/probe-pane-runner.ts
 *
 * Covers: env fidelity through `tab create --env`, a completed child run with
 * report extraction, a live steer with the token-ack path, cancellation via
 * interrupt, and reclamation of the child tabs afterwards. Only ever touches
 * tabs this process created.
 */
import { existsSync, mkdtempSync, readFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Herdr, detectContext, toAgentName } from "../runtime/sigma/herdr.ts";
import { ProbeTabs } from "./probe-tabs.ts";
import { paneBackendAvailable, runPaneChild } from "../runtime/modules/subagent/pane-runner.ts";
import type { ChildFollowUpResult, ChildFollowUpSender, ChildRunOptions, ChildRunResult } from "../runtime/modules/subagent/types.ts";

const SESSIONS = mkdtempSync("/tmp/sigma-pane-probe-");
const results: { name: string; ok: boolean; detail: string }[] = [];
const t0 = Date.now();
const mark = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${mark()}] ${name}${detail ? ` — ${detail}` : ""}`);
}

const context = detectContext();
const herdr = new Herdr(context);
const tabs = new ProbeTabs(herdr);

function baseOptions(overrides: Partial<ChildRunOptions>): {
  options: ChildRunOptions;
  abort: () => void;
} {
  const controller = new AbortController();
  const options: ChildRunOptions = {
    role: "explorer",
    taskId: randomUUID(),
    prompt: "",
    name: "sigma pane probe",
    cwd: "/tmp",
    parentSessionPath: context.paneId ?? "/tmp/none.jsonl",
    sessionDir: SESSIONS,
    sessionId: `probe-${Math.random().toString(16).slice(2, 10)}`,
    timeoutSeconds: 180,
    signal: controller.signal,
    ...overrides,
  };
  return { options, abort: () => controller.abort() };
}

/** Poll a condition; used instead of fixed sleeps that race the child. */
async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<{ ok: boolean; detail: string }> {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  while (Date.now() < deadline) {
    if (predicate()) return { ok: true, detail: `${label} after ${Date.now() - started}ms` };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { ok: false, detail: `${label} never appeared within ${timeoutMs}ms` };
}

async function main(): Promise<void> {
  const gate = await paneBackendAvailable();
  check("pane backend gate", gate.available, gate.reason ?? "available");
  if (!gate.available) process.exit(1);

  // ── 1. env fidelity: which encodings survive `tab create --env`?
  // Matters because v1 passes authorized read/write roots as JSON in env.
  const jsonValue = JSON.stringify({ roots: ["/tmp/a b", "/tmp/c,d"], n: 7 });
  const b64Value = Buffer.from(jsonValue, "utf8").toString("base64");
  const created = herdr.createChildTab({
    label: "\u03c3 env probe",
    cwd: "/tmp",
    env: {
      SIGMA_TEST_PLAIN: "hello",
      SIGMA_TEST_JSON: jsonValue,
      SIGMA_TEST_B64: b64Value,
    },
  });
  tabs.record(created.tab.tab_id, created.pane.pane_id);
  // The pane's shell needs a readiness handshake (D9) and the screen is a lossy
  // channel, so the env dump is written to a file and read from the fs.
  const dumpFile = `${SESSIONS}/env.txt`;
  const landed = await herdr.runInPaneUntil(created.pane.pane_id,
    `printf 'SIGMA_TEST_PLAIN=%s\\nSIGMA_TEST_JSON=%s\\nSIGMA_TEST_B64=%s\\n' "$SIGMA_TEST_PLAIN" "$SIGMA_TEST_JSON" "$SIGMA_TEST_B64" > ${dumpFile}`);
  check("shell command landed", landed, "split-marker wait-output");
  const dump = existsSync(dumpFile) ? readFileSync(dumpFile, "utf8") : "";
  const lineFor = (name: string) =>
    dump.split("\n").find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? "<missing>";
  const plain = lineFor("SIGMA_TEST_PLAIN");
  const gotJson = lineFor("SIGMA_TEST_JSON");
  const gotB64 = lineFor("SIGMA_TEST_B64");
  check("env plain value", plain === "hello", JSON.stringify(plain));
  check("env base64 value", gotB64 === b64Value, JSON.stringify(gotB64.slice(0, 44)));
  check("env JSON verbatim", gotJson === jsonValue, JSON.stringify(gotJson.slice(0, 60)));
  check(
    "env JSON recoverable via base64",
    gotB64.length > 0 && Buffer.from(gotB64, "base64").toString("utf8") === jsonValue,
    "decodes to the sent object",
  );
  try {
    unlinkSync(dumpFile);
  } catch {
    /* ignore */
  }
  await tabs.cleanup();
  await new Promise((resolve) => setTimeout(resolve, 800));
  check(
    "env tab reclaimed",
    !(herdr.snapshot().tabs ?? []).some((tab) => tab.tab_id === created.tab.tab_id),
    created.tab.tab_id,
  );

  // ── 2. completed child run ──────────────────────────────────────────────
  const { options: shortOptions } = baseOptions({
    prompt: "只回复一行：PANE-OK 后跟一个 1-10 的整数。不要使用任何工具。",
  });
  const shortName = toAgentName(shortOptions.role, shortOptions.taskId.slice(0, 8));
  let startedPid: number | undefined;
  let startedPath: string | undefined;
  const phases: string[] = [];
  shortOptions.onStarted = (pid, path) => {
    startedPid = pid;
    startedPath = path;
  };
  shortOptions.onProgress = (update) => {
    phases.push(update.phase);
  };
  const shortResult = await runPaneChild(shortOptions);
  check("child completed", shortResult.exitCode === 0 && !shortResult.failureKind, `exit=${shortResult.exitCode} kind=${shortResult.failureKind ?? "-"} err=${shortResult.error ?? ""}`);
  check("report extracted", /PANE-OK/.test(shortResult.report), JSON.stringify(shortResult.report.slice(0, 40)));
  check("onStarted pid", typeof startedPid === "number", `pid=${startedPid}`);
  check("result session file exists", Boolean(shortResult.sessionPath && existsSync(shortResult.sessionPath)), shortResult.sessionPath ?? "none");
  void startedPath;
  check("progress phases recorded", phases.some((p) => /ready in pane/.test(p)) && phases.some((p) => /delivered/.test(p)), phases.slice(0, 6).join(" | "));
  // The readiness verdict must be *observable* on a successful run, not only in
  // stderr (which is dropped unless the child fails): this is the early warning
  // for herdr's `idle` semantics drifting under us.
  check(
    "readiness verdict reported as a phase",
    phases.some((p) => /stable prompt|prompt not stable yet/.test(p)),
    phases.filter((p) => /prompt/.test(p)).join(" | ") || "no readiness phase emitted",
  );
  await tabs.cleanup();

  // ── 3. live steer, acked through the child transcript
  let sender: ChildFollowUpSender | undefined;
  const { options: steerOptions } = baseOptions({
    prompt: "从 1 开始逐行往下数，一直数到 300 再停。不要使用任何工具。",
    timeoutSeconds: 240,
    onFollowUpReady: (fn) => {
      sender = fn;
    },
  });
  const steerName = toAgentName(steerOptions.role, steerOptions.taskId.slice(0, 8));
  const steerRun = runPaneChild(steerOptions);
  const senderSeen = await waitFor(() => Boolean(sender), 45_000, "follow-up channel");
  check("follow-up channel registered", senderSeen.ok, senderSeen.detail);

  let delivery: ChildFollowUpResult | undefined;
  if (sender) {
    delivery = await (sender as ChildFollowUpSender)("停。只回复一行：STEER-ACK 加你刚才数到的数字。");
  }
  check("steer acked via transcript", Boolean(delivery?.ackedAt), delivery ? `queued=${delivery.queued} warn=${delivery.warning?.slice(0, 60) ?? "-"}` : "no sender");
  const steerResult = await steerRun;
  // Infra assertion, deliberately not "the model said the magic token": a
  // confabulated answer (`PEER-NONE`, measured) means the model misbehaved, not
  // that delivery broke — and the transcript already proved the follow-up landed
  // as a user message. So assert what we own: the child returned to a *fresh*
  // turn after the follow-up instead of replaying its first-turn output.
  const replayedFirstTurn = /^\s*1\n2\n3/.test(steerResult.report);
  check(
    "steered child answered with a fresh turn",
    steerResult.exitCode === 0 && !replayedFirstTurn,
    `${steerResult.report.length}B answer=${JSON.stringify(steerResult.report.slice(-40))}${/STEER-ACK/.test(steerResult.report) ? "" : " (token not echoed by the model)"}`,
  );
  await tabs.cleanup();

  // ── 4. cancel a long-running child mid-turn
  const { options: longOptions, abort } = baseOptions({
    prompt: "从 1 开始逐行往下数，一直数到 5000 再停。不要使用任何工具，不要总结。",
    timeoutSeconds: 240,
  });
  const longName = toAgentName(longOptions.role, longOptions.taskId.slice(0, 8));
  const run = runPaneChild(longOptions);
  await new Promise((resolve) => setTimeout(resolve, 14_000));
  abort();
  const longResult: ChildRunResult = await run;
  check("cancel returns cancelled", longResult.cancelled === true, `exit=${longResult.exitCode} kind=${longResult.failureKind ?? "-"} partial=${longResult.report.length}B`);
  check("cancel keeps transcript", Boolean(longResult.sessionPath && existsSync(longResult.sessionPath)), longResult.sessionPath ?? "none");
  await tabs.cleanup();

  const mine = new Set([shortName, steerName, longName]);
  const leftovers = herdr.listAgents().filter((agent) => mine.has(agent.name ?? ""));
  check("no leftover child agents", leftovers.length === 0, leftovers.map((a) => `${a.name}:${a.agent_status}`).join(",") || "clean");

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${mark()}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (error) => {
  console.error("PROBE CRASHED:", error?.message ?? error);
  try { await tabs.cleanup(); } catch (cleanupError) { console.error(cleanupError); }
  process.exit(1);
});
