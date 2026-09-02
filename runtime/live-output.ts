import type { LiveOutputSnapshot } from "./types.ts";

const MAX_LIVE_OUTPUT_CHARS = 64_000;
const MAX_LIVE_DISPLAY_CHARS = 6_000;

/** Append one RPC text delta while retaining the most recent bounded preview. */
export function appendLiveOutputDelta(
  current: LiveOutputSnapshot | undefined,
  delta: string,
  updatedAt: string,
  maxChars = MAX_LIVE_OUTPUT_CHARS,
): LiveOutputSnapshot {
  const limit = Math.max(1, Math.floor(maxChars));
  const combined = `${current?.text ?? ""}${delta}`;
  const clipped = combined.length > limit;
  return {
    text: clipped ? combined.slice(-limit) : combined,
    updatedAt,
    truncated: current?.truncated || clipped ? true : undefined,
  };
}

/** Append a visibly marked, tail-biased streaming preview to persisted lines. */
export function mergeTranscriptWithLiveOutput(
  transcript: readonly string[],
  liveOutput: LiveOutputSnapshot | undefined,
  maxChars = MAX_LIVE_DISPLAY_CHARS,
): string[] {
  if (!liveOutput?.text) return [...transcript];
  const limit = Math.max(1, Math.floor(maxChars));
  const displayClipped = liveOutput.text.length > limit;
  const text = (displayClipped ? liveOutput.text.slice(-limit) : liveOutput.text).trimEnd();
  const omitted = liveOutput.truncated || displayClipped;
  return [
    ...transcript,
    "system [live response · streaming]",
    ...(omitted ? ["system [… earlier streamed text omitted; showing latest output]"] : []),
    ...text.split(/\r?\n/).map((line) => `child-live ${line}`),
  ];
}
