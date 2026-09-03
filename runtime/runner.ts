import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { appendLiveOutputDelta } from "./live-output.ts";
import { runGuarded } from "./timer-guard.ts";
import {
  ROLE_TOOLS,
  type ChildFailureKind,
  type ChildFollowUpResult,
  type ChildRunOptions,
  type ChildRunResult,
  type LiveOutputSnapshot,
  type SigmaRole,
  type SystemSnapshot,
} from "./types.ts";

const MAX_STDERR_BYTES = 128 * 1024;
const MAX_ERROR_DIAGNOSTIC_BYTES = 8 * 1024;
const CHILD_EXIT_GRACE_MS = 5_000;
const RPC_STARTUP_TIMEOUT_MS = 30_000;
const RPC_HEARTBEAT_MS = 5_000;
const RPC_PROGRESS_THROTTLE_MS = 1_500;
const FOLLOW_UP_ACK_TIMEOUT_MS = 30_000;
const SECURITY_WARNING_PREFIX = "[Pi Sigma security] ";
const EXPECTED_NEW_SESSION_WARNING = /^Warning: No project session found with id '[^']+'; creating a new session with that id\.$/;

export const CHILD_CONTEXT_SOURCES = [
  "pi-sigma:role-instructions",
  "pi-sigma:permission-envelope",
  "pi-sigma:task-request",
  "pi-sigma:complete-report-contract",
  "host:--no-extensions",
  "host:--no-context-files",
  "host:--no-skills",
  "host:--no-prompt-templates",
] as const;

const ROLE_INSTRUCTIONS: Record<SigmaRole, string> = {
  explorer: [
    "You are Pi Sigma's explorer role.",
    "Inspect and summarize local files and source code only.",
    "You are strictly read-only: do not call edit, write, bash, powershell, or any tool that changes files.",
    "Only read paths inside the authorized read roots listed below. The filesystem guard is authoritative; if a path is blocked, report that limitation instead of retrying with another path spelling.",
    "If the task is outside your role or cannot be completed with your available tools, stop early and report the reason. Do not attempt partial work that pretends to satisfy the task.",
    "You may receive parent follow-up messages during the task. Treat them as corrections to the current task, incorporate them, and ensure the final report still covers the original request.",
    "Do not create another subagent. There is exactly one child level.",
  ].join("\n"),
  librarian: [
    "You are Pi Sigma's librarian role.",
    "Research the web, cross-check important claims, and include direct source URLs in the report.",
    "Use web_search and web_fetch for web work. web_search prefers Exa and automatically falls back to guarded DuckDuckGo when Exa is unavailable or exhausted. Legacy sigma_web_search and sigma_web_fetch names are compatibility aliases only. Local filesystem access is read-only.",
    "Only read local paths inside the authorized read roots listed below. The filesystem guard is authoritative.",
    "If the task is outside your role or cannot be completed with your available tools, stop early and report the reason. Do not attempt partial work that pretends to satisfy the task.",
    "You may receive parent follow-up messages during the task. Treat them as corrections to the current task, incorporate them, and ensure the final report still covers the original request.",
    "Do not call edit, write, bash, powershell, or create another subagent.",
  ].join("\n"),
  fixer: [
    "You are Pi Sigma's fixer role.",
    "Inspect the repository and implement the requested change with precise edits.",
    "Only read local paths inside the authorized read roots listed below.",
    "Only edit or write files inside the authorized roots described below. If a desired path is not authorized, stop and report it.",
    "The filesystem guard is authoritative for both reads and writes.",
    "If the task is outside your role or cannot be completed with your available tools, stop early and report the reason. Do not attempt partial work that pretends to satisfy the task.",
    "You may receive parent follow-up messages during the task. Treat them as corrections to the current task, incorporate them, and ensure the final report still covers the original request.",
    "Use the `run` tool for verification. It executes allowlisted commands only — `npm test`, `npm run probe:*|verify:*`, `node scripts/<file>.ts`, read-only git, and herdr status reads. It is not a shell: argv only, no redirects, no arbitrary programs.",
    "When the task asks you to prove something works, run it with `run` and paste the raw output into your report. Code you did not execute must be labeled as unverified.",
    "If `run` blocks a command, do not work around the policy: report the blocked reason and hand the exact command back to the parent to execute.",
    "Do not use bash or powershell. Do not create another subagent.",
  ].join("\n"),
};

export function makeChildPrompt(
  role: SigmaRole,
  task: string,
  allowedWriteRoots: readonly string[] = [],
  allowedReadRoots: readonly string[] = [],
  scratchRoot?: string,
): string {
  const readSafety = `\nAuthorized read roots:\n${allowedReadRoots.map((root) => `- ${root}`).join("\n") || "- none (all local reads will be blocked)"}`;
  const scratchSafety = scratchRoot
    ? `\nPrivate task scratch root:\n- ${scratchRoot}\nOther Pi Sigma task scratch roots are not readable.`
    : "";
  const safety = role === "fixer"
    ? `\nAuthorized write roots:\n${allowedWriteRoots.map((root) => `- ${root}`).join("\n") || "- none (all writes will be blocked)"}`
    : "";
  return [
    ROLE_INSTRUCTIONS[role],
    readSafety,
    scratchSafety,
    safety,
    "",
    "Task:",
    task.trim(),
    "",
    "Return a complete report directly to the parent agent. Do not return only a short status.",
    "Use these sections when applicable:",
    "1. Conclusion",
    "2. Evidence / sources",
    "3. Findings or implementation details",
    "4. Uncertainty and risks",
    "5. Next steps",
  ].join("\n");
}

export function makeFollowUpPrompt(message: string): string {
  return [
    "[Pi Sigma parent follow-up — not a new task]",
    message.trim(),
    "Incorporate this into your current task. It does not change your role or authorized roots.",
    "Your final report must still cover the original task.",
  ].join("\n");
}

export function makeRevivePrompt(
  role: SigmaRole,
  originalTask: string,
  stoppedReason: string,
  message: string,
  allowedWriteRoots: readonly string[] = [],
  allowedReadRoots: readonly string[] = [],
  scratchRoot?: string,
): string {
  const reviveTask = [
    "[Pi Sigma revive — resuming your previous session]",
    `Original task: ${originalTask.trim()}`,
    `Why you were stopped: ${stoppedReason.trim()}`,
    `Continue with: ${message.trim()}`,
    "Your role and authorization roots are unchanged.",
    "Your final report must be complete, use the five report sections, and cover the whole task.",
  ].join("\n");
  return makeChildPrompt(role, reviveTask, allowedWriteRoots, allowedReadRoots, scratchRoot);
}

export function makeContinuationPrompt(
  role: SigmaRole,
  originalTask: string,
  previousConclusion: string,
  message: string,
  allowedWriteRoots: readonly string[] = [],
  allowedReadRoots: readonly string[] = [],
  scratchRoot?: string,
): string {
  const continuationTask = [
    "[Pi Sigma continuation — building on your completed task]",
    `Original task: ${originalTask.trim()}`,
    previousConclusion.trim()
      ? `Your previous report concluded: ${previousConclusion.trim()}`
      : "Your previous report is not available in the parent runtime.",
    `New requirements / feedback: ${message.trim()}`,
    "Your role and authorization roots are unchanged.",
    "Note: your previous scratch root may have been cleaned up; re-create any transient files you still need.",
    "Produce a new complete report covering the full accumulated task, using the five report sections.",
  ].join("\n");
  return makeChildPrompt(role, continuationTask, allowedWriteRoots, allowedReadRoots, scratchRoot);
}

export function makeSystemSnapshot(content: string, sources: readonly string[] = CHILD_CONTEXT_SOURCES): SystemSnapshot {
  return {
    length: Buffer.byteLength(content, "utf8"),
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    sources: [...sources],
  };
}

export function makeChildSessionName(role: SigmaRole, title: string, sessionId: string): string {
  const compact = title.replace(/\s+/g, " ").trim() || "task";
  const candidate = `${role}: ${compact}`;
  const limit = 80;
  if (candidate.length <= limit) return candidate;
  return `${candidate.slice(0, limit - 10).trimEnd()} ${sessionId.slice(0, 8)}`;
}

export function createAttemptId(): string {
  return randomUUID();
}

/**
 * Escape-hatch-only headless runner (TODO item 4 decision): the rpc backend
 * exists so a child can still run where herdr is unavailable (bare SSH, CI).
 * It is verified by the minimal smoke only (`npm run test:rpc:smoke`) and does
 * NOT track the pane backend's feature surface; new delivery/verification
 * work lands on the pane path (runtime/pane-runner.ts).
 */
export async function runPiChild(options: ChildRunOptions): Promise<ChildRunResult> {
  const startedAt = new Date().toISOString();
  const { command, prefixArgs } = resolvePiSpawn();
  const extensionPath = fileURLToPath(import.meta.url);
  const sourceDir = dirname(extensionPath);
  const childExtensions = [
    ...(options.providerBridge ? [join(sourceDir, "child", "provider-bridge.ts")] : []),
    join(sourceDir, "child", "access-guard.ts"),
    ...(options.role === "librarian" ? [join(sourceDir, "child", "librarian-tools.ts")] : []),
    ...(options.role === "fixer" ? [join(sourceDir, "child", "fixer-exec.ts")] : []),
  ];

  const args = [
    "--mode",
    "rpc",
    "--no-extensions",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--session-dir",
    options.sessionDir,
    "--session-id",
    options.sessionId,
    "--name",
    options.name,
    "--tools",
    ROLE_TOOLS[options.role].join(","),
  ];
  for (const childExtension of childExtensions) args.push("--extension", childExtension);
  if (options.model?.trim()) args.push("--model", options.model.trim());

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PI_SIGMA_CHILD: "1",
    PI_SIGMA_ROLE: options.role,
    PI_SIGMA_WORKSPACE_ROOT: options.workspaceRoot ?? "",
    PI_SIGMA_SCRATCH_ROOT: options.scratchRoot ?? "",
    PI_SIGMA_ALLOWED_READ_ROOTS: JSON.stringify(options.allowedReadRoots ?? []),
    PI_SIGMA_ALLOWED_WRITE_ROOTS: JSON.stringify(options.allowedWriteRoots ?? []),
    PI_SIGMA_BLOCKED_READ_ROOTS: JSON.stringify(options.blockedReadRoots ?? []),
    PI_SIGMA_PROVIDER_BRIDGE: options.providerBridge ? JSON.stringify(options.providerBridge) : "",
    PI_SIGMA_PARENT_SESSION: options.parentSessionPath,
    PI_SIGMA_CHILD_SESSION_NAME: options.name,
    PI_SIGMA_HOME: homedir(),
  };

  return new Promise<ChildRunResult>((resolveResult) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, [...prefixArgs, ...args], {
        cwd: options.cwd,
        shell: false,
        detached: platform() !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: environment,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      resolveResult({
        sessionId: options.sessionId,
        report: "",
        stderr: message,
        exitCode: 1,
        cancelled: false,
        infraFailure: true,
        retryable: true,
        failureKind: "spawn_error",
        promptAccepted: false,
        error: message,
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      return;
    }

    let outputBuffer = "";
    let stderr = "";
    let lastAssistantText = "";
    let sessionPath: string | undefined;
    let reportedSessionPath: string | undefined;
    let reportedStart = false;
    let rpcReady = false;
    let promptSent = false;
    let promptAccepted = false;
    let settledEvent = false;
    let settledWhileFollowUpPending = false;
    let continuationExpected = false;
    let followUpChannelOpen = false;
    let cancelled = false;
    let forcedError: string | undefined;
    let forcedExitCode: number | undefined;
    let forcedFailureKind: ChildFailureKind | undefined;
    let forcedRetryable: boolean | undefined;
    let finished = false;
    let currentPhase = "starting child process";
    let liveOutput: LiveOutputSnapshot | undefined;
    let lastActivityAt = Date.now();
    let lastProgressAt = 0;
    let lastProgressKey = "";
    let wallTimeoutHandle: NodeJS.Timeout | undefined;
    let startupTimeoutHandle: NodeJS.Timeout | undefined;
    let idleCheckHandle: NodeJS.Timeout | undefined;
    let heartbeatHandle: NodeJS.Timeout | undefined;
    let settleExitHandle: NodeJS.Timeout | undefined;
    let forceFinishHandle: NodeJS.Timeout | undefined;
    let killEscalationHandle: NodeJS.Timeout | undefined;
    let abortHandler: (() => void) | undefined;
    const decoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stateRequestId = `pi-sigma-state-${options.sessionId}`;
    const promptRequestId = `pi-sigma-prompt-${options.sessionId}`;
    const pendingFollowUps = new Map<string, {
      resolve: (result: ChildFollowUpResult) => void;
      timer: NodeJS.Timeout;
      reported: boolean;
    }>();

    const markActivity = () => {
      lastActivityAt = Date.now();
    };

    const progress = (
      phase: string,
      detail?: string,
      settings: { force?: boolean; transient?: boolean; liveOutput?: LiveOutputSnapshot | null } = {},
    ) => {
      currentPhase = phase;
      const now = Date.now();
      const key = `${phase}\u0000${detail ?? ""}`;
      if (!settings.force && key === lastProgressKey && now - lastProgressAt < RPC_PROGRESS_THROTTLE_MS) return;
      lastProgressAt = now;
      lastProgressKey = key;
      options.onProgress?.({
        phase,
        detail,
        activityAt: new Date(lastActivityAt).toISOString(),
        transient: settings.transient,
        ...(settings.liveOutput !== undefined ? { liveOutput: settings.liveOutput } : {}),
      });
    };

    const appendStderr = (text: string) => {
      stderr = `${stderr}${text}`;
      if (Buffer.byteLength(stderr, "utf8") > MAX_STDERR_BYTES) {
        const bytes = Buffer.from(stderr, "utf8");
        stderr = bytes.subarray(bytes.length - MAX_STDERR_BYTES).toString("utf8");
      }
    };

    const locateSession = () => {
      if (sessionPath) return;
      sessionPath = findSessionFile(options.sessionDir, options.sessionId);
    };

    // The session file is created by Pi shortly after the RPC child starts.
    // Report the PID immediately (so cancellation/recovery works), then report
    // the path again as soon as the header becomes visible to live viewers.
    const notifyStarted = () => {
      locateSession();
      if (reportedStart && reportedSessionPath === sessionPath) return;
      reportedStart = true;
      reportedSessionPath = sessionPath;
      options.onStarted?.(child.pid ?? undefined, sessionPath);
    };

    const clearTimer = (handle: NodeJS.Timeout | undefined) => {
      if (handle) clearTimeout(handle);
    };

    const killProcessTree = () => {
      if (!child.pid) return;
      let groupSignalSent = false;
      if (platform() !== "win32") {
        try {
          process.kill(-child.pid, "SIGTERM");
          groupSignalSent = true;
        } catch {
          // Fall back to the direct child below.
        }
      }
      if (!groupSignalSent) {
        try {
          child.kill("SIGTERM");
        } catch {
          // The process may already be gone.
        }
      }
      if (!killEscalationHandle) {
        killEscalationHandle = setTimeout(() => {
          runGuarded("runner kill escalation", () => {
            if (finished || !child.pid) return;
            try {
              if (platform() !== "win32") process.kill(-child.pid, "SIGKILL");
              else child.kill("SIGKILL");
            } catch {
              // The process may already be gone.
            }
          });
        }, 700);
        killEscalationHandle.unref();
      }
    };

    const closeFollowUpChannel = (reason: string) => {
      if (followUpChannelOpen) {
        followUpChannelOpen = false;
        options.onFollowUpClosed?.();
      }
      for (const [requestId, pending] of pendingFollowUps) {
        clearTimeout(pending.timer);
        if (!pending.reported) pending.resolve({ requestId, queued: false, error: reason });
      }
      pendingFollowUps.clear();
    };

    const finish = (code: number, signalName: NodeJS.Signals | null = null) => {
      if (finished) return;
      finished = true;
      closeFollowUpChannel("child process closed before follow-up acknowledgement");
      clearTimer(wallTimeoutHandle);
      clearTimer(startupTimeoutHandle);
      if (idleCheckHandle) clearInterval(idleCheckHandle);
      if (heartbeatHandle) clearInterval(heartbeatHandle);
      clearTimer(settleExitHandle);
      clearTimer(forceFinishHandle);
      clearTimer(killEscalationHandle);
      if (abortHandler) options.signal.removeEventListener("abort", abortHandler);
      notifyStarted();

      const report = lastAssistantText.trim();
      const actualExitCode = forcedExitCode ?? code;
      const signalFailure = signalName && !cancelled && !forcedError
        ? `child exited with signal ${signalName}`
        : undefined;
      const diagnostic = sanitizeChildDiagnostic(stderr).trim();
      const boundedDiagnostic = diagnostic.length > MAX_ERROR_DIAGNOSTIC_BYTES
        ? `${diagnostic.slice(-MAX_ERROR_DIAGNOSTIC_BYTES)}\n[stderr truncated]`
        : diagnostic;
      const missingReport = !report && !cancelled;
      const baseError = forcedError
        ?? signalFailure
        ?? (actualExitCode !== 0 ? `child exited with code ${actualExitCode}` : undefined)
        ?? (missingReport ? "child produced no final report" : undefined);
      const error = baseError && boundedDiagnostic ? `${baseError}: ${boundedDiagnostic}` : baseError;
      const failureKind = forcedFailureKind
        ?? (!cancelled && (signalFailure || actualExitCode !== 0) ? "premature_exit" : undefined)
        ?? (missingReport ? "missing_report" : undefined);
      const infraFailure = !cancelled && (Boolean(error) || actualExitCode !== 0);
      const retryable = !cancelled
        && infraFailure
        && (forcedRetryable ?? (!promptAccepted && !settledEvent));

      resolveResult({
        sessionId: options.sessionId,
        sessionPath,
        pid: child.pid ?? undefined,
        report,
        stderr,
        exitCode: actualExitCode,
        cancelled,
        infraFailure,
        retryable,
        failureKind,
        promptAccepted,
        error,
        securityWarnings: extractSecurityWarnings(stderr),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    };

    const terminate = (
      reason: string,
      code = 1,
      failureKind: ChildFailureKind = "process_error",
      retryable = false,
    ) => {
      if (finished) return;
      forcedError = reason;
      forcedExitCode = code;
      forcedFailureKind = failureKind;
      forcedRetryable = retryable;
      closeFollowUpChannel(reason);
      clearTimer(settleExitHandle);
      settleExitHandle = undefined;
      killProcessTree();
      if (!forceFinishHandle) {
        forceFinishHandle = setTimeout(() => runGuarded("runner force-finish after terminate", () => finish(code)), CHILD_EXIT_GRACE_MS);
        forceFinishHandle.unref();
      }
    };

    const send = (message: Record<string, unknown>): boolean => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return false;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
        return true;
      } catch (error) {
        terminate(
          `could not write RPC command: ${error instanceof Error ? error.message : String(error)}`,
          1,
          "process_error",
          !promptAccepted,
        );
        return false;
      }
    };

    const sendFollowUp = (message: string): Promise<ChildFollowUpResult> => {
      const requestId = `pi-sigma-follow-up-${randomUUID()}`;
      if (!followUpChannelOpen || finished || settledEvent || child.stdin.destroyed || child.stdin.writableEnded) {
        return Promise.resolve({ requestId, queued: false, error: "child is no longer accepting follow-up messages" });
      }

      return new Promise<ChildFollowUpResult>((resolveFollowUp) => {
        const timer = setTimeout(() => {
          runGuarded("runner follow-up acknowledgement timeout", () => {
            const pending = pendingFollowUps.get(requestId);
            if (!pending) return;
            pending.reported = true;
            resolveFollowUp({
              requestId,
              queued: true,
              warning: `child did not acknowledge the queued follow-up within ${FOLLOW_UP_ACK_TIMEOUT_MS / 1_000}s`,
            });
          });
        }, FOLLOW_UP_ACK_TIMEOUT_MS);
        timer.unref();
        pendingFollowUps.set(requestId, { resolve: resolveFollowUp, timer, reported: false });
        const sent = send({
          id: requestId,
          type: "prompt",
          message: makeFollowUpPrompt(message),
          streamingBehavior: "steer",
        });
        if (!sent) {
          clearTimeout(timer);
          pendingFollowUps.delete(requestId);
          resolveFollowUp({ requestId, queued: false, error: "could not write follow-up to child RPC stdin" });
          return;
        }
        // A successfully written parent message counts as transport activity;
        // the correlated RPC response will provide the authoritative ack.
        markActivity();
        progress("parent follow-up sent; awaiting RPC acknowledgement", undefined, { force: true });
      });
    };

    const finalizeSettled = () => {
      if (settledEvent) return;
      settledEvent = true;
      closeFollowUpChannel("child has settled and closed its follow-up channel");
      progress("report finalized", undefined, { force: true });
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      if (!settleExitHandle) {
        settleExitHandle = setTimeout(() => {
          runGuarded("runner settle-exit deadline", () => {
            terminate("child did not exit after settling", 1, "settle_timeout", false);
          });
        }, CHILD_EXIT_GRACE_MS);
        settleExitHandle.unref();
      }
    };

    const sendPrompt = () => {
      if (promptSent || finished) return;
      promptSent = true;
      progress("RPC ready; sending prompt", undefined, { force: true });
      send({
        id: promptRequestId,
        type: "prompt",
        message: options.childPrompt ?? makeChildPrompt(options.role, options.prompt, options.allowedWriteRoots, options.allowedReadRoots, options.scratchRoot),
      });
    };

    const handleJson = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        appendStderr(`non-JSON child stdout: ${line}\n`);
        return;
      }
      markActivity();

      if (event.type === "response" && typeof event.id === "string" && pendingFollowUps.has(event.id)) {
        const pending = pendingFollowUps.get(event.id)!;
        pendingFollowUps.delete(event.id);
        clearTimeout(pending.timer);
        if (event.success === false) {
          const error = String(event.error ?? "child rejected follow-up prompt");
          if (!pending.reported) pending.resolve({ requestId: event.id, queued: false, error });
          if (settledWhileFollowUpPending && pendingFollowUps.size === 0 && !continuationExpected) finalizeSettled();
        } else {
          const ackedAt = new Date().toISOString();
          if (!pending.reported) pending.resolve({ requestId: event.id, queued: true, ackedAt });
          queueMicrotask(() => options.onFollowUpAcknowledged?.(event.id, ackedAt));
          if (settledWhileFollowUpPending) {
            settledWhileFollowUpPending = false;
            continuationExpected = true;
          }
          progress("parent follow-up acknowledged", undefined, { force: true });
        }
        return;
      }

      if (event.type === "response" && event.id === stateRequestId && event.command === "get_state") {
        if (event.success === false) {
          terminate(String(event.error ?? "child RPC readiness check failed"), 1, "rpc_rejected", true);
          return;
        }
        rpcReady = true;
        clearTimer(startupTimeoutHandle);
        startupTimeoutHandle = undefined;
        progress("RPC ready", undefined, { force: true });
        sendPrompt();
        return;
      }
      if (event.type === "response" && event.id === promptRequestId && event.command === "prompt") {
        if (event.success === false) {
          terminate(String(event.error ?? "child rejected prompt"), 1, "rpc_rejected", false);
          return;
        }
        promptAccepted = true;
        followUpChannelOpen = true;
        options.onFollowUpReady?.(sendFollowUp);
        progress("prompt accepted; waiting for model", undefined, { force: true });
        return;
      }

      if (event.type === "message_end" && event.message?.role === "assistant") {
        const text = extractMessageText(event.message);
        if (text.trim()) lastAssistantText = text;
        liveOutput = undefined;
        progress("assistant response complete", undefined, { force: true, liveOutput: null });
      } else if (event.type === "message_start") {
        if (event.message?.role === "assistant") {
          liveOutput = undefined;
          progress("model response started", undefined, { force: true, liveOutput: null });
        } else if (event.message?.role === "user") {
          continuationExpected = false;
          settledWhileFollowUpPending = false;
          progress("prompt persisted", undefined, { force: true });
        }
      } else if (event.type === "message_update") {
        const updateType = String(event.assistantMessageEvent?.type ?? "");
        if (updateType.startsWith("thinking_")) {
          progress("model thinking", undefined, { transient: true });
        } else if (updateType === "text_delta") {
          const delta = event.assistantMessageEvent?.delta;
          if (typeof delta === "string" && delta) {
            liveOutput = appendLiveOutputDelta(
              liveOutput,
              delta,
              new Date(lastActivityAt).toISOString(),
            );
          }
          progress("model responding", undefined, { transient: true, liveOutput });
        } else if (updateType.startsWith("text_")) {
          progress("model responding", undefined, { transient: true, liveOutput });
        } else if (updateType.startsWith("toolcall_")) {
          const toolName = event.assistantMessageEvent?.toolName;
          progress("model preparing tool", toolName ? String(toolName) : undefined, { transient: true });
        }
      } else if (event.type === "agent_start") {
        promptAccepted = true;
        continuationExpected = false;
        settledWhileFollowUpPending = false;
        notifyStarted();
        progress("agent started", undefined, { force: true });
      } else if (event.type === "agent_end") {
        progress("agent turn ended", undefined, { force: true });
      } else if (event.type === "agent_settled") {
        if (pendingFollowUps.size > 0 || continuationExpected) {
          settledWhileFollowUpPending = true;
          progress("agent settled while a parent follow-up is pending", undefined, { force: true });
        } else {
          finalizeSettled();
        }
      } else if (event.type === "tool_execution_start") {
        progress("tool running", String(event.toolName ?? "unknown"), { force: true });
      } else if (event.type === "tool_execution_update") {
        progress("tool running", String(event.toolName ?? "unknown"), { transient: true });
      } else if (event.type === "tool_execution_end") {
        progress("tool completed", String(event.toolName ?? "unknown"), { force: true });
      } else if (event.type === "auto_retry_start") {
        progress("provider retry", String(event.errorMessage ?? "transient provider error"), { force: true });
      } else if (event.type === "compaction_start") {
        progress("compacting child context", undefined, { force: true });
      } else if (event.type === "extension_error") {
        appendStderr(`extension error (${String(event.extensionPath ?? "unknown")}): ${String(event.error ?? "unknown")}\n`);
        progress("child extension error", String(event.error ?? "unknown"), { force: true });
      } else if (event.type === "extension_ui_request" && typeof event.id === "string") {
        // Child roles are non-interactive. Explicitly cancel unexpected dialogs.
        send({ type: "extension_ui_response", id: event.id, cancelled: true });
      }
    };

    const consumeStdout = (chunk: Buffer) => {
      outputBuffer += decoder.write(chunk);
      const lines = outputBuffer.split("\n");
      outputBuffer = lines.pop() ?? "";
      for (const line of lines) handleJson(line.endsWith("\r") ? line.slice(0, -1) : line);
      notifyStarted();
    };

    child.stdout.on("data", consumeStdout);
    child.stderr.on("data", (chunk: Buffer) => appendStderr(stderrDecoder.write(chunk)));
    child.stdin.on("error", (error) => {
      if (!finished && !cancelled) appendStderr(`stdin: ${error.message}\n`);
    });
    child.on("error", (error) => {
      terminate(`child process error: ${error.message}`, 1, "process_error", !promptAccepted);
    });
    child.on("close", (code, signalName) => {
      outputBuffer += decoder.end();
      if (outputBuffer.trim()) handleJson(outputBuffer);
      appendStderr(stderrDecoder.end());
      notifyStarted();
      if (!settledEvent && !cancelled && !forcedError) {
        forcedError = `child exited before settling (code ${code ?? "unknown"})`;
        forcedFailureKind = "premature_exit";
        forcedRetryable = !promptAccepted;
      }
      finish(code ?? 1, signalName);
    });

    progress("starting child process", undefined, { force: true });
    notifyStarted();
    send({ id: stateRequestId, type: "get_state" });

    const startupTimeoutMs = Math.max(
      1_000,
      Math.min(RPC_STARTUP_TIMEOUT_MS, options.timeoutSeconds * 1_000, options.idleTimeoutSeconds * 1_000),
    );
    startupTimeoutHandle = setTimeout(() => {
      runGuarded("runner startup timeout", () => {
        if (!rpcReady) terminate(`child RPC did not become ready within ${Math.ceil(startupTimeoutMs / 1_000)}s`, 1, "startup_timeout", true);
      });
    }, startupTimeoutMs);
    startupTimeoutHandle.unref();

    wallTimeoutHandle = setTimeout(() => {
      runGuarded("runner wall-clock timeout", () => {
        terminate(`child exceeded ${options.timeoutSeconds}s wall-clock timeout`, 124, "wall_timeout", false);
      });
    }, Math.max(1, options.timeoutSeconds) * 1_000);
    wallTimeoutHandle.unref();

    const idleTimeoutMs = Math.max(1, options.idleTimeoutSeconds) * 1_000;
    idleCheckHandle = setInterval(() => {
      runGuarded("runner idle check", () => {
        if (finished) return;
        const idleMs = Date.now() - lastActivityAt;
        if (idleMs >= idleTimeoutMs) {
          terminate(`child produced no valid RPC activity for ${options.idleTimeoutSeconds}s`, 124, "idle_timeout", false);
        }
      });
    }, Math.max(250, Math.min(1_000, Math.floor(idleTimeoutMs / 4))));
    idleCheckHandle.unref();

    heartbeatHandle = setInterval(() => {
      runGuarded("runner heartbeat", () => {
        if (finished) return;
        const idleSeconds = Math.max(0, Math.floor((Date.now() - lastActivityAt) / 1_000));
        progress(currentPhase, `last RPC activity ${idleSeconds}s ago`, { force: true, transient: true });
      });
    }, RPC_HEARTBEAT_MS);
    heartbeatHandle.unref();

    abortHandler = () => {
      if (finished) return;
      cancelled = true;
      closeFollowUpChannel("child was cancelled by parent");
      forcedError = "cancelled by parent";
      forcedExitCode = 130;
      forcedRetryable = false;
      clearTimer(settleExitHandle);
      settleExitHandle = undefined;
      killProcessTree();
      if (!forceFinishHandle) {
        forceFinishHandle = setTimeout(() => runGuarded("runner force-finish after abort", () => finish(130)), CHILD_EXIT_GRACE_MS);
        forceFinishHandle.unref();
      }
    };
    if (options.signal.aborted) abortHandler();
    else options.signal.addEventListener("abort", abortHandler, { once: true });
  });
}

function resolvePiSpawn(): { command: string; prefixArgs: string[] } {
  const explicitCliEntry = process.env.PI_SIGMA_CLI_ENTRY?.trim();
  if (explicitCliEntry) return { command: process.execPath, prefixArgs: [explicitCliEntry] };
  const isNode = /[\\/]node(?:\.exe)?$/i.test(process.execPath);
  if (isNode && process.argv[1]) return { command: process.execPath, prefixArgs: [process.argv[1]] };
  return { command: "pi", prefixArgs: [] };
}

function extractMessageText(message: any): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => String(part.text ?? ""))
    .join("\n");
}

export function sanitizeChildDiagnostic(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0 && !EXPECTED_NEW_SESSION_WARNING.test(line.trim()))
    .join("\n");
}

function extractSecurityWarnings(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith(SECURITY_WARNING_PREFIX))
    .map((line) => line.slice(SECURITY_WARNING_PREFIX.length).trim())
    .filter(Boolean);
}

export function findSessionFile(sessionDir: string, sessionId: string): string | undefined {
  try {
    for (const name of readdirSync(sessionDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(sessionDir, name);
      try {
        const prefix = readFileSync(path, "utf8").slice(0, 4096);
        const first = prefix.split(/\r?\n/, 1)[0];
        const header = JSON.parse(first) as { type?: string; id?: string };
        if (header.type === "session" && header.id === sessionId) return resolve(path);
      } catch {
        // Ignore a file being concurrently written or a malformed legacy file.
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
