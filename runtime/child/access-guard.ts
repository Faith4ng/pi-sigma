import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { closeSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { ROLE_TOOLS } from "../types.ts";
import { hasReviewerBoundary, reviewerGuard } from "./reviewer-guard.ts";
import { assertPathAllowed, canonicalExistingAncestor, guardResolve, isWithin, safeTempRoot, WorkspacePolicyError } from "../path-policy.ts";

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const RECURSIVE_READ_TOOLS = new Set(["grep", "find"]);

/**
 * Enforce the child filesystem boundary at the tool-call layer.
 * Prompts remain useful guidance, but a child cannot bypass these roots by
 * changing its wording or trying a different path spelling.
 */
export default function registerAccessGuard(pi: ExtensionAPI): void {
  const roleName = process.env.PI_SIGMA_ROLE?.trim();
  // Route before ordinary root parsing can throw. A scope with a mismatched
  // role, or an unidentified child, must never inherit an ordinary tool list.
  if (hasReviewerBoundary(process.env) || !roleName || !Object.hasOwn(ROLE_TOOLS, roleName)) {
    const policy = reviewerGuard(process.env);
    pi.on("tool_call", async (event, ctx) => policy.check(event, ctx));
    return;
  }
  const readRoots = readRootsFromEnv("PI_SIGMA_ALLOWED_READ_ROOTS");
  const writeRoots = readRootsFromEnv("PI_SIGMA_ALLOWED_WRITE_ROOTS");
  const blockedReadRoots = readRootsFromEnv("PI_SIGMA_BLOCKED_READ_ROOTS");
  const scratchRoot = scratchRootFromEnv();
  const strictHardLinks = process.env.PI_SIGMA_STRICT_HARDLINKS === "1";
  const allowedTools = allowedToolsForChild(roleName);
  // `PI_SIGMA_WORKSPACE_ROOT` used to be a dead delivery: the runner injected it
  // and nothing read it. It is now the coherence check below.
  const declaredWorkspaceRoot = process.env.PI_SIGMA_WORKSPACE_ROOT?.trim();
  let workspaceCoherenceChecked = false;

  pi.on("tool_call", async (event, ctx) => {
    // Checked once: `ctx.cwd` cannot move inside a session (pi never calls
    // `process.chdir`, and the runtime rebuilds cwd-bound services on session
    // switch), and the realpath walk is not free per tool call.
    if (!workspaceCoherenceChecked && declaredWorkspaceRoot) {
      workspaceCoherenceChecked = true;
      const warning = workspaceCoherenceWarning(ctx.cwd, declaredWorkspaceRoot);
      if (warning) {
        ctx.ui?.notify?.(warning, "warning");
        emitSecurityWarning(warning);
      }
    }

    if (!allowedTools.has(event.toolName)) {
      const reason = event.toolName === "bash" || event.toolName === "powershell"
        ? "Pi Sigma child roles do not have shell execution permission"
        : `Pi Sigma child tool is not allowlisted for role ${roleName || "unknown"}`;
      return { block: true, reason };
    }

    const input = event.input && typeof event.input === "object"
      ? event.input as Record<string, unknown>
      : {};
    if (READ_TOOLS.has(event.toolName)) {
      return guardToolPath(event.toolName, input, ctx.cwd, readRoots, "read", ctx.ui.notify, scratchRoot, strictHardLinks, blockedReadRoots);
    }
    if (WRITE_TOOLS.has(event.toolName)) {
      return guardToolPath(event.toolName, input, ctx.cwd, writeRoots, "write", ctx.ui.notify, scratchRoot, strictHardLinks, blockedReadRoots);
    }
    return undefined;
  });
}

/**
 * The tool boundary this child must respect, in one place, same-sourced with
 * the pane runner's `--tools` argv: the runner resolves the H3 role profile
 * once per attempt and forwards `profile.tools` (or the built-in `ROLE_TOOLS`
 * fallback when no profile was passed) through `PI_SIGMA_ALLOWED_TOOLS`. The
 * env value is JSON; anything unparseable, empty, or non-string falls back to
 * the built-in table keyed by `PI_SIGMA_ROLE`, so a manually launched child
 * without the env is still bounded by code, never by its own wording.
 */
export function allowedToolsForChild(roleName: string | undefined): Set<string> {
  if (hasReviewerBoundary(process.env) || roleName === "reviewer") {
    return new Set(roleName === "reviewer" ? reviewerGuard(process.env).tools : []);
  }
  if (!roleName || !Object.hasOwn(ROLE_TOOLS, roleName)) return new Set<string>();
  const raw = process.env.PI_SIGMA_ALLOWED_TOOLS?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((tool) => typeof tool === "string" && tool.trim().length > 0)) {
        return new Set(parsed as string[]);
      }
    } catch {
      // Malformed env is not a licence to widen: fall through to the table.
    }
  }
  return new Set(ROLE_TOOLS[roleName as keyof typeof ROLE_TOOLS]);
}

/** Exported for deterministic tests and for keeping all tool path semantics in one place. */
export function guardToolPath(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  allowedRoots: readonly string[],
  action: "read" | "write",
  notify?: (message: string, type?: "info" | "warning" | "error") => void,
  scratchRoot?: string,
  strictHardLinks = false,
  blockedReadRoots: readonly string[] = [],
): { block: true; reason: string } | undefined {
  if (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName)) {
    return { block: true, reason: `Pi Sigma blocked ${toolName}: tool is not declared by the access guard` };
  }
  const hasPath = typeof input.path === "string" && input.path.trim().length > 0;
  if (input.path !== undefined && typeof input.path !== "string") {
    const reason = `Pi Sigma blocked ${toolName}: path must be a string`;
    notify?.(reason, "warning");
    return { block: true, reason };
  }
  if ((action === "write" || toolName === "read") && !hasPath) {
    const reason = `Pi Sigma blocked ${toolName}: missing target path`;
    notify?.(reason, "warning");
    return { block: true, reason };
  }
  const rawPath = hasPath ? input.path as string : ".";
  try {
    assertSafeSearchPattern(toolName, input);
    const resolved = assertPathAllowed(guardResolve(rawPath, cwd), allowedRoots, action, rawPath);
    assertNotSensitivePath(resolved, rawPath);
    if (action === "read") {
      assertProtectedReadPath(toolName, resolved, blockedReadRoots, rawPath);
      if (scratchRoot) {
        assertPrivateScratchRead(toolName, resolved, scratchRoot, rawPath);
        if (RECURSIVE_READ_TOOLS.has(toolName)) assertRecursiveReadDoesNotTraverseScratch(toolName, resolved, scratchRoot, rawPath);
      }
      assertNoPrivateKeyHeader(resolved, rawPath);
      assertNarrowRecursiveSearch(toolName, input, resolved);
    }
    const hardLink = action === "read" ? inspectHardLink(resolved) : undefined;
    if (hardLink) {
      const diagnostic = `Pi Sigma hard-link warning: inode ${hardLink.inode} on device ${hardLink.device}; st_nlink=${hardLink.linkCount}; requested path ${rawPath}; resolves to ${resolved}`;
      notify?.(diagnostic, "warning");
      emitSecurityWarning(diagnostic);
      if (strictHardLinks) return { block: true, reason: `Pi Sigma blocked ${toolName}: strict hard-link policy: ${diagnostic}` };
    }
    return undefined;
  } catch (error) {
    let reason = error instanceof Error ? error.message : String(error);
    if (action === "write") {
      reason = appendTempWriteGuidance(reason, rawPath, cwd, scratchRoot);
    }
    notify?.(reason, "warning");
    return { block: true, reason: `Pi Sigma blocked ${toolName}: ${reason}` };
  }
}

/**
 * A blocked *write* whose target lives under the system temp root gets an
 * actionable note instead of a bare `matched root: none`. The temp top level
 * is deliberately not an automatic write root; a child that aimed at `/tmp`
 * needs to know where transient files may actually go before it can recover
 * on its own (this is what "A" of the /tmp write-root decision shipped).
 *
 * Pure message shaping: verdicts come from `assertPathAllowed` and are never
 * changed here.
 */
export function appendTempWriteGuidance(
  reason: string,
  rawPath: string,
  cwd: string,
  scratchRoot: string | undefined,
): string {
  let target: string;
  let temp: string;
  try {
    target = canonicalExistingAncestor(resolve(cwd, rawPath));
    temp = safeTempRoot();
  } catch {
    return reason;
  }
  if (!isWithin(temp, target)) return reason;
  const notes: string[] = [];
  if (scratchRoot && isWithin(dirname(scratchRoot), target) && !isWithin(scratchRoot, target)) {
    notes.push("another task's private scratch directory is not writable");
  }
  notes.push(scratchRoot
    ? `the system temp top level (${temp}) is not directly writable; transient files belong in this task's private scratch directory ${scratchRoot}`
    : `the system temp top level (${temp}) is not directly writable; transient files need a scratch root granted by the parent session`);
  notes.push("any other location under the temp root must be granted as a concrete subdirectory (e.g. /tmp/<name>/) via the parent's authorizedPaths");
  return `${reason}; ${notes.join("; ")}`;
}

function inspectHardLink(pathValue: string): { inode: string; device: string; linkCount: number } | undefined {
  try {
    const stat = statSync(pathValue);
    if (!stat.isFile() || stat.nlink <= 1) return undefined;
    return { inode: String(stat.ino), device: String(stat.dev), linkCount: stat.nlink };
  } catch {
    return undefined;
  }
}

function assertPrivateScratchRead(toolName: string, targetPath: string, scratchRoot: string, rawPath: string): void {
  const namespace = dirname(scratchRoot);
  if (isWithin(namespace, targetPath) && !isWithin(scratchRoot, targetPath)) {
    throw new WorkspacePolicyError(`${toolName} blocked: requested ${rawPath}; resolves to ${targetPath}; another task's private scratch is not visible (${namespace})`);
  }
}

function assertRecursiveReadDoesNotTraverseScratch(toolName: string, targetPath: string, scratchRoot: string, rawPath: string): void {
  const namespace = dirname(scratchRoot);
  if (isWithin(targetPath, namespace) && !isWithin(scratchRoot, targetPath)) {
    throw new WorkspacePolicyError(`${toolName} blocked: requested ${rawPath}; resolves to ${targetPath}; traversal could enumerate private scratch (${namespace})`);
  }
}

function assertProtectedReadPath(toolName: string, targetPath: string, protectedRoots: readonly string[], rawPath: string): void {
  for (const protectedRoot of protectedRoots) {
    if (isWithin(protectedRoot, targetPath)) {
      throw new WorkspacePolicyError(`${toolName} blocked: requested ${rawPath}; resolves to ${targetPath}; protected Pi Sigma state path ${protectedRoot}`);
    }
    if (RECURSIVE_READ_TOOLS.has(toolName) && pathExists(protectedRoot) && isWithin(targetPath, protectedRoot)) {
      throw new WorkspacePolicyError(`${toolName} blocked: requested ${rawPath}; resolves to ${targetPath}; traversal could enumerate protected path ${protectedRoot}`);
    }
  }
}

function pathExists(pathValue: string): boolean {
  try {
    lstatSync(pathValue);
    return true;
  } catch {
    return false;
  }
}

function assertSafeSearchPattern(toolName: string, input: Record<string, unknown>): void {
  const field = toolName === "find" ? "pattern" : toolName === "grep" ? "glob" : undefined;
  if (!field || input[field] === undefined) return;
  const value = input[field];
  if (typeof value !== "string") throw new WorkspacePolicyError(`${toolName} blocked: ${field} must be a string`);
  if (isAbsolute(value) || value.trimStart().startsWith("~") || value.split(/[\\/]+/).includes("..")) {
    throw new WorkspacePolicyError(`${toolName} blocked: ${field} must not contain an absolute or parent-directory path`);
  }
}

const SENSITIVE_SEGMENT_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [".env", /^\.env$/i],
  [".env.*", /^\.env\..*$/i],
  ["*.pem", /^.*\.pem$/i],
  ["*.key", /^.*\.key$/i],
  ["credentials*", /^credentials.*$/i],
  ["secrets*", /^secrets.*$/i],
  ["*.sqlite", /^.*\.sqlite$/i],
  ["*.sqlite3", /^.*\.sqlite3$/i],
  ["*.db", /^.*\.db$/i],
  ["*.log", /^.*\.log$/i],
  ["id_rsa", /^id_rsa$/i],
  ["id_dsa", /^id_dsa$/i],
  ["id_ecdsa", /^id_ecdsa$/i],
  ["id_ed25519", /^id_ed25519$/i],
  [".ssh", /^\.ssh$/i],
];

function sensitiveSegmentMatch(segment: string): string | undefined {
  return SENSITIVE_SEGMENT_PATTERNS.find(([, matcher]) => matcher.test(segment))?.[0];
}

function assertNotSensitivePath(resolved: string, rawPath: string): void {
  for (const segment of resolve(resolved).split(/[\\/]+/)) {
    const matched = sensitiveSegmentMatch(segment);
    if (matched) {
      throw new WorkspacePolicyError(`requested ${rawPath}; resolves to ${resolved}; protected sensitive path (${matched})`);
    }
  }
}

function assertNoPrivateKeyHeader(resolved: string, rawPath: string): void {
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    return;
  }
  if (!stat.isFile()) return;

  const buffer = Buffer.alloc(256);
  let firstLine: string;
  let fd: number | undefined;
  try {
    fd = openSync(resolved, "r");
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    firstLine = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
  } catch {
    // Inspection must never change the verdict: a file this process cannot open
    // is a file the read tool cannot return either, so the policy stays silent.
    return;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Closing a handle we already failed to use must not mask the verdict.
      }
    }
  }
  if (/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(firstLine)) {
    throw new WorkspacePolicyError(`requested ${rawPath}; resolves to ${resolved}; protected sensitive path (SSH private-key header)`);
  }
}

function isCatchAllSearchPattern(value: string): boolean {
  return value.replace(/[*?/\.{}\[\]!,]/g, "").length === 0;
}

function globSegmentRegex(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else if (char === "[") {
      const end = glob.indexOf("]", index + 1);
      if (end < 0) source += "\\[";
      else {
        const body = glob.slice(index + 1, end);
        source += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        index = end;
      }
    } else source += char.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i");
}

function expandSimpleBraces(value: string): string[] {
  const match = /\{([^{}]+)\}/.exec(value);
  if (!match || match.index === undefined) return [value];
  return match[1]!.split(",").flatMap((choice) => expandSimpleBraces(
    value.slice(0, match.index) + choice + value.slice(match.index + match[0].length),
  ));
}

function concreteGlobWitness(glob: string): string {
  return glob
    .replace(/\[!?([^\]])[^\]]*\]/g, "$1")
    .replace(/\*/g, "x")
    .replace(/\?/g, "x");
}

function searchPatternCouldSelectSensitive(value: string): string | undefined {
  const candidates = [
    ".env", ".env.local", "x.pem", "x.key", "credentials", "credentials.json", "secrets", "secrets.json",
    "x.sqlite", "x.sqlite3", "x.db", "x.log", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".ssh",
  ];
  for (const segment of value.split(/[\\/]+/)) {
    for (const alternative of expandSimpleBraces(segment)) {
      let matcher: RegExp;
      try {
        matcher = globSegmentRegex(alternative);
      } catch {
        continue;
      }
      const candidate = [...candidates, concreteGlobWitness(alternative)].find((name) => matcher.test(name) && sensitiveSegmentMatch(name));
      if (candidate) return sensitiveSegmentMatch(candidate);
    }
  }
  return undefined;
}

/**
 * Wording shared by the three recursive-search refusals.
 *
 * These verdicts are predictions about a *pattern*, not findings: the guard
 * runs before the tool touches the disk and never reads the tree it is asked
 * about. `assertNotSensitivePath` is the other kind of refusal — a concrete
 * resolved path is forbidden — and keeps its own `protected sensitive path
 * (...)` wording, so a reader can tell "this path is banned" apart from "this
 * query cannot be proven to stay clear of banned paths". The suggestions name
 * concrete tool arguments; none of them widen a permission.
 */
function recursiveSearchRefusal(
  field: "glob" | "pattern",
  category: string,
  detail: string,
  rejected?: string,
  sensitiveLabel?: string,
): WorkspacePolicyError {
  const argument = field === "glob"
    ? 'grep\'s "glob" file filter'
    : 'find\'s "pattern" name filter';
  const parts = [
    `recursive search refused: ${category}`,
    `the narrowing argument is ${argument}`,
  ];
  if (rejected !== undefined) parts.push(`rejected ${field} "${quoteForSearchMessage(rejected)}"`);
  if (sensitiveLabel !== undefined) parts.push(`predicted protected name class (${sensitiveLabel})`);
  parts.push(detail);
  parts.push("this is a static pattern pre-check, not a discovery: no protected file was found or read");
  parts.push(`instead: ${searchRefusalSuggestions(field).join("; ")}`);
  return new WorkspacePolicyError(parts.join("; "));
}

/** Keep one rejected pattern from producing unbounded message text. */
function quoteForSearchMessage(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  const limit = 120;
  return compact.length <= limit ? compact : `${compact.slice(0, limit)}…(${compact.length} chars)`;
}

function searchRefusalSuggestions(field: "glob" | "pattern"): string[] {
  return field === "glob"
    ? [
        'pass glob with an explicit file type, e.g. "*.ts"',
        "or grep one specific authorized file, which needs no glob",
        'a leading "**" or a catch-all glob would be refused the same way',
      ]
    : [
        'pass an exact filename pattern, e.g. "AGENTS.md" or "CLAUDE.md" (one per find)',
        "or target a narrower authorized directory instead of a recursive pattern",
        'a leading "**" or a catch-all pattern would be refused the same way',
      ];
}

function assertNarrowRecursiveSearch(toolName: string, input: Record<string, unknown>, resolved: string): void {
  if (!RECURSIVE_READ_TOOLS.has(toolName)) return;
  const field: "glob" | "pattern" = toolName === "grep" ? "glob" : "pattern";
  const supplied = typeof input[field] === "string" ? input[field] as string : undefined;
  let directory = false;
  try {
    directory = statSync(resolved).isDirectory();
  } catch {
    // A missing target cannot currently traverse a tree; tool execution may report it.
  }
  if (toolName === "grep" && directory && supplied === undefined) {
    throw recursiveSearchRefusal(
      field,
      "missing narrowing glob",
      "grep over a directory has no file filter, so the guard cannot prove the traversal avoids protected files",
    );
  }
  if (supplied !== undefined && isCatchAllSearchPattern(supplied)) {
    throw recursiveSearchRefusal(
      field,
      "catch-all search pattern",
      `${field} matches every name and therefore cannot exclude protected files`,
      supplied,
    );
  }
  if (supplied !== undefined) {
    const matched = searchPatternCouldSelectSensitive(supplied);
    if (matched) {
      throw recursiveSearchRefusal(
        field,
        "pattern may select sensitive path",
        `${field} is statically predicted to be able to select protected sensitive names`,
        supplied,
        matched,
      );
    }
  }
}

/**
 * Does the child's session cwd still name the workspace it was dispatched to?
 *
 * The two are different things and only agree by construction: `ctx.cwd` comes
 * from the transcript header and is what every built-in file tool resolves
 * relative paths against, while the pane *process* starts in `workspaceRoot`
 * and that is where the restricted `run` executor works. When they diverge a
 * fixer reads and writes one tree while verifying another, then reports
 * "verified" — this was measured, not hypothesized (`README.md` (deployment) / `docs/MAINTENANCE.md` §1.2).
 *
 * The guard cannot repair the split from inside the child, and blocking would
 * strand tasks whose headers predate the fix, so it warns once, in terms a
 * reader can act on.
 */
export function workspaceCoherenceWarning(
  sessionCwd: string,
  declaredWorkspaceRoot: string,
): string | undefined {
  try {
    const session = canonicalExistingAncestor(sessionCwd);
    const workspace = canonicalExistingAncestor(declaredWorkspaceRoot);
    if (session === workspace) return undefined;
    return [
      "Pi Sigma child workspace mismatch:",
      `the session cwd is ${session} (relative tool paths resolve here),`,
      `but the dispatched workspaceRoot is ${workspace} (the pane process and the run tool execute here).`,
      "A child in this state edits one tree and verifies another;",
      "the dispatcher must pin both to the normalized workspaceRoot.",
    ].join(" ");
  } catch {
    // Diagnostics must never change an allow/block decision.
    return undefined;
  }
}

function emitSecurityWarning(message: string): void {
  try {
    process.stderr.write(`[Pi Sigma security] ${message}\n`);
  } catch {
    // Diagnostics must never change the allow/block decision.
  }
}

function readRootsFromEnv(name: string): string[] {
  const raw = process.env[name]?.trim();
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkspacePolicyError(`${name} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new WorkspacePolicyError(`${name} must be a JSON array of paths`);

  const home = canonicalExistingAncestor(homedir());
  const roots: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string" || !item.trim()) throw new WorkspacePolicyError(`${name} contains a non-empty string path requirement`);
    let root: string;
    try {
      root = canonicalExistingAncestor(item);
    } catch (error) {
      throw new WorkspacePolicyError(`${name} contains an unresolvable path: ${item} (${error instanceof Error ? error.message : String(error)})`);
    }
    if (root === home) throw new WorkspacePolicyError(`${name} cannot grant access to the home directory`);
    // Same filesystem-root guard as path-policy: `/` exists and is a directory,
    // so without this an env-delivered root would silently open the whole tree.
    if (parse(root).root === root) {
      throw new WorkspacePolicyError(`${name} cannot grant access to the filesystem root: ${item}`);
    }
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

function scratchRootFromEnv(): string | undefined {
  const raw = process.env.PI_SIGMA_SCRATCH_ROOT?.trim();
  if (!raw) return undefined;
  try {
    const root = canonicalExistingAncestor(raw);
    const namespace = join(safeTempRoot(), "pi-sigma");
    if (root === namespace || !isWithin(namespace, root)) {
      throw new WorkspacePolicyError(`PI_SIGMA_SCRATCH_ROOT must be inside ${namespace}`);
    }
    return root;
  } catch (error) {
    if (error instanceof WorkspacePolicyError) throw error;
    throw new WorkspacePolicyError(`PI_SIGMA_SCRATCH_ROOT is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}
