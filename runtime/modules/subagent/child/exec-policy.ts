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
 * The scope rule that keeps the allowlist honest (P1 widening, 2026-09): a
 * fixer's *write* root is the whole workspace, so executable scope may match —
 * any script the workspace itself defines (`package.json`, `tools/`, …) is
 * inside the tree a fixer can already edit, and pure-read system queries
 * (git check flags, `pkg-config`, `shellcheck`) have no write side effect at
 * all. What stays excluded is anything that moves state outside that tree:
 * git writes, installs, arbitrary interpreters.
 *
 * Deliberate exclusions, each for a measured reason:
 *   - `git` write operations: a child must never move the repository state the
 *     parent is reasoning about (commits stay a human decision).
 *   - `herdr tab focus`: the child must never move the human's screen.
 *   - `herdr agent start` / `pane run`: spawning an agent from a child would
 *     reintroduce the nested-delegation hole that one-child-level exists to close.
 *   - `npx`, `python -m`, `sh -c`, interpreter `-e`: all are a shell in disguise.
 */

import { isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { isStringArgv } from "../../../sigma/command.ts";
import { canonicalAccessPath, isLexicallyWithin } from "../../../sigma/path-policy.ts";

export interface ExecDecision {
  readonly ok: boolean;
  readonly reason?: string;
  readonly program?: string;
  /** Normalized argv the spawner is allowed to run. */
  readonly argv?: readonly string[];
}

export interface ExecPolicyContext {
  /** The child's workspace — the write root; any script inside it may run. */
  readonly cwd: string;
}

/**
 * Programs a fixer may invoke. The original D19 verbs are `npm`/`node`/`git`/
 * `herdr`; `pkg-config` and `shellcheck` joined as pure-read query/lint tools
 * (no write side effects) after measured demand from C++/script repos (P1
 * widening, 2026-09). A program added here still needs a `case` below — the
 * `default` branch denies loudly instead of guessing.
 */
const ALLOWED_PROGRAMS = new Set(["npm", "node", "git", "pkg-config", "shellcheck", "herdr"]);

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

/** Read-only display/check flags allowed on top of the read-only subcommands. */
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
  // Check/plumbing view flags (P1 widening, 2026-09): still purely read-only.
  // `--unified` (bare) is here so `--unified=<n>` survives the `=` split below.
  "--check",
  "--cached",
  "--exit-code",
  "--ignored",
  "--numstat",
  "--summary",
  "--unified",
]);

/**
 * Count-limit flags (`git log -3`, `git log -n 3`): `-<n>`/`-n <n>` cap how
 * many commits git prints — the exact read-only semantics the `-1` entry in
 * GIT_SAFE_FLAGS already grants, which is why `git log -1` passing while
 * `git log -3` was denied was a whitelist gap (a real bug found on the
 * machine), not a boundary. Scoped to the history-display subcommands that
 * define them (log/show/diff) instead of blanket-safe for every read-only
 * subcommand: `git status -3` staying a loud policy deny is more honest than
 * passing it through to git's usage error. This cannot widen into a write: a
 * bare `-<digits>`/`-n<digits>` is a count on every git subcommand that knows
 * it, the forbidden set is still checked first (`-c`/`-C` keep their deny),
 * and `--output=`/`--upload-pack=` style `=<path>` forms never match, so
 * their bare names keep failing GIT_SAFE_FLAGS and stay rejected.
 */
const GIT_COUNT_SUBCOMMANDS = new Set(["log", "show", "diff"]);
const GIT_COUNT_FLAG = /^(-\d+|-n\d*)$/;

/** True when a flag is a pure-read count limit on this subcommand. */
function isGitCountFlag(sub: string, flag: string): boolean {
  return GIT_COUNT_SUBCOMMANDS.has(sub) && GIT_COUNT_FLAG.test(flag);
}

/** herdr reads and child-tab cleanup; never focus, never a nested agent. */
const HERDR_READ_ONLY = new Set([
  "status",
  "doctor",
  "version",
  "capabilities",
]);
/**
 * Read-only herdr verbs. `close` was deliberately removed from the tab set (2026-09-10):
 * a child never owns teardown (the parent runner retires its own tab), and a bare
 * `herdr tab close` bypasses the claim fence in `runtime/sigma/herdr.ts` that exists to
 * stop one parent's cleanup from killing another parent's tab — a bypass that was
 * only unreachable because the sandbox HOME hid the socket. Now that the socket is
 * forwarded to herdr invocations, the argv allowlist is the only thing holding
 * that line, so the capability goes away instead of the fence.
 */
const HERDR_TAB_SAFE = new Set(["list", "get"]);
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

/**
 * `node` may run any script *inside the workspace* — the old `<cwd>/scripts`
 * rule was a naming convention, not a boundary, and it stranded repos whose
 * helpers live at the root or under `tools/`. What actually bounds execution
 * is the write root: a fixer can edit any workspace file, so it may execute
 * any workspace script (executable scope ≤ writable scope, P1 widening). The
 * comparison stays on the *resolved* path, so `..` cannot dress an outside
 * file up as local.
 */
export function isWorkspaceScript(scriptPath: string, cwd: string): boolean {
  // Both the name passed to Node and its resolved target must stay local.
  const candidate = resolve(cwd, scriptPath);
  if (!isLexicallyWithin(cwd, candidate)) return false;
  try { return isLexicallyWithin(canonicalAccessPath(cwd), canonicalAccessPath(candidate)); }
  catch { return false; }
}

function checkNpm(args: readonly string[]): ExecDecision {
  if (args.length === 0) return deny("npm needs a subcommand (test|run <script>)", "npm");
  if (hasFlag(args.slice(0, 1))) return deny("npm global flags are not allowed", "npm");
  const [verb, ...rest] = args;
  // `--ignore-scripts` is injected between `npm` and the subcommand so npm never
  // runs `pre*`/`post*` lifecycle hooks. npm interprets those hook strings with
  // a *shell*, so without this a permitted `npm test` was also an arbitrary
  // shell execution of whatever `pretest` names. Measured on npm 11.8.0:
  // `npm test` triggers `pretest`, and `npm run verify` triggers `preverify`.
  // Position verified: `npm --ignore-scripts test -- --grep foo` skips `pretest`
  // while the `test` body still runs, and `-- <args>` pass-through is unaffected.
  // RESIDUAL RISK: this only removes the *hook* channel. `node <workspace
  // script>` (see checkNode) still runs with the full OS-user authority and is
  // bounded by neither the read nor the write roots; the `run` tool is not a
  // sandbox (docs/MAINTENANCE.md §2.1/§3.1).
  const prefix = ["npm", "--ignore-scripts"];
  if (verb === "test") {
    // `npm test -- <args>` is fine; a bare extra script path is not.
    if (rest.length > 0 && rest[0] !== "--") return deny("npm test accepts only `-- <args>`", "npm");
    return allow([...prefix, "test", ...rest]);
  }
  if (verb === "run") {
    // Any script name declared in package.json is fine: the manifest lives in
    // the workspace a fixer may already edit, so running its scripts adds no
    // authority — once the lifecycle-hook channel is closed above.
    // Still no flags in the script-name position — `npm run --flag` would be
    // ambiguous npm parsing, and a missing name is a shape error, not a run.
    const script = rest[0];
    if (!script) return deny("npm run needs a script name from package.json", "npm");
    if (script.startsWith("-")) return deny(`npm run expects a script name, not "${script}"`, "npm");
    if (rest.length > 1 && rest[1] !== "--") return deny("npm run accepts only `-- <args>`", "npm");
    return allow([...prefix, "run", script, ...rest.slice(1)]);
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
      // Forbidden stays forbidden; a display flag or a scoped count limit passes.
      if (GIT_FORBIDDEN_FLAGS.has(bare) || (!GIT_SAFE_FLAGS.has(bare) && !isGitCountFlag(sub, bare))) {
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
    return deny(`node may only run scripts under the workspace (${resolve(cwd)})`, "node");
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
    if (!HERDR_TAB_SAFE.has(verb ?? "")) {
      // Two distinct reasons, because they are two distinct boundaries: `close`
      // is the ownership fence (removed 2026-09-10, see HERDR_TAB_SAFE), every
      // other verb here is about not hijacking the human's screen.
      const reason = verb === "close"
        ? "children read tabs; closing a tab belongs to the parent's fence"
        : "focus would move the human's screen";
      return deny(`herdr tab "${verb ?? ""}" is not allowed (${reason})`, "herdr");
    }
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
const IDLE_RUN_PATH = resolve(homedir(), "Tools/scripts/idle-run");

function isIdleRun(program: string): boolean {
  return process.platform === "linux" && isAbsolute(program) && resolve(program) === IDLE_RUN_PATH;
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
 * Validate argv independently of the Pi runtime. Script containment also
 * resolves existing ancestors on disk to catch links out of the workspace.
 */
export function validateExecRequest(
  command: readonly string[],
  context: ExecPolicyContext,
): ExecDecision {
  if (!Array.isArray(command) || command.length === 0) {
    return deny("command must be a non-empty argv array (no shell string)");
  }
  if (command.length > MAX_ARGS) return deny(`too many arguments (max ${MAX_ARGS})`);
  if (!isStringArgv(command)) return deny("every argument must be a string");
  for (const arg of command) {
    if (FORBIDDEN_ARG_PATTERN.test(arg)) return deny("nul byte in argument");
  }
  const [program, ...args] = command;
  if (isIdleRun(program)) return checkIdleRun(args, context);
  if (!ALLOWED_PROGRAMS.has(program)) {
    return deny(
      `"${program}" is not allowed. Use ${process.platform === "win32" ? "" : "guarded npm test/run, "}workspace Node scripts, read-only git, pkg-config, shellcheck or Herdr reads.`,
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
    case "pkg-config":
    case "shellcheck":
      // Pure-read query/lint tools: no write side effect, and argv is already
      // bounded by the shared checks (≤32 args, no NUL, no shell). Nothing
      // further to police — a pkg-config query cannot move state.
      return allow(command);
    default:
      return deny("unreachable program", program);
  }
}

/** Truncate large output without hiding the part that usually holds the error. */
export function capOutput(text: string, maxChars = 20_000): { text: string; truncated: boolean } {
  // A zero/negative/fractional budget must stay a real bound: `slice(-0)` is
  // the whole string, so a zero cap used to echo the entire output back.
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : text.length;
  if (text.length <= limit) return { text, truncated: false };
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  const headText = head > 0 ? text.slice(0, head) : "";
  const tailText = tail > 0 ? text.slice(-tail) : "";
  return {
    text: `${headText}\n\n[... ${text.length - limit} chars elided ...]\n\n${tailText}`,
    truncated: true,
  };
}
