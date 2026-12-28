/**
 * Read a declaration only from the final standalone tool call/result pair on
 * the accepted answer's parent chain. User messages and structured interruptions
 * are freshness barriers even if a later branch jumps back behind them.
 * Malformed/ambiguous evidence stays unknown; report prose is never interpreted.
 */
import { SELF_REPORT_TOOL_NAME, parseSelfReportDetails, type ChildSelfReport } from "./self-report.ts";

/**
 * The transcript shape this module needs. `pane-runner.ts`'s `TranscriptEntry`
 * is structurally identical; it is declared here so the extractor stays free of
 * the runner (and of pi) and can be unit-tested on its own.
 */
export interface SelfReportTranscriptEntry {
  type?: string;
  timestamp?: string;
  /** pi's per-entry id, used to walk the session tree. */
  id?: string;
  /** pi's parent link: the id of the entry this one extends. */
  parentId?: string | null;
  message?: any;
}

function isMessageEntry(entry: SelfReportTranscriptEntry | undefined): boolean {
  return entry?.type === "message" && Boolean(entry.message) && typeof entry.message === "object";
}

function contentBlocks(message: any): any[] {
  return Array.isArray(message?.content) ? message.content : [];
}

/**
 * The assistant's final answer: the newest message entry, and an assistant turn
 * that does not end on a tool call. Mirrors `lastSettledReport`'s refusal so the
 * extractor is never handed a mid-work turn as the leaf.
 */
function finalAssistantEntry(entries: SelfReportTranscriptEntry[]): SelfReportTranscriptEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return undefined;
    if (contentBlocks(message).some((block: any) => block?.type === "toolCall")) return undefined;
    return entry;
  }
  return undefined;
}

/**
 * The declaration the final assistant message is answering, or `undefined`.
 *
 * `undefined` covers every "not provable" case: no declaration at all, one that
 * is not the immediate predecessor, a sibling-branch declaration, a mismatched
 * call/result pair, an error result, an invalid marker/version/enum, or a branch
 * that cannot be walked. It is always the answer the parent must treat as
 * "unknown" — never an inherited value.
 *
 * The walk is leaf-first and stops as soon as the three message entries it needs
 * are found, so a parent link that leaves the handed-in slice *above* the
 * declaration is irrelevant: only a break encountered before the third message
 * (or a duplicate id / cycle) makes the answer unknown.
 */
export function extractSelfReport(entries: SelfReportTranscriptEntry[]): ChildSelfReport | undefined {
  const leaf = finalAssistantEntry(entries);
  if (!leaf) return undefined;

  const boundary = entries.findLastIndex((entry) => entry.type === "message" && (
    entry.message?.role === "user"
    || (entry.message?.role === "assistant" && entry.message.stopReason === "aborted")
    || (entry.message?.role === "toolResult" && entry.message.details?.status === "aborted" && entry.message.details?.aborted === true)
  ));
  const byId = new Map<string, number>();
  for (let index = boundary + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (typeof entry?.id !== "string" || entry.id === "") continue;
    if (byId.has(entry.id)) return undefined;
    byId.set(entry.id, index);
  }

  const messages: SelfReportTranscriptEntry[] = [];
  let currentIndex = typeof leaf.id === "string" ? byId.get(leaf.id) : undefined;
  if (currentIndex === undefined) return undefined;
  let current: SelfReportTranscriptEntry | undefined = leaf;
  while (current) {
    if (typeof current.id !== "string" || current.id === "") return undefined;
    if (isMessageEntry(current)) messages.push(current);
    // Stop as soon as the three entries the pair needs are collected: the call's
    // own parent may lie outside the handed-in epoch slice and must not decide
    // the answer.
    if (messages.length >= 3) break;
    const parentId = current.parentId;
    if (parentId === undefined || parentId === null || parentId === "") break;
    if (typeof parentId !== "string") return undefined;
    const parentIndex = byId.get(parentId);
    // Reject missing links, forward references and cycles within the required pair.
    if (parentIndex === undefined || parentIndex >= currentIndex) return undefined;
    currentIndex = parentIndex;
    current = entries[parentIndex];
  }

  // final assistant → self_report result → the assistant tool call that made it.
  if (messages.length < 3) return undefined;
  const [finalAssistant, resultEntry, callEntry] = messages;
  if (finalAssistant !== leaf) return undefined;
  if (resultEntry.message?.role !== "toolResult") return undefined;
  if (resultEntry.message?.toolName !== SELF_REPORT_TOOL_NAME) return undefined;
  if (resultEntry.message?.isError) return undefined;
  if (callEntry.message?.role !== "assistant") return undefined;
  const calls = contentBlocks(callEntry.message).filter((block: any) => block?.type === "toolCall");
  // "Independent" means exactly one tool call, and it is the declaration. Any
  // other tool — including a parallel sibling in the same assistant batch — is
  // unknown.
  if (calls.length !== 1) return undefined;
  const call = calls[0];
  if (call?.name !== SELF_REPORT_TOOL_NAME) return undefined;
  if (typeof call.id !== "string" || call.id === "") return undefined;
  const resultCallId = resultEntry.message?.toolCallId;
  if (typeof resultCallId !== "string" || resultCallId !== call.id) return undefined;
  // Marker + version + both enums; a plausible-looking `details` is not enough.
  return parseSelfReportDetails(resultEntry.message?.details);
}
