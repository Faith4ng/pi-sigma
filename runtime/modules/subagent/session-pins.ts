import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writeTextAtomically } from "../../sigma/files.ts";
import type { SessionRow } from "./session-index.ts";

export interface SessionPin {
  id: string;
  path?: string;
  title?: string;
  pinnedAt: string;
}

export const MAX_SESSION_PINS = 200;

export function pinStorePath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "pi-sigma-pins.json");
}

export interface LoadedSessionPins {
  pins: SessionPin[];
  warnings: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function wholeFileWarning(path: string, detail: string): string {
  return `Pi Sigma session pins ${path} could not be parsed (${detail}); ignoring every session pin.`;
}

export function loadSessionPins(filePath: string = pinStorePath()): LoadedSessionPins {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { pins: [], warnings: [] };
    return { pins: [], warnings: [wholeFileWarning(filePath, error?.message ?? String(error))] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      pins: [],
      warnings: [wholeFileWarning(filePath, error instanceof Error ? error.message : String(error))],
    };
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.pins)) {
    const detail = !isPlainObject(parsed)
      ? "the document is not an object"
      : parsed.version !== 1
        ? `version is ${JSON.stringify(parsed.version)}, not 1`
        : '"pins" is not an array';
    return { pins: [], warnings: [wholeFileWarning(filePath, detail)] };
  }

  const pins: SessionPin[] = [];
  const warnings: string[] = [];
  for (const [index, value] of parsed.pins.entries()) {
    if (!isPlainObject(value) || typeof value.id !== "string" || value.id.length === 0 || typeof value.pinnedAt !== "string") {
      warnings.push(`Pi Sigma session pins ${filePath} has an invalid pin at index ${index}; ignoring that session pin.`);
      continue;
    }
    const pin: SessionPin = { id: value.id, pinnedAt: value.pinnedAt };
    if (typeof value.path === "string") pin.path = value.path;
    if (typeof value.title === "string") pin.title = value.title;
    pins.push(pin);
  }
  return { pins, warnings };
}

export function saveSessionPins(pins: readonly SessionPin[], filePath: string = pinStorePath()): void {
  const doc = { version: 1, pins };
  writeTextAtomically(filePath, `${JSON.stringify(doc, null, 2)}\n`);
}

/** Pins use the stable session header id as their key; replacing one makes it the newest stored entry. */
export function withPin(pins: readonly SessionPin[], pin: SessionPin): SessionPin[] {
  return [...pins.filter((candidate) => candidate.id !== pin.id), pin].slice(-MAX_SESSION_PINS);
}

export function withoutPin(pins: readonly SessionPin[], id: string): SessionPin[] {
  return pins.filter((pin) => pin.id !== id);
}

/**
 * Pinning changes order only, never visibility. In a tree, the hoisted unit is
 * the pinned row plus its contiguous, currently unfolded descendants; flat
 * views hoist each pinned row independently.
 */
export function hoistPinnedRows(
  rows: readonly SessionRow[],
  depths: ReadonlyMap<string, number> | undefined,
  pinned: ReadonlySet<string>,
): SessionRow[] {
  if (rows.length === 0 || pinned.size === 0) return rows.slice();

  const hoisted: SessionRow[] = [];
  const remaining: SessionRow[] = [];
  const depth = (row: SessionRow): number => depths?.get(row.resolvedPath) ?? 0;
  for (let index = 0; index < rows.length;) {
    const start = index;
    index += 1;
    if (pinned.has(rows[start]!.id)) {
      const rootDepth = depth(rows[start]!);
      while (index < rows.length && depth(rows[index]!) > rootDepth) index += 1;
      hoisted.push(...rows.slice(start, index));
    } else {
      remaining.push(rows[start]!);
    }
  }
  return [...hoisted, ...remaining];
}
