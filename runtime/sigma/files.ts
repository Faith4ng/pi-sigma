import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Replace a document. First-writer-wins reservations must use exclusive creation instead. */
export function writeTextAtomically(
  filePath: string, content: string, options: { createParent?: boolean; flush?: boolean } = {},
): void {
  if (options.createParent !== false) mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  // Keep exclusive creation outside cleanup: never unlink someone else's file.
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      if (options.flush) fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, filePath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Preserve the original write/rename failure. */ }
    throw error;
  }
}

export function readTextIfExists(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}
