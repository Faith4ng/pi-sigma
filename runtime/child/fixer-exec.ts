import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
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

const parameters = Type.Object({
  command: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    maxItems: 32,
    description:
      'argv array, never a shell string. Allowed programs: ["npm","test"], ["npm","run",<any package.json script>], ["node",<workspace .ts/.js, no flags>], read-only git (status/diff/log/show/… incl. --check/--cached), ["pkg-config",…] and ["shellcheck",…] (read-only), herdr reads (tab list, pane read, agent list, …) and ["herdr","tab","close",<id>]',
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

const runTool = defineTool({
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
      const child = spawn(program, args, { cwd: context.cwd, shell: false, env: process.env });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const settle = (code: number | null, sig: NodeJS.Signals | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise({ code, signal: sig, stdout, stderr, timedOut, aborted, spawnError });
      };

      const escalate = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }, KILL_GRACE_MS).unref();
      };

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
      child.on("close", (code, sig) => settle(code, sig));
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
