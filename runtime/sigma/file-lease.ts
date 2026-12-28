import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalExistingAncestor, ensureDirectoryWithoutSymlinks, safeTempRoot } from "./path-policy.ts";

interface Owner { pid: number; startTime?: string; token: string }

export function processStartTime(pid: number): string | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  } catch { return undefined; }
}

export function ownerAlive(owner: Pick<Owner, "pid" | "startTime">): boolean {
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); } catch (error: any) { return error?.code === "EPERM"; }
  const current = processStartTime(owner.pid);
  return !owner.startTime || !current || owner.startTime === current;
}

function readOwner(path: string): Owner | undefined {
  try {
    const owner = JSON.parse(readFileSync(path, "utf8"));
    if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || typeof owner.token !== "string") return undefined;
    return owner;
  } catch { return undefined; }
}

/** A lease could not be taken; carries enough context for a user-facing notice. */
export class LeaseConflictError extends Error {
  readonly kind: string;
  readonly identity: string;
  readonly reason: "owned" | "unknown" | "busy";
  readonly ownerPid?: number;
  constructor(kind: string, identity: string, reason: LeaseConflictError["reason"], ownerPid?: number) {
    const detail = reason === "busy"
      ? `${kind} lease is busy`
      : reason === "owned"
        ? `${kind} is already owned by another process`
        : `${kind} ownership is unknown`;
    super(`Pi Sigma ${detail}: ${identity}${ownerPid !== undefined ? ` (pid ${ownerPid})` : ""}`);
    this.name = "LeaseConflictError";
    this.kind = kind;
    this.identity = identity;
    this.reason = reason;
    this.ownerPid = ownerPid;
  }
}

/** Exclusive, non-waiting lease. Unknown/corrupt owners fail closed. */
export class FileLease {
  private released = false;
  readonly path: string;
  private readonly owner: Owner;
  private constructor(path: string, owner: Owner) { this.path = path; this.owner = owner; }

  static acquire(kind: string, identity: string, root = process.env.PI_SIGMA_TMP_ROOT || safeTempRoot()): FileLease {
    const dir = join(root, "pi-sigma", "leases");
    ensureDirectoryWithoutSymlinks(dir);
    const key = createHash("sha256").update(`${kind}:${canonicalExistingAncestor(identity)}`).digest("hex");
    const path = join(dir, `${key}.lock`);
    const owner: Owner = { pid: process.pid, startTime: processStartTime(process.pid), token: randomUUID() };
    const create = (): FileLease => {
      const fd = openSync(path, "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify(owner)); } finally { closeSync(fd); }
      return new FileLease(path, owner);
    };
    try { return create(); } catch (error: any) { if (error?.code !== "EEXIST") throw error; }
    // Serialize stale-owner reclamation, never sleep in the host event loop.
    const reclaim = `${path}.reclaim`;
    let fd: number;
    try { fd = openSync(reclaim, "wx", 0o600); }
    catch { throw new LeaseConflictError(kind, identity, "busy"); }
    try {
      const previous = readOwner(path);
      if (!previous || ownerAlive(previous)) {
        throw new LeaseConflictError(kind, identity, previous ? "owned" : "unknown", previous?.pid);
      }
      unlinkSync(path);
      return create();
    } finally { closeSync(fd); unlinkSync(reclaim); }
  }

  release(): void {
    if (this.released) return;
    if (readOwner(this.path)?.token === this.owner.token) unlinkSync(this.path);
    this.released = true;
  }
}
