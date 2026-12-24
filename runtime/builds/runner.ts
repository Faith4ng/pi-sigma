/** Runs inside the build's private tmux session, not inside the Pi process. */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, realpathSync, watch, type WriteStream } from "node:fs";
import { resolve } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bindRunnerHerdr, finishBuildView, tmuxCommand } from "./terminal.ts";
import {
  cancellationRequested, claimBuildStart, jobKind, logPath, readBuildJson, readJob, sessionName, writeBuildJson,
  type BuildJob, type BuildOutcome, type BuildResult,
} from "./store.ts";

const exec = promisify(execFile);
const SELF = fileURLToPath(import.meta.url);
const DEFAULT_STOP_GRACE_MS = 1_000;
const DRAIN_GRACE_MS = 1_500;

type StopReason = "timed_out" | "cancelled";
interface ExitEvidence {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  launchError?: string;
}

function stopReason(dir: string, job: BuildJob): StopReason | undefined {
  if (Date.now() >= job.deadlineAt) return "timed_out";
  if (cancellationRequested(dir)) return "cancelled";
  return undefined;
}

/**
 * The group leader stays alive after the command reports exit, so the
 * supervisor can signal the exact group without addressing a recycled pgid.
 * No tmux/Herdr UI owns this pipe; an unexpected supervisor exit closes it.
 */
function runCommandInGroup(dir: string): void {
  if (!process.send || !process.connected) throw new Error("Build process group requires its supervisor");
  process.on("SIGTERM", () => { /* supervisor reaps the group after the grace period */ });
  process.once("disconnect", () => process.kill(-process.pid, "SIGKILL"));
  const send = (evidence: ExitEvidence) => process.send?.(evidence);
  const job = readJob(dir);
  if (stopReason(dir, job)) {
    send({ exitCode: null, signal: null, launchError: "Deadline or cancellation arrived before the command started" });
    return;
  }
  if (realpathSync(job.cwd) !== job.cwd) throw new Error("The authorized build cwd changed before execution");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("HERDR_") || key.startsWith("PI_SIGMA_")) delete env[key];
  const [program, ...args] = job.argv;
  const child = spawn(program, args, { cwd: job.cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  child.once("error", (error: NodeJS.ErrnoException) => send({
    exitCode: null, signal: null, launchError: `Could not start the build command (${error.code ?? "unknown error"})`,
  }));
  child.once("exit", (exitCode, signal) => send({ exitCode, signal }));
}

async function executeBuild(dir: string, job: BuildJob, log: WriteStream): Promise<Pick<BuildResult, "outcome" | "exitCode" | "signal" | "note"> & { drained: boolean }> {
  const earlyStop = stopReason(dir, job);
  if (earlyStop) return { outcome: earlyStop, exitCode: null, signal: null, drained: true, note: "Command was not started" };
  const killGraceMs = Number.isInteger(job.stopGraceMs) && (job.stopGraceMs ?? -1) >= 0
    ? job.stopGraceMs! : DEFAULT_STOP_GRACE_MS;
  let evaluateStop = () => {};
  const cancelWatch = watch(dir, { persistent: false }, (_event, file) => {
    if (!file || file === "cancel.json") evaluateStop();
  });
  cancelWatch.on("error", () => process.stderr.write("\n[sigma build] Cancellation watch unavailable; the deadline still applies.\n"));
  try {
    return await new Promise((settle) => {
      // The detached process group is for targeted TERM/KILL, not for escaping
      // the runner: it is supervised by the original deadline and the IPC pipe.
      const group = spawn(process.execPath, [SELF, "--group", dir], { detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
      group.stdout!.pipe(process.stdout, { end: false });
      group.stderr!.pipe(process.stderr, { end: false });
      group.stdout!.pipe(log, { end: false });
      group.stderr!.pipe(log, { end: false });

      let result: ExitEvidence | undefined;
      let stopped: StopReason | undefined;
      let exited = false;
      let drained = true;
      let groupError: string | undefined;
      let force: NodeJS.Timeout | undefined;
      let drain: NodeJS.Timeout | undefined;

      const killGroup = (sig: NodeJS.Signals) => {
        if (!group.pid || exited) return;
        try {
          process.kill(-group.pid, sig);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") groupError = `Could not signal the managed process group (${sig})`;
        }
      };
      evaluateStop = () => {
        if (exited || result || stopped) return;
        stopped = stopReason(dir, job);
        if (!stopped) return;
        killGroup("SIGTERM");
        force = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
      };
      const deadline = setTimeout(() => {
        if (exited || result || stopped) return;
        // A relative timer cannot be extended by wall-clock corrections.
        stopped = "timed_out";
        killGroup("SIGTERM");
        force = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
      }, Math.max(1, job.deadlineAt - Date.now()));
      group.once("message", (evidence: ExitEvidence) => {
        result = evidence;
        // The actual command already exited. Reap the guard and any inherited
        // group members before declaring the run finished.
        killGroup("SIGKILL");
      });
      group.once("error", (error: NodeJS.ErrnoException) => {
        groupError = `Could not start the managed process group (${error.code ?? "unknown error"})`;
      });
      group.once("exit", () => {
        exited = true;
        clearTimeout(force);
        // An unexpected descendant outside the process group could keep a
        // pipe open. Do not wait forever or claim that the log is complete.
        drain = setTimeout(() => {
          drained = false;
          group.stdout!.destroy();
          group.stderr!.destroy();
        }, DRAIN_GRACE_MS);
      });
      group.once("close", () => {
        exited = true;
        clearTimeout(deadline);
        clearTimeout(force);
        clearTimeout(drain);
        const outcome: BuildOutcome = groupError ? "unknown" : stopped ?? (result?.launchError ? "not_started"
          : !result ? "unknown" : result.exitCode === 0 ? "succeeded" : "failed");
        settle({
          outcome, drained, exitCode: result?.exitCode ?? null, signal: result?.signal ?? null,
          note: groupError ?? result?.launchError ?? (outcome === "unknown" ? "The process group exited without a command result" : undefined),
        });
      });
      evaluateStop(); // Close the race between reading the cancel file and arming the watch.
    });
  } finally {
    cancelWatch.close();
  }
}

async function gitValue(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", ["rev-parse", ...args], { cwd, timeout: 1_000, maxBuffer: 4096 });
    return stdout.trim().replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 120) || "n/a";
  } catch {
    return "n/a";
  }
}

async function runBuild(dir: string): Promise<void> {
  const job = readJob(dir);
  if (readBuildJson<BuildResult>(dir, "result.json")) throw new Error("This build already has a result");
  const { startedAt } = claimBuildStart(dir);
  bindRunnerHerdr(job);
  // A fresh Herdr login shell can have a different PATH from the calling Pi.
  // Keep the caller's command lookup without exporting its other variables.
  if (typeof job.path === "string") process.env.PATH = job.path;
  const log = createWriteStream(logPath(dir), { flags: "wx", mode: 0o600, flush: true });
  const logFinished = finished(log, { cleanup: true }).then(() => true, () => false);
  const print = (text: string) => {
    process.stdout.write(text);
    if (!log.destroyed) log.write(text);
  };
  let execution: Awaited<ReturnType<typeof executeBuild>>;
  let mayHaveStarted = false;
  try {
    await once(log, "open");
    // Preserve the output in the pane if the user is looking at it when the
    // runner exits. tmux only destroys the session when unattached *after* the job.
    await tmuxCommand(job, dir, "set-option", "-w", "-t", `${sessionName(job)}:`, "remain-on-exit", "on");
    const [branch, head] = await Promise.all([gitValue(job.cwd, "--abbrev-ref", "HEAD"), gitValue(job.cwd, "HEAD")]);
    print(`[sigma ${jobKind(job)}] ${job.id}\nStart: ${new Date(startedAt).toISOString()} · branch: ${branch} · HEAD: ${head}\n`);
    // Use an explicit pane target in the private session so tmux handles wheel events in its scrollback.
    await tmuxCommand(job, dir, "set-option", "-t", `=${sessionName(job)}:`, "mouse", "on").catch((error) => {
      const note = String(error instanceof Error ? error.message : error).trim().replace(/\s+/g, " ").slice(0, 300);
      print(`[sigma ${jobKind(job)}] Could not enable mouse scrolling: ${note}\n`);
    });
    mayHaveStarted = true;
    execution = await executeBuild(dir, job, log);
  } catch (error) {
    execution = { outcome: mayHaveStarted ? "unknown" : "not_started", exitCode: null, signal: null, drained: !mayHaveStarted,
      note: String(error instanceof Error ? error.message : error).slice(0, 500) };
  }
  const finishedAt = Date.now();
  print(`\n[sigma ${jobKind(job)}] ${execution.outcome} · exit: ${execution.exitCode ?? "unknown"} · signal: ${execution.signal ?? "none"}\n`
    + `End: ${new Date(finishedAt).toISOString()}${execution.note ? ` · ${execution.note}` : ""}\n`);
  if (!log.destroyed) log.end();
  const { drained, ...evidence } = execution;
  const result: BuildResult = { ...evidence, startedAt, finishedAt, logSaved: await logFinished && drained };
  writeBuildJson(dir, "result.json", result);
  try {
    writeBuildJson(dir, "view-result.json", { state: await finishBuildView(dir, job, result) });
  } catch (error) {
    const note = String(error instanceof Error ? error.message : error).slice(0, 300);
    process.stderr.write(`[sigma ${jobKind(job)}] View cleanup: ${note}\n`);
    try { writeBuildJson(dir, "view-result.json", { state: "unconfirmed", note }); } catch { /* result.json is independent */ }
  } finally {
    if (result.logSaved && result.outcome !== "unknown") {
      // If the view is kept, this removes its finished tmux session once the
      // human closes it. During execution, closing the view has no such effect.
      await tmuxCommand(job, dir, "set-option", "-t", sessionName(job), "destroy-unattached", "on").catch(() => {});
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  if (process.argv[2] === "--group") runCommandInGroup(process.argv[3]);
  else runBuild(process.argv[2]).catch((error) => {
    process.stderr.write(`[sigma] Could not finalize this run: ${String(error instanceof Error ? error.message : error).slice(0, 500)}\n`);
    process.exitCode = 1;
  });
}
