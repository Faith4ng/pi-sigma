import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureDirectoryWithoutSymlinks, safeTempRoot, WorkspacePolicyError } from "../path-policy.ts";
import { capOutput, validateExecRequest } from "./exec-policy.ts";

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
  for (const directory of [resolvedRunHome, join(resolvedRunHome, ".npm")]) chmodSync(directory, 0o700);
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
  chmodSync(tmp, 0o700);
  return tmp;
}

/** Build a fail-closed child environment from the parent at spawn time. */
export function buildRunEnvironment(home = runHome(), program?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (RUN_ENV_PASSTHROUGH.has(name) || name.startsWith("LC_"))) env[name] = value;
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
      env[item] = process.env[item];
    }
  }

  return {
    ...env,
    HOME: home,
    TMPDIR: runTmp(home),
    npm_config_cache: join(home, ".npm"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_update_notifier: "false",
    ...herdrClientEnv(program),
  };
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

/** Read field 22 from procfs stat without being confused by spaces/parens in comm. */
export function readProcessStartTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commEnd = stat.lastIndexOf(")");
    if (commEnd < 0) return undefined;
    // The suffix starts at field 3 (`state`), so field 22 is suffix index 19.
    return stat.slice(commEnd + 1).trim().split(/\s+/)[19] || undefined;
  } catch {
    return undefined;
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
      if (readStartTime(tracked.pid) !== tracked.startTime) continue;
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
      'argv array, never a shell string. Allowed programs: ["npm","test"], ["npm","run",<any package.json script>], ["node",<workspace .ts/.js, no flags>], read-only git (status/diff/log/show/… incl. --check/--cached and count flags like -3), ["pkg-config",…] and ["shellcheck",…] (read-only), and herdr reads (status, tab/pane/agent list|get, pane read)',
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
    "Run one allowlisted verification command (npm test, a repo probe/verify script, read-only git, or herdr status reads) and return its exit code and output. Not a shell: argv only, allowlisted programs, no writes to git state, no spawning agents.",
  parameters,
  async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<{ content: Array<{ type: "text"; text: string }>; details: ExecDetails }> {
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
    let childEnv: NodeJS.ProcessEnv;
    try {
      childEnv = buildRunEnvironment(runHome(), program);
    } catch (error) {
      if (!(error instanceof WorkspacePolicyError)) throw error;
      return {
        content: [{ type: "text", text: `Pi Sigma blocked this command: ${error.message}` }],
        details: { status: "blocked", reason: error.message, requested: params.command },
      };
    }
    const startedAt = Date.now();

    const outcome = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      aborted: boolean;
      spawnError?: string;
    }>((resolvePromise) => {
      const child = spawn(program, args, {
        cwd: context.cwd,
        shell: false,
        detached: true,
        env: childEnv,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let settled = false;
      const knownDescendants = new Map<number, TrackedProcess>();
      const descendantTracker = setInterval(() => {
        if (!child.pid) return;
        for (const pid of descendantPids(child.pid)) {
          if (knownDescendants.has(pid)) continue;
          const startTime = readProcessStartTime(pid);
          if (startTime) knownDescendants.set(pid, { pid, startTime });
        }
      }, 50);
      descendantTracker.unref();

      const killGroup = (killSignal: NodeJS.Signals) => {
        let groupKilled = false;
        if (child.pid) {
          try {
            process.kill(-child.pid, killSignal);
            groupKilled = true;
          } catch {
            // ESRCH and all other failures fall back to the direct child.
          }
        }
        if (!groupKilled) {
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
      };

      const reapGroup = () => {
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
      };

      const settle = (code: number | null, sig: NodeJS.Signals | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(descendantTracker);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise({ code, signal: sig, stdout, stderr, timedOut, aborted, spawnError });
      };

      const escalate = () => reapGroup();

      const timer = setTimeout(() => {
        timedOut = true;
        escalate();
      }, timeoutSeconds * 1000);

      const onAbort = () => {
        aborted = true;
        escalate();
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", (error) => settle(null, null, error.message));
      child.on("close", (code, sig) => {
        // A pgid survives its leader. Reap immediately so a script cannot leave
        // background work behind; PID reuse is possible in theory, but this kill
        // happens synchronously with close and therefore minimizes that window.
        reapGroup();
        settle(code, sig);
      });
    });

    const durationMs = Date.now() - startedAt;
    const cappedStdout = capOutput(outcome.stdout);
    const cappedStderr = capOutput(outcome.stderr);
    const status = outcome.spawnError
      ? "spawn_failed"
      : outcome.timedOut
        ? "timeout"
        : outcome.aborted
          ? "aborted"
          : outcome.code === 0
            ? "passed"
            : "failed";

    const header = [
      `$ ${decision.argv.join(" ")}`,
      `status=${status} exit=${outcome.code ?? "null"} signal=${outcome.signal ?? "none"} ${Math.round(durationMs / 1000)}s`,
      "",
    ].join("\n");
    const body = [
      cappedStdout.text.trim() ? `# stdout\n${cappedStdout.text}` : "",
      cappedStderr.text.trim() ? `# stderr\n${cappedStderr.text}` : "",
      outcome.spawnError ? `# spawn error\n${outcome.spawnError}` : "",
    ].filter(Boolean).join("\n\n");

    return {
      content: [{ type: "text", text: `${header}${body || "(no output)"}` }],
      details: {
        status,
        argv: decision.argv,
        exitCode: outcome.code,
        signal: outcome.signal,
        durationMs,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        truncated: cappedStdout.truncated || cappedStderr.truncated,
        spawnError: outcome.spawnError,
      },
    };
  },
});

export default function registerFixerExec(pi: ExtensionAPI): void {
  // Defense in depth: the allowlist lives here as well as in the tool policy, so
  // a mis-wired `--tools` list cannot hand this tool to another role.
  if (process.env.PI_SIGMA_ROLE !== "fixer") return;
  pi.registerTool(runTool);
}
