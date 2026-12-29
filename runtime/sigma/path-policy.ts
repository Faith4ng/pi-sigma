import { existsSync, lstatSync, mkdirSync, realpathSync as nativeRealpath, rmSync, statSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SIGMA_SCRATCH_TTL_MS = 60 * 60 * 1000;
export const WRITE_DENY_ROOTS = [canonicalExistingAncestor(join(homedir(), "miniconda3"))] as const;

/** Pi's `UNICODE_SPACES` (dist/utils/paths.js:6). Copy it verbatim: a partial
 *  class makes the invariant below silently false for the missing code points. */
const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Match Pi's executor path resolution: `resolveToCwd()` -> `resolvePath()` ->
 * `normalizePath()` in `dist/utils/paths.js` (including `stripAtPrefix`,
 * `normalizeUnicodeSpaces`, `expandTilde`, and `fileURLToPath`).
 * Invariant: guardResolve(rawPath, cwd) === pi's resolveToCwd(rawPath, cwd).
 */
export function guardResolve(rawPath: string, cwd: string): string {
  let normalized = rawPath.replace(/^@/, "").replace(PI_UNICODE_SPACES, " ");
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  if (normalized.startsWith("file://")) normalized = fileURLToPath(normalized);
  return resolve(cwd, normalized);
}

export class WorkspacePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePolicyError";
  }
}

function resolveFromAncestor(inputPath: string, lookup: (path: string) => string | undefined): string {
  let candidate = resolve(inputPath);
  const missing: string[] = [];
  while (true) {
    const canonical = lookup(candidate);
    if (canonical !== undefined) return join(canonical, ...missing.reverse());
    missing.push(basename(candidate));
    const parent = dirname(candidate);
    if (parent === candidate) return resolve(inputPath);
    candidate = parent;
  }
}

/** Best-effort identity for sessions and other paths that can disappear. */
export function canonicalExistingAncestor(inputPath: string): string {
  return resolveFromAncestor(inputPath, path => existsSync(path) ? realpathOrResolve(path) : undefined);
}

/** Access checks may append missing components, but an existing link must resolve. */
export function canonicalAccessPath(inputPath: string): string {
  return resolveFromAncestor(inputPath, path => {
    try {
      // existsSync follows the last link and treats a dangling target as absent.
      if (!lstatSync(path, { throwIfNoEntry: false }) && dirname(path) !== path) return undefined;
      return nativeRealpath.native(path);
    } catch {
      throw new WorkspacePolicyError(`cannot resolve path segment (inaccessible or broken symlink): ${path}`);
    }
  });
}

export function canonicalPath(inputPath: string): string {
  return canonicalExistingAncestor(inputPath);
}

/**
 * Resolve a path for a write without ever following a symlink component.
 *
 * `realpath()` alone is insufficient here: it follows an existing symlink,
 * while a dangling symlink is reported as a missing path. Walk every lexical
 * component with lstat first so both forms are rejected before a host write
 * tool gets a chance to open the path.
 */
export function canonicalWritePath(inputPath: string): string {
  let candidate = resolve(inputPath);
  const suffix: string[] = [];

  while (true) {
    let entry: Stats;
    try {
      entry = lstatSync(candidate);
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw new WorkspacePolicyError(`cannot inspect write path segment: ${candidate}`);
      }
      const parent = dirname(candidate);
      if (parent === candidate) return resolve(inputPath);
      suffix.push(basename(candidate));
      candidate = parent;
      continue;
    }

    if (entry.isSymbolicLink()) {
      throw new WorkspacePolicyError(`write path contains a symlink segment: ${candidate}`);
    }

    const parent = dirname(candidate);
    if (parent === candidate) {
      let canonical: string;
      canonical = realpathOrResolve(candidate);
      return join(canonical, ...suffix.reverse());
    }
    suffix.push(basename(candidate));
    candidate = parent;
  }
}

/** Lexical containment alone does not check for symlinks or junctions. */
export function isLexicallyWithin(root: string, candidate: string): boolean {
  const remainder = relative(root, candidate);
  return remainder === "" || (remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder));
}

export function isWithin(root: string, candidate: string): boolean {
  return isLexicallyWithin(canonicalExistingAncestor(root), canonicalExistingAncestor(candidate));
}

export function assertDirectory(pathValue: string, label: string): string {
  const resolved = canonicalPath(pathValue);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new WorkspacePolicyError(`${label} must be an existing directory: ${pathValue}`);
  }
  return resolved;
}

/**
 * Refuse the filesystem root as a child access root.
 *
 * `/` passes `assertDirectory` (it exists and is a directory) and is never
 * equal to `$HOME`, so without this the dispatcher could be handed
 * `workspaceRoot="/"`. The test is `parse(p).root === p` rather than
 * `p === "/"` so it also holds for the root of any other drive/volume, not
 * just the POSIX spelling.
 *
 * Pure rejection: no access is granted or widened here.
 */
function assertNotFilesystemRoot(resolved: string, requested: string, label: string): void {
  if (parse(resolved).root === resolved) {
    throw new WorkspacePolicyError(
      `${label} resolves to the filesystem root (${resolved}); Pi Sigma refuses to grant child access to the filesystem root: ${requested}`,
    );
  }
}

export function resolveWorkspaceRoot(workspaceRoot: string | undefined, cwd: string): string {
  if (!workspaceRoot?.trim()) {
    throw new WorkspacePolicyError("fixer requires an explicit workspaceRoot; it will not infer $HOME as a workspace");
  }

  return resolveAccessRoot(workspaceRoot, cwd, "workspaceRoot");
}

/** Resolve an explicitly supplied child access/workspace root. */
export function resolveAccessRoot(root: string, cwd: string, label = "workspaceRoot"): string {
  const resolved = assertDirectory(isAbsolute(root) ? root : resolve(cwd, root), label);
  assertNotFilesystemRoot(resolved, root, label);
  const home = canonicalPath(homedir());
  if (resolved === home) {
    throw new WorkspacePolicyError(`${label} resolves to ~; Pi Sigma refuses to grant child access to the home directory`);
  }
  assertNotPermanentWritePath(resolved, root);
  return resolved;
}

/** Use the current project directory as the default child access root. */
export function resolveDefaultAccessRoot(cwd: string): string {
  const resolved = assertDirectory(cwd, "current working directory");
  assertNotFilesystemRoot(resolved, cwd, "current working directory");
  const home = canonicalPath(homedir());
  if (resolved === home) {
    throw new WorkspacePolicyError("current working directory resolves to ~; pass an explicit project workspaceRoot");
  }
  return resolved;
}

/**
 * Pi Sigma's own agent configuration under `$HOME`, opened for *reads* without
 * a per-dispatch authorization dialog.
 *
 * These are the exact paths the parent session already treats as first-class
 * inputs (`AGENTS.md` guidance, role profiles, skills, prompt templates). A
 * child reading them is not a widening of what a child may see — it removes a
 * modal prompt that only ever had one sane answer, on every dispatch.
 *
 * Deliberately absent: `sessions`, `auth.json*`, `settings.json`,
 * `models.json`, `run-history.jsonl`, `usage-cache.json`, `trust.json`,
 * `.npmrc`, `npm`, and bare `$HOME`. Only entries that actually exist are
 * returned (a missing optional root is skipped silently, never fatal), so this
 * is safe on a machine that has none of them and on a fresh install check.
 */
export function automaticAgentReadRoots(): string[] {
  const home = homedir();
  const roots: string[] = [];
  const agentsFile = join(home, ".pi", "agent", "AGENTS.md");
  if (existsSync(agentsFile)) roots.push(agentsFile);
  for (const directory of [
    join(home, ".pi", "agent", "skills"),
    join(home, ".pi", "agent", "agents"),
    join(home, ".pi", "agent", "prompts"),
    join(home, ".agents", "skills"),
  ]) {
    try {
      if (existsSync(directory) && statSync(directory).isDirectory()) roots.push(directory);
    } catch {
      // An unreadable optional root is skipped exactly like a missing one.
    }
  }
  return roots;
}

export function automaticReadRoots(workspaceRoot: string): string[] {
  return [workspaceRoot, safeTempRoot(), ...automaticAgentReadRoots()];
}

export function taskScratchRoot(taskId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
    throw new WorkspacePolicyError(`invalid task id for scratch root: ${taskId}`);
  }
  return join(safeTempRoot(), "pi-sigma", taskId);
}

/** Create a task-private scratch directory without following pre-existing symlinks. */
export function createTaskScratchRoot(taskId: string): string {
  const root = taskScratchRoot(taskId);
  const namespace = dirname(root);
  ensureDirectoryWithoutSymlinks(namespace);
  ensureDirectoryWithoutSymlinks(root);
  return root;
}

/** Remove only a validated Pi Sigma task scratch directory. */
export function removeTaskScratchRoot(root: string): void {
  const canonicalRoot = canonicalExistingAncestor(root);
  const namespace = join(safeTempRoot(), "pi-sigma");
  if (!isWithin(namespace, canonicalRoot) || canonicalRoot === namespace || basename(canonicalRoot) === "") return;
  rmSync(canonicalRoot, { recursive: true, force: true });
}

export function automaticWriteRoots(workspaceRoot: string, taskId?: string): string[] {
  return [workspaceRoot, ...(taskId ? [taskScratchRoot(taskId)] : [])]
    .filter((root) => !isTopLevelTempRoot(root));
}

export function isTopLevelTempRoot(pathValue: string): boolean {
  return canonicalExistingAncestor(pathValue) === safeTempRoot();
}

export function resolveAuthorizedRoots(
  cwd: string,
  workspaceRoot: string,
  authorizedPaths: readonly string[] = [],
  taskId?: string,
): string[] {
  return resolveAdditionalRoots(cwd, automaticWriteRoots(workspaceRoot, taskId), authorizedPaths, "writing");
}

export function resolveAuthorizedReadRoots(
  cwd: string,
  workspaceRoot: string,
  authorizedPaths: readonly string[] = [],
): string[] {
  return resolveAdditionalRoots(cwd, automaticReadRoots(workspaceRoot), authorizedPaths, "reading");
}

function resolveAdditionalRoots(
  cwd: string,
  initialRoots: readonly string[],
  authorizedPaths: readonly string[],
  action: "reading" | "writing",
): string[] {
  const roots = [...initialRoots];
  const home = canonicalPath(homedir());
  for (const raw of authorizedPaths) {
    if (!raw.trim()) continue;
    const resolved = isAbsolute(raw) ? raw : resolve(cwd, raw);
    const canonical = canonicalAccessPath(resolved);
    if (canonical === home) {
      throw new WorkspacePolicyError(`${action} directly to ~ is forbidden, even when explicitly authorized: ${raw}`);
    }
    if (parse(canonical).root === canonical) {
      throw new WorkspacePolicyError(`${action} the filesystem root is forbidden, even when explicitly authorized: ${raw}`);
    }
    if (action === "writing" && canonical === safeTempRoot()) {
      throw new WorkspacePolicyError(
        `writing directly to the system temp root (${safeTempRoot()}) is forbidden; grant a concrete subdirectory under it (e.g. ${join(safeTempRoot(), "<name>")}/) or use the task's automatic private scratch root: ${raw}`,
      );
    }
    if (action === "writing") {
      assertGitMetadataImmutable(canonical, raw);
      assertNotPermanentWritePath(canonical, raw);
    }
    roots.push(canonical);
  }
  return [...new Set(roots)];
}

export function isWriteAllowed(targetPath: string, allowedRoots: readonly string[]): boolean {
  try {
    assertPathAllowed(targetPath, allowedRoots, "write");
    return true;
  } catch {
    return false;
  }
}

export function assertWriteAllowed(targetPath: string, allowedRoots: readonly string[]): string {
  return assertPathAllowed(targetPath, allowedRoots, "write");
}

export function assertPathAllowed(
  targetPath: string,
  allowedRoots: readonly string[],
  action: "read" | "write" = "read",
  requestedPath = targetPath,
): string {
  let resolved: string;
  try {
    resolved = action === "write" ? canonicalWritePath(targetPath) : canonicalAccessPath(targetPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkspacePolicyError(
      `${action} blocked before resolution: requested ${requestedPath}; resolves to <rejected>; matched root: none; authorized roots: ${formatRoots(allowedRoots)}; ${detail}`,
    );
  }

  if (action === "write") {
    assertGitMetadataImmutable(resolved, requestedPath);
    assertNotPermanentWritePath(resolved, requestedPath);
  }

  const matchedRoot = allowedRoots.find((root) => isWithin(root, resolved));
  if (!matchedRoot) {
    throw new WorkspacePolicyError(
      `${action} blocked outside authorized roots: requested ${requestedPath}; resolves to ${resolved}; matched root: none; authorized roots: ${formatRoots(allowedRoots)}${symlinkOutboundHint(targetPath, resolved, allowedRoots)}`,
    );
  }
  return resolved;
}

/**
 * Explain *why* an inside-looking request landed outside, and name the one
 * thing that actually fixes it.
 *
 * `isWithin` canonicalizes both sides on purpose — a symlink must not smuggle a
 * request past the fence — so a path that merely *passes through* a symlink
 * under an authorized root gets blocked even though it reads as authorized. The
 * verdict is right and the message was not: this is what made two sub-agents of
 * the 0.85 audit bounce off `node_modules/` (a symlink to the global install)
 * with a `matched root: none` they could not act on. The answer is to tell the
 * caller the realpath, never to weaken the comparison; `authorizedPaths` accepts
 * the realpath verbatim, for the file or for its directory (both verified).
 */
function symlinkOutboundHint(targetPath: string, resolved: string, allowedRoots: readonly string[]): string {
  try {
    const lexical = resolve(targetPath);
    if (lexical === resolved) return "";
    const previouslyInside = allowedRoots.find(root => isLexicallyWithin(root, lexical));
    if (!previouslyInside) return "";
    return `; note: ${lexical} sits lexically inside authorized root ${previouslyInside}, but a symlink on the way resolves it outside every root; if that is intended, add "${resolved}" (or its directory) to authorizedPaths`;
  } catch {
    // Diagnostics must never change an allow/block decision.
    return "";
  }
}

function formatRoots(roots: readonly string[]): string {
  return roots.length > 0 ? roots.join(", ") : "none";
}

function hasPathSegment(pathValue: string, wanted: string): boolean {
  return resolve(pathValue).split(sep).some((segment) =>
    process.platform === "win32" ? segment.replace(/[. ]+$/, "").toLowerCase() === wanted.toLowerCase() : segment === wanted);
}

function assertGitMetadataImmutable(resolved: string, requestedPath: string): void {
  if (hasPathSegment(resolved, ".git")) {
    throw new WorkspacePolicyError(`write blocked: requested ${requestedPath}; resolves to ${resolved}; Git metadata is immutable for Pi Sigma children`);
  }
}

function writeDenyRoots(): string[] {
  const roots = [...WRITE_DENY_ROOTS];
  const raw = process.env.PI_SIGMA_WRITE_DENY_ROOTS?.trim();
  if (!raw) return roots;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkspacePolicyError(`PI_SIGMA_WRITE_DENY_ROOTS is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new WorkspacePolicyError("PI_SIGMA_WRITE_DENY_ROOTS must be a JSON array of paths");
  for (const item of parsed) {
    if (typeof item !== "string" || !item.trim()) {
      throw new WorkspacePolicyError("PI_SIGMA_WRITE_DENY_ROOTS must contain only non-empty string paths");
    }
    const canonical = canonicalExistingAncestor(item);
    if (!roots.includes(canonical)) roots.push(canonical);
  }
  return roots;
}

function assertNotPermanentWritePath(resolved: string, requestedPath: string): void {
  for (const denyRoot of writeDenyRoots()) {
    if (isWithin(denyRoot, resolved)) {
      throw new WorkspacePolicyError(`write blocked: requested ${requestedPath}; resolves to ${resolved}; ${denyRoot} is permanently read-only for Pi Sigma children`);
    }
  }
}

export function ensureDirectoryWithoutSymlinks(pathValue: string): void {
  const absolute = resolve(pathValue);
  const root = parse(absolute).root;
  let candidate = root;
  // Inspect ancestors too: an existing leaf under a symlinked parent is not
  // safe merely because lstat(leaf) says "directory".
  for (const segment of absolute.slice(root.length).split(sep).filter(Boolean)) {
    candidate = join(candidate, segment);
    let entry: Stats;
    try {
      entry = lstatSync(candidate);
    } catch (error) {
      if (!isMissingPathError(error)) throw new WorkspacePolicyError(`cannot inspect scratch root segment: ${candidate}`);
      try { mkdirSync(candidate, { mode: 0o700 }); }
      catch (createError: any) {
        if (createError?.code !== "EEXIST") throw createError;
      }
      // Another writer may have won mkdir. Only a fresh, non-following lstat
      // can distinguish its legitimate directory from a file/symlink collision.
      entry = lstatSync(candidate);
    }
    if (entry.isSymbolicLink()) throw new WorkspacePolicyError(`scratch root contains a symlink segment: ${candidate}`);
    if (!entry.isDirectory()) throw new WorkspacePolicyError(`scratch root is not a safe directory: ${candidate}`);
  }
}

function isMissingPathError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "ENOENT");
}

/**
 * On Windows the stock per-user system temp directory lives inside the profile
 * (`%LOCALAPPDATA%\Temp` -> `C:\Users\<name>\AppData\Local\Temp`), so the
 * POSIX "temp must not live under ~" invariant rejects every default Windows
 * install. Accept exactly that standard user temp directory there; the profile
 * itself and arbitrary directories under home remain rejected.
 */
function isWindowsUserTemp(root: string, home: string): boolean {
  if (process.platform !== "win32") return false;
  const localAppData = process.env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
  return root === canonicalPath(join(localAppData, "Temp"));
}

export function safeTempRoot(): string {
  const root = canonicalPath(tmpdir());
  const home = canonicalPath(homedir());
  if (root === home || (isWithin(home, root) && !isWindowsUserTemp(root, home))) {
    throw new WorkspacePolicyError("system temp directory resolves inside ~; Pi Sigma refuses to create task scratch there");
  }
  return root;
}

function realpathOrResolve(candidate: string): string {
  try {
    return nativeRealpath.native(candidate);
  } catch {
    return resolve(candidate);
  }
}
