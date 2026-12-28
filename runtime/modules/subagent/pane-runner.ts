/**
 * Pane runner: launches a sigma child as a *real* pi TUI inside its own herdr
 * tab, supervises it, and extracts the report from the child's session JSONL.
 *
 * It satisfies the `ChildRunOptions → ChildRunResult` contract consumed by
 * `TaskManager`. The pane backend is the only backend, and it is what fixed the
 * four v1 pain points (DESIGN-v2 §1): the child has a real TTY, so nothing has
 * to be truncated, faked, or auto-cancelled.
 *
 * Two supervision rules, both learned the hard way (DESIGN-v2 §14/§15):
 *  - **Level-triggered, never edge-triggered.** herdr state is a level; the
 *    event stream is only an accelerator that pokes the poll loop. A child that
 *    finishes before we subscribe must still be recognized.
 *  - **Completion needs two conditions**: a settled status AND a settled
 *    transcript (a released `blocked` also lands on `done` — measured 3 of 4
 *    times, which is exactly why H5 never drives that state machine; see
 *    `runtime/modules/subagent/blocked-policy.ts`).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SUPPORTED_HERDR_PROTOCOLS,
  type AgentInfo,
  Herdr,
  HerdrSocket,
  HERDR_EVENT,
  decodeBlockedLabel,
  detectContext,
  isSupportedProtocol,
  statusAsync,
  type TabInfo,
  toAgentName,
  toPaneLabel,
} from "../../sigma/herdr.ts";
import { claimTab, classifyClaim, pruneTabClaims, readTabClaim, releaseTabClaim } from "../../sigma/tab-claims.ts";
import { doneGraceMs as configDoneGraceMs, egressTrust, finishedPaneTtlMs, trustedEgressCidrs } from "../../sigma/config.ts";
import { LIBRARIAN_SEARCH_GRANT_ENV } from "./librarian-search-bridge.ts";
import { installedChildPiGate, PI_GATE_NPM_SHELL_ENV } from "./child-pi-gate.ts";
import { decodeBlockedSignal, withWaitingMark } from "./blocked-policy.ts";
// The wire format of the generation token has exactly one home — the child side
// that writes it. Importing the parser instead of re-deriving it here is what
// keeps a parent/reload mixed state (new parent, old child) from being guessed
// at twice. See `runtime/modules/subagent/child/generation-bridge.ts`.
import { generationTokenToolTicks } from "./child/generation-bridge.ts";
import { extractSelfReport } from "./self-report-transcript.ts";
import type { ChildSelfReport } from "./self-report.ts";
import { reportSuppressed } from "../../sigma/timer-guard.ts";
import { FileLease } from "../../sigma/file-lease.ts";
import { hostState, RUNTIME_DIR } from "../../sigma/host-runtime.ts";
import { abortable, checkRunning } from "../../sigma/run-lifecycle.ts";
import { canonicalExistingAncestor, ensureDirectoryWithoutSymlinks, safeTempRoot } from "../../sigma/path-policy.ts";
import { ChildTranscriptReader, findSessionFile, readTranscriptTail, type TranscriptEntry } from "../../sigma/transcript-reader.ts";
export { findSessionFile, newestSessionFile } from "../../sigma/transcript-reader.ts";
export type { TranscriptEntry } from "../../sigma/transcript-reader.ts";
import {
  ROLE_TOOLS,
  type ChildFollowUpResult,
  type ChildFollowUpSender,
  type ChildInterruptOutcome,
  type ChildInterruptSender,
  type ChildRunOptions,
  type ChildRunResult,
  type ProgressUpdate,
  type TaskRecord,
} from "./types.ts";

const READY_TIMEOUT_MS = 60_000;
/** How long to wait for a prompt to show up in the child transcript per round. */
const DELIVERY_CONFIRM_MS = 20_000;
const DELIVERY_ROUNDS = 1;

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs = 1_000, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    checkRunning(signal);
    if (await abortable(Promise.resolve(predicate()), signal)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await abortable(new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining))), signal);
  }
}
const POLL_MS = 1_500;
const INTERRUPT_SETTLE_MS = 15_000;
/** Maximum wait for one parent-requested ESC to produce observable evidence. */
export const INTERRUPT_CONFIRM_MS = 10_000;
/** A blocked pane is a human-owned permission dialog, never a parent approval surface. */
export const BLOCKED_INTERRUPT_REASON = "this is a dialog for a human to answer; the parent may cancel it but cannot approve it";
export const DEFAULT_PANE_LIVENESS_AFTER_MS = 45_000;

/**
 * The phase a pane-liveness sample is reported under. Load-bearing, not copy:
 * `TaskManager` recognises it to keep the signal activity-only (a footer ticker
 * must not become the Job Board phase), and `probe:stalled` uses it to attribute
 * a cure. One definition here, imported everywhere.
 */
export const PANE_LIVENESS_PHASE = "child is producing output";

/** Child-internal provider delta motion; activity-only just like pane liveness. */
export const GENERATION_PHASE = "child provider generation heartbeat";

/**
 * Child-internal "a tool is in flight right now" motion: the same token, the
 * `tN` segment. Activity-only like the two above — it says the child is alive,
 * never what the tool is doing, and must never become durable Job Board text.
 */
export const TOOL_PHASE = "child tool execution heartbeat";

/** Which segment of the generation token moved. */
export type GenerationEvidenceKind = "delta" | "tool";

/**
 * A generation token is evidence only after it changes between parent samples.
 * Missing/expired tokens preserve the baseline and never manufacture motion.
 *
 * `kind` attributes the motion so the board/`onProgress` phase says what actually
 * moved: `tool` when only the `tN` segment changed (a silent tool executing),
 * `delta` when the epoch/count changed. A legacy `epoch:count` token has no `t`
 * segment at all and therefore always reads as `delta` — which is also the
 * parent-new/child-old mixed state after a `/reload`.
 */
export function generationEvidence(
  previous: string | undefined,
  current: unknown,
): { value: string | undefined; evidence: boolean; kind: GenerationEvidenceKind } {
  if (typeof current !== "string" || current.trim() === "") return { value: previous, evidence: false, kind: "delta" };
  if (previous === undefined) return { value: current, evidence: false, kind: "delta" };
  if (current === previous) return { value: current, evidence: false, kind: "delta" };
  const before = generationTokenToolTicks(previous);
  const after = generationTokenToolTicks(current);
  const movedEpochOrCount = generationTokenDeltaPart(previous) !== generationTokenDeltaPart(current);
  const kind: GenerationEvidenceKind = before !== undefined && after !== undefined && before !== after && !movedEpochOrCount
    ? "tool"
    : "delta";
  return { value: current, evidence: true, kind };
}

/** The `epoch:count` half of a token — the part that is *not* the tool segment. */
function generationTokenDeltaPart(token: string): string {
  const parts = token.split(":");
  return parts.length === 3 ? `${parts[0]}:${parts[1]}` : token;
}

/**
 * Delay before the supervisor samples the pane footer for output-token motion.
 * `0` disables the probe completely; invalid values retain the safe default.
 */
export function paneLivenessAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PI_SIGMA_PANE_LIVENESS_AFTER_MS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_PANE_LIVENESS_AFTER_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_PANE_LIVENESS_AFTER_MS;
}

/**
 * Pull pi's session counters out of a pane footer sample.
 *
 * pi builds the stats line by pushing **each counter as its own fragment**
 * (`dist/modes/interactive/components/footer.js`: `↑<in>`, then `↓<out>`, then
 * `R`/`W`/`CH`/cost/(auto)) and skips any fragment whose total is zero, so the
 * two arrows are *not* guaranteed to be adjacent - a footer can legitimately
 * read `↓43k R4.5M CH99.6%` with no `↑` at all, and a narrow pane or an extended
 * status line can put other text between them (`↑ 4.8M (U 642k + R 4.1M) |
 * ↓ 57k | c 97.4%`). Requiring an `↑…↓…` pair was measured to kill the probe
 * silently: a real sigma child produced zero signatures across a 30s streaming
 * turn. Each arrow is therefore extracted independently and either one carries
 * the signal when pi updates usage incrementally. Some providers/render paths
 * only update both counters at message end, so this remains a supplement to the
 * child-internal generation heartbeat rather than proof for every thinking turn.
 *
 * The last match of each wins: the footer sits below the transcript, and a
 * child's own text may quote an arrow.
 *
 * `undefined` = no evidence at all (the caller keeps the old anchor).
 */
export function paneLivenessSignature(screen: string): string | undefined {
  const counter = /[↑↓]\s*([0-9]+(?:\.[0-9]+)?[kKmMgGtT]?)/gu;
  let input: string | undefined;
  let output: string | undefined;
  for (const match of screen.matchAll(counter)) {
    if (match[0][0] === "↑") input = match[1];
    else output = match[1];
  }
  if (input === undefined && output === undefined) return undefined;
  return `${input === undefined ? "" : `↑${input}`}${output === undefined ? "" : `↓${output}`}`;
}

/**
 * Compare two footer samples.
 *
 * The first observation establishes a baseline and is deliberately NOT evidence:
 * a child wedged mid-request still shows a counter block, so "a footer exists"
 * must never cure a stall. Only motion *between* two observations proves the
 * child is still producing output. A sample that matches nothing keeps the prior
 * baseline (no evidence, no reset) so a transient render gap cannot manufacture
 * a fake "first move" on the next read.
 */
export function paneLivenessEvidence(
  previous: string | undefined,
  current: string | undefined,
): { signature: string | undefined; evidence: boolean } {
  if (current === undefined) return { signature: previous, evidence: false };
  if (previous === undefined) return { signature: current, evidence: false };
  return { signature: current, evidence: current !== previous };
}
/** Finished panes stay this long so `/live` can jump back into them (decision 2). */
/** How long a finished child tab stays before it is reclaimed. Transcript
 * survives regardless, so `/live` can always reopen the view. */
// Finished tabs are kept so you can read or steer the child that produced a
// report, then reclaimed. Half of the original ten minutes: at the old default
// a long session filled the tab strip with `✓` ghosts nobody still wanted, and
// nothing in the flow needs them that long — the transcript and the report file
// outlive the tab. Orphans are swept at extension registration and on throttled
// Job Board reads, while spawn keeps a once-per-parent fallback. Override with
// panes.finishedPaneTtlMs (0 closes finished tabs immediately after the report).
/**
 * Finished-tab retention, resolved per call from settings then env then default.
 *
 * Kept as a function rather than a module constant: the value is materialized
 * twice for one tab (the on-disk claim TTL at spawn and the close timer at
 * teardown), and a module-level snapshot would freeze both at import time.
 * Callers that need both to agree read it once and pass the value down.
 */
export function finishedPaneTtl(): number {
  return finishedPaneTtlMs();
}

/** Minimum distance between opportunistic child-tab sweeps. */
export const CHILD_TAB_SWEEP_THROTTLE_MS = 60_000;

/** Slack on top of wall budget + retention before a child's claim lapses. */
const CLAIM_GRACE_MS = 10 * 60_000;

/**
 * How long a *running* child's tab claim stays valid.
 *
 * The claim is what the cross-process close fence reads (`Herdr.closeTab`,
 * `closeTabViaCli`): while it is live, no other process may close the tab. A
 * flat 24h used to lapse on exactly the tasks whose wall budget is also 24h
 * (the clamp ceiling), leaving a live child unprotected for the tail of its run.
 * Deriving it from the budget keeps the guarantee the fence needs: a claim never
 * expires before the child could have finished plus its retention window.
 */
export function childClaimTtlMs(timeoutSeconds: number, ttlMs: number = finishedPaneTtl()): number {
  const wall = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds : 1;
  return wall * 1000 + ttlMs + CLAIM_GRACE_MS;
}

/** Default width of the V13 mid-run-`done` grace window. */
export const DEFAULT_DONE_GRACE_MS = 30_000;

/**
 * Parse `supervision.doneGraceMs`. `0` is a legal value — it restores the old
 * behaviour exactly (a `done` without a report is terminal on the spot). Junk,
 * negatives and NaN fall back to the default rather than propagating, so a typo
 * can never produce an infinite or a `NaN` window (same shape as
 * `blocked-policy.ts`'s `positiveNumber`, with 0 allowed on purpose).
 */
export function doneGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  return configDoneGraceMs();
}

/** Monotonic milliseconds; immune to a wall-clock adjustment mid-window. Falls
 * back to the wall clock only where no monotonic source exists at all. */
export function monotonicMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? Math.round(performance.now())
    : Date.now();
}

/** Per-run state of the mid-run-`done` grace window. `seenAtMs` is the monotonic
 * timestamp of the **first** `done` that arrived without a final report. */
export interface DoneWindow {
  seenAtMs: number | null;
  graceMs: number;
  nowMs: () => number;
}

export function createDoneWindow(graceMs: number, nowMs: () => number = monotonicMs): DoneWindow {
  return { seenAtMs: null, graceMs, nowMs };
}

export type DoneVerdict =
  | { kind: "grace"; elapsedMs: number; remainingMs: number }
  | { kind: "missing_report"; elapsedMs: number; reason: "disabled" | "pane_dead" | "grace_expired" };

/**
 * The bounded judgement for `done` without a final report (V13).
 *
 * herdr derives `done`; pi's reporter only sends `blocked|working|idle`
 * (`~/.pi/agent/extensions/herdr-agent-state.ts::desiredState`), and a real
 * measurement showed `done` published while the child was still streaming
 * (`25s:done`, pane text still landing at 131.9s — test/subagent/done-grace.test.ts). So a `done` with no
 * report is only terminal once one of these holds: the window ran out, the pane
 * is not live, or the grace was switched off. Everything else keeps polling, with
 * the wall clock as the final backstop.
 *
 * Opens the window on the first sighting so a caller can timestamp it once.
 */
export function doneVerdict(window: DoneWindow, paneLive: boolean): DoneVerdict {
  if (window.graceMs <= 0) return { kind: "missing_report", elapsedMs: 0, reason: "disabled" };
  if (window.seenAtMs === null) window.seenAtMs = window.nowMs();
  const elapsedMs = Math.max(0, window.nowMs() - window.seenAtMs);
  if (!paneLive) return { kind: "missing_report", elapsedMs, reason: "pane_dead" };
  if (elapsedMs >= window.graceMs) return { kind: "missing_report", elapsedMs, reason: "grace_expired" };
  return { kind: "grace", elapsedMs, remainingMs: window.graceMs - elapsedMs };
}

/** Tools a reopened view may use: browsing an old answer must not write. */
const VIEW_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const FOLLOW_UP_ACK_TIMEOUT_MS = 20_000;
/** Above this, the envelope is handed over as a file the child must read (V12). */
export const DIRECT_PROMPT_LIMIT = 12_000;

export interface PaneBackendAvailability {
  available: boolean;
  reason?: string;
}

/**
 * Cheap gate for the only backend: is a usable herdr session present right now?
 * The dispatcher uses it to *reject* subagent dispatch with a clear error when
 * there is no herdr environment — there is no other backend to fall back to.
 */
export async function paneBackendAvailable(signal?: AbortSignal): Promise<PaneBackendAvailability> {
  const context = detectContext();
  if (!context.available) return { available: false, reason: context.reason };
  const server = await statusAsync(undefined, signal);
  if (!server.serverRunning) return { available: false, reason: "herdr server is not running" };
  if (!isSupportedProtocol(server.serverProtocol)) {
    return {
      available: false,
      reason: `herdr protocol ${server.serverProtocol} unsupported (measured: ${SUPPORTED_HERDR_PROTOCOLS.join(", ")})`,
    };
  }
  return { available: true };
}

/**
 * The dispatch gate's user-facing verdict: `undefined` when a subagent spawn
 * (or resume) may proceed, otherwise a clear refusal explaining that Pi Sigma
 * only dispatches children inside a herdr environment. Never a silent fallback.
 */
export async function subagentDispatchBlocker(signal?: AbortSignal): Promise<string | undefined> {
  const gate = await paneBackendAvailable(signal);
  if (gate.available) return undefined;
  return `subagent dispatch requires a herdr environment (the pane backend is Pi Sigma's only backend): ${gate.reason ?? "herdr unavailable"}`;
}

/** The newest `type: "message"` entry, or `undefined`: pi appends, so this is the tail. */
export function newestMessageEntry(entries: TranscriptEntry[]): TranscriptEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === "message") return entries[index];
  }
  return undefined;
}

/**
 * The transcript's unresolved tool call: the newest message is an assistant turn
 * carrying a `toolCall` block that no `toolResult` message has answered yet.
 *
 * ONE definition, two very different consumers, which is the whole reason it
 * lives here:
 *  - `lastSettledReport` refuses to treat such a message as the child's report;
 *  - `TaskManager`'s fallback evidence B treats the same shape as "the child's
 *    tool is still in flight" and postpones the stalled marker (bounded by
 *    `PI_SIGMA_TOOL_INFLIGHT_MAX_MS`, off with `PI_SIGMA_TOOL_INFLIGHT=0`).
 * Two copies of this predicate would drift the moment pi grows a new block type.
 *
 * Returns the entry so callers can also read *when* it was written.
 */
export function pendingToolCallEntry(entries: TranscriptEntry[]): TranscriptEntry | undefined {
  const newest = newestMessageEntry(entries);
  if (newest?.message?.role !== "assistant") return undefined;
  const blocks = Array.isArray(newest.message.content) ? newest.message.content : [];
  return blocks.some((block: any) => block?.type === "toolCall") ? newest : undefined;
}

/**
 * Count pi's structured interruption records. Generation ESC and tool ESC have
 * different transcript shapes: the former aborts the assistant message, while
 * the latter aborts the in-flight tool and pi then closes the assistant turn as
 * an ordinary error. Free text and that trailing assistant error are not proof.
 *
 * `fixer-exec.ts` always emits both fields together for an aborted run result,
 * so require the stable pair rather than accepting an arbitrary truthy detail.
 */
function isInterruptEvidenceRecord(entry: TranscriptEntry): boolean {
  if (entry.type !== "message") return false;
  if (entry.message?.role === "assistant") return entry.message.stopReason === "aborted";
  return entry.message?.role === "toolResult"
    && entry.message?.details?.aborted === true
    && entry.message?.details?.status === "aborted";
}

/** Text of the last assistant message, but only when nothing is unresolved. */
export function lastSettledReport(entries: TranscriptEntry[]): string | null {
  // Walk back to the newest *message* entry. If that newest entry is a user
  // message, a steer is still unanswered and nothing is final yet — measured:
  // a child mid-stream absorbs a steer only at the next turn boundary, so
  // without this rule the runner returns the pre-steer answer and the
  // correction is silently dropped.
  const newest = newestMessageEntry(entries);
  if (!newest || newest.message?.role !== "assistant") return null;

  const message = newest.message;
  // Real Pi preserves already-generated text on aborted/error messages. A
  // nonempty partial body is not a settled answer and must never complete work.
  if (message.stopReason === "aborted" || message.stopReason === "error") return null;
  const blocks = Array.isArray(message.content) ? message.content : [];
  // An assistant message that ends in a tool call is mid-work, not a report.
  // One definition with the supervisor's fallback activity evidence — see
  // `pendingToolCallEntry`.
  if (pendingToolCallEntry(entries) !== undefined) return null;
  const text = blocks
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => String(block.text))
    .join("\n\n");
  return text.trim() ? text : null;
}

/**
 * Fallback evidence B's reader: when did the child's transcript record a tool
 * call that still has no result? `undefined` = no in-flight tool, or the
 * transcript cannot be read — i.e. this fails *toward* reporting the stall, never
 * toward hiding it.
 *
 * This is a STATE, not motion, and it exists only for the case where the child's
 * own tool heartbeat (`runtime/modules/subagent/child/generation-bridge.ts`, the primary evidence)
 * is unavailable. Same ceiling, same off switch; see `toolInFlightAnchorMs`.
 */
export function transcriptToolInFlightMs(sessionPath: string | undefined): number | undefined {
  if (!sessionPath) return undefined;
  let entries: TranscriptEntry[];
  try {
    entries = readTranscriptTail(sessionPath);
  } catch {
    return undefined;
  }
  const pending = pendingToolCallEntry(entries);
  if (!pending) return undefined;
  const stamped = Date.parse(String(pending.timestamp ?? ""));
  if (Number.isFinite(stamped)) return stamped;
  // No usable entry timestamp: the file's own mtime is the next-best record of
  // the moment pi appended that message.
  try {
    return statSync(sessionPath).mtimeMs;
  } catch {
    return undefined;
  }
}

function userMessages(entries: TranscriptEntry[]): string[] {
  return entries
    .filter((entry) => entry.type === "message" && entry.message?.role === "user")
    .map((entry) => JSON.stringify(entry.message.content));
}

/** Where the task envelope is written for the file-reference path. */
export function envelopePath(options: ChildRunOptions): string {
  const root = options.scratchRoot || join(tmpdir(), "pi-sigma", "pane");
  mkdirSync(root, { recursive: true });
  return join(root, `task-${options.sessionId}.md`);
}

/**
 * The text a child is actually handed — the single delivery contract.
 *
 * `TaskManager` builds `childPrompt` for *every* attempt: role instructions,
 * permission roots, the report contract, and on a revived run the
 * `[Pi Sigma revive — resuming your previous session] … Continue with:
 * <pendingRevive.message>` (or `continuation … New requirements / feedback:`)
 * section produced by `makeRevivePrompt` / `makeContinuationPrompt` in
 * `runtime/modules/subagent/child-prompt.ts`. `systemSnapshot` is that envelope's hash and
 * `/live` renders it as the effective prompt — so the pane backend must not
 * invent a second channel: it simply has to read the field it was already
 * given. Delivering `options.prompt` instead was D17 cause 4: the resumed child
 * got yesterday's task and the resume instruction never reached it.
 *
 * `prompt` stays as the fallback for hand-built `ChildRunOptions` (tests,
 * probes).
 */
export function childBrief(options: ChildRunOptions): string {
  return options.childPrompt?.trim() || options.prompt;
}

/**
 * herdr's own pi integration — an explicit operator extension (R5, and the
 * reason a child tab's status lamp lights at all).
 *
 * Measured (D18): without it the pane child runs a real turn while herdr keeps
 * reporting `idle`, because sigma starts the child with `--no-extensions` and
 * then has to re-add this file explicitly. The directory is probed, not
 * assumed: `PI_CODING_AGENT_DIR` may point somewhere other than `~/.pi/agent`,
 * and a user without herdr installed must still be able to spawn children — so
 * a missing file is a *noted* degradation, never a spawn failure.
 */
const HERDR_STATE_EXTENSION = "herdr-agent-state.ts";

/** Ordered candidate paths for the state reporter (first hit wins). */
export function herdrStateCandidates(agentDir: string): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const dirs = [process.env.PI_CODING_AGENT_DIR?.trim(), agentDir, home ? join(home, ".pi", "agent") : ""];
  return [...new Set(dirs.filter((dir) => Boolean(dir && dir.trim())).map((dir) => join(dir as string, "extensions", HERDR_STATE_EXTENSION)))];
}

/** The reporter if the user actually has it installed. */
export function herdrStateIntegration(agentDir: string): string | undefined {
  return herdrStateCandidates(agentDir).find((path) => existsSync(path));
}

/** Child extension allowlist. The herdr integration is mandatory (R5). */
export function childExtensions(role: ChildRunOptions["role"], agentDir: string, sourceDir: string): string[] {
  const list = [
    herdrStateIntegration(agentDir),
    join(sourceDir, "child", "access-guard.ts"),
    // H5: every role can end up waiting on a human (a dialog, an approval, a
    // hand-written prompt), so the waiting-label bridge is for every role. It
    // publishes pane *metadata* only — never an agent state — so it cannot
    // terminalize or interrupt its own host (see the file's contract).
    join(sourceDir, "child", "blocked-bridge.ts"),
    // Phase 1.5: provider deltas are visible only inside pi. Every role loads
    // the content-free heartbeat bridge; existsSync below keeps the allowlist
    // tolerant of partial/older installations exactly like its siblings.
    join(sourceDir, "child", "generation-bridge.ts"),
    // P1b: the optional `self_report` declaration tool. Loaded for every role,
    // exactly like the other cross-role extensions, but `defaultActive: false`
    // means it is only usable when the role profile's `--tools` list names it —
    // so a narrowed profile (or a view-only tab) does not gain the tool. It is
    // report-only: content+details, no I/O, no status change.
    join(sourceDir, "child", "self-report.ts"),
  ];
  if (role === "fixer") {
    list.push(join(sourceDir, "child", "fixer-guard.ts"));
    list.push(join(sourceDir, "child", "fixer-exec.ts"));
    list.push(installedChildPiGate(agentDir)?.entry);
  }
  if (role === "librarian") list.push(join(sourceDir, "child", "librarian-tools.ts"));
  // `herdrStateIntegration` is optional by design (a machine without the herdr
  // pi integration must still spawn children), so drop the hole before existsSync.
  return list.filter((path): path is string => Boolean(path)).filter((path) => existsSync(path));
}

export function buildPaneChildArgs(
  options: ChildRunOptions,
  agentDir: string,
  sourceDir: string,
  note: (message: string) => void = () => {},
): string[] {
  const state = herdrStateIntegration(agentDir);
  if (state) {
    // Audit line: the lamp is otherwise indistinguishable from a child that is
    // genuinely idle (`node scripts/probe-agent-state.ts`).
    note(`herdr state reporter: ${state}`);
  } else {
    note(
      `herdr state reporter not installed (looked for ${herdrStateCandidates(agentDir).join(" | ") || "no candidate path"}); `
      + "the child tab will stay idle while it works",
    );
  }
  const args = [
    "--no-extensions",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--session-dir",
    options.sessionDir,
    // `--session-id` only *names* a new session — pi explicitly says so. Always
    // launch by transcript path: that is what makes resume real (D16) and what
    // lets us pre-write the parent link instead of calling newSession() (D21).
    ...((options.sessionLaunchPath ?? options.resumeSessionPath)
      ? ["--session", (options.sessionLaunchPath ?? options.resumeSessionPath) as string]
      : ["--session-id", options.sessionId]),
    "--name",
    options.name,
    "--tools",
    // H3: the per-attempt role profile owns the tool boundary; a hand-built
    // options object (tests, probes) falls back to the built-in table. The
    // child guard receives the *same* list through PI_SIGMA_ALLOWED_TOOLS
    // (see `childEnv`), so argv and guard can never drift apart.
    childToolBoundary(options).join(","),
  ];
  if (options.model?.trim()) args.push("--model", options.model.trim());
  for (const extension of childExtensions(options.role, agentDir, sourceDir)) args.push("-e", extension);
  return args;
}

/**
 * Quote one argv token for the *pane's* shell.
 *
 * `pane run` types a command string into a real shell, so an unquoted value
 * like `--name explorer: read the file` would be word-split into orphan
 * arguments — and a stray token that pi cannot parse is fed to the model as a
 * prompt (measured twice: D13/D16). Anything outside a safe charset gets
 * single-quoted with the POSIX `'"'"'` idiom. (A backslash escape is *not* an
 * option here: inside `'...'` a backslash is a literal character, so `'it\''s'`
 * yields `it\s`, not `it's` — measured by the round-trip test.)
 */
export function shellQuote(value: string): string {
  if (value === "") return "''";
  return /^[A-Za-z0-9_.@:/+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The shell command that starts one sigma child inside an existing pane. */
export function paneRunCommand(args: string[], bin = process.env.PI_SIGMA_PI_BIN?.trim() || "pi"): string {
  return [bin, ...args].map(shellQuote).join(" ");
}

/**
 * How the child gets started in its pane.
 *
 * `run` (default) — type `pi …` with `pane run` and let herdr auto-detect the
 * agent, then address it by pane id. Measured: this is the only mode where a
 * boot-time parent link survives, because pi accepts the transcript we
 * pre-wrote and keeps appending to it (no rotation), and the lamp still lights.
 * `start` — the old `agent start --kind pi` path, kept as a kill switch. It
 * waits on herdr's readiness gate, which times out whenever pi is *restoring* a
 * session (`--session <path>`), i.e. it is incompatible with both the parent
 * link and D17 resume.
 */
export function paneLaunchMode(env: NodeJS.ProcessEnv = process.env): "run" | "start" {
  const raw = (env.PI_SIGMA_PANE_LAUNCH ?? "run").trim().toLowerCase();
  return raw === "start" || raw === "agent" ? "start" : "run";
}

/**
 * Wait until herdr recognises an agent in the pane (its own detection, not our
 * gate). Returns the agent record, or null on timeout.
 */
/**
 * How many consecutive `idle` observations count as "at a prompt".
 *
 * A single frame is not enough. The external precedents for scripted agents
 * combine two conditions — lifecycle state *and* "back at a prompt that can
 * accept input" — and always with a hard timeout (tmux-pilot's `tp send --wait`;
 * libtmux's automation patterns: "Timing is a guess; a marker is a fact"). With
 * `--session <path>` pi replays its transcript while restoring, and that replay
 * can present a resting-looking frame before input is actually consumed.
 */
export const IDLE_STABLE_SAMPLES = 2;

/** True when the last `needed` observations are all `idle`. */
export function stableIdleRun(statuses: ReadonlyArray<string | undefined>, needed = IDLE_STABLE_SAMPLES): boolean {
  if (needed <= 0) return true;
  if (statuses.length < needed) return false;
  return statuses.slice(-needed).every((status) => status === "idle");
}

/** Everything herdr knows about a pane's agent, on one line, for diagnostics. */
export function readinessSnapshot(agent: Awaited<ReturnType<Herdr["getAsync"]>> | null): string {
  if (!agent) return "no agent record";
  return [
    `status=${agent.agent_status ?? "unknown"}`,
    // `interactive_ready` is herdr's own ready bit; it is only populated on the
    // `agent start` path, so "unset" here is expected in the default mode and is
    // still worth printing — if it ever stops being unset, our gate and herdr's
    // disagree and we should look at why.
    `interactive_ready=${agent.interactive_ready ?? "unset"}`,
    `title=${JSON.stringify(agent.terminal_title ?? "")}`,
    `session=${agent.agent_session?.value ?? "none"}`,
  ].join(" ");
}

export interface PaneReadiness {
  agent: Awaited<ReturnType<Herdr["getAsync"]>> | null;
  /** herdr saw pi *and* it held `idle` for `IDLE_STABLE_SAMPLES` polls in a row. */
  ready: boolean;
  /** Observed status sequence, for error messages: contract drift shows up here first. */
  observed: string[];
}

/**
 * Wait until herdr recognises pi in the pane *and* the agent is stably at rest.
 *
 * ⚠ "herdr sees an agent" is NOT "pi accepts input". We launch with
 * `--session <path>`, so pi first restores its transcript, and a prompt typed in
 * that window disappears without any error (D17, measured: the child transcript
 * ended up with zero user messages). `agent start` absorbed that behind its
 * readiness gate; bypassing the gate means owning the wait — and owning it
 * visibly, because `idle` is a herdr behaviour we inferred rather than a
 * documented promise (DESIGN-v2 §15 risk 1). When it drifts, the snapshot below
 * is the evidence on the *first* failure instead of an after-the-fact hunt.
 */
export async function waitForPaneAgent(
  herdr: Herdr,
  paneId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PaneReadiness> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  // ⚠ Two lists on purpose. `samples` holds EVERY poll and is what the
  // stability rule reads; `observed` is deduplicated and is only for humans.
  // Feeding the deduplicated list to stableIdleRun made the rule literally
  // unsatisfiable — a stably idle child produces exactly one entry, so "two
  // consecutive idle" never matched and every child burned the full readiness
  // timeout first (measured: the probe hung 60s at startup while the unit tests
  // for that very helper stayed green).
  const samples: Array<string | undefined> = [];
  const observed: string[] = [];
  let detected: Awaited<ReturnType<Herdr["getAsync"]>> | null = null;
  for (;;) {
    checkRunning(signal);
    let agent: Awaited<ReturnType<Herdr["getAsync"]>> | null = null;
    try {
      agent = await abortable(herdr.getAsync(paneId, signal), signal);
    } catch {
      /* detection races our poll; keep polling */
    }
    if (agent) {
      detected = agent;
      const name = agent.agent_status ?? "unknown";
      samples.push(name);
      if (observed[observed.length - 1] !== name) observed.push(name);
      if (stableIdleRun(samples)) return { agent, ready: true, observed };
    }
    if (Date.now() >= deadline) break;
    await delay(300, undefined, { signal });
  }
  // Returning the record anyway: the delivery loop confirms against the
  // transcript and re-sends, so a slow-but-alive child is not lost here.
  return { agent: detected, ready: false, observed };
}

function jsonEnv(value: unknown): string {
  return JSON.stringify(value ?? []);
}

/**
 * The effective child tool boundary for one run: the H3 profile's tools when
 * the manager resolved a profile, else the built-in `ROLE_TOOLS` entry. The
 * single source behind BOTH `--tools` (argv) and `PI_SIGMA_ALLOWED_TOOLS`
 * (env, read by `child/access-guard.ts`).
 */
export function childToolBoundary(options: ChildRunOptions): readonly string[] {
  return options.profile?.tools ?? ROLE_TOOLS[options.role];
}

export function childEnv(options: ChildRunOptions, agentDir?: string): Record<string, string> {
  const gate = agentDir && options.role === "fixer" && childToolBoundary(options).includes("run")
    ? installedChildPiGate(agentDir)
    : undefined;
  return {
    PI_SIGMA_CHILD: "1",
    PI_SIGMA_ROLE: options.role,
    // Do not inherit a stale or unselected wrapper from the Herdr server.
    [PI_GATE_NPM_SHELL_ENV]: gate?.npmShell ?? "",
    // The tool boundary the guard must enforce — byte-identical to the
    // `--tools` list this run is launched with (`childToolBoundary`).
    PI_SIGMA_ALLOWED_TOOLS: jsonEnv(childToolBoundary(options)),
    PI_SIGMA_TASK_ID: options.taskId,
    PI_SIGMA_WORKSPACE_ROOT: options.workspaceRoot ?? "",
    PI_SIGMA_SCRATCH_ROOT: options.scratchRoot ?? "",
    PI_SIGMA_ALLOWED_READ_ROOTS: jsonEnv(options.allowedReadRoots),
    PI_SIGMA_ALLOWED_WRITE_ROOTS: jsonEnv(options.allowedWriteRoots),
    PI_SIGMA_BLOCKED_READ_ROOTS: jsonEnv(options.blockedReadRoots),
    PI_SIGMA_PARENT_SESSION: options.parentSessionPath,
    PI_SIGMA_CHILD_SESSION_NAME: options.name,
    // Recorded for the transcript header path only; the old `session-lineage`
    // consumer was removed because its newSession() call silenced herdr's agent
    // state reporter (D21).
    PI_SIGMA_SESSION_LINKED: options.sessionLaunchPath ? "1" : "",
    PI_SIGMA_HOME: process.env.HOME ?? "",
    // Child-internal generation telemetry: createChildTab receives an explicit
    // env map, so these controls must be forwarded rather than assumed inherited.
    PI_SIGMA_GENERATION_BRIDGE: process.env.PI_SIGMA_GENERATION_BRIDGE ?? "",
    PI_SIGMA_GENERATION_REFRESH_MS: process.env.PI_SIGMA_GENERATION_REFRESH_MS ?? "",
    // The tool-in-flight half of that heartbeat, and the ceiling on it. Forwarded
    // for the same reason as the two above — and because the parent's own
    // transcript fallback reads the *same* switch, a `=0` that failed to reach
    // the child would leave half of the feature on by accident.
    PI_SIGMA_TOOL_INFLIGHT: process.env.PI_SIGMA_TOOL_INFLIGHT ?? "",
    PI_SIGMA_TOOL_INFLIGHT_MAX_MS: process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS ?? "",
    ...(options.role === "librarian" ? {
      // This guard is for arbitrary-URL web_fetch, not the parent's MCP search.
      PI_SIGMA_TRUSTED_EGRESS_CIDRS: trustedEgressCidrs(),
      PI_SIGMA_EGRESS_TRUST: egressTrust(),
      // Herdr passes --env on a CLI. Only the path to a mode-0600 grant in
      // protected state goes here; no provider keys or bearer bytes.
      ...(options.webSearchGrantPath && childToolBoundary(options).includes("web_search")
        ? { [LIBRARIAN_SEARCH_GRANT_ENV]: options.webSearchGrantPath }
        : {}),
    } : {}),
  };
}

/**
 * Tab identity for one child *task*. `paneRunTarget` derives the label and the
 * herdr agent name from the **task id** (the Job Board id), not the session id
 * or the attempt id: the taskId is stable across revive and automatic-sibling
 * attempts, so one task has exactly one tab identity, and the tab, the Job
 * Board, `subagent_status` and the pushed reports all show the same prefix.
 * A resumed task keeps its session (and transcript continuity, D16/D17) but
 * re-uses its tab identity — the previous attempt's tab was renamed/retired
 * by teardown before the next attempt spawns.
 */
/**
 * Create the child transcript up front, already carrying `parentSession`.
 *
 * The removed `session-lineage` child extension used to make that link with a
 * `newSession()` call, which was measured to
 * silence herdr's per-pane agent-state reporter for the whole session (D21) and
 * is the prime suspect for the forked transcript on resume (D17). Writing the
 * header ourselves also makes the child's transcript path *deterministic*, so
 * nothing has to guess it from a directory scan afterwards.
 */
export function writeChildSessionHeader(params: {
  sessionDir: string;
  sessionId: string;
  cwd: string;
  parentSessionPath: string;
  now?: Date;
}): { path: string; wrote: boolean } {
  const when = params.now ?? new Date();
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  const path = join(params.sessionDir, `${stamp}_${params.sessionId}.jsonl`);
  if (existsSync(path)) return { path, wrote: false };
  mkdirSync(params.sessionDir, { recursive: true });
  const header = {
    type: "session",
    version: 3,
    id: params.sessionId,
    timestamp: when.toISOString(),
    cwd: params.cwd,
    parentSession: params.parentSessionPath,
  };
  writeFileSync(path, `${JSON.stringify(header)}\n`, "utf8");
  return { path, wrote: true };
}

export function paneRunTarget(role: ChildRunOptions["role"], taskId: string): { agentName: string; label: string } {
  return {
    agentName: toAgentName(role, taskId.slice(0, 8)),
    label: toPaneLabel(role, taskId.slice(0, 4)),
  };
}

/**
 * Does a live pane/tab still exist for this (role, taskId) tab identity right
 * now? The stalled liveness gate's pane half: a vanished tab means the child
 * process is gone, and a stall report about it would be a ghost alarm.
 * "Cannot tell" (herdr unavailable, socket error) is `undefined`, never
 * `false` — an infrastructure failure must not read as evidence of death.
 */
let tabLivenessCache: { key: string; at: number; labels?: Set<string>; pending?: Promise<void> } | undefined;
export function paneChildTabExists(role: ChildRunOptions["role"], taskId: string): boolean | undefined {
  if (!taskId) return undefined;
  const herdr = new Herdr(detectContext());
  if (!herdr.available) return undefined;
  const key = `${herdr.context.socketPath}:${herdr.context.workspaceId}`;
  if (tabLivenessCache?.key !== key) tabLivenessCache = { key, at: 0 };
  const cache = tabLivenessCache;
  const fresh = Date.now() - cache.at < 2_000;
  if (!fresh && !cache.pending) {
    cache.pending = herdr.listTabsAsync().then((tabs) => {
      cache.labels = new Set(tabs.map((tab) => tab.label ?? "")); cache.at = Date.now();
    }).catch(() => { cache.labels = undefined; cache.at = Date.now(); })
      .finally(() => { cache.pending = undefined; });
  }
  // A stale/failed observation is unknown, never evidence that a child died.
  return fresh && cache.labels ? cache.labels.has(paneRunTarget(role, taskId).label) : undefined;
}

/**
 * Focus the child's real herdr tab (pane backend). The tab is fully
 * reconstructable from (role, taskId) — no stored handle is needed, so this
 * also works after a `/reload` wiped the in-process ownership registry.
 */
export async function focusChildTab(task: TaskRecord): Promise<{ ok: boolean; label?: string; reason?: string }> {
  const herdr = new Herdr(detectContext());
  if (!herdr.available) return { ok: false, reason: "not running inside herdr" };
  if (!task.taskId) return { ok: false, reason: "child has no task id yet" };
  const { label } = paneRunTarget(task.role, task.taskId);
  let claimedTab: string | undefined;
  try {
    const tab = await herdr.findTabByLabelAsync(label);
    if (!tab) return { ok: false, reason: `no tab labelled ${label}`, label };
    // Claim only for this focus action, not for the tab's lifetime.
    claimedTab = herdr.owned.claimTab(tab.tab_id);
    await herdr.focusTabAsync(tab.tab_id);
    return { ok: true, label };
  } catch (error) {
    return { ok: false, label, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    if (claimedTab) herdr.owned.releaseTab(claimedTab);
  }
}

/**
 * Reopen a child's archived transcript as a real pi TUI in its own tab.
 *
 * The live tab is reclaimed after `FINISHED_PANE_TTL_MS`, but the session file
 * is the durable artifact — so "watch the child" never degrades into a
 * read-only text pane just because the user looked late. The reopened tab is
 * view-only: a read-only tool set, no sigma child extensions, no task envelope.
 */
export async function openSessionTab(
  task: TaskRecord,
  sessionPath: string,
): Promise<{ ok: boolean; label?: string; tabId?: string; reason?: string; reopened?: boolean }> {
  const gate = await paneBackendAvailable();
  if (!gate.available) return { ok: false, reason: gate.reason ?? "pane backend unavailable" };
  if (!existsSync(sessionPath)) return { ok: false, reason: `transcript not found: ${sessionPath}` };

  const herdr = new Herdr(detectContext());
  const sessionId = task.attempts?.[task.attempts.length - 1]?.sessionId ?? "";
  const short8 = (sessionId || "00000000").slice(0, 8);
  const agentName = toAgentName(task.role, short8);
  const label = toPaneLabel(task.role, short8.slice(0, 4), "\u21ba");

  // Idempotent: a second `/live` focuses the view tab we already opened.
  const existing = await herdr.findTabByLabelAsync(label);
  if (existing) {
    herdr.owned.claimTab(existing.tab_id);
    try {
      await herdr.focusTabAsync(existing.tab_id);
      return { ok: true, label, tabId: existing.tab_id, reopened: true };
    } finally {
      herdr.owned.releaseTab(existing.tab_id);
    }
  }

  let tabId: string;
  let paneId: string;
  try {
    const created = await herdr.createChildTabAsync({
      label,
      cwd: task.workspaceRoot || process.cwd(),
      env: { PI_SIGMA_CHILD: "1", PI_SIGMA_VIEW_ONLY: "1", PI_SIGMA_ROLE: task.role },
    });
    tabId = created.tab.tab_id;
    paneId = created.pane.pane_id;
  } catch (error: any) {
    return { ok: false, reason: `tab create failed: ${error?.message ?? error}` };
  }

  try {
    const snapshot = await createViewSnapshot(sessionPath);
    await herdr.startAgentAsync({
      name: agentName,
      paneId,
      timeoutMs: READY_TIMEOUT_MS,
      args: [
        "--no-extensions",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--session",
        snapshot,
        "--name",
        label,
        "--tools",
        VIEW_ONLY_TOOLS.join(","),
      ],
    });
  } catch (error: any) {
    try {
      await herdr.closeTabAsync(tabId);
    } catch {
      /* best effort */
    }
    return { ok: false, reason: `view start failed: ${error?.message ?? error}` };
  }

  await herdr.focusTabAsync(tabId);
  return { ok: true, label, tabId };
}

/** View-session writes are isolated from the authoritative transcript. */
export async function createViewSnapshot(sessionPath: string): Promise<string> {
  const raw = await readFile(sessionPath, "utf8");
  const end = raw.indexOf("\n");
  const header = JSON.parse(end < 0 ? raw : raw.slice(0, end));
  if (header?.type !== "session" || typeof header.id !== "string") throw new Error("Invalid session header for view snapshot");
  const root = join(safeTempRoot(), "pi-sigma", "views");
  ensureDirectoryWithoutSymlinks(root);
  const dir = mkdtempSync(join(root, "view-"));
  const path = join(dir, `${randomUUID()}.jsonl`);
  await writeFile(path, JSON.stringify({ ...header, id: randomUUID() }) + "\n" + (end < 0 ? "" : raw.slice(end + 1)), { mode: 0o600 });
  return path;
}

/**
 * Close child tabs whose agent has already exited (DESIGN-v2 §15 D15).
 *
 * Tab retention is a `setTimeout` in the parent process, so a reloaded or killed
 * parent silently strands every child tab it created. This sweep runs once per
 * parent process and is safe across processes: a tab is only closed when the
 * pane no longer hosts a pi agent, so a live child of another parent session —
 * or a view tab the user is reading — is never touched.
 */
export async function sweepDeadChildTabs(herdr: Herdr = new Herdr()): Promise<{ closed: string[]; kept: string[] }> {
  const closed: string[] = [];
  const kept: string[] = [];
  if (!herdr.available) return { closed, kept };
  const rootPaneByTab = new Map<string, string>();
  for (const pane of (await herdr.snapshotAsync()).panes ?? []) {
    if (!rootPaneByTab.has(pane.tab_id)) rootPaneByTab.set(pane.tab_id, pane.pane_id);
  }
  const tabs = await herdr.listTabsAsync();
  for (const tab of tabs) {
    const label = tab.label ?? "";
    // Marks owned by sigma: σ running, ✓ finished (retention), ↺ reopened view.
    if (!/^[\u03c3\u2713\u21ba]/.test(label)) continue;
    // D20a: a claim held by a live parent means "retained on purpose", and no
    // claim at all means "unknown" — in both cases this sweep must back off.
    const verdict = classifyClaim(readTabClaim(tab.tab_id));
    if (verdict === "owned-live" || verdict === "mine") {
      kept.push(`${label} (retained by pid ${readTabClaim(tab.tab_id)?.pid})`);
      continue;
    }
    if (verdict === "unclaimed") {
      kept.push(`${label} (unclaimed, left alone)`);
      continue;
    }
    const paneId = rootPaneByTab.get(tab.tab_id);
    if (!paneId) {
      kept.push(label);
      continue;
    }
    let name = "";
    try {
      const alreadyOwned = herdr.owned.ownsPane(paneId);
      if (!alreadyOwned) herdr.owned.claimPane(paneId);
      try { name = (await herdr.processInfoAsync(paneId)).name ?? ""; }
      finally { if (!alreadyOwned) herdr.owned.release(paneId); }
    } catch {
      // Failure to inspect a process is not proof that the child exited.
      kept.push(label); continue;
    }
    if (!name || /^(\u03c0|pi)/.test(name)) {
      kept.push(label);
      continue;
    }
    herdr.owned.claimTab(tab.tab_id);
    try {
      await herdr.closeTabAsync(tab.tab_id);
      releaseTabClaim(tab.tab_id);
      closed.push(label);
    } catch {
      kept.push(label);
    } finally {
      herdr.owned.releaseTab(tab.tab_id);
    }
  }
  // Self-heal the vanished-tab claim leak (the wJ:t25 residue): stale/expired
  // claims whose tab is gone are dropped; owned-live/mine are kept (D20a).
  // The existence test must be the GLOBAL view (`listAllTabs`), not the
  // workspace-scoped `listTabs()` above: "absent from my workspace" is not
  // "absent from herdr", and pruning on that would delete the fence of a live
  // tab in somebody else's workspace. An EMPTY global list is treated as
  // UNKNOWN, not as a proven fact: `tab list` can answer successfully-but-empty
  // while herdr restarts or finishes adopting workspaces, and a live session
  // never truly has zero tabs — pruning on such a blip would erase the only
  // do-not-touch evidence for tabs still on screen (the historical accident
  // tab-claims.ts documents). So prune runs only on a successful NON-EMPTY
  // global listing; a throw or an empty list defers garbage to the next sweep,
  // which is the cheap side of the trade — a wrongly deleted fence is not.
  try {
    const globalTabs = await herdr.listAllTabsAsync();
    if (globalTabs.length > 0) pruneTabClaims(new Set(globalTabs.map((tab) => tab.tab_id)));
  } catch {
    /* no trustworthy global view: nothing is proven absent, leave every claim alone */
  }
  return { closed, kept };
}

let childTabsSwept = false;
let lastChildTabSweepAt: number | undefined;
let childTabSweepPending = false;

type SweepRequestOptions = {
  nowMs?: () => number;
  throttleMs?: number;
  schedule?: (callback: () => void) => ReturnType<typeof setTimeout>;
  herdrFactory?: () => Herdr;
};

/**
 * Queue a best-effort sweep without putting herdr I/O on the caller's path.
 * The module state is process-local: registration, status reads and spawn share
 * it, but a newly started parent gets a fresh first sweep.
 */
export function requestDeadChildTabSweep(options: SweepRequestOptions = {}): boolean {
  const nowMs = options.nowMs ?? Date.now;
  const now = nowMs();
  const throttleMs = options.throttleMs ?? CHILD_TAB_SWEEP_THROTTLE_MS;
  if (childTabSweepPending || (lastChildTabSweepAt !== undefined && now - lastChildTabSweepAt < throttleMs)) return false;
  childTabSweepPending = true;
  const schedule = options.schedule ?? ((callback) => setTimeout(callback, 0));
  try {
    const timer = schedule(() => {
      void (async () => { try {
        // `available === false` returns normally and counts as a successful
        // no-op. An exception leaves the next spawn's deferred retry armed.
        await sweepDeadChildTabs((options.herdrFactory ?? (() => new Herdr()))());
        childTabsSwept = true;
        lastChildTabSweepAt = nowMs();
      } catch {
        childTabsSwept = false;
        // Registration and Job Board reads must survive an absent herdr/socket.
      } finally { childTabSweepPending = false; } })();
    });
    timer.unref?.();
    return true;
  } catch {
    childTabSweepPending = false;
    childTabsSwept = false;
    return false;
  }
}

/** Run the spawn fallback once when registration did not get a chance to queue it. */
function sweepChildTabsBeforeSpawn(herdr: Herdr): void {
  if (!childTabsSwept) requestDeadChildTabSweep({ herdrFactory: () => herdr });
}

interface RetainedChildTab {
  herdr: Herdr;
  agentTarget: string;
  tabId: string;
  timer: ReturnType<typeof setTimeout>;
  onCleanupWarning?: (message: string) => void;
  sessionPath?: string;
  releaseWriter?: () => void;
  closing?: Promise<void>;
}

const retainedChildTabs = hostState(`retained-tabs:${RUNTIME_DIR}`, () => new Map<string, RetainedChildTab>());

function forgetRetainedChildTab(tabId: string, releaseWriter = false): void {
  const retained = retainedChildTabs.get(tabId);
  if (!retained) return;
  clearTimeout(retained.timer);
  retainedChildTabs.delete(tabId);
  if (releaseWriter) retained.releaseWriter?.();
}

function retainFinishedChildTab(
  herdr: Herdr,
  agentTarget: string,
  tabId: string,
  retentionMs: number,
  onCleanupWarning?: (message: string) => void,
  writer?: { sessionPath?: string; releaseWriter: () => void },
): void {
  const retained = {} as RetainedChildTab;
  const timer = setTimeout(() => {
    if (retainedChildTabs.get(tabId) !== retained) return;
    void reclaimRetainedChildTab(retained, "retention TTL").catch((error) => reportSuppressed("retained tab cleanup", error));
  }, retentionMs);
  Object.assign(retained, { herdr, agentTarget, tabId, timer, onCleanupWarning, ...writer });
  forgetRetainedChildTab(tabId);
  retainedChildTabs.set(tabId, retained);
  timer.unref?.();
}

function reportTabCleanupFailure(
  retained: Pick<RetainedChildTab, "tabId" | "onCleanupWarning">,
  error: unknown,
  phase: "retention TTL" | "host quit",
): void {
  const reason = error instanceof Error ? error.message : String(error);
  const message = `Pi Sigma could not reclaim retained tab ${retained.tabId} during ${phase}: ${reason}. The tab was left claimed for a later sweep.`;
  // Match the repository's suppressed-callback audit convention, but do not
  // stop there: stderr is not visible in the TUI. The runner-provided callback
  // also persists this through TaskManager's existing progress/currentPhase
  // channel, which subagent_status and /tasks expose.
  reportSuppressed(`retained tab cleanup (${retained.tabId})`, error);
  try {
    retained.onCleanupWarning?.(message);
  } catch (reportError) {
    reportSuppressed(`retained tab cleanup warning (${retained.tabId})`, reportError);
  }
}

/**
 * Asynchronous/best-effort drain for the host's awaited session shutdown hook.
 * Running children are absent. Unlike normal TTL expiry, this deliberately only
 * closes the tab: a retained child is already idle with its report persisted,
 * so `/quit` adds no durability and would add another potentially 30s blocking
 * herdr CLI call to pi's graceful shutdown. If herdr is unavailable, preserve
 * the claim for the next process's stale-owner sweep instead of making the tab
 * permanently unclaimed.
 */
export async function closeRetainedChildTabsOnExit(): Promise<void> {
  for (const retained of [...retainedChildTabs.values()]) {
    await reclaimRetainedChildTab(retained, "host quit");
  }
}

/** TTL and quit may overlap; one close and one writer release per retained epoch. */
function reclaimRetainedChildTab(retained: RetainedChildTab, phase: "retention TTL" | "host quit"): Promise<void> {
  if (retained.closing) return retained.closing;
  if (retainedChildTabs.get(retained.tabId) !== retained) return Promise.resolve();
  const forget = () => {
    if (retainedChildTabs.get(retained.tabId) !== retained) return;
    releaseTabClaim(retained.tabId); forgetRetainedChildTab(retained.tabId, true);
  };
  retained.closing = (async () => {
    try {
      if (!retained.herdr.available) {
        reportTabCleanupFailure(retained, new Error("herdr unavailable"), phase);
        return;
      }
      const current = await retained.herdr.getAsync(retained.agentTarget);
      if (retainedChildTabs.get(retained.tabId) !== retained) return;
      if (!current || (current.agent_status !== "idle" && current.agent_status !== "done")) return;
      if (await closeLater(retained.herdr, retained.agentTarget, retained.tabId, 0, retained.onCleanupWarning, false, phase)) forget();
    } catch (error) {
      if ((error as { code?: string })?.code === "tab_not_found") {
        // Already gone: the reclamation goal is met; release the claim so it
        // cannot strand forever (listTabs sweeps never see vanished tabs).
        forget(); return;
      }
      reportTabCleanupFailure(retained, error, phase);
      // The host must continue restoring its terminal; stale claim enables a
      // later registration/Job Board sweep to retry this tab safely.
    }
  })().finally(() => { retained.closing = undefined; });
  return retained.closing;
}

/** Only a real host quit ends this process; reload/new/resume/fork keep TTLs. */
export async function closeRetainedChildTabsForSessionShutdown(reason: string): Promise<void> {
  if (reason === "quit") await closeRetainedChildTabsOnExit();
}

/** Registration entry point: herdr construction and I/O stay off this path. */
export function initializeChildTabReaping(): void {
  requestDeadChildTabSweep();
}

/**
 * Hand a transcript over to the run that is about to continue it (D17).
 *
 * A finished child pane is retained for `FINISHED_PANE_TTL_MS` with its pi
 * process still attached, so a resume would otherwise open the *same* session
 * file in a second live process — two writers, one truth, and the older process
 * has nothing left to contribute (its tab is exactly the attempt being
 * continued; `/live` already follows the newest attempt). Only a sigma-marked
 * (σ/✓/↺) idle tab whose agent reports this canonical path is released. Unknown
 * ownership or an active manually continued child refuses the handover.
 */
export async function releaseTranscriptOwner(
  herdr: Herdr,
  resumeSessionPath: string,
): Promise<{ closed: string[] }> {
  const closed: string[] = [];
  const closedTabs = new Set<string>();
  if (!resumeSessionPath) return { closed };
  if (!herdr.available) throw new Error("Cannot verify transcript ownership: herdr unavailable");
  let agents: AgentInfo[] = [];
  let tabs: TabInfo[] = [];
  try {
    agents = await herdr.listAgentsAsync();
    tabs = await herdr.listTabsAsync();
  } catch (error) {
    throw new Error(`Cannot verify transcript ownership: ${String(error)}`);
  }
  const labelByTab = new Map(tabs.map((tab) => [tab.tab_id, tab.label ?? ""]));
  for (const agent of agents) {
    if (!agent.agent_session?.value || canonicalExistingAncestor(agent.agent_session.value) !== canonicalExistingAncestor(resumeSessionPath)) continue;
    const tabLabel = labelByTab.get(agent.tab_id) ?? "";
    if (!/^[\u03c3\u2713\u21ba]/.test(tabLabel)) throw new Error(`Transcript is open in a human-owned tab: ${agent.tab_id}`);
    if (agent.agent_status !== "idle" && agent.agent_status !== "done") throw new Error(`Transcript writer is still active: ${agent.tab_id}`);
    herdr.owned.claimTab(agent.tab_id);
    try {
      // Close — deliberately **not** `Herdr.quit()`: quit types `/quit` into the
      // TUI, and an unrecognised slash command lands as a *user message* in the
      // very transcript we are about to continue, i.e. a third prompt nobody
      // asked for. Closing the tab kills the process and writes nothing.
      await herdr.closeTabAsync(agent.tab_id);
      closedTabs.add(agent.tab_id);
      closed.push(tabLabel || agent.tab_id);
    } catch (error) {
      throw new Error(`Transcript owner could not be retired; resume refused: ${String(error)}`);
    } finally {
      herdr.owned.releaseTab(agent.tab_id);
    }
  }
  if ((await herdr.listAgentsAsync()).some((agent) => agent.agent_session?.value
    && canonicalExistingAncestor(agent.agent_session.value) === canonicalExistingAncestor(resumeSessionPath))) {
    throw new Error("Transcript still has a live writer; resume refused");
  }
  for (const agent of agents) {
    if (agent.agent_session?.value && canonicalExistingAncestor(agent.agent_session.value) === canonicalExistingAncestor(resumeSessionPath)) {
      releaseTabClaim(agent.tab_id);
      forgetRetainedChildTab(agent.tab_id, true);
    }
  }
  for (const retained of [...retainedChildTabs.values()]) {
    if (retained.sessionPath && canonicalExistingAncestor(retained.sessionPath) === canonicalExistingAncestor(resumeSessionPath)) {
      if (!closedTabs.has(retained.tabId) && tabs.some((tab) => tab.tab_id === retained.tabId)) {
        throw new Error("Retained transcript owner is not observable; resume refused");
      }
      forgetRetainedChildTab(retained.tabId, true);
    }
  }
  return { closed };
}

/**
 * ⚠ TEST-ONLY injection seam. Production code never assigns it: while both slots
 * are null `runPaneChild` is byte-for-byte the old path (real `Herdr` client,
 * real `HerdrSocket`, real availability gate). The only caller is
 * `test/subagent/done-grace.test.ts`.
 *
 * Why it exists: the terminal judgement lives *inline* in `runPaneChild` (the H5
 * pins in `test/subagent/pane-runner.test.ts` say so: "no seam to drive it from a unit
 * test"), and the V13 mid-run-`done` defect is only visible as a *sequence* of
 * herdr statuses. The seam substitutes the two I/O sources — the herdr client and
 * the event socket — never the judgement: the supervision loop, `settledTranscript()`
 * and the post-loop fallback block are the shipped ones.
 */
export const __testOnly: {
  herdrFactory: (() => Herdr) | null;
  socketFactory: ((socketPath: string) => HerdrSocket) | null;
  /** Monotonic clock for bounded interrupt attribution; production keeps null. */
  nowMs: (() => number) | null;
} = { herdrFactory: null, socketFactory: null, nowMs: null };

export async function runPaneChild(options: ChildRunOptions): Promise<ChildRunResult> {
  const controller = new AbortController();
  const cancel = () => controller.abort(options.signal.reason);
  options.signal.addEventListener("abort", cancel, { once: true });
  if (options.signal.aborted) cancel();
  const timer = setTimeout(() => {
    const reason = new Error("Child wall budget exhausted (including startup and delivery)");
    reason.name = "TimeoutError";
    controller.abort(reason);
  }, options.timeoutSeconds * 1000);
  // The awaited runner can be stuck before its polling loop (startup/delivery).
  // Its wall-budget deadline must keep Node alive to abort that pending work;
  // the finally below releases it on every settlement path.
  try { return await runPaneChildRun({ ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); options.signal.removeEventListener("abort", cancel); }
}

async function runPaneChildRun(options: ChildRunOptions): Promise<ChildRunResult> {
  // The pane backend never idle-kills its child — a silent stretch is reported
  // through the stalled channel (report-only) and the only exits are /live -> x
  // or the wall timeout below, which is the sole timeout backstop.
  const startedAt = new Date().toISOString();
  if (options.signal.aborted) return { sessionId: options.sessionId, report: "", stderr: "", exitCode: 130,
    cancelled: true, infraFailure: false, retryable: false, startedAt, finishedAt: startedAt };
  // Test-only substitution point (see `__testOnly`); null in every real run.
  const herdr = __testOnly.herdrFactory ? __testOnly.herdrFactory() : new Herdr();
  sweepChildTabsBeforeSpawn(herdr);
  const context = herdr.context;
  const sourceDir = RUNTIME_DIR;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? "/tmp", ".pi", "agent");
  // Local sink: `note()`/`stderrParts` are declared below this point.
  const preflight: string[] = [];
  let sessionLaunchPath = options.resumeSessionPath;
  // The pre-written header is what carries pi's *native* parent link
  // (`parentSession` in the session entry), which is why we launch by transcript
  // path instead of `--session-id`. Measured: pi accepts the file and appends to
  // it — no rotation, and the child's lamp is unaffected because nothing calls
  // newSession() any more (D21).
  //
  // ⚠ The one thing that does NOT survive this is herdr's `agent start`
  // readiness gate: a pi that is *restoring* a session never passes it
  // ("timed out waiting for agent startup"), which is also why D17 resume never
  // worked. Hence the default launch mode is `pane run` (see paneLaunchMode);
  // Always prewrite: a deterministic path is required for single-writer leases.
  if (!sessionLaunchPath) {
    try {
      const head = writeChildSessionHeader({
        sessionDir: options.sessionDir,
        sessionId: options.sessionId,
        cwd: options.cwd,
        parentSessionPath: options.parentSessionPath,
      });
      sessionLaunchPath = head.path;
      // NOTE: `note()` is declared further down this function, so this block may
      // only touch stderrParts directly (a note() call here threw in TDZ and
      // killed the run before the tab was ever created).
      preflight.push(`child transcript pre-created: ${head.path}${head.wrote ? "" : " (already existed)"}`);
    } catch (error: any) {
      preflight.push(`could not pre-create the child transcript: ${error?.stack ?? error}`);
    }
  }
  const childOptions: ChildRunOptions = { ...options, sessionLaunchPath };

  const taskId = options.taskId;
  const { agentName, label } = paneRunTarget(options.role, taskId);
  // Every herdr call after the child is up addresses the *pane*, not a name:
  // `pane run` lets herdr auto-detect the agent, and it picks its own name.
  // Herdr documents that "targets accept unique agent names and pane ids that
  // currently host agents", so the pane id is a first-class target.
  let agentTarget = agentName;

  const stderrParts: string[] = [...preflight];
  // The readiness verdict has to reach `progress()` too, not just `note()`:
  // a child's stderr is only persisted into the task record on failure
  // (task-manager.ts `attempt.error`), so a *successful* run would otherwise
  // throw its diagnostics away — and the whole point of the snapshot is to be
  // the early warning while everything still works.
  let readinessOk = false;
  let readinessDetail = "";
  let tabId: string | null = null;
  let paneId: string | null = null;
  let socket: HerdrSocket | null = null;
  let sessionPath: string | undefined;
  let markedWaiting = false;
  let writerLease: FileLease | undefined;
  let writerRetained = false;

  const finish = (patch: Partial<ChildRunResult>): ChildRunResult => ({
    sessionId: options.sessionId,
    report: "",
    stderr: stderrParts.join("\n"),
    exitCode: 1,
    cancelled: false,
    infraFailure: false,
    retryable: false,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...patch,
  });

  const note = (message: string) => {
    stderrParts.push(message);
  };
  let lastProgressAt = Date.now();
  let paneUpdates = Promise.resolve();
  let pendingPaneTitle: string | undefined;
  let updatingPane = false;
  let finishingPane = false;
  const progress = (phase: string, detail?: string, transient = false, extra?: Partial<ProgressUpdate>) => {
    const activityAt = new Date().toISOString();
    lastProgressAt = Date.parse(activityAt);
    options.onProgress?.({ phase, detail, activityAt, transient, ...extra });
  };

  const teardown = async (mark: string, releaseNow = false) => {
    if (!paneId || !tabId) return;
    // A wait must not outlive the run that reported it, and the final mark wins
    // over the `⏸` (which is why this comes first, not last).
    markedWaiting = false;
    finishingPane = true; pendingPaneTitle = undefined;
    await paneUpdates;
    try {
      await herdr.renamePaneAsync(paneId, toPaneLabel(options.role, taskId.slice(0, 4), mark), options.signal);
    } catch (error: any) {
      note(`rename failed: ${error?.message ?? error}`);
    }
    socket?.unwatch(paneId, tabId);
    socket?.close();
    if (releaseNow) {
      // Outer finally forcibly retires failed delivery, even if work started.
      return;
    }
    // One read for both effects: the claim fence and the close timer must agree,
    // and a settings edit made mid-run must not desynchronize them.
    const retentionMs = finishedPaneTtl();
    claimTab(tabId!, { paneId: paneId!, label, ttlMs: retentionMs + 60_000 });
    writerRetained = true;
    retainFinishedChildTab(herdr, agentTarget, tabId!, retentionMs, (message) => {
      note(message);
      progress("tab cleanup warning", message);
    }, { sessionPath, releaseWriter: () => writerLease?.release() });
  };

  try {
  checkRunning(options.signal);

  // With an injected herdr there is no real server to gate against; a production
  // run always asks `paneBackendAvailable()`.
  const gate: PaneBackendAvailability = __testOnly.herdrFactory
    ? { available: true }
    : await paneBackendAvailable(options.signal);
  if (!gate.available) {
    return finish({ failureKind: "spawn_error", error: `subagent dispatch requires a herdr environment: ${gate.reason}` });
  }
  checkRunning(options.signal);

  if (options.resumeSessionPath) {
    // One writer per transcript: retire the pane that still holds the file.
    const released = await releaseTranscriptOwner(herdr, options.resumeSessionPath);
    note(
      released.closed.length
        ? `retired the pane that still held the transcript to continue: ${released.closed.join(", ")}`
        : "no retained pane held the transcript to continue",
    );
  }
  if (!sessionLaunchPath) throw new Error("Cannot acquire transcript writer ownership without a deterministic session path");
  writerLease = FileLease.acquire("transcript writer", sessionLaunchPath);
  checkRunning(options.signal);

  // Same envelope for both the file-reference path and the inline path, so the
  // child can never receive a different text than the one on disk / in the
  // `systemSnapshot` hash (D17).
  const brief = childBrief(options);
  const envelope = envelopePath(options);
  try {
    writeFileSync(envelope, brief, "utf8");
  } catch (error: any) {
    return finish({ failureKind: "spawn_error", error: `cannot write task envelope: ${error?.message ?? error}` });
  }

  // ── topology: one full-screen tab per child, never stealing focus ────────
  try {
    const created = await herdr.createChildTabAsync({
      label,
      cwd: options.workspaceRoot || options.cwd,
      env: childEnv(childOptions, agentDir),
    });
    tabId = created.tab.tab_id;
    paneId = created.pane.pane_id;
  } catch (error: any) {
    return finish({ failureKind: "spawn_error", error: `tab create failed: ${error?.message ?? error}`, infraFailure: true, retryable: true });
  }
  // Write ownership down where any process can see it: a retained tab is *not*
  // garbage just because its agent exited (D20a). The TTL is derived from this
  // attempt's wall budget so the fence never lapses while the child can still run.
  claimTab(tabId!, { paneId: paneId!, label, ttlMs: childClaimTtlMs(options.timeoutSeconds) });
  checkRunning(options.signal);

  // ── start the child ──────────────────────────────────────────────────────
  const readyMs = Math.min(READY_TIMEOUT_MS, options.timeoutSeconds * 1000);
  const childArgs = buildPaneChildArgs(childOptions, agentDir, sourceDir, note);
  let agent;
  try {
    if (paneLaunchMode() === "start") {
      const started = await abortable(herdr.startAgentAsync({
        name: agentName,
        paneId: paneId!,
        timeoutMs: readyMs,
        args: childArgs,
      }), options.signal);
      agent = started.agent;
      note(`argv: ${started.argv.join(" ")}`);
    } else {
      // (a) the new tab's shell is not at its prompt yet, so a command typed
      // immediately is silently dropped (D9) — confirm the prompt with the
      // split-marker dance before typing anything that matters.
      const shellReady = await abortable(herdr.runInPaneUntil(paneId!, "true", { attempts: 6, timeoutMs: 2_500, signal: options.signal }), options.signal);
      if (!shellReady) throw new Error(`the child shell never reached its prompt in ${paneId}`);
      checkRunning(options.signal);
      // (b) launch pi ourselves: there is no readiness gate to time out on.
      const command = paneRunCommand(childArgs);
      await abortable(herdr.runInPaneAsync(paneId!, command, options.signal), options.signal);
      note(`pane run: ${command}`);
      // (c) wait for herdr's own detection, which is what makes the pane a
      // promptable/readable target and what lights the lamp.
      const readiness = await abortable(waitForPaneAgent(herdr, paneId!, readyMs, options.signal), options.signal);
      if (!readiness.agent) {
        throw new Error(
          `herdr did not detect pi in ${paneId} within ${readyMs}ms`
          + ` (observed: ${readiness.observed.join(" -> ") || "nothing at all"})`,
        );
      }
      // Recorded either way: a growing stream of `not at a stable prompt` notes
      // is the early warning that herdr's `idle` semantics moved under us.
      readinessOk = readiness.ready;
      readinessDetail = readinessSnapshot(readiness.agent);
      const observedText = readiness.observed.join(" -> ") || "nothing";
      note(
        readiness.ready
          ? `child at a stable prompt: ${readinessDetail}`
          : `child not at a stable prompt yet (${readinessDetail}; observed ${observedText}); delivery will confirm against the transcript`,
      );
      if (!readiness.ready) {
        preflight.push(`\u26a0 herdr never reported a stable idle before the readiness budget ran out (${readinessDetail}; observed ${observedText})`);
      }
      agent = readiness.agent;
      agentTarget = paneId!;
    }
  } catch (error: any) {
    checkRunning(options.signal);
    const message = `agent start failed: ${error?.message ?? error}`;
    note(message);
    try {
      await herdr.closeTabAsync(tabId!);
      tabId = null;
    } catch {
      /* best effort */
    }
    return finish({
      failureKind: /timeout|not_ready/i.test(message) ? "startup_timeout" : "spawn_error",
      error: message,
      infraFailure: true,
      retryable: true,
    });
  }

  // Deterministic when we pre-created it; otherwise fall back to what herdr or a
  // directory scan can tell us.
  sessionPath =
    sessionLaunchPath ?? agent.agent_session?.value ?? findSessionFile(options.sessionDir, options.sessionId);
  let pid: number | undefined;
  try {
    pid = (await herdr.processInfoAsync(paneId!)).pid;
  } catch (error: any) {
    note(`process-info failed: ${error?.message ?? error}`);
  }
  options.onStarted?.(pid, sessionPath);

  progress("child ready in pane", `${paneLaunchMode() === "run" ? `pane ${paneId}` : agentName} · ${tabId}`, true);
  // Not transient: this is the line that says whether herdr's inferred `idle`
  // contract still holds, and it has to survive into the task record to be
  // worth anything (`/tasks`, the Job Board and the push summary all read phases).
  progress(
    readinessOk ? "child at a stable prompt" : "child prompt not stable yet",
    readinessDetail,
    false,
  );

  // ── subscribe BEFORE delivery, so a fast child cannot slip past us ───────
  socket = __testOnly.socketFactory
    ? __testOnly.socketFactory(context.socketPath ?? "")
    : new HerdrSocket(context.socketPath!);
  // Re-armable wakeup: events only accelerate the poll loop, they are never the
  // sole source of truth (a one-shot promise would stop waking after event #1).
  let wakeListeners: Array<() => void> = [];
  const poked = (): { promise: Promise<void>; dispose: () => void } => {
    let listener!: () => void;
    const promise = new Promise<void>((resolve) => {
      listener = resolve;
      wakeListeners.push(listener);
    });
    return { promise, dispose: () => { wakeListeners = wakeListeners.filter((pending) => pending !== listener); } };
  };
  const wake = () => {
    const listeners = wakeListeners;
    wakeListeners = [];
    for (const listener of listeners) listener();
  };
  let lastSeenStatus = agent.agent_status;
  let socketRecoveryGeneration = 0;
  let primedSocketGeneration = 0;
  let blockedDetail: string | null = null;
  let lastGenerationToken: string | undefined;

  // ── H5: the waiting label, read independently of herdr's lifecycle state ──
  //
  // Deliberately *not* keyed on `agent_status === "blocked"`. Measured
  // (`scripts/spike-blocked*.ts`): the reporter's `message` never reaches this
  // process (the delivered event is `{agent, agent_status, pane_id,
  // workspace_id}` and the event schema has no `message`), while
  // `state_labels.blocked` — written by the child through
  // `pane.report_metadata` — arrives on the event *and* in `pane get`. The
  // label is therefore the only truthful source for "a human is being waited
  // on", and the state machine stays untouched (see `blocked-policy.ts` for the
  // `done` measurement that rules out driving it).
  let waitingSince: number | null = null;

  /**
   * Compensate for the lamp we chose not to drive: `⏸` on the child's own tab
   * while it waits, restored afterwards. Display only, best effort, and only
   * ever on a pane this run created (`owned.assertPane` inside).
   *
   * Declared *before* `waitingProgress`: `note`/`stderrParts` once sat in TDZ
   * behind a caller and killed a run before the tab even existed (D21 footnote
   * on the pre-flight notes), so nothing here reaches backwards.
   */
  const setWaitingMark = (on: boolean): void => {
    if (!paneId || finishingPane || markedWaiting === on) return;
    markedWaiting = on;
    const target = paneId;
    pendingPaneTitle = on ? withWaitingMark(label) : label;
    if (updatingPane) return;
    updatingPane = true;
    // At most one CLI in flight and one latest display value. Repeated labels
    // must not build a queue of obsolete 30s CLI calls in front of teardown.
    paneUpdates = (async () => { try {
      while (pendingPaneTitle !== undefined) {
        const title = pendingPaneTitle; pendingPaneTitle = undefined;
        try { await herdr.renamePaneAsync(target, title, options.signal); }
        catch (error: any) { note(`waiting mark failed: ${error?.message ?? error}`); }
      }
    } finally { updatingPane = false; } })();
  };

  const waitingProgress = (label: unknown): void => {
    const signal = decodeBlockedSignal(label);
    if (signal.kind) {
      if (waitingSince !== null && signal.detail === blockedDetail) return;
      if (waitingSince === null) waitingSince = Date.now();
      blockedDetail = signal.detail;
      progress("awaiting input", blockedDetail || undefined, false, {
        blocked: { kind: signal.kind, detail: blockedDetail, since: waitingSince },
      });
      setWaitingMark(true);
      return;
    }
    if (waitingSince === null) return;
    // The label is gone: answered, expired with its TTL, or the child died.
    // Nothing here decides what that means for the run — the supervisor loop
    // below is unchanged and still owns every terminal judgement.
    waitingSince = null;
    blockedDetail = null;
    progress("waiting cleared", undefined, true, { blockedCleared: true });
    setWaitingMark(false);
  };

  await abortable(socket.connect().catch((error: any) => note(`socket connect failed: ${error?.message ?? error}`)), options.signal);
  socket.watch(paneId!, tabId!);
  socket.prime(paneId!, agent.state_change_seq);
  await abortable(socket
    .subscribe([
      { type: "pane.agent_status_changed", pane_id: paneId! },
      { type: "pane.exited" },
    ])
    .catch((error: any) => note(`subscribe failed: ${error?.message ?? error}`)), options.signal);

  socket.on(HERDR_EVENT.agentStatusChanged, (data: any) => {
    try {
    // H5: read the label on *every* event — it can appear or disappear without
    // a lifecycle transition, and a lifecycle transition can carry it.
    waitingProgress(data?.state_labels?.blocked);
    const next = String(data?.agent_status ?? "unknown");
    if (next === lastSeenStatus) return;
    lastSeenStatus = next;
    if (next === "blocked") {
      // Kept for a herdr that *does* put a reason on the state itself; the
      // label read above wins when it is present. Terminal judgement is
      // untouched either way (regression pin: test/subagent/pane-runner.test.ts).
      if (!blockedDetail) blockedDetail = decodeBlockedLabel(data?.state_labels?.blocked ?? data?.title).text || null;
      progress("awaiting input", blockedDetail ?? undefined);
    } else {
      progress(`child ${next}`, undefined, next === "working");
    }
    wake();
    } catch (error) { note(`status event ignored: ${String(error)}`); wake(); }
  });
  socket.on(HERDR_EVENT.paneExited, (data: any) => {
    try {
    if (data?.pane_id !== paneId) return;
    // Never trust the event alone — the server replays backlogs (measured).
    void abortable(herdr.isPaneLiveAsync(paneId!, options.signal), options.signal).then((live) => {
      if (!live) { note("pane process exited"); wake(); }
    }).catch((error) => { note(`exit event could not be confirmed: ${String(error)}`); wake(); });
    } catch (error) { note(`exit event could not be confirmed: ${String(error)}`); wake(); }
  });
  socket.on("reconnected", () => {
    note("herdr socket reconnected; refreshing authoritative pane state");
    socketRecoveryGeneration++;
    wake();
  });

  // ── delivery ─────────────────────────────────────────────────────────────
  const useFileReference = brief.length > DIRECT_PROMPT_LIMIT;
  const taskText = useFileReference
    ? `Read the task brief at ${envelope} with your read tool, then complete it exactly as specified.`
    : brief;
  // Resolve the child's identity once, then consume appended bytes asynchronously.
  // Looking up one header must never decode every conversation in this directory.
  const transcriptReader = new ChildTranscriptReader(options.sessionDir, options.sessionId, sessionPath);
  const transcriptEntries = async (): Promise<TranscriptEntry[]> => {
    const snapshot = await transcriptReader.read(sessionPath);
    sessionPath = snapshot.path ?? sessionPath;
    return snapshot.entries;
  };
  const transcriptUsers = async (): Promise<string[]> => userMessages(await transcriptEntries());
  const entriesBeforeDelivery = await transcriptEntries();
  const userCountBeforeDelivery = userMessages(entriesBeforeDelivery).length;
  const promptLanded = async () => (await transcriptUsers()).length > userCountBeforeDelivery;
  // A *resumed* session restores its transcript before the TUI can accept input,
  // and a prompt sent during that window disappears without any error (D17).
  // "Delivered" therefore means: the text appeared as a user message. We confirm
  // that once and then fail fast: blind re-sending is forbidden because a probe
  // that cannot see the transcript would duplicate a delivered prompt instead.
  // A resumed run is exactly the case this protects: `userCountBeforeDelivery`
  // is the inherited count, so one delivered continuation must move it by one.
  let delivered = false;
  let lastDeliveryError = "";
  for (let round = 1; round <= DELIVERY_ROUNDS && !delivered; round += 1) {
    try {
      checkRunning(options.signal);
      await abortable(herdr.promptAsync(agentTarget, taskText), options.signal);
      lastDeliveryError = "";
    } catch (error: any) {
      checkRunning(options.signal);
      lastDeliveryError = `delivery rpc failed: ${error?.message ?? error}`;
      note(lastDeliveryError);
    }
    delivered = await waitFor(promptLanded, DELIVERY_CONFIRM_MS, 1_000, options.signal);
    if (!delivered) note(`prompt not visible in the transcript yet (round ${round}/${DELIVERY_ROUNDS})`);
  }
  if (!delivered) {
    await teardown("!", true);
    return finish({
      sessionPath,
      failureKind: "spawn_error",
      error:
        `the task prompt never reached the child transcript (confirmed within ${Math.round(DELIVERY_CONFIRM_MS / 1000)}s)`
        + (lastDeliveryError ? `; ${lastDeliveryError}` : ""),
      infraFailure: true,
      retryable: true,
    });
  }
  progress("task delivered", useFileReference ? `via ${envelope}` : `${brief.length} chars`, true);
  // D21: the child's lamp is lit by herdr's own pi integration, which is why
  // `childExtensions()` re-adds it under `--no-extensions`. The removed
  // `session-lineage` extension used to silence it (its newSession() call
  // replaced the reporter's instance during session_start), so: never re-add a
  // per-pane `reportAgentState()` call here (measured INEFFECTIVE — herdr ignores
  // state from a process that does not own the pane) and never load newSession()
  // at startup. Regression guard: test/subagent/pane-runner.test.ts. See DESIGN-v2 §15 D21.

  // ── follow-up (steer) channel with a transcript-based ack ────────────────
  // herdr gives no correlated prompt ack, so "delivered" means: the token we
  // appended actually appears in the child's transcript as a user message.
  const sendFollowUp: ChildFollowUpSender = async (message) => {
    const requestId = randomUUID();
    const token = `sigma-followup:${requestId.slice(0, 8)}`;
    const before = (await transcriptUsers()).length;
    try {
      await herdr.promptAsync(agentTarget, `${message}\n\n[parent follow-up id: ${token}]`);
    } catch (error: any) {
      return { requestId, queued: false, error: `steer rejected: ${error?.message ?? error}` };
    }
    const deadline = Date.now() + FOLLOW_UP_ACK_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (options.signal.aborted) break;
      const users = await transcriptUsers();
      if (users.length > before && users.some((text) => text.includes(token))) {
        const ackedAt = new Date().toISOString();
        options.onFollowUpAcknowledged?.(requestId, ackedAt);
        return { requestId, queued: true, ackedAt };
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return {
      requestId,
      queued: true,
      warning: `sent, but not observed in the child transcript within ${FOLLOW_UP_ACK_TIMEOUT_MS / 1000}s`,
    };
  };
  options.onFollowUpReady?.(sendFollowUp);

  // ── turn interruption evidence + parent injection channel ────────────────
  // All state is per-run memory. The authority is a newly appended structured
  // interruption record (assistant-aborted or toolResult-aborted), regardless
  // of whether it came from this closure's ESC or a human pressing ESC.
  // Start before delivery, not after its receipt: a fast native Escape can be
  // persisted before delivery polling returns. Existing resume history is not
  // fresh evidence; records appended during this dispatch are.
  let interruptScanEntryCount = entriesBeforeDelivery.length;
  let interruptedAt: number | null = null;
  let confirmedInterrupt = false;
  let interruptedEntryCount = 0;
  let interruptHoldNoted = false;
  // A status edge can confirm ESC before pi flushes its aborted assistant
  // record. Keep attribution alive for that bounded lag, but never let a
  // status-only call claim an unrelated human ESC forever.
  let interruptCallEvidenceDeadlineMs: number | null = null;
  const interruptNowMs = __testOnly.nowMs ?? monotonicMs;
  let unclaimedTranscriptInterrupt = false;

  const detectInterruptEvidence = async (): Promise<"this-call" | "transcript-evidence" | null> => {
    const evidenceNowMs = interruptNowMs();
    if (interruptCallEvidenceDeadlineMs !== null && evidenceNowMs > interruptCallEvidenceDeadlineMs) {
      interruptCallEvidenceDeadlineMs = null;
    }
    const entries = await transcriptEntries();
    const indices: number[] = [];
    for (let index = interruptScanEntryCount; index < entries.length; index++) {
      if (isInterruptEvidenceRecord(entries[index])) indices.push(index);
    }
    interruptScanEntryCount = entries.length;
    if (indices.length === 0) {
      // Once a newer user turn exists, an old manual ESC is no longer an
      // "already interrupted" answer to a future explicit interrupt call.
      if (unclaimedTranscriptInterrupt && userMessages(entries.slice(interruptedEntryCount)).length > 0) {
        unclaimedTranscriptInterrupt = false;
      }
      return null;
    }

    let latest: "this-call" | "transcript-evidence" = "transcript-evidence";
    for (const index of indices) {
      // Only the first structured interruption record observed before the
      // deadline belongs to this call. Consuming it clears the claim
      // immediately; any additional records in the same scan are independent
      // transcript evidence.
      const attributedTo = interruptCallEvidenceDeadlineMs !== null ? "this-call" : "transcript-evidence";
      interruptCallEvidenceDeadlineMs = null;
      latest = attributedTo;
      interruptedAt = Date.now();
      // The observed timestamp is useful for progress. This physical JSONL
      // boundary is stronger for correctness: malformed/missing entry timestamps
      // cannot let pre-interrupt assistant text become the final report.
      // Preserve a user/final answer already appended AFTER this abort in the
      // same read; the end of the polling batch is not the interruption edge.
      interruptedEntryCount = index + 1;
      interruptHoldNoted = false;
      unclaimedTranscriptInterrupt = attributedTo === "transcript-evidence";
      options.onInterrupted?.({ at: new Date(interruptedAt).toISOString(), attributedTo });
    }
    if (userMessages(entries.slice(interruptedEntryCount)).length > 0) {
      unclaimedTranscriptInterrupt = false;
      wake();
      return null;
    }
    wake();
    return latest;
  };

  const interrupt: ChildInterruptSender = async (): Promise<ChildInterruptOutcome> => {
    const evidenceAtCall = await detectInterruptEvidence();
    let before = "unreadable";
    try {
      before = (await herdr.getAsync(agentTarget, options.signal))?.agent_status ?? "unknown";
    } catch (error: any) {
      return {
        took: false,
        via: "unknown",
        before,
        after: "unreadable",
        abortedRecord: false,
        attributedTo: "this-call",
        reason: `could not read child state: ${error?.message ?? error}`,
      };
    }
    if (evidenceAtCall === "transcript-evidence" || unclaimedTranscriptInterrupt) {
      return {
        took: true,
        via: "aborted-record",
        before,
        after: before,
        abortedRecord: true,
        attributedTo: "already-interrupted",
        reason: "a newer structured transcript record already proves that this turn was interrupted; no ESC was sent",
      };
    }
    if (before === "blocked") {
      return { took: false, via: "unknown", before, after: before, abortedRecord: false, attributedTo: "this-call", reason: BLOCKED_INTERRUPT_REASON };
    }
    if (before !== "working") {
      return {
        took: false,
        via: "unknown",
        before,
        after: before,
        abortedRecord: false,
        attributedTo: "this-call",
        reason: `refusing ESC while child is ${before}`,
      };
    }

    interruptCallEvidenceDeadlineMs = interruptNowMs() + INTERRUPT_CONFIRM_MS;
    try {
      // Exactly one send. Confirmation timeout never retries ESC: a second idle
      // ESC inside pi's 500ms window can open /tree.
      checkRunning(options.signal);
      await herdr.interruptAsync(agentTarget, options.signal);
    } catch (error: any) {
      interruptCallEvidenceDeadlineMs = null;
      return {
        took: false,
        via: "unknown",
        before,
        after: before,
        abortedRecord: false,
        attributedTo: "this-call",
        reason: `ESC injection failed: ${error?.message ?? error}`,
      };
    }

    const deadline = Date.now() + INTERRUPT_CONFIRM_MS;
    let after = before;
    let sawAborted = false;
    let via: ChildInterruptOutcome["via"] = "unknown";
    while (Date.now() < deadline) {
      if (options.signal.aborted) break;
      try {
        after = (await herdr.getAsync(agentTarget, options.signal))?.agent_status ?? "unknown";
      } catch {
        after = "unreadable";
      }
      if (await detectInterruptEvidence() !== null) {
        sawAborted = true;
        via = "aborted-record";
        break;
      }
      if (after === "idle" || after === "done") {
        via = "status";
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }

    const took = via !== "unknown";
    if (took) confirmedInterrupt = true;
    // A status-confirmed call deliberately keeps its attribution deadline: the
    // aborted record can be flushed later. An unconfirmed call has exhausted
    // the same budget and owns no future evidence.
    if (!took) interruptCallEvidenceDeadlineMs = null;
    wake();
    return {
      took,
      via,
      before,
      after,
      abortedRecord: sawAborted,
      attributedTo: "this-call",
      ...(took ? {} : { reason: `ESC was sent once but no idle/done state or structured interrupt transcript record appeared within ${INTERRUPT_CONFIRM_MS}ms` }),
    };
  };
  options.onInterruptReady?.(interrupt);

  // ── level-triggered supervision loop ─────────────────────────────────────
  const wallDeadline = Date.now() + options.timeoutSeconds * 1000;
  let aborted = options.signal.aborted;
  const onAbort = () => { aborted = true; wake(); };
  options.signal.addEventListener("abort", onAbort, { once: true });

  let report: string | null = null;
  let selfReport: ChildSelfReport | undefined;
  let exitCode = 1;
  let cancelled = false;
  let failureKind: ChildRunResult["failureKind"];
  let errorText: string | undefined;
  let timedOut = false;
  // V13: the mid-run-`done` grace window, one per run. Display-only metadata: it
  // never adds a status or a failure kind. Transcript interruption evidence
  // adds a second run-only terminal hold below; neither marker changes TaskRecord.
  const doneWindow = createDoneWindow(doneGraceMs());
  let lastPaneLivenessSignature: string | undefined;
  let paneLivenessReadFailureNoted = false;
  let paneLivenessAbsentNoted = false;

  const settledTranscript = async (): Promise<string | null> => {
    const entries = await transcriptEntries();
    if (userMessages(entries).length <= userCountBeforeDelivery) return null;
    // Either structured interruption record starts a new report epoch no matter
    // who sent ESC. Only physically later entries may settle it;
    // `lastSettledReport` independently rejects pi's empty aborted body, tool
    // calls, trailing tool results/errors, and unanswered follow-ups.
    const epoch = interruptedAt === null ? entries : entries.slice(interruptedEntryCount);
    const report = lastSettledReport(epoch);
    // P1b: read the optional declaration from the *same* snapshot and the *same*
    // epoch slice that produced the accepted report, so the two can never come
    // from different reads/rounds/branches. Only an accepted report carries
    // metadata; otherwise the field stays `undefined`. The extractor is
    // branch-local and adjacency-only, so a fresh attempt, a follow-up turn, an
    // ESC, or a sibling branch cannot inherit an older declaration.
    if (report !== null) selfReport = extractSelfReport(epoch);
    return report;
  };

  while (report === null && !cancelled) {
    checkRunning(options.signal);
    if (aborted) {
      timedOut = false;
      break;
    }
    if (Date.now() > wallDeadline) {
      timedOut = true;
      break;
    }
    // Level-triggered just like status: this catches both the registered parent
    // tool and a human pressing ESC directly in the child's tab.
    await detectInterruptEvidence();
    if (!await abortable(herdr.isPaneLiveAsync(paneId!, options.signal), options.signal)) {
      note("pane disappeared while the child was running");
      report = await settledTranscript();
      if (!report && (interruptedAt !== null || confirmedInterrupt)) {
        // A human/parent stopped this work. Losing its pane afterwards is not an
        // infrastructure failure and must not create a fresh sibling attempt.
        cancelled = true;
        exitCode = 130;
        errorText = "interrupted child pane closed; automatic retry suppressed";
      } else if (!report) failureKind = "premature_exit";
      else exitCode = 0;
      break;
    }

    const snapshotSocketGeneration = socketRecoveryGeneration;
    const current = await abortable(herdr.getAsync(agentTarget, options.signal), options.signal);
    if (current && snapshotSocketGeneration === socketRecoveryGeneration && snapshotSocketGeneration > primedSocketGeneration) {
      // A restarted server may reset its sequence counter. Reconcile from the
      // authoritative snapshot rather than retaining the old connection's
      // watermark or accepting its replay backlog as fresh task activity.
      socket.prime(paneId!, current.state_change_seq);
      primedSocketGeneration = snapshotSocketGeneration;
    }
    const statusName = current?.agent_status ?? "unknown";
    sessionPath = current?.agent_session?.value ?? sessionPath;
    await detectInterruptEvidence();
    // H5: the event stream is an accelerator, never the sole source of truth —
    // so the label is re-read from the authoritative record on every poll too.
    // A missed `pane.report_metadata` (or a child killed mid-dialog, whose label
    // then expires) self-heals within one `POLL_MS`.
    waitingProgress(current?.state_labels?.blocked);
    const generation = generationEvidence(lastGenerationToken, current?.tokens?.sigma_gen);
    lastGenerationToken = generation.value;
    // Like footer counters, mere token presence is only a baseline. A change
    // between polls is the child-internal proof that the child kept working —
    // either in provider deltas or, with nothing else moving, with a tool in
    // flight. The two are reported apart so the board says which one it saw.
    if (generation.evidence) progress(generation.kind === "tool" ? TOOL_PHASE : GENERATION_PHASE, generation.value, true);
    if (statusName !== lastSeenStatus) {
      lastSeenStatus = statusName;
      progress(`child ${statusName}`, statusName === "blocked" ? blockedDetail ?? undefined : undefined);
    }

    const livenessAfterMs = paneLivenessAfterMs();
    if (livenessAfterMs > 0 && Date.now() - lastProgressAt >= livenessAfterMs) {
      try {
        const screen = await abortable(herdr.readPaneAsync(paneId!, 8, "recent-unwrapped", options.signal), options.signal);
        paneLivenessReadFailureNoted = false;
        const sample = paneLivenessEvidence(lastPaneLivenessSignature, paneLivenessSignature(screen));
        if (sample.signature === undefined && !paneLivenessAbsentNoted) {
          // The rescue is dead on this pane (unrecognised footer). Say so once:
          // silence here is what made the 2026-09-12 acceptance fail with no
          // clue, because `note()` output only reaches the caller at settle.
          // The raw sample is deliberately not quoted - it is the child's text.
          note("pane liveness: no pi token counters in the footer sample (rescue unavailable, falling back to level + transcript signals)");
          paneLivenessAbsentNoted = true;
        } else if (sample.signature !== undefined) {
          paneLivenessAbsentNoted = false;
        }
        lastPaneLivenessSignature = sample.signature;
        // Only counter *motion* is positive evidence (see paneLivenessEvidence);
        // its transient update refreshes lastActivityAt without replacing the
        // durable board phase.
        if (sample.evidence) progress(PANE_LIVENESS_PHASE, sample.signature, true);
      } catch (error: any) {
        // Screen evidence is an optional rescue. A herdr wobble or a pane that
        // disappears between the liveness check and read must never terminate
        // the supervision loop; note only once per failure episode.
        if (!paneLivenessReadFailureNoted) {
          note(`pane liveness read failed: ${error?.message ?? error}`);
          paneLivenessReadFailureNoted = true;
        }
      }
    }

    if (statusName === "idle" || statusName === "done") {
      // H5 remains unchanged: this terminal judgement deliberately knows
      // nothing about waiting labels. Transcript-backed interruption evidence
      // below is separate from H5 and is the sole run-level exception.
      // A waiting label must never make a child settle, and it must never stop
      // one from settling. The reason is measured, not theoretical — driving
      // herdr's own `blocked` state produced `done` on 3 of 4 release edges
      // (`scripts/spike-blocked*.ts`; `done` is a herdr-derived state, not
      // something pi's reporter sends), which would have read as
      // `missing_report` on a child that was alive and about to answer. The
      // waiting state is therefore metadata all the way, and a human stays the
      // only way out of it (`/live` -> x cancels; nothing approves).
      //
      // V13 gives an ordinary `done` without a report a bounded grace. A
      // newly observed structured interruption record now additionally holds
      // both `idle` and `done` while the pane is live, whoever pressed ESC. The
      // waiting state remains metadata only.
      report = await settledTranscript();
      if (report !== null) {
        exitCode = 0;
        break;
      }
      if ((interruptedAt !== null || confirmedInterrupt) && await abortable(herdr.isPaneLiveAsync(paneId!, options.signal), options.signal)) {
        // ESC commonly leaves herdr at idle or inserts done. Once this run owns
        // that edge, neither state is a terminal verdict without a newer report.
        // Keep the original wall deadline and pane-death checks above as the
        // bounded backstops. One note is enough; repeating it every poll would
        // turn a deliberate prompt pause into stderr noise.
        if (!interruptHoldNoted) {
          note(`interrupt evidence observed at ${new Date(interruptedAt ?? Date.now()).toISOString()}; ${statusName} without a newer final report remains live`);
          interruptHoldNoted = true;
        }
      } else if (statusName === "done") {
        // V13: this is a *mid-run* `done` — herdr settled a pane whose child is
        // still producing (measured on a real dialog release: `25s:done` with
        // model text still landing at 131.9s). `done` is derived, the transcript
        // is the fact, so the window below decides, not the label.
        if (doneWindow.seenAtMs === null) {
          doneWindow.seenAtMs = doneWindow.nowMs();
          if (doneWindow.graceMs > 0) {
            progress("mid-run done", `herdr settled without a final report; grace ${Math.round(doneWindow.graceMs / 1000)}s`);
            note(`mid-run done: grace window open (${doneWindow.graceMs}ms)`);
          }
        }
        // `done` means the tab settled unseen; give the transcript one more beat
        // (transcript writes can lag a status transition) and then re-check.
        await delay(2000, undefined, { signal: options.signal });
        report = await settledTranscript();
        if (report !== null) {
          exitCode = 0;
          break;
        }
        const verdict = doneVerdict(doneWindow, await abortable(herdr.isPaneLiveAsync(paneId!, options.signal), options.signal));
        if (verdict.kind === "grace") {
          // Not terminal: keep polling. The wall clock (`wallDeadline`) and
          // `isPaneLive` remain the backstops underneath this.
          note(`mid-run done: still no final report, ${verdict.remainingMs}ms of grace left`);
        } else {
          note(`mid-run done: grace closed (${verdict.reason}, ${verdict.elapsedMs}ms)`);
          note("status settled without a final assistant report");
          failureKind = "missing_report";
          exitCode = 1;
          break;
        }
      }
    }

    const poke = poked();
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        poke.promise,
        new Promise((resolve) => {
          // This timer is awaited work, not background housekeeping. Keep it
          // referenced so a quiet event socket cannot let Node exit before the
          // next supervision tick settles the child. The race's finally clears
          // it immediately when a socket event wins instead.
          pollTimer = setTimeout(resolve, POLL_MS);
        }),
      ]);
    } finally {
      if (pollTimer) clearTimeout(pollTimer);
      poke.dispose();
    }
  }

  if (report === null && !cancelled) {
    cancelled = aborted;
    if (timedOut) {
      exitCode = 124;
      failureKind = "wall_timeout";
      errorText = `child exceeded ${options.timeoutSeconds}s wall budget`;
    } else if (aborted) {
      exitCode = 130;
      errorText = "cancelled by parent";
    }
    try {
      await herdr.interruptAsync(agentTarget);
    } catch (error: any) {
      note(`interrupt failed: ${error?.message ?? error}`);
    }
    const interruptDeadline = Date.now() + INTERRUPT_SETTLE_MS;
    while (Date.now() < interruptDeadline) {
      if (!await herdr.isPaneLiveAsync(paneId!)) break;
      const current = (await herdr.getAsync(agentTarget))?.agent_status;
      if (current === "idle" || current === "done" || current === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    report = await settledTranscript();
    if (aborted) cancelled = true;
  }

  // Capture what the child actually showed — without this a timeout is opaque.
  if (!report) {
    try {
      note(`child screen tail: ${(await herdr.readAgentAsync(agentTarget, 30)).slice(-1200)}`);
    } catch (error: any) {
      note(`screen capture failed: ${error?.message ?? error}`);
    }
  }

  if (!failureKind && !report && !cancelled && !timedOut) failureKind = "missing_report";
  await teardown(report ? "✓" : "!");
  options.signal.removeEventListener("abort", onAbort);

  return finish({
    sessionId: options.sessionId,
    sessionPath,
    report: report ?? "",
    // Only a report this run accepted can carry this epoch's declaration; a
    // missing/invalid/foreign declaration is deliberately absent (unknown) and
    // the key is omitted entirely, so a declaration-free result keeps exactly
    // the old shape.
    ...(report !== null && selfReport !== undefined ? { selfReport } : {}),
    exitCode,
    cancelled,
    infraFailure: failureKind === "premature_exit",
    retryable: failureKind === "premature_exit" || failureKind === "startup_timeout",
    promptAccepted: true,
    failureKind,
    error: errorText,
  });
  } catch (error) {
    const timedOut = options.signal.aborted && options.signal.reason?.name === "TimeoutError";
    return finish({ sessionPath, cancelled: options.signal.aborted && !timedOut,
      exitCode: timedOut ? 124 : options.signal.aborted ? 130 : 1,
      failureKind: timedOut ? "wall_timeout" : options.signal.aborted ? undefined : "process_error",
      error: String(error), infraFailure: false, retryable: false });
  } finally {
    try { options.onFollowUpClosed?.(); } catch (error) { reportSuppressed("runner follow-up close", error); }
    if (!writerRetained) {
      socket?.close();
      finishingPane = true; pendingPaneTitle = undefined;
      let closed = !tabId;
      if (tabId) {
        try { await paneUpdates; await herdr.closeTabAsync(tabId); releaseTabClaim(tabId); closed = true; }
        catch (error) { reportSuppressed("runner emergency surface cleanup", error); }
      }
      if (closed) writerLease?.release();
      else if (tabId) retainFinishedChildTab(herdr, agentTarget, tabId, finishedPaneTtl(), undefined,
        { sessionPath: sessionPath ?? sessionLaunchPath, releaseWriter: () => writerLease?.release() });
    }
  }
}

/** Reclaim without typing a command into a possibly unrelated prompt. */
async function closeLater(
  herdr: Herdr,
  agentTarget: string,
  tabId: string,
  delayMs: number,
  onCleanupWarning?: (message: string) => void,
  onlyIfIdle = false,
  phase: "retention TTL" | "host quit" = "retention TTL",
): Promise<boolean> {
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (onlyIfIdle) {
    try {
      const current = await herdr.getAsync(agentTarget);
      if (!current || (current.agent_status !== "idle" && current.agent_status !== "done")) return false;
    } catch { return false; }
  }
  try {
    await herdr.closeTabAsync(tabId);
    return true;
  } catch (error) {
    if ((error as { code?: string })?.code === "tab_not_found") {
      // The tab is already gone (closed by the user or reclaimed by an
      // earlier sweep). Reclamation's purpose is served: report success so
      // the caller releases the claim; a listTabs-based sweep can never see
      // a tab that no longer exists, so leaving it claimed would strand it.
      return true;
    }
    reportTabCleanupFailure({ tabId, onCleanupWarning }, error, phase);
    return false;
  }
}

export const __test__ = {
  buildPaneChildArgs,
  childBrief,
  childEnv,
  childExtensions,
  envelopePath,
  findSessionFile,
  herdrStateCandidates,
  herdrStateIntegration,
  lastSettledReport,
  userMessages,
  paneRunTarget,
  releaseTranscriptOwner,
  sweepDeadChildTabs,
  sweepChildTabsBeforeSpawn,
  closeLater,
  retainFinishedChildTab,
  childTabsSwept: () => childTabsSwept,
  retainedChildTabCount: () => retainedChildTabs.size,
  resetChildTabReaping: () => {
    // Test isolation only: fake unreachable tabs must not leak into later cases.
    for (const retained of [...retainedChildTabs.values()]) forgetRetainedChildTab(retained.tabId);
    childTabsSwept = false;
    lastChildTabSweepAt = undefined;
    childTabSweepPending = false;
  },
};
