import { readFileSync } from "node:fs";

export interface ProcessIdentity {
  state: string;
  /** Kernel ticks since boot. Keep this lossless and compatible with stored records. */
  startTime: string;
}

/** The command name in /proc/<pid>/stat may itself contain spaces, ')' or newlines. */
export function parseProcStat(raw: string): ProcessIdentity | undefined {
  const end = raw.lastIndexOf(") ");
  if (end < 0 || !/^\d+ \(/.test(raw)) return undefined;
  const fields = raw.slice(end + 2).trim().split(/\s+/);
  const state = fields[0], startTime = fields[19]; // suffix starts at field 3, starttime is field 22
  if (!/^[a-zA-Z]$/.test(state) || !startTime || !/^\d+$/.test(startTime)) return undefined;
  return { state, startTime };
}

export function readProcessIdentity(pid: number): ProcessIdentity | undefined {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try { return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8")); }
  catch { return undefined; }
}

export function readProcessStartTime(pid: number): string | undefined {
  return readProcessIdentity(pid)?.startTime;
}

/** Features that must prove OS process identity cannot fall back to a bare PID. */
export function linuxProcessRequirement(): string | undefined {
  if (process.platform !== "linux") return "requires Linux with readable /proc process identities";
  if (!readProcessIdentity(process.pid)) return "requires readable /proc process identities";
  return undefined;
}

/** A signal to a recorded child requires a positive identity match, even on hosts without procfs. */
export function matchesChildProcess(pid: number, expected: string | undefined, read = readProcessStartTime): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && !!expected && read(pid) === expected;
}

/** Probe only. A lease must be retained when the owner exists but is inaccessible. */
export function processPresence(pid: number): "present" | "inaccessible" | "absent" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "absent";
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "inaccessible";
  }
}
