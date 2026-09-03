/**
 * The command policy for the fixer's `run` tool (DESIGN-v2 §15 D19).
 *
 * Why this exists: a fixer child used to have no way to execute anything, so
 * every "prove it works" requirement in a task brief was impossible for it to
 * satisfy — it could only hand unverified code back. That is a worse failure
 * than a wide-open shell, so instead of `bash` we allow a *pointed* set of
 * verification verbs.
 *
 * Why an argv array and never a string: the tool spawns with `shell: false`,
 * so `;`, `|`, `>` and backticks are inert literal arguments rather than syntax.
 * The policy below is therefore about *which program* runs and *with which
 * subcommand/flags*, which is where the real authority lies.
 *
 * Deliberate exclusions, each for a measured reason:
 *   - `git` write operations: a child must never move the repository state the
 *     parent is reasoning about (commits stay a human decision).
 *   - `herdr tab focus`: the child must never move the human's screen.
 *   - `herdr agent start` / `pane run`: spawning an agent from a child would
 *     reintroduce the nested-delegation hole that one-child-level exists to close.
 *   - `npx`, `python -m`, `sh -c`, interpreter `-e`: all are a shell in disguise.
 */

import { isAbsolute, resolve, sep } from "node:path";

export interface ExecDecision {
  readonly ok: boolean;
  readonly reason?: string;
  readonly program?: string;
  /** Normalized argv the spawner is allowed to run. */
  readonly argv?: readonly string[];
}

export interface ExecPolicyContext {
  /** The child's workspace; `node` scripts must live under `<cwd>/scripts`. */
  readonly cwd: string;
}

const ALLOWED_PROGRAMS = new Set(["npm", "node", "git", "herdr"]);

/** Flags that turn a read-only git invocation into an arbitrary writer. */
const GIT_FORBIDDEN_FLAGS = new Set([
  "-c",
  "--config",
  "--exec-path",
  "--git-dir",
  "--super-prefix",
  "--namespace",
  "--work-tree",
  "-C",
  "--paginate",
  "--no-pager",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "ls-files",
  "ls-tree",
  "rev-parse",
  "describe",
  "blame",
  "shortlog",
]);

const GIT_SAFE_FLAGS = new Set([
  "--short",
  "--porcelain",
  "--stat",
  "--name-only",
  "--name-status",
  "--oneline",
  "--no-color",
  "--color-words",
  "-1",
  "--patch",
  "--unified=3",
]);

/** `npm test` / `npm run probe:pane` only — never an arbitrary lifecycle hook. */
const NPM_SCRIPT_PATTERN = /^(test|probe:.+|verify:.+)$/;

/** herdr reads and child-tab cleanup; never focus, never a nested agent. */
const HERDR_READ_ONLY = new Set([
  "status",
  "doctor",
  "version",
  "capabilities",
]);
const HERDR_TAB_SAFE = new Set(["list", "get", "close"]);
const HERDR_PANE_SAFE = new Set([
  "list",
  "get",
  "read",
  "layout",
  "process-info",
  "current",
  "neighbor",
]);
const HERDR_AGENT_SAFE = new Set(["list", "get", "wait"]);

const MAX_ARGS = 32;
const FORBIDDEN_ARG_PATTERN = /\0/;

function deny(reason: string, program?: string): ExecDecision {
  return { ok: false, reason, program };
}

function allow(argv: readonly string[]): ExecDecision {
  return { ok: true, argv, program: argv[0] };
}

function hasFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg.startsWith("-"));
}

/** `node` may only run a script that lives in `<cwd>/scripts`. */
export function isWorkspaceScript(scriptPath: string, cwd: string): boolean {
  // Always resolve: an *absolute* path with `..` segments otherwise slips past
  // the prefix test (`<cwd>/scripts/../runtime/main.ts` starts with `<cwd>/scripts/`).
  const absolute = resolve(isAbsolute(scriptPath) ? scriptPath : resolve(cwd, scriptPath));
  // Compare resolved paths so `../` tricks cannot escape the scripts root.
  return absolute === resolve(cwd, "scripts") || absolute.startsWith(resolve(cwd, "scripts") + sep);
}

function checkNpm(args: readonly string[]): ExecDecision {
  if (args.length === 0) return deny("npm needs a subcommand (test|run <script>)", "npm");
  if (hasFlag(args.slice(0, 1))) return deny("npm global flags are not allowed", "npm");
  const [verb, ...rest] = args;
  if (verb === "test") {
    // `npm test -- <args>` is fine; a bare extra script path is not.
    if (rest.length > 0 && rest[0] !== "--") return deny("npm test accepts only `-- <args>`", "npm");
    return allow(["npm", "test", ...rest]);
  }
  if (verb === "run") {
    const script = rest[0];
    if (!script || !NPM_SCRIPT_PATTERN.test(script)) {
      return deny(`npm run only accepts test/probe:*/verify:* scripts, got "${script ?? ""}"`, "npm");
    }
    if (rest.length > 1 && rest[1] !== "--") return deny("npm run accepts only `-- <args>`", "npm");
    return allow(["npm", "run", script, ...rest.slice(1)]);
  }
  return deny(`npm subcommand "${verb}" is not allowed (test|run only)`, "npm");
}

function checkGit(args: readonly string[]): ExecDecision {
  const sub = args[0];
  if (!sub || !GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
    return deny(`git "${sub ?? ""}" is not allowed; only read-only subcommands (commit stays a human decision)`, "git");
  }
  for (const arg of args.slice(1)) {
    if (arg.startsWith("-")) {
      const bare = arg.split("=")[0];
      if (GIT_FORBIDDEN_FLAGS.has(bare) || !GIT_SAFE_FLAGS.has(bare)) {
        return deny(`git flag "${arg}" is not allowed`, "git");
      }
    }
  }
  return allow(["git", ...args]);
}

function checkNode(args: readonly string[], cwd: string): ExecDecision {
  if (args.length === 0) return deny("node needs a script path", "node");
  if (args[0].startsWith("-")) {
    return deny("node flags (-e/--input-type/…) are not allowed — they are a shell in disguise", "node");
  }
  const script = args[0];
  if (!/\.(ts|mts|cts|js|mjs|cjs)$/.test(script)) return deny("node scripts must be .ts/.js", "node");
  if (!isWorkspaceScript(script, cwd)) {
    return deny(`node may only run scripts under ${cwd}/scripts`, "node");
  }
  if (FORBIDDEN_ARG_PATTERN.test(script)) return deny("nul byte in argument", "node");
  return allow(["node", script, ...args.slice(1)]);
}

function checkHerdr(args: readonly string[]): ExecDecision {
  const group = args[0];
  const verb = args[1];
  if (!group) return deny("herdr needs a subcommand", "herdr");
  if (HERDR_READ_ONLY.has(group)) return allow(["herdr", ...args]);
  if (group === "tab") {
    if (!HERDR_TAB_SAFE.has(verb ?? "")) return deny(`herdr tab "${verb ?? ""}" is not allowed (focus would move the human's screen)`, "herdr");
    return allow(["herdr", "tab", ...(args.slice(1) as string[])]);
  }
  if (group === "pane") {
    if (!HERDR_PANE_SAFE.has(verb ?? "")) return deny(`herdr pane "${verb ?? ""}" is not allowed (cannot run commands or spawn panes)`, "herdr");
    return allow(["herdr", "pane", ...(args.slice(1) as string[])]);
  }
  if (group === "agent") {
    if (!HERDR_AGENT_SAFE.has(verb ?? "")) return deny(`herdr agent "${verb ?? ""}" is not allowed (no nested agents)`, "herdr");
    return allow(["herdr", "agent", ...(args.slice(1) as string[])]);
  }
  return deny(`herdr group "${group}" is not allowed`, "herdr");
}

/**
 * The idle-run wrapper (`idle-run <idle> [<max>] -- cmd ...`).
 *
 * It exists so a long command gets *idle* semantics instead of the harness's
 * wall-clock kill, and my own briefs tell children to use it — so the policy has
 * to know about it, or it blocks the one tool it just mandated. But `idle-run`
 * ends in `setsid "$@"`: it execs **anything** you put after `--`. Allowing it by
 * name would make the whole allowlist decorative (`idle-run 5 5 -- rm -rf ~`).
 *
 * So the policy is *transparent* to the wrapper instead of permitting it: the
 * shape is checked, and the wrapped command is re-validated by the same rules.
 * Matching is on the resolved absolute path (it is not on `PATH`, so a bare
 * `idle-run` cannot reach a different file), and nesting is refused — one layer
 * keeps the recursion honest and stops `idle-run -- idle-run -- …` shenanigans.
 */
const IDLE_RUN_PATH = resolve(process.env.PI_SIGMA_IDLE_RUN ?? "/home/oyxl/Tools/scripts/idle-run");

function isIdleRun(program: string): boolean {
  if (program.length === 0 || program.startsWith("-")) return false;
  return resolve(program) === IDLE_RUN_PATH;
}

function positiveInt(value: string | undefined): boolean {
  return value !== undefined && /^[1-9][0-9]*$/.test(value);
}

function checkIdleRun(args: readonly string[], context: ExecPolicyContext): ExecDecision {
  const rest = [...args];
  if (!positiveInt(rest.shift())) {
    return deny("idle-run: <idle-seconds> must be a positive integer", "idle-run");
  }
  if (positiveInt(rest[0])) rest.shift(); // optional <max-seconds>
  if (rest.shift() !== "--") {
    return deny("idle-run: expected `--` before the wrapped command", "idle-run");
  }
  const inner = rest;
  if (inner.length === 0) return deny("idle-run: no command after `--`", "idle-run");
  if (isIdleRun(inner[0] as string)) {
    return deny("idle-run: nesting the wrapper is not allowed", "idle-run");
  }
  // The real check: whatever is inside must pass on its own merits.
  return validateExecRequest(inner, context);
}

/**
 * Validate a requested command. Pure and dependency-free on purpose: the
 * judgment must stay assertable without the pi runtime.
 */
export function validateExecRequest(
  command: readonly string[],
  context: ExecPolicyContext,
): ExecDecision {
  if (!Array.isArray(command) || command.length === 0) {
    return deny("command must be a non-empty argv array (no shell string)");
  }
  if (command.length > MAX_ARGS) return deny(`too many arguments (max ${MAX_ARGS})`);
  for (const arg of command) {
    if (typeof arg !== "string") return deny("every argument must be a string");
    if (FORBIDDEN_ARG_PATTERN.test(arg)) return deny("nul byte in argument");
  }
  const [program, ...args] = command as [string, ...string[]];
  if (isIdleRun(program)) return checkIdleRun(args, context);
  if (!ALLOWED_PROGRAMS.has(program)) {
    return deny(
      `"${program}" is not allowed. Allowed: npm (test/probe/verify scripts), node (scripts/*.ts), git (read-only), herdr (read + child-tab cleanup).`,
      program,
    );
  }
  switch (program) {
    case "npm":
      return checkNpm(args);
    case "git":
      return checkGit(args);
    case "node":
      return checkNode(args, context.cwd);
    case "herdr":
      return checkHerdr(args);
    default:
      return deny("unreachable program", program);
  }
}

/** Truncate large output without hiding the part that usually holds the error. */
export function capOutput(text: string, maxChars = 20_000): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return {
    text: `${text.slice(0, head)}\n\n[... ${text.length - maxChars} chars elided ...]\n\n${text.slice(-tail)}`,
    truncated: true,
  };
}
