import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";

/** Structural checks only. Every caller still owns its command policy. */
export function isStringArgv(value: unknown): value is [string, ...string[]] {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (const arg of value) if (typeof arg !== "string") return false;
  return true;
}

const SHELLS = new Set(["bash", "sh", "dash", "zsh", "fish", "ksh"]);
export function isShellProgram(name: string): boolean {
  return SHELLS.has(name);
}

export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/** Never consult the working directory or launch through a .cmd/.bat shell. */
export function executableOnPath(name: string, path = process.env.PATH ?? ""): string | undefined {
  if (!name || name !== basename(name)) return undefined;
  const file = process.platform === "win32" && !/\.exe$/i.test(name) ? name + ".exe" : name;
  for (const entry of path.split(delimiter)) {
    const dir = process.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry;
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, file);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** Quote exactly one argument. An embedded apostrophe must leave and re-enter single quotes. */
export function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Short spellings keep long pane launch commands within the terminal's input budget. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_.@:/+=-]+$/.test(value) ? value : quotePosixArg(value);
}

function quotePowerShellArg(value: string): string {
  // PowerShell also recognizes typographic single quotes as delimiters.
  return `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/** Only for a host-built launcher sent to a terminal. Never interpolate task command text. */
export function paneLauncher(bin: string, args: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const argv = [bin, ...args];
  if (!bin.trim() || argv.some(arg => /[\p{Cc}\u2028\u2029]/u.test(arg))) throw new Error("Invalid pane launcher argument");
  return platform === "win32" ? `& ${argv.map(quotePowerShellArg).join(" ")}` : argv.map(shellQuote).join(" ");
}
