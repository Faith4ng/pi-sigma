import { createHash } from "node:crypto";
import fs, { closeSync, constants, fstatSync, openSync, opendirSync, readSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { REVIEWER_TOOLS } from "../../../sigma/role-profile.ts";
import { hasProtectedContent, reviewerFileType } from "./reviewer-content.ts";

/** Exact names, never roots. A directory grant does not grant any of its members. */
export interface ReviewerScope {
  workspace: string;
  files: readonly string[];
  directories: readonly string[];
}

const MAX_SCOPE_BYTES = 64 * 1024;
const MAX_ENTRIES = 512;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIRECTORY_BYTES = 8 * MAX_FILE_BYTES;
const SCOPE = "PI_SIGMA_REVIEWER_SCOPE";

class Refusal extends Error {}
function requireSafe(value: unknown, reason: string): asserts value {
  if (!value) throw new Refusal(reason);
}

function exactFields(input: unknown, names: string[]): asserts input is Record<string, unknown> {
  const valid = input !== null && typeof input === "object" && !Array.isArray(input)
    && [null, Object.prototype].includes(Object.getPrototypeOf(input)) && Reflect.ownKeys(input).length === names.length
    && names.every((name) => {
      const field = Object.getOwnPropertyDescriptor(input, name);
      return field?.enumerable && Object.hasOwn(field, "value");
    });
  requireSafe(valid, "missing, unexpected or malformed fields");
}

// Restrict spellings instead of attempting to emulate every path alias of every tool.
function segment(name: string) {
  requireSafe(/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(name) && name === name.normalize("NFC"), "unsafe path spelling");
  requireSafe(!/^(?:id_|credentials?|secrets?|sessions?$|tasks?$|logs?$|transcripts?$|reports?$|state$|scratch$|private$|history$)/i.test(name)
    && !/(?:^|[._-])(?:auth|secrets?|credentials?|passwords?|tokens?|private[-_]?key|env|pem|key|sqlite\w*|db|log|jsonl|history)(?:[._-]|$)/i.test(name),
  "protected or sensitive path");
}

function relativeName(name: unknown): asserts name is string {
  requireSafe(typeof name === "string" && name.length <= 512, "invalid relative path");
  for (const part of name.split("/")) segment(part);
}

function within(parent: string, path: string) {
  return path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

// Check the private root's own name and its destination. Never enumerate it or
// open its contents. A present but unresolved root is not proof of absence.
function privateAliases(root: string) {
  requireSafe(isAbsolute(root) && resolve(root) === root, "ambiguous private root");
  if (!fs.lstatSync(root, { throwIfNoEntry: false })) return [root];
  return [root, fs.realpathSync.native(root)];
}

// Bind both the sources and their resolutions. Recomputing just the current
// exclusions could release a private target when an env value or link moves.
function checkPrivateRoots(workspace: string, entries: readonly string[]) {
  requireSafe(typeof workspace === "string" && isAbsolute(workspace) && workspace === resolve(workspace)
    && workspace !== parse(workspace).root, "expected a canonical absolute workspace");
  for (const part of workspace.slice(parse(workspace).root.length).split(sep)) segment(part);
  const { HOME, TMPDIR, TMP, TEMP, XDG_STATE_HOME, PI_CODING_AGENT_DIR } = process.env;
  const sources = [HOME, TMPDIR, TMP, TEMP, XDG_STATE_HOME, PI_CODING_AGENT_DIR];
  const home = homedir();
  // A custom TMPDIR does not retire either fixed scratch namespace. Resolve
  // every protected root before checking grants or binding the configuration.
  const tempRoots = [...new Set([tmpdir(), "/tmp", "/var/tmp"])];
  const broad = [home, ...tempRoots].flatMap(privateAliases);
  requireSafe(!broad.some((root) => within(workspace, root)), "broad home or temporary root");
  const protectedRoots = [
    "/dev", "/proc", "/sys", "/run", "/etc", "/var/run",
    ...tempRoots.map((root) => join(root, "pi-sigma")),
    XDG_STATE_HOME || join(home, ".local", "state"),
    PI_CODING_AGENT_DIR || join(home, ".pi", "agent"),
  ].flatMap(privateAliases);
  for (const entry of ["", ...entries]) {
    const target = join(workspace, entry);
    requireSafe(!protectedRoots.some((root) => within(root, target)), "protected workspace or private target");
  }
  // A consistency check, not authentication. Keep private pathnames off the wire.
  return createHash("sha256").update(JSON.stringify([sources, broad, protectedRoots])).digest("hex");
}

function names(input: readonly string[]) {
  requireSafe(Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype && input.length <= MAX_ENTRIES
    && Reflect.ownKeys(input).length === input.length + 1, "invalid scope list");
  return Array.from({ length: input.length }, (_, i) => {
    const value = Object.getOwnPropertyDescriptor(input, i)?.value;
    relativeName(value);
    return value;
  });
}

/** The only supported wire representation. Ordinary child settings are not grants. */
export function reviewerEnvironment(scope: ReviewerScope) {
  exactFields(scope, ["workspace", "files", "directories"]);
  const { workspace } = scope;
  const files = names(scope.files), directories = names(scope.directories);
  const all = [...files, ...directories];
  requireSafe(files.length && all.length <= MAX_ENTRIES && new Set(all).size === all.length, "empty, duplicate or oversized scope");
  const privateRootsHash = checkPrivateRoots(workspace, all);
  for (const file of files) {
    requireSafe(reviewerFileType(file), "unsupported reviewer file type");
    requireSafe(!all.some((entry) => entry.startsWith(file + "/")), "file cannot contain another grant");
  }
  for (const dir of directories) {
    requireSafe(files.some((file) => dirname(file) === dir), "directory requires explicit file grants");
  }
  const wire = JSON.stringify({ version: 1, role: "reviewer", workspace, files, directories, privateRootsHash });
  requireSafe(Buffer.byteLength(wire) <= MAX_SCOPE_BYTES, "oversized reviewer scope");
  return Object.freeze({
    PI_SIGMA_CHILD: "1", PI_SIGMA_ROLE: "reviewer", PI_SIGMA_WORKSPACE_ROOT: workspace, [SCOPE]: wire,
    PI_SIGMA_ALLOWED_TOOLS: JSON.stringify(REVIEWER_TOOLS), PI_SIGMA_ALLOWED_READ_ROOTS: "[]",
    PI_SIGMA_ALLOWED_WRITE_ROOTS: "[]", PI_SIGMA_BLOCKED_READ_ROOTS: "[]", PI_SIGMA_SCRATCH_ROOT: "",
  });
}

export function hasReviewerBoundary(env: NodeJS.ProcessEnv) {
  return env[SCOPE] !== undefined || env.PI_SIGMA_ROLE?.trim().toLowerCase() === "reviewer";
}

function directory(path: string) {
  const stat = fs.lstatSync(path, { bigint: true });
  requireSafe(stat.isDirectory() && fs.realpathSync.native(path) === path, "missing directory or linked path");
  return stat;
}

function parentDirectory(workspace: string, name: string) {
  const root = directory(workspace);
  let parent = workspace;
  for (const part of name.split("/").slice(0, -1)) {
    parent = join(parent, part);
    requireSafe(directory(parent).dev === root.dev, "cross-device path");
  }
  return root.dev;
}

/** Inspect only a granted, non-linked regular text file, never a device or FIFO. */
function inspectFile(workspace: string, name: string, budget: number, metadataOnly = false) {
  const device = parentDirectory(workspace, name);
  const path = join(workspace, name);
  const entry = fs.lstatSync(path, { bigint: true });
  requireSafe(entry.isFile() && entry.nlink === 1n && entry.dev === device, "linked, special or cross-device file");
  requireSafe(entry.size <= Math.min(MAX_FILE_BYTES, budget), "file inspection budget exceeded");
  if (metadataOnly) return { name, count: Number(entry.size), text: "", version: `${entry.dev}/${entry.ino}/${entry.ctimeNs}` };
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    requireSafe(opened.ino === entry.ino && opened.dev === entry.dev && opened.ctimeNs === entry.ctimeNs,
      "file changed during inspection");
    const bytes = Buffer.alloc(Number(entry.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    requireSafe(count === Number(entry.size) && fstatSync(fd, { bigint: true }).ctimeNs === entry.ctimeNs,
      "incomplete or unstable file inspection");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
    requireSafe(!hasProtectedContent(name, text), "protected or non-text content");
    const after = fs.lstatSync(path, { bigint: true });
    requireSafe(after.ino === opened.ino && after.dev === opened.dev && after.ctimeNs === opened.ctimeNs
      && after.nlink === 1n && fs.realpathSync.native(path) === path, "unstable file identity");
    return { name, count, text, version: `${after.dev}/${after.ino}/${after.ctimeNs}` };
  } finally {
    closeSync(fd);
  }
}

// Only closed leaf directories: a filter is not evidence of traversal safety.
function inspectDirectory(scope: ReviewerScope, name: string, metadataOnly: boolean) {
  requireSafe(scope.directories.includes(name), "directory not explicitly granted");
  const device = parentDirectory(scope.workspace, name);
  const path = join(scope.workspace, name);
  const before = directory(path);
  requireSafe(before.dev === device, "cross-device directory");
  const missing = new Set(scope.files.filter((file) => dirname(file) === name));
  const members: ReturnType<typeof inspectFile>[] = [];
  let budget = MAX_DIRECTORY_BYTES;
  const stream = opendirSync(path);
  try {
    for (let item; (item = stream.readSync()) !== null;) {
      const file = `${name}/${item.name}`;
      requireSafe(item.isFile() && missing.delete(file), "directory contains an ungranted or non-file entry");
      const member = inspectFile(scope.workspace, file, budget, metadataOnly);
      members.push(member);
      budget -= member.count;
    }
  } finally {
    stream.closeSync();
  }
  const after = directory(path);
  requireSafe(!missing.size && after.ino === before.ino && after.ctimeNs === before.ctimeNs, "directory incomplete or changed");
  return { members: members.sort((a, b) => a.name < b.name ? -1 : 1), version: `${after.dev}/${after.ino}/${after.ctimeNs}` };
}

function authorize(scope: ReviewerScope, tool: string, input: unknown, metadataOnly: boolean) {
  requireSafe(REVIEWER_TOOLS.some((name) => name === tool), "tool not allowed");
  exactFields(input, tool === "grep" || tool === "find" ? ["path", "pattern"] : ["path"]);
  const { path, pattern } = input;
  relativeName(path);
  if (tool === "read" || tool === "grep") {
    requireSafe(scope.files.includes(path), "file not explicitly granted");
    if (tool === "grep") {
      requireSafe(typeof pattern === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_ ]{0,127}$/u.test(pattern), "grep requires a simple literal");
    }
    const member = inspectFile(scope.workspace, path, MAX_FILE_BYTES, metadataOnly);
    return { members: [member], version: member.version };
  } else {
    if (tool === "find") {
      requireSafe(typeof pattern === "string" && !pattern.includes("/") && scope.files.includes(`${path}/${pattern}`),
        "find requires the exact name of a granted member");
    }
    return inspectDirectory(scope, path, metadataOnly);
  }
}

function blocked(reason: string) {
  return { block: true as const, reason: `Pi Sigma reviewer blocked: ${reason}` };
}

/** Always return a policy, including when setup fails. No fallback to ordinary roots. */
export function reviewerGuard(env: NodeJS.ProcessEnv) {
  try {
    const raw = env[SCOPE];
    requireSafe(raw && Buffer.byteLength(raw) <= MAX_SCOPE_BYTES, "missing or oversized scope");
    const scope: ReviewerScope & { privateRootsHash: string } = JSON.parse(raw);
    const expected = reviewerEnvironment({ workspace: scope.workspace, files: scope.files, directories: scope.directories });
    const matches = () => Object.entries(expected).every(([key, value]) => env[key] === value);
    // Re-encoding also rejects duplicate/extra keys, wrong version/role and noncanonical JSON.
    requireSafe(matches(), "inconsistent role, workspace, private roots or boundary configuration");
    const entries = [...scope.files, ...scope.directories];
    let revoked = false;
    const capture = (event: { toolName: string; input: unknown }, ctx: { cwd: string }, metadataOnly = false) => {
      requireSafe(!revoked, "private roots or boundary changed; reinitialization required");
      try {
        requireSafe(matches() && ctx.cwd === scope.workspace, "workspace or boundary changed");
        requireSafe(checkPrivateRoots(scope.workspace, entries) === scope.privateRootsHash, "private roots changed");
      } catch (error) {
        // Restoring a prior environment must not revive a revoked callback.
        revoked = true;
        throw new Refusal(error instanceof Refusal ? error.message : "cannot verify private roots or boundary");
      }
      return authorize(scope, event.toolName, event.input, metadataOnly);
    };
    return {
      tools: REVIEWER_TOOLS,
      // The broker consumes these already inspected bytes. No second, unchecked open.
      capture,
      check(event: { toolName: string; input: unknown }, ctx: { cwd: string }) {
        try {
          capture(event, ctx);
          return undefined;
        } catch (error) {
          return blocked(error instanceof Refusal ? error.message : "cannot safely inspect target or input");
        }
      },
    };
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : "malformed reviewer configuration";
    return { tools: [] as readonly string[], check: () => blocked(reason), capture: (): never => { throw new Refusal(reason); } };
  }
}
