import { isRecord } from "./values.ts";

export const SESSION_HEADER_BYTES = 64 * 1024;

/** Try id-bearing filenames first, retaining the caller's directory order within each group. */
export function sessionCandidates(names: readonly string[], sessionId: string): [string[], string[]] {
  const prefix = sessionId.slice(0, 8);
  const preferred: string[] = [], legacy: string[] = [];
  for (const name of names) {
    if (name.endsWith(".jsonl")) (name.includes(prefix) ? preferred : legacy).push(name);
  }
  return [preferred, legacy];
}

export function matchesSessionHeader(bytes: Buffer, sessionId: string): boolean {
  const end = bytes.indexOf(10);
  if (end < 0 && bytes.length >= SESSION_HEADER_BYTES) return false;
  const line = bytes.toString("utf8", 0, end < 0 ? bytes.length : end);
  const header = parseTranscriptRecord(line.replace(/^\uFEFF/, ""));
  return header?.type === "session" && header.id === sessionId;
}

/** Slice bytes before decoding. A tail can start halfway through a UTF-8 character. */
export function transcriptTail(bytes: Buffer, start: number): Buffer {
  if (!start) return bytes;
  const newline = bytes.indexOf(10);
  return bytes.subarray(newline < 0 ? bytes.length : newline + 1);
}

export function parseTranscriptRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function extractMessageText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text")
    .map((part) => typeof part.text === "string" ? part.text : "")
    .filter(Boolean)
    .join(" ");
}
