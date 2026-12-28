/**
 * H2: the data half of the terminal/stalled/interrupted *result card*.
 *
 * The subagent extension pushes custom messages back into the parent session —
 * `sigma_result` (a child settled), `sigma_stalled` (a live child went quiet),
 * and `sigma_interrupted` (a child needs a next instruction). These messages
 * originally rendered as raw `content` text, i.e. a wall of prose whose most
 * important facts (who, which task, what outcome, how long) were buried in the
 * first line.
 *
 * pi's `registerMessageRenderer` is a *display-layer* hook: the custom message
 * still enters the LLM context through `content`, and `details` is handed over
 * verbatim. So this module only re-lays-out what is already there:
 *
 *   - `content` is NOT changed by anything here (it is the model's copy);
 *   - `details` is NOT changed (push-notify, dedupe and `subagent_status`
 *     reconciliation read it);
 *   - every fact shown on the card is derived from those two inputs, and every
 *     derivation is total — a missing, malformed or unexpected field degrades
 *     to plain text instead of throwing.
 *
 * The file deliberately imports nothing from `pi` or `pi-tui` (the same rule as
 * `runtime/modules/subagent/live-policy.ts`): `node --test` does not type-strip-import those
 * packages here, and the repo's typecheck only tolerates the unresolved-pi-
 * module error at the entry points that actually load them. Keeping the logic
 * pure is what makes the card unit-testable; `extension.ts` keeps a thin renderer
 * that turns the lines produced here into TUI components.
 *
 * How much a *folded* card reveals is a budget, not a constant: header plus
 * `display.cardLines` report lines (default 1, clamped 1-20). Expanding always
 * shows the whole report, so the knob only tunes how much work ctrl+o saves.
 */

import { cardPreviewLineCount as configCardPreviewLineCount } from "../../sigma/config.ts";
import { parseSelfReport, UNKNOWN_SELF_REPORT, type ChildSelfReport } from "./self-report.ts";

/** Custom message types pushed by `extension.ts`. */
export const RESULT_CUSTOM_TYPE = "sigma_result";
export const STALLED_CUSTOM_TYPE = "sigma_stalled";
export const INTERRUPTED_CUSTOM_TYPE = "sigma_interrupted";

export const REPORT_ENVELOPE_START = "[Pi Sigma report envelope]";
export const REPORT_ENVELOPE_END = "[/Pi Sigma report envelope]";

/** A stable, agent-facing summary of one child result. Raw report remains intact. */
export interface ReportEnvelope {
  version: 1;
  kind: CardKind;
  taskId?: string;
  role?: string;
  title?: string;
  status?: string;
  selfReport?: ChildSelfReport;
  summary: string;
  rawReport: string;
  elapsedSeconds?: number;
  model?: string;
  attemptNumber?: number;
  reviveCount?: number;
  fallbackLines: string[];
  error?: string;
  transcriptPath?: string;
  reportPath?: string;
  actions: string[];
}

/** Keys accepted by `theme.fg(...)`; `"plain"` means "no colour at all". */
export type CardTone = "accent" | "warning" | "success" | "muted" | "dim" | "plain";

/** Which family this card belongs to. */
export type CardKind = "result" | "stalled" | "interrupted";

/** The fields `extension.ts` puts in `details` for pushed messages. All optional: an
 * older record or a hand-made message must still render. */
export interface ReportCardDetails {
  taskId?: string;
  role?: string;
  status?: string;
  selfReport?: ChildSelfReport;
  stalled?: boolean;
  idleSeconds?: number;
  thresholdSeconds?: number;
  sessionPath?: string;
  transcriptPath?: string;
  parentSessionPath?: string;
  elapsedSeconds?: number;
  title?: string;
  model?: string;
  attemptNumber?: number;
  reviveCount?: number;
  fallbackLines?: string[];
  reportPath?: string;
  interruptedAt?: string;
  attributedTo?: string;
  error?: string;
  [key: string]: unknown;
}

export interface ReportCard {
  kind: CardKind;
  /** Colour of the one-line header. */
  tone: CardTone;
  /** `✓ fixer · d41d8cd9 · run completed (4m03s)` — always exactly one line. */
  header: string;
  /** First-line digest of the report (or, for a stall, of the observation). */
  summary: string;
  /** Supporting `label: value` rows, shown when expanded. */
  metaLines: string[];
  /** The report / observation body, split into lines, shown when expanded. */
  bodyLines: string[];
  /** Transcript path when it is knowable, shown when expanded. */
  transcriptPath?: string;
  /** Folding hint, shown when expanded. */
  hint: string;
}

export interface CardLine {
  text: string;
  tone: CardTone;
}

/**
 * The renderer's whole decision, computed without touching the TUI: either a
 * card (folded to header+summary, or expanded) or plain text. Plain text is
 * both the unknown-type case and the degradation case, so the thin wrapper in
 * `extension.ts` has exactly two branches to get right.
 */
export type CardRender =
  | { mode: "card"; expanded: boolean; card: ReportCard }
  | { mode: "text"; text: string };

export interface CardInput {
  customType: unknown;
  /** The message `content` — a string or pi's content-block array. */
  content: unknown;
  details: unknown;
  expanded: boolean;
}

const SUMMARY_MAX_CHARS = 100;
const TASK_ID_DISPLAY_LENGTH = 8;
/**
 * Cap on the expanded body. A child report is arbitrary prose and can run to
 * thousands of lines; the card is a display surface, and pi has no documented
 * behaviour for a renderer that chokes. The full text always remains available
 * to the model (it is the message `content`) and on disk (transcript path).
 */
export const MAX_BODY_LINES = 400;
/**
 * How many report lines a *folded* card shows. The header plus one digest is
 * compact by default; an unbounded fold would put us back at the text wall the
 * card exists to avoid. Overridable per session with `display.cardLines`.
 */
export const CARD_LINES_DEFAULT = 1;
export const CARD_LINES_MAX = 20;
const EXPAND_HINT = "click (fullscreen): this card · ctrl+o: all cards";

/** A stable per-message key: types sharing a timestamp must remain independent. */
export function cardExpansionKey(customType: unknown, timestamp: unknown): string {
  return `${typeof customType === "string" ? customType : String(customType)}\u0000${String(timestamp)}`;
}

/**
 * The renderer's expansion state. `expanded` is Pi's global ctrl+o state;
 * mouse toggles are short-lived per-card overrides. A subsequent global change
 * deliberately clears the overrides so ctrl+o is once again authoritative.
 */
export class CardExpansionState {
  private globalExpanded = false;
  private readonly overrides = new Map<string, boolean>();
  private readonly maxOverrides: number;

  constructor(maxOverrides = 1_000) {
    this.maxOverrides = Number.isFinite(maxOverrides) ? Math.max(1, Math.floor(maxOverrides)) : 1_000;
  }

  syncGlobal(expanded: boolean): void {
    if (this.globalExpanded === expanded) return;
    this.globalExpanded = expanded;
    this.overrides.clear();
  }

  effective(key: string): boolean {
    return this.overrides.get(key) ?? this.globalExpanded;
  }

  toggle(key: string): boolean {
    const next = !this.effective(key);
    if (next === this.globalExpanded) {
      this.overrides.delete(key);
    } else {
      this.overrides.delete(key);
      while (this.overrides.size >= this.maxOverrides) {
        const oldest = this.overrides.keys().next().value;
        if (oldest === undefined) break;
        this.overrides.delete(oldest);
      }
      this.overrides.set(key, next);
    }
    return next;
  }
}

/**
 * The folded line budget, resolved from the environment on every call: cheap,
 * and it means a changed value takes effect without reloading anything.
 * Out-of-range or unparseable input falls back to the default rather than
 * silently rendering nothing.
 */
export function cardPreviewLineCount(env: NodeJS.ProcessEnv = process.env): number {
  return configCardPreviewLineCount();
}

/** Bound the expanded body, saying so instead of silently cutting. */
export function boundBody(lines: string[]): string[] {
  if (lines.length <= MAX_BODY_LINES) return lines;
  const hidden = lines.length - MAX_BODY_LINES;
  return [
    ...lines.slice(0, MAX_BODY_LINES),
    `\u2026 ${hidden} more line(s) not shown \u2014 read the full report with subagent_status`,
  ];
}

/**
 * Wall-clock seconds as `45s` / `4m03s`. Moved here unchanged from
 * `extension.ts` so the card header and the pushed text format elapsed time
 * identically — and so the formatting is unit-testable.
 */
export function formatElapsedSeconds(value: number | undefined): string {
  return value === undefined
    ? ""
    : value < 60
      ? `${value}s`
      : `${Math.floor(value / 60)}m${String(value % 60).padStart(2, "0")}s`;
}

export function stripReportEnvelope(text: string): { envelope?: Partial<ReportEnvelope>; report: string } {
  const start = text.indexOf(REPORT_ENVELOPE_START);
  const end = text.indexOf(REPORT_ENVELOPE_END);
  if (start < 0 || end < start) return { report: text };
  const header = text.slice(start + REPORT_ENVELOPE_START.length, end);
  const values: Record<string, string> = {};
  for (const line of header.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    values[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  // Remove only the envelope separator, never the report's own whitespace.
  const report = text.slice(end + REPORT_ENVELOPE_END.length).replace(/^(?:\r?\n){1,2}/, "");
  const numeric = (key: string): number | undefined => {
    const value = Number(values[key]);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  };
  return {
    envelope: {
      version: 1,
      kind: values.kind as CardKind | undefined,
      taskId: values.task_id,
      role: values.role,
      title: values.title,
      status: values.status,
      selfReport: parseSelfReport({
        delivery: values.delivery_self_report,
        verification: values.verification_self_report,
      }),
      summary: values.summary ?? "",
      rawReport: report,
      elapsedSeconds: numeric("elapsed_seconds"),
      model: values.model,
      attemptNumber: numeric("attempt"),
      reviveCount: numeric("revives"),
      fallbackLines: values.fallbacks ? values.fallbacks.split("\\n").filter(Boolean) : [],
      error: values.error,
      transcriptPath: values.transcript,
      reportPath: values.report_path,
      actions: values.actions ? values.actions.split("\\n").filter(Boolean) : [],
    },
    report,
  };
}

export function buildReportEnvelope(input: Omit<ReportEnvelope, "version">): ReportEnvelope {
  return { version: 1, ...input, selfReport: parseSelfReport(input.selfReport) };
}

/** Stable, compact text form shared by push, harvest and status delivery. */
export function formatReportEnvelope(envelope: ReportEnvelope): string {
  const selfReport = parseSelfReport(envelope.selfReport) ?? UNKNOWN_SELF_REPORT;
  const fields = [
    `version: ${envelope.version}`,
    `kind: ${envelope.kind}`,
    `task_id: ${envelope.taskId ?? "unknown"}`,
    `role: ${envelope.role ?? "child"}`,
    `title: ${envelope.title ?? "untitled"}`,
    `status: ${envelope.status ?? "unknown"}`,
    "status_scope: run status only; not delivery or verification",
    `delivery_self_report: ${selfReport.delivery}`,
    `verification_self_report: ${selfReport.verification}`,
    "self_report_scope: child declaration; not independently verified",
    `summary: ${envelope.summary || "(no report)"}`,
    `elapsed_seconds: ${envelope.elapsedSeconds ?? ""}`,
    `model: ${envelope.model ?? "<pi default>"}`,
    `attempt: ${envelope.attemptNumber ?? ""}`,
    `revives: ${envelope.reviveCount ?? 0}`,
    `fallbacks: ${envelope.fallbackLines.join("\\n")}`,
    `error: ${envelope.error ?? ""}`,
    `transcript: ${envelope.transcriptPath ?? ""}`,
    `report_path: ${envelope.reportPath ?? ""}`,
    `actions: ${envelope.actions.join("\\n")}`,
  ];
  return `${REPORT_ENVELOPE_START}\n${fields.join("\n")}\n${REPORT_ENVELOPE_END}\n\n${envelope.rawReport}`;
}

/**
 * The first non-blank line of a report — the source every outgoing envelope
 * folds into its one-line `summary`. Shared so the push, the harvest and the
 * status read pick the same line instead of each re-spelling the split/find.
 */
export function firstReportLine(report: string | undefined): string | undefined {
  return report?.split(/\r?\n/).find((line) => line.trim());
}

/**
 * The facts the three outgoing report envelopes share, with only the fields
 * that genuinely differ between them as parameters. `summary` and `rawReport`
 * are *derived* here so no caller hand-writes them (and none of them can drift
 * from the report body).
 *
 * `report` is the raw body. When it is absent, `summary` stays empty (so
 * `formatReportEnvelope` renders the `(no report)` placeholder) while
 * `missingReport` names what `rawReport` shows instead — the harvest's
 * `(no report artifact)` case. `fallbackLines` defaults to `[]` exactly like
 * the call sites that had no tier advances.
 */
export interface ResultEnvelopeFacts {
  kind: CardKind;
  taskId?: string;
  role?: string;
  title?: string;
  status?: string;
  selfReport?: ChildSelfReport;
  report: string | undefined;
  /** Substitute shown in `rawReport` when `report` is missing; summary stays empty. */
  missingReport?: string;
  elapsedSeconds?: number;
  model?: string;
  attemptNumber?: number;
  reviveCount?: number;
  fallbackLines?: string[];
  error?: string;
  transcriptPath?: string;
  reportPath?: string;
  actions: string[];
}

/** Build one outgoing report envelope from the shared facts, deriving the
 * report-derived fields. Callers still pass their own `actions` (the three
 * surfaces deliberately offer different next steps) and any facts they have. */
export function buildResultEnvelope(facts: ResultEnvelopeFacts): ReportEnvelope {
  return buildReportEnvelope({
    kind: facts.kind,
    taskId: facts.taskId,
    role: facts.role,
    title: facts.title,
    status: facts.status,
    selfReport: parseSelfReport(facts.selfReport),
    summary: summarizeLine(firstReportLine(facts.report)),
    rawReport: facts.report ?? facts.missingReport ?? "(no report)",
    elapsedSeconds: facts.elapsedSeconds,
    model: facts.model,
    attemptNumber: facts.attemptNumber,
    reviveCount: facts.reviveCount,
    fallbackLines: facts.fallbackLines ?? [],
    error: facts.error,
    transcriptPath: facts.transcriptPath,
    reportPath: facts.reportPath,
    actions: facts.actions,
  });
}

/**
 * Project the pushed card `details` from the envelope that already carries the
 * same facts, so `pushTerminalResult` has one source of truth instead of
 * spelling the task's fields twice. `parentSessionPath` is not an envelope
 * field and is passed explicitly.
 */
export function reportCardDetailsFromEnvelope(
  envelope: ReportEnvelope,
  extra: { parentSessionPath?: string } = {},
): ReportCardDetails {
  return {
    taskId: envelope.taskId,
    role: envelope.role,
    title: envelope.title,
    status: envelope.status,
    selfReport: parseSelfReport(envelope.selfReport),
    sessionPath: envelope.transcriptPath,
    reportPath: envelope.reportPath,
    parentSessionPath: extra.parentSessionPath,
    elapsedSeconds: envelope.elapsedSeconds,
    model: envelope.model,
    attemptNumber: envelope.attemptNumber,
    reviveCount: envelope.reviveCount,
    fallbackLines: envelope.fallbackLines,
    error: envelope.error,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asCount(value: unknown): number | undefined {
  const numeric = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) return undefined;
  return Math.floor(numeric);
}

/**
 * `content` in the shape the pushed message actually carries: a string today,
 * pi's `{ type: "text", text }[]` block array in principle. Never throws.
 */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content
      .map((block) => asText(asRecord(block).text) ?? "")
      .filter((block) => block.length > 0)
      .join("\n\n");
  }
  return String(content);
}

/** Coerce `details` without trusting it: unknown shapes read as "no fields". */
export function cardDetails(details: unknown): ReportCardDetails {
  const raw = asRecord(details);
  return {
    taskId: asText(raw.taskId),
    role: asText(raw.role),
    status: asText(raw.status),
    selfReport: parseSelfReport(raw.selfReport),
    stalled: typeof raw.stalled === "boolean" ? raw.stalled : undefined,
    idleSeconds: asCount(raw.idleSeconds),
    thresholdSeconds: asCount(raw.thresholdSeconds),
    sessionPath: asText(raw.sessionPath),
    parentSessionPath: asText(raw.parentSessionPath),
    elapsedSeconds: asCount(raw.elapsedSeconds),
    title: asText(raw.title),
    model: asText(raw.model),
    attemptNumber: asCount(raw.attemptNumber),
    reviveCount: asCount(raw.reviveCount),
    fallbackLines: Array.isArray(raw.fallbackLines)
      ? raw.fallbackLines.filter((line): line is string => typeof line === "string")
      : undefined,
    reportPath: asText(raw.reportPath),
    interruptedAt: asText(raw.interruptedAt),
    attributedTo: asText(raw.attributedTo),
    error: asText(raw.error),
  };
}

function overlayDetails(base: Partial<ReportCardDetails>, details: ReportCardDetails): ReportCardDetails {
  const explicit = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
  return { ...base, ...explicit } as ReportCardDetails;
}

/**
 * One-line summary: collapse whitespace/markdown noise, then hard-truncate with
 * an ellipsis. The full text always stays available in the expanded card (and
 * in the model's copy of `content`), so truncation here loses nothing.
 */
export function summarizeLine(value: string | undefined, maxChars = SUMMARY_MAX_CHARS): string {
  const text = (value ?? "").replace(/\s+/g, " ").replace(/^#+\s*/, "").trim();
  if (!text) return "";
  const limit = Math.max(1, Math.floor(maxChars));
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** Status glyph. Unknown statuses fall back to the neutral marker. */
export function statusIcon(status: string | undefined): string {
  switch (status) {
    case "completed": return "✓";
    case "failed": return "✗";
    case "cancelled": return "⊘";
    case "orphaned": return "?";
    default: return "◆";
  }
}

/**
 * Colour keys, kept as *keys* (not `theme.fg` calls) so this module has no TUI
 * dependency and the distinction is testable.
 *
 * The two families must never read alike: a settled task is accent (with
 * warning for the unhappy terminal statuses), a stall is warning — it is a
 * prompt to look, not a failure, and its lines are dimmed so it recedes next
 * to a real result.
 */
export function cardTone(kind: CardKind, status: string | undefined): CardTone {
  if (kind === "stalled") return "warning";
  return status === "failed" || status === "cancelled" || status === "orphaned" ? "warning" : "accent";
}

export function metaTone(kind: CardKind): CardTone {
  return kind === "stalled" ? "dim" : "muted";
}

/** The leading pushed-head line (`Pi Sigma fixer <id> completed (4m03s).`) —
 * redundant on a card that shows the same facts as its header. */
function isPushHead(line: string): boolean {
  return /^Pi Sigma\b/.test(line.trim());
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function firstMeaningfulLine(lines: string[], skip: (line: string) => boolean): string | undefined {
  for (const line of lines) {
    if (!line.trim() || skip(line)) continue;
    return line.trim();
  }
  return undefined;
}

/** Section headings carry no information on their own (`# Conclusion`), so the
 * folded summary prefers the first line that actually says something; a report
 * that is *only* a heading still shows it. */
/** Section labels are structure, not substance — see `summarySource`. */
const SECTION_LABEL_MAX_CHARS = 48;
/** Never wander more than this far into a report looking for content. */
const MAX_SKIPPED_LEADING_LINES = 5;

/**
 * Is this line a section label the report contract asks for
 * (`1. Conclusion`, `## 证据 / 来源`, `5. Next steps`) rather than a sentence?
 *
 * Measured on real pushes: a folded card that quotes `1. Conclusion` says
 * nothing, because every child report opens with that label and the substance is
 * on the next line. The guard against swallowing real content is threefold — the
 * line must be short, and must not end like a sentence.
 */
export function isSectionLabel(line: string): boolean {
  const bare = line.replace(/\*/g, "").trim();
  if (/^#{1,6}\s/.test(bare)) return true;
  if (!/^\d+[.)、]\s*\S/.test(bare)) return false;
  if (bare.length > SECTION_LABEL_MAX_CHARS) return false;
  const body = bare.replace(/^\d+[.)、]\s*/, "");
  return !/[。！？!?.]$/.test(body);
}

/**
 * One-line summary source: the first line that carries content. Bounded so a
 * heading-only report still shows something instead of an empty card.
 */
function summarySource(lines: string[]): string | undefined {
  let skipped = 0;
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    if (skipped < MAX_SKIPPED_LEADING_LINES && isSectionLabel(text)) {
      skipped += 1;
      continue;
    }
    return text;
  }
  // Every line was a label: fall back to the first non-empty line.
  return firstMeaningfulLine(lines, () => false);
}

function extractTranscript(lines: string[]): { path?: string; rest: string[] } {
  const rest: string[] = [];
  let path: string | undefined;
  for (const line of lines) {
    const match = /^\s*Transcript:\s*(\S+)\s*$/i.exec(line);
    if (match && !path) path = match[1];
    else rest.push(line);
  }
  return { path, rest };
}

/** The phase a stalled child was last seen in — `content` carries it, the
 * pushed `details` does not, and the contract must not change. */
function extractStalledPhase(text: string): string | undefined {
  const match = /Last phase before going quiet:\s*([^\n]+)/i.exec(text);
  const phase = match?.[1]?.trim();
  return phase && phase !== "unknown" ? phase : undefined;
}

function elapsedPart(seconds: number | undefined): string {
  const formatted = formatElapsedSeconds(seconds);
  return formatted ? ` (${formatted})` : "";
}

/**
 * Build the terminal-result card. `content` supplies the report body (its
 * pushed head line and trailing transcript line are folded into the card
 * instead of being duplicated); `details` supplies the structured facts.
 */
export function buildResultCard(details: ReportCardDetails, text: string): ReportCard {
  const parsed = stripReportEnvelope(text);
  const effective = overlayDetails(parsed.envelope ?? {}, details);
  const bodyText = parsed.envelope ? parsed.report : text;
  const all = splitLines(bodyText);
  // A structured envelope already separates metadata from the raw body. Only
  // legacy push text needs its synthetic headline/transcript lines extracted.
  const { path: transcriptFromContent, rest } = parsed.envelope
    ? { path: undefined, rest: all }
    : extractTranscript(all.filter((line) => !isPushHead(line)));
  const status = effective.status ?? "settled";
  const header = [
    `${statusIcon(status)} ${effective.role ?? "child"}`,
    effective.taskId ? effective.taskId.slice(0, TASK_ID_DISPLAY_LENGTH) : "unknown",
    `${status === "completed" ? "run completed" : status}${elapsedPart(effective.elapsedSeconds)}`,
    effective.title ? summarizeLine(effective.title, 48) : "",
  ].filter(Boolean).join(" · ");

  const selfReport = parseSelfReport(effective.selfReport) ?? UNKNOWN_SELF_REPORT;
  const metaLines: string[] = [
    `Run status: ${status} (not delivery or verification)`,
    `Delivery (child self-report): ${selfReport.delivery}`,
    `Verification (child self-report; not independently verified): ${selfReport.verification}`,
  ];
  if (effective.title) metaLines.push(`task: ${summarizeLine(effective.title, 160)}`);
  if (effective.elapsedSeconds !== undefined) metaLines.push(`wall time: ${formatElapsedSeconds(effective.elapsedSeconds)}`);
  if (effective.model) metaLines.push(`model: ${effective.model}`);
  if (effective.attemptNumber !== undefined) metaLines.push(`attempt: ${effective.attemptNumber} · revives: ${effective.reviveCount ?? 0}`);
  for (const fallback of effective.fallbackLines ?? []) metaLines.push(`fallback: ${fallback}`);
  if (effective.error) metaLines.push(`error: ${summarizeLine(effective.error, 160)}`);

  return {
    kind: "result",
    tone: cardTone("result", effective.status),
    header,
    summary: summarizeLine(summarySource(rest)) || parsed.envelope?.summary || "(no report)",
    metaLines,
    bodyLines: boundBody(rest),
    transcriptPath: effective.sessionPath ?? effective.transcriptPath ?? transcriptFromContent,
    hint: EXPAND_HINT,
  };
}

/**
 * Build the stalled-observation card. The pushed text is: one headline, the
 * last phase, then the "decide with this, not by guessing" guidance — the
 * guidance is exactly what belongs in the expanded view, the headline in the
 * folded one.
 */
export function buildStalledCard(details: ReportCardDetails, text: string): ReportCard {
  const all = splitLines(text);
  const phase = extractStalledPhase(text);
  const header = [
    `⚠ ${details.role ?? "child"}`,
    details.taskId ? details.taskId.slice(0, TASK_ID_DISPLAY_LENGTH) : "unknown",
    details.idleSeconds !== undefined
      ? `stalled ${formatElapsedSeconds(details.idleSeconds)}${details.thresholdSeconds !== undefined ? ` > ${formatElapsedSeconds(details.thresholdSeconds)} idle` : ""}`
      : "stalled",
    details.title ? summarizeLine(details.title, 48) : "",
  ].filter(Boolean).join(" · ");

  const metaLines: string[] = [];
  if (details.title) metaLines.push(`task: ${summarizeLine(details.title, 160)}`);
  if (phase) metaLines.push(`last phase: ${summarizeLine(phase, 160)}`);
  if (details.status) metaLines.push(`task status: ${details.status} (running, not cancelled)`);
  if (details.idleSeconds !== undefined && details.thresholdSeconds !== undefined) {
    metaLines.push(`idle: ${details.idleSeconds}s · threshold: ${details.thresholdSeconds}s`);
  }

  // Drop the headline (it is the summary) and the phase line (it is a meta row).
  const bodyLines = all.filter((line) => {
    const trimmed = line.trim();
    return trimmed
      && !isPushHead(trimmed)
      && !/^Last phase before going quiet:/i.test(trimmed);
  });

  return {
    kind: "stalled",
    tone: cardTone("stalled", details.status),
    header,
    summary: summarizeLine(firstMeaningfulLine(all, (line) => isSectionLabel(line.trim())
      || /^Last phase before going quiet:/i.test(line.trim())))
      || "No activity reported; the child is still running and was NOT cancelled.",
    metaLines,
    bodyLines: boundBody(bodyLines),
    transcriptPath: details.sessionPath,
    hint: EXPAND_HINT,
  };
}

/** Build the card selected by a Pi Sigma custom message type. */
export function buildInterruptedCard(details: ReportCardDetails, text: string): ReportCard {
  const parsed = stripReportEnvelope(text);
  const effective = overlayDetails(parsed.envelope ?? {}, details);
  const bodyText = parsed.envelope ? parsed.report : text;
  const all = splitLines(bodyText).filter((line) => line.trim());
  const header = [
    "⏸",
    effective.role ?? "child",
    effective.taskId ? effective.taskId.slice(0, TASK_ID_DISPLAY_LENGTH) : "unknown",
    "interrupted",
    effective.title ? summarizeLine(effective.title, 48) : "",
  ].filter(Boolean).join(" · ");
  const metaLines = [
    effective.title ? `task: ${summarizeLine(effective.title, 160)}` : "",
    effective.attributedTo ? `source: ${effective.attributedTo}` : "",
    "task remains running; send a real follow-up or inspect /live",
  ].filter(Boolean);
  return {
    kind: "interrupted",
    tone: "warning",
    header,
    summary: summarizeLine(all[0]) || "Child stopped at its prompt and needs a next instruction.",
    metaLines,
    bodyLines: boundBody(all),
    transcriptPath: effective.sessionPath,
    hint: EXPAND_HINT,
  };
}
export function buildCard(customType: unknown, details: ReportCardDetails, text: string): ReportCard | undefined {
  if (customType === RESULT_CUSTOM_TYPE) return buildResultCard(details, text);
  if (customType === STALLED_CUSTOM_TYPE) return buildStalledCard(details, text);
  if (customType === INTERRUPTED_CUSTOM_TYPE) return buildInterruptedCard(details, text);
  return undefined;
}

/** Folded view: header + summary, nothing else. Never a wall of text. */
/** Index of the first line worth reading: see `summarySource`'s label rule. */
function previewStartIndex(lines: string[]): number {
  let skipped = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index].trim();
    if (!text) continue;
    if (skipped < MAX_SKIPPED_LEADING_LINES && isSectionLabel(text)) {
      skipped += 1;
      continue;
    }
    return index;
  }
  return -1;
}

/**
 * The folded preview: up to `count` report lines, starting at the first line
 * that carries content, each truncated to one readable line. Every line is
 * already bounded by `summarizeLine`, so `count` is also the pixel cost.
 */
export function previewLines(card: ReportCard, count = cardPreviewLineCount()): CardLine[] {
  const limit = Math.max(1, Math.floor(count));
  const start = previewStartIndex(card.bodyLines);
  if (start < 0) {
    // No body at all: the synthesized summary (`(no report)`) is all there is.
    return card.summary ? [{ text: card.summary, tone: "plain" }] : [];
  }
  const out: CardLine[] = [];
  for (let index = start; index < card.bodyLines.length && out.length < limit; index += 1) {
    const text = card.bodyLines[index].trim();
    if (!text) continue;
    const line = summarizeLine(text);
    if (line) out.push({ text: line, tone: "plain" });
  }
  return out;
}

export function collapsedLines(card: ReportCard, count = cardPreviewLineCount()): CardLine[] {
  return [{ text: card.header, tone: card.tone }, ...previewLines(card, count)];
}

/**
 * Expanded view: header, meta rows, then the **whole** report — the fold is
 * dropped rather than extended, so nothing is ever shown twice and the expanded
 * card cannot disagree with the `content` the model received.
 */
export function expandedLines(card: ReportCard): CardLine[] {
  const lines: CardLine[] = [{ text: card.header, tone: card.tone }];
  const tone = metaTone(card.kind);
  for (const meta of card.metaLines) lines.push({ text: meta, tone });
  if (card.bodyLines.length > 0) {
    for (const body of card.bodyLines) lines.push({ text: body, tone: "plain" });
  } else if (card.summary) {
    lines.push({ text: card.summary, tone: "plain" });
  }
  if (card.transcriptPath) lines.push({ text: `transcript: ${card.transcriptPath}`, tone });
  lines.push({ text: card.hint, tone: "dim" });
  return lines;
}

export function cardLines(card: ReportCard, expanded: boolean): CardLine[] {
  return expanded ? expandedLines(card) : collapsedLines(card);
}

/**
 * The one entry point `extension.ts` uses. Total by construction: any throw — from
 * parsing, from an unexpected `content` shape, from a `details` object that is
 * not an object — collapses to `{ mode: "text" }`, which renders exactly what
 * pi rendered before this feature existed. A display layer must never be able
 * to break message delivery.
 */
export function renderCard(input: CardInput): CardRender {
  let text = "";
  try {
    // Reading `content` is itself inside the guard: a message object with a
    // throwing accessor must degrade, not escape into pi's event dispatch.
    text = contentText(input.content);
    const details = cardDetails(input.details);
    const card = buildCard(input.customType, details, text);
    if (!card) return { mode: "text", text };
    return { mode: "card", expanded: input.expanded === true, card };
  } catch {
    return { mode: "text", text };
  }
}

/**
 * Fold the render decision into colored text lines. Kept here (rather than in
 * `extension.ts`) because it is the part with behaviour worth testing; `extension.ts`
 * only hands the resulting strings to pi-tui components and has its own
 * try/catch around component construction.
 */
export function renderCardLines(input: CardInput): { tone: CardTone; text: string }[] {
  const render = renderCard(input);
  if (render.mode === "text") return [{ tone: "plain", text: render.text }];
  return cardLines(render.card, render.expanded);
}
