import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import { executableOnPath } from "../../../sigma/command.ts";
import { ensureDirectoryWithoutSymlinks, safeTempRoot, WorkspacePolicyError } from "../../../sigma/path-policy.ts";
import { registerGate } from "../../gate/extension.ts";
import { GATE_NPM_SHELL, prepareGuardedNpm } from "../../gate/npm-shell.ts";
import { validateExecRequest } from "./exec-policy.ts";
import { matchesChildProcess, processPresence, readProcessStartTime } from "../../../sigma/process-identity.ts";
export { readProcessStartTime };

/**
 * `run` — a verification-only command tool for fixer children (D19).
 *
 * A fixer that cannot execute anything cannot honor "prove it works", so it
 * silently ships unverified code. This closes that gap without handing out a
 * shell: the argv is validated by `exec-policy.ts` (allowlisted programs,
 * read-only git, no nested agents, nothing that moves the human's screen) and
 * spawned with `shell: false`, so shell metacharacters are literal arguments.
 */

const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 1800;
const KILL_GRACE_MS = 5_000;
const PIPE_DRAIN_MS = 1_500;
const PROGRESS_UPDATE_MS = 250;
const OUTPUT_MAX_CHARS = 20_000;
const windows = process.platform === "win32";
const RUN_ENV_PASSTHROUGH = new Set(["PATH", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TZ", "CI"]);
const CREDENTIAL_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH/i;
let resolvedRunHome: string | undefined;

/** Resolve and create the private HOME once; no command sees the operator's HOME. */
export function runHome(): string {
  if (!resolvedRunHome) {
    const scratchRoot = process.env.PI_SIGMA_SCRATCH_ROOT?.trim();
    resolvedRunHome = scratchRoot
      ? resolve(scratchRoot, "run-home")
      : mkdtempSync(join(safeTempRoot(), "pi-sigma-run-home-"));
  }
  // Re-check on every spawn: a long-lived pi process can outlive task cleanup.
  ensureDirectoryWithoutSymlinks(resolvedRunHome);
  ensureDirectoryWithoutSymlinks(join(resolvedRunHome, ".npm"));
  if (!windows) for (const directory of [resolvedRunHome, join(resolvedRunHome, ".npm")]) chmodSync(directory, 0o700);
  return resolvedRunHome;
}

/**
 * The private TMPDIR, a *sibling* of the private HOME rather than `$HOME/tmp`.
 *
 * `safeTempRoot()` refuses a temp root nested inside `homedir()`, so putting
 * TMPDIR under the scratch HOME made this repository's own suite unable to run
 * from the hardened `run` (measured: `system temp directory resolves inside ~`).
 * A sibling keeps both invariants: temp stays inside task scratch, and temp is
 * not inside the child's home.
 */
export function runTmp(home = runHome()): string {
  const tmp = `${home}-tmp`;
  ensureDirectoryWithoutSymlinks(tmp);
  if (!windows) chmodSync(tmp, 0o700);
  return tmp;
}

/** Build a fail-closed child environment from the parent at spawn time. */
export function buildRunEnvironment(home = runHome(), program?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const key = windows ? name.toUpperCase() : name;
    if (value !== undefined && (RUN_ENV_PASSTHROUGH.has(key) || key.startsWith("LC_"))) env[key] = value;
  }

  const rawAllow = process.env.PI_SIGMA_RUN_ENV_ALLOW?.trim();
  if (rawAllow) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawAllow);
    } catch (error) {
      throw new WorkspacePolicyError(`PI_SIGMA_RUN_ENV_ALLOW is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(parsed)) throw new WorkspacePolicyError("PI_SIGMA_RUN_ENV_ALLOW must be a JSON array of variable names");
    for (const item of parsed) {
      if (typeof item !== "string" || !item.trim()) {
        throw new WorkspacePolicyError("PI_SIGMA_RUN_ENV_ALLOW must contain only non-empty string variable names");
      }
      if (CREDENTIAL_ENV_NAME.test(item)) {
        throw new WorkspacePolicyError(`PI_SIGMA_RUN_ENV_ALLOW refuses credential-like variable name: ${item}`);
      }
      if (process.env[item] === undefined) {
        throw new WorkspacePolicyError(`PI_SIGMA_RUN_ENV_ALLOW variable is not present in the parent environment: ${item}`);
      }
      env[windows ? item.toUpperCase() : item] = process.env[item];
    }
  }

  const tmp = runTmp(home);
  const fixed: NodeJS.ProcessEnv = {
    ...(windows ? {
      SYSTEMROOT: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      TEMP: tmp, TMP: tmp,
    } : {}),
    HOME: home,
    TMPDIR: tmp,
    npm_config_cache: join(home, ".npm"),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_update_notifier: "false",
    ...herdrClientEnv(program),
  };
  // Win32 treats names case-insensitively. Do not let an allowed spelling
  // override a private path when Node deduplicates keys before spawning.
  if (windows) for (const name of Object.keys(fixed)) delete env[name.toUpperCase()];
  return { ...env, ...fixed };
}

/**
 * The one herdr variable the sandbox has to give back for `herdr` reads to work.
 *
 * herdr's client resolves its socket from `HERDR_SOCKET_PATH` (the pane inherits
 * it from the session that launched it), so under the sandbox HOME it looks in
 * `<scratch>/run-home/.config/herdr/herdr.sock` instead and every allowlisted
 * read dies with `server_not_running` (measured 2026-09-10: `herdr agent list`
 * from a fixer child). Forwarding it is scoped to the herdr program itself, so
 * no `npm test` / `node` invocation inherits a handle it never had — and hiding
 * it would buy nothing anyway, because the absolute socket path is derivable
 * from `PI_SIGMA_HOME`; what keeps a child read-only here is the argv allowlist
 * (no `tab close`, no pane commands, no nested agents), not an unreachable socket.
 */
function herdrClientEnv(program: string | undefined): NodeJS.ProcessEnv {
  if (program !== "herdr") return {};
  const socketPath = process.env.HERDR_SOCKET_PATH?.trim();
  return socketPath ? { HERDR_SOCKET_PATH: socketPath } : {};
}

export interface TrackedProcess {
  pid: number;
  startTime: string;
}

/**
 * A bounded equivalent of `capOutput(text)`: retain enough for its head/tail
 * rendering while a command runs, instead of retaining an unbounded transcript
 * and capping only after the child exits.
 */
class BoundedOutput {
  private readonly maxChars: number;
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head = "";
  private tail = "";
  private totalChars = 0;

  constructor(maxChars = OUTPUT_MAX_CHARS) {
    this.maxChars = maxChars;
    this.headLimit = Math.floor(maxChars * 0.6);
    this.tailLimit = maxChars - this.headLimit;
  }

  append(text: string): void {
    if (!text) return;
    this.totalChars += text.length;
    if (this.head.length < this.headLimit) this.head += text.slice(0, this.headLimit - this.head.length);
    this.tail = (this.tail + text).slice(-this.maxChars);
  }

  result(): { text: string; truncated: boolean } {
    if (this.totalChars <= this.maxChars) return { text: this.tail, truncated: false };
    return {
      text: `${this.head}\n\n[... ${this.totalChars - this.maxChars} chars elided ...]\n\n${this.tail.slice(-this.tailLimit)}`,
      truncated: true,
    };
  }

  get hasOutput(): boolean {
    return this.totalChars > 0;
  }
}

/** Signal only a process whose pid and kernel start time still match. */
export function reapTracked(
  snapshot: Iterable<TrackedProcess>,
  signal: NodeJS.Signals,
  deps: {
    readStartTime?: (pid: number) => string | undefined;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  } = {},
): void {
  const readStartTime = deps.readStartTime ?? readProcessStartTime;
  const kill = deps.kill ?? process.kill.bind(process);
  for (const tracked of snapshot) {
    try {
      if (!matchesChildProcess(tracked.pid, tracked.startTime, readStartTime)) continue;
      kill(tracked.pid, signal);
    } catch {
      /* gone, inaccessible, or already reaped */
    }
  }
}

/** Linux-only supplement for descendants that deliberately call setsid(). */
function descendantPids(rootPid: number): number[] {
  const found: number[] = [];
  const pending = [rootPid];
  for (let parent = pending.shift(); parent !== undefined; parent = pending.shift()) {
    try {
      const children = readFileSync(`/proc/${parent}/task/${parent}/children`, "utf8")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number);
      found.push(...children);
      pending.push(...children);
    } catch {
      // Non-Linux hosts and processes racing with traversal simply use pgid.
    }
  }
  return found;
}

const parameters = Type.Object({
  command: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    maxItems: 32,
    description:
      'Pass an argv array. Allowed programs include '
      + (windows ? "" : '["npm","test"], ["npm","run",<any package.json script>], ')
      + '["node",<workspace .ts/.js, no flags>], read-only git (status/diff/log/show/… incl. --check/--cached and count flags like -3), ["pkg-config",…] and ["shellcheck",…] (read-only), and herdr reads (status, tab/pane/agent list|get, pane read)',
  }),
  timeoutSeconds: Type.Optional(Type.Number({ description: `Wall limit, default ${DEFAULT_TIMEOUT_SECONDS}s, max ${MAX_TIMEOUT_SECONDS}s` })),
});

/**
 * The single result shape of `run`. Both branches (blocked / executed) must
 * return exactly this, or pi's `AgentTool` generic infers a union of two
 * different `details` objects and the tool no longer type-checks — tsc caught
 * that as an assignment failure on the whole `execute`. One shape also means a
 * consumer never has to guess which keys exist.
 */
interface ExecDetails {
  status: string;
  reason?: string;
  // readonly, because that is what the policy layer hands back (`ExecDecision`)
  // — widening it here would only hide the real shape from consumers.
  requested?: readonly string[];
  argv?: readonly string[];
  exitCode?: number | null;
  // a signal *name* (`SIGTERM`, …), not a number: this comes from the spawned
  // child's exit, and tsc caught me guessing.
  signal?: string | null;
  durationMs?: number;
  timedOut?: boolean;
  aborted?: boolean;
  truncated?: boolean;
  spawnError?: string;
}

export const runTool = defineTool({
  name: "run",
  label: "Run Verification Command",
  description:
    "Run a workspace Node script or an allowlisted read-only command and return its exit code and output. "
    + (windows ? "Guarded npm requires Linux. " : "Guarded npm test and package scripts are also available. ")
    + "Pass argv only. No writes to git state or spawning agents.",
  parameters,
  async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<{ content: Array<{ type: "text"; text: string }>; details: ExecDetails }> {
    // Verify the same tree the file tools edit. `process.cwd()` only happened to
    // agree with the session cwd while the pane started in workspaceRoot; once
    // they diverge a fixer reports "verified" about files it never touched.
    const context = { cwd: ctx?.cwd || process.cwd() };
    const decision = validateExecRequest(params.command, context);
    if (!decision.ok || !decision.argv) {
      return {
        content: [
          {
            type: "text",
            text: `Pi Sigma blocked this command: ${decision.reason}`,
          },
        ],
        details: { status: "blocked", reason: decision.reason, requested: params.command },
      };
    }

    const timeoutSeconds = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(1, Math.floor(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)),
    );
    const [program, ...args] = decision.argv as [string, ...string[]];
    const cancelledBeforeLaunch = () => ({
      content: [{ type: "text" as const, text: "Verification cancelled before launch." }],
      details: { status: "aborted", aborted: true, argv: decision.argv },
    });
    let launchArgs = args;
    let executable = program;
    let childEnv: NodeJS.ProcessEnv;
    try {
      if (signal?.aborted) return cancelledBeforeLaunch();
      childEnv = buildRunEnvironment(runHome(), program);
      if (program === "npm") {
        if (signal?.aborted) return cancelledBeforeLaunch();
        const guarded = await prepareGuardedNpm(GATE_NPM_SHELL, context.cwd, childEnv, signal);
        if (signal?.aborted) return cancelledBeforeLaunch();
        launchArgs = [guarded.option, ...args];
        childEnv = guarded.env;
      } else if (windows) {
        // Win32's default search also checks cwd. Never run a workspace-local
        // git.exe (or a cmd shim) in place of the allowlisted program.
        const path = program === "node" ? process.execPath : executableOnPath(program, childEnv.PATH);
        if (!path) throw new WorkspacePolicyError(`${program}.exe was not found on PATH`);
        executable = path;
      }
    } catch (error) {
      if (!(error instanceof WorkspacePolicyError)) throw error;
      if (program === "npm" && signal?.aborted) return cancelledBeforeLaunch();
      return {
        content: [{ type: "text", text: `Pi Sigma blocked this command: ${error.message}` }],
        details: { status: "blocked", reason: error.message, requested: params.command },
      };
    }
    const startedAt = Date.now();

    const stdout = new BoundedOutput();
    const stderr = new BoundedOutput();
    let outputIncomplete = false;
    const render = (status: string, durationMs: number, outcome?: { code: number | null; signal: NodeJS.Signals | null; spawnError?: string }) => {
      const cappedStdout = stdout.result();
      const cappedStderr = stderr.result();
      const running = status === "running";
      const header = [
        `$ ${decision.argv.join(" ")}`,
        running
          ? `status=running elapsed=${Math.round(durationMs / 1000)}s ${stdout.hasOutput || stderr.hasOutput ? "output received" : "no output yet (process is still running)"}`
          : `status=${status} exit=${outcome?.code ?? "null"} signal=${outcome?.signal ?? "none"} ${Math.round(durationMs / 1000)}s`,
        "",
      ].join("\n");
      const body = [
        cappedStdout.text.trim() ? `# stdout\n${cappedStdout.text}` : "",
        cappedStderr.text.trim() ? `# stderr\n${cappedStderr.text}` : "",
        outputIncomplete ? "# output truncated\nA background process kept an output pipe open after command exit." : "",
        outcome?.spawnError ? `# spawn error\n${outcome.spawnError}` : "",
      ].filter(Boolean).join("\n\n");
      return { text: `${header}${body || (running ? "(status update; no process output yet)" : "(no output)")}`, cappedStdout, cappedStderr };
    };

    const outcome = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      aborted: boolean;
      spawnError?: string;
    }>((resolvePromise) => {
      const child = spawn(executable, launchArgs, {
        cwd: context.cwd,
        shell: false,
        detached: !windows,
        windowsHide: true,
        env: childEnv,
      });
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let reaping = false;
      let drainTimer: NodeJS.Timeout | undefined;
      const knownDescendants = new Map<number, TrackedProcess>();
      const emitRunning = () => {
        if (settled) return;
        const durationMs = Date.now() - startedAt;
        const rendered = render("running", durationMs);
        // This is Pi's partial-result channel, not process output forwarding:
        // all process text remains labelled stdout/stderr in the snapshot.
        onUpdate?.({
          content: [{ type: "text", text: rendered.text }],
          details: {
            status: "running",
            argv: decision.argv,
            durationMs,
            truncated: rendered.cappedStdout.truncated || rendered.cappedStderr.truncated,
          },
        });
      };
      const progressTimer = setInterval(emitRunning, PROGRESS_UPDATE_MS);
      progressTimer.unref();
      const descendantTracker = process.platform === "linux" ? setInterval(() => {
        if (!child.pid) return;
        for (const pid of descendantPids(child.pid)) {
          if (knownDescendants.has(pid)) continue;
          const startTime = readProcessStartTime(pid);
          if (startTime) knownDescendants.set(pid, { pid, startTime });
        }
      }, 50) : undefined;
      descendantTracker?.unref();

      const leaderRunning = () => child.exitCode === null && child.signalCode === null;
      const killGroup = (killSignal: NodeJS.Signals, signalGroup = true) => {
        let groupKilled = false;
        // A group can outlive its leader. Once the leader has been reaped,
        // a process at that PID would be a different owner.
        if (signalGroup && child.pid && (leaderRunning() || processPresence(child.pid) === "absent")) {
          try {
            process.kill(-child.pid, killSignal);
            groupKilled = true;
          } catch {
            // ESRCH and all other failures fall back to the direct child.
          }
        }
        if (!groupKilled && leaderRunning()) {
          try {
            child.kill(killSignal);
          } catch {
            /* already gone */
          }
        }
        // A descendant can create a new session and escape the inherited pgid.
        // Match procfs start time before every signal so PID reuse cannot target
        // an unrelated process that appeared after the descendant exited.
        reapTracked(knownDescendants.values(), killSignal);
        return groupKilled;
      };

      const reapGroup = () => {
        if (reaping) return;
        reaping = true;
        if (windows) {
          // There is no POSIX process group on Windows. Only signal the
          // live child by its handle, never a historical PID or negative PID.
          if (leaderRunning()) child.kill();
          child.stdout.destroy();
          child.stderr.destroy();
          return;
        }
        const groupFound = killGroup("SIGTERM");
        // Never retry a missing process group by number after the grace period.
        if (groupFound || leaderRunning() || knownDescendants.size) {
          setTimeout(() => killGroup("SIGKILL", groupFound), KILL_GRACE_MS).unref();
        }
      };

      const settle = (code: number | null, sig: NodeJS.Signals | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        // Flush only decoded trailing bytes into the final result. Never emit a
        // post-settle partial update, so a timeout/abort cannot repaint success.
        stdout.append(stdoutDecoder.end());
        stderr.append(stderrDecoder.end());
        clearTimeout(timer);
        clearTimeout(drainTimer);
        clearInterval(progressTimer);
        clearInterval(descendantTracker);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise({ code, signal: sig, timedOut, aborted, spawnError });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        reapGroup();
      }, timeoutSeconds * 1000);

      const onAbort = () => {
        if (reaping) return;
        clearTimeout(timer);
        aborted = true;
        reapGroup();
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout.on("data", (chunk: Buffer) => {
        if (!settled) stdout.append(stdoutDecoder.write(chunk));
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (!settled) stderr.append(stderrDecoder.write(chunk));
      });
      // Give the user immediate positive feedback even before the first stream
      // chunk. Subsequent cumulative snapshots are capped and throttled above.
      emitRunning();
      child.on("error", (error) => settle(null, null, error.message));
      if (!windows) child.once("exit", () => {
        // A background process can inherit stdout/stderr and hold 'close'
        // indefinitely. Stop the command clock at exit, then drain the pipes.
        clearTimeout(timer);
        clearInterval(descendantTracker);
        reapGroup();
        drainTimer = setTimeout(() => {
          outputIncomplete = !child.stdout.readableEnded || !child.stderr.readableEnded;
          child.stdout.destroy();
          child.stderr.destroy();
        }, KILL_GRACE_MS + PIPE_DRAIN_MS);
        drainTimer.unref();
      });
      child.once("close", (code, sig) => settle(code, sig));
    });

    const durationMs = Date.now() - startedAt;
    const cappedStdout = stdout.result();
    const cappedStderr = stderr.result();
    const status = outcome.spawnError
      ? "spawn_failed"
      : outcome.timedOut
        ? "timeout"
        : outcome.aborted
          ? "aborted"
          : outcome.code === 0
            ? "passed"
            : "failed";

    const rendered = render(status, durationMs, outcome);

    return {
      content: [{ type: "text", text: rendered.text }],
      details: {
        status,
        argv: decision.argv,
        exitCode: outcome.code,
        signal: outcome.signal,
        durationMs,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        truncated: outputIncomplete || cappedStdout.truncated || cappedStderr.truncated,
        spawnError: outcome.spawnError,
      },
    };
  },
});

export default function registerFixerExec(pi: ExtensionAPI): void {
  // Defense in depth: the allowlist lives here as well as in the tool policy, so
  // a mis-wired `--tools` list cannot hand this tool to another role.
  if (process.env.PI_SIGMA_ROLE !== "fixer") return;
  registerGate(pi, "fixer");
  pi.registerTool(runTool);
}
