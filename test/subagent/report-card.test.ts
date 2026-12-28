/**
 * Unit tests for runtime/modules/subagent/report-card.ts (H2): the data half of the terminal /
 * stalled result card. The module is pure on purpose (no `pi`, no `pi-tui`),
 * so the header, the folding shape, the colour-key mapping and the plain-text
 * degradation are all testable here; only the component construction in
 * the subagent extension is not.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RESULT_CUSTOM_TYPE,
  STALLED_CUSTOM_TYPE,
  INTERRUPTED_CUSTOM_TYPE,
  buildCard,
  buildReportEnvelope,
  buildResultEnvelope,
  reportCardDetailsFromEnvelope,
  cardDetails,
  cardTone,
  CARD_LINES_DEFAULT,
  CARD_LINES_MAX,
  CardExpansionState,
  cardExpansionKey,
  MAX_BODY_LINES,
  cardPreviewLineCount,
  collapsedLines,
  previewLines,
  contentText,
  expandedLines,
  formatElapsedSeconds,
  formatReportEnvelope,
  firstReportLine,
  metaTone,
  renderCard,
  renderCardLines,
  stripReportEnvelope,
  statusIcon,
  isSectionLabel,
  summarizeLine,
  type CardInput,
  type ReportCardDetails,
} from "../../runtime/modules/subagent/report-card.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { invalidateSettingsCache, loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";

// The fold budget now resolves through the settings layer, so the developer's
// real pi-sigma.json must not decide this suite's notion of "the default".
isolateAgentDir();

const TASK_ID = "d41d8cd9-8f00-4400-a752-e80b6c01f901";

/** Exactly the text `pushTerminalResult` puts in `content` (contract frozen). */
function resultContent(overrides: Partial<ReportCardDetails> = {}, report = "npm test passed 137/137.\n\nAll green."): string {
  const details = { taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243, ...overrides };
  const head = `Pi Sigma ${details.role} ${details.taskId} ${details.status}${details.elapsedSeconds === undefined ? "" : ` (${formatElapsedSeconds(details.elapsedSeconds)})`}.`;
  return `${head}\n\n${report}${details.sessionPath ? `\n\nTranscript: ${details.sessionPath}` : ""}`;
}

function stalledContent(overrides: Partial<ReportCardDetails> = {}): string {
  const details = { taskId: TASK_ID, role: "fixer", idleSeconds: 180, thresholdSeconds: 120, ...overrides };
  return `Pi Sigma ${details.role} ${details.taskId} is reporting no activity for ${details.idleSeconds}s `
    + `(idle threshold ${details.thresholdSeconds}s). It is still running and has NOT been cancelled.\n\n`
    + "Last phase before going quiet: running npm test\n\n"
    + "Decide with this, not by guessing: watch it with /live.";
}

// ── elapsed formatting (extracted from the extension unchanged) ────────────────────
test("formatElapsedSeconds keeps the pushed text's formatting", () => {
  assert.equal(formatElapsedSeconds(undefined), "");
  assert.equal(formatElapsedSeconds(0), "0s");
  assert.equal(formatElapsedSeconds(59), "59s");
  assert.equal(formatElapsedSeconds(60), "1m00s");
  assert.equal(formatElapsedSeconds(243), "4m03s");
  assert.equal(formatElapsedSeconds(3605), "60m05s");
});

// ── header composition ─────────────────────────────────────────────────────
test("the folded header carries icon, role, 8-char taskId, status and elapsed", () => {
  const card = buildCard(
    RESULT_CUSTOM_TYPE,
    cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243 }),
    resultContent(),
  )!;
  assert.equal(card.header, "✓ fixer · d41d8cd9 · run completed (4m03s)");
  assert.equal(card.kind, "result");
});

test("a failed result keeps its own icon and status, and never fakes elapsed time", () => {
  const card = buildCard(
    RESULT_CUSTOM_TYPE,
    cardDetails({ taskId: TASK_ID, role: "explorer", status: "failed" }),
    resultContent({ role: "explorer", status: "failed", elapsedSeconds: undefined as never }, "provider rejected the request"),
  )!;
  assert.equal(card.header, "✗ explorer · d41d8cd9 · failed");
});

test("the stalled header reports the silence, not a terminal status", () => {
  const card = buildCard(
    STALLED_CUSTOM_TYPE,
    cardDetails({ taskId: TASK_ID, role: "fixer", status: "running", stalled: true, idleSeconds: 180, thresholdSeconds: 120 }),
    stalledContent(),
  )!;
  assert.equal(card.header, "⚠ fixer · d41d8cd9 · stalled 3m00s > 2m00s idle");
  assert.equal(card.kind, "stalled");
});

test("a card with no details at all still produces a single readable header", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails(undefined), resultContent({ taskId: undefined as never, role: undefined as never, status: undefined as never }))!;
  assert.equal(card.header, "◆ child · unknown · settled");
  // One header line, then only as many body lines as the fold budget allows.
  assert.equal(collapsedLines(card, 1).length, 2);
  assert.equal(collapsedLines(card, 5).length, 3);
});

test("statusIcon covers every pushed status", () => {
  assert.equal(statusIcon("completed"), "✓");
  assert.equal(statusIcon("failed"), "✗");
  assert.equal(statusIcon("cancelled"), "⊘");
  assert.equal(statusIcon("orphaned"), "?");
  assert.equal(statusIcon(undefined), "◆");
  assert.equal(statusIcon("queued"), "◆");
});

// ── colour keys: the two families must not read alike ──────────────────────
test("result is accent, unhappy terminal statuses are warning, stalled is warning", () => {
  assert.equal(cardTone("result", "completed"), "accent");
  assert.equal(cardTone("result", "running"), "accent");
  assert.equal(cardTone("result", "failed"), "warning");
  assert.equal(cardTone("result", "cancelled"), "warning");
  assert.equal(cardTone("result", "orphaned"), "warning");
  assert.equal(cardTone("stalled", "running"), "warning");
  assert.equal(metaTone("result"), "muted");
  assert.equal(metaTone("stalled"), "dim");
});

test("a stalled card's tones differ from a completed result's tones", () => {
  const stalled = buildCard(STALLED_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "running", idleSeconds: 180, thresholdSeconds: 120 }), stalledContent())!;
  const result = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243 }), resultContent())!;
  assert.notEqual(stalled.tone, result.tone);
  assert.notEqual(metaTone(stalled.kind), metaTone(result.kind));
});

// ── summary truncation and tolerance ──────────────────────────────────────
test("the summary is the report's first line, truncated to one readable line", () => {
  const long = `x`.repeat(400);
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, `${long}\n\nsecond line`))!;
  assert.ok(card.summary.length <= 100, `summary was ${card.summary.length} chars`);
  assert.ok(card.summary.endsWith("…"));
  assert.ok(!card.summary.includes("second line"));
});

test("a heading is not a summary: the first substantive line wins", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, "\n\n   # Conclusion\n\n\nthe change works"))!;
  assert.equal(card.summary, "the change works");
});

test("a report that is only a heading still summarizes as that heading, without the hashes", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, "## Verification"))!;
  assert.equal(card.summary, "Verification");
});

test("an empty report still summarizes as a placeholder, never as a crash", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, ""))!;
  assert.equal(card.summary, "(no report)");
  assert.deepEqual(collapsedLines(card).map((line) => line.text), [card.header, "(no report)"]);
});

test("summarizeLine tolerates undefined, empty and whitespace-only input", () => {
  assert.equal(summarizeLine(undefined), "");
  assert.equal(summarizeLine("   \n  "), "");
  assert.equal(summarizeLine("short"), "short");
  assert.equal(summarizeLine("a".repeat(10), 5).length, 5);
});

test("contentText accepts a string or pi's content-block array", () => {
  assert.equal(contentText("plain"), "plain");
  assert.equal(contentText([{ type: "text", text: "one" }, { type: "text", text: "two" }]), "one\n\ntwo");
  assert.equal(contentText(undefined), "");
  assert.equal(contentText(null), "");
  assert.equal(contentText(42), "42");
});

// ── folded vs expanded shape ──────────────────────────────────────────────
test("the fold budget reveals more lines; expanded adds meta, body, transcript, hint", () => {
  const details = cardDetails({
    taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243,
    sessionPath: "/tmp/pi-sigma/session.jsonl",
  });
  const card = buildCard(RESULT_CUSTOM_TYPE, details, resultContent({ sessionPath: "/tmp/pi-sigma/session.jsonl" }))!;

  const tight = collapsedLines(card, 1);
  assert.equal(tight.length, 2);
  assert.equal(tight[0].tone, "accent");
  assert.ok(!tight.some((line) => line.text.includes("All green.")), "budget 1 stops before the second body line");

  const wider = collapsedLines(card, 5);
  assert.ok(wider.some((line) => line.text.includes("All green.")), "the budget, not a hardcoded one-liner, is what limits the fold");

  const expanded = expandedLines(card);
  assert.ok(expanded.length > wider.length);
  assert.ok(expanded.some((line) => line.text.includes("wall time: 4m03s")));
  assert.ok(expanded.some((line) => line.text.includes("All green.")));
  assert.ok(expanded.some((line) => line.text === "transcript: /tmp/pi-sigma/session.jsonl"));
  assert.equal(expanded.at(-1)!.text, "click (fullscreen): this card · ctrl+o: all cards");

  // The fold must be a prefix of what expanding reveals, never a different story.
  for (const line of wider.slice(1)) {
    assert.ok(expanded.some((entry) => entry.text === line.text), `folded line missing when expanded: ${line.text}`);
  }
});

test("the pushed head line and the trailing Transcript line are not duplicated", () => {
  const content = resultContent({ sessionPath: "/tmp/pi-sigma/session.jsonl" });
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({
    taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243, sessionPath: "/tmp/pi-sigma/session.jsonl",
  }), content)!;
  const texts = expandedLines(card).map((line) => line.text);
  assert.ok(!texts.some((text) => text.startsWith("Pi Sigma fixer ")), texts.join(" | "));
  assert.ok(!texts.some((text) => /^Transcript:/.test(text)), texts.join(" | "));
  assert.equal(card.transcriptPath, "/tmp/pi-sigma/session.jsonl");
});

test("a stalled card folds the headline and expands the guidance and last phase", () => {
  const details = cardDetails({ taskId: TASK_ID, role: "fixer", status: "running", stalled: true, idleSeconds: 180, thresholdSeconds: 120, sessionPath: "/tmp/pi-sigma/s.jsonl" });
  const card = buildCard(STALLED_CUSTOM_TYPE, details, stalledContent())!;
  const folded = collapsedLines(card, 1);
  assert.equal(folded.length, 2);
  // The header already carries the stall ("⚠ fixer · … · stalled 3m > 2m idle"),
  // so the fold shows the *actionable* guidance instead of restating the
  // headline the old one-line summary used to duplicate.
  assert.ok(folded[0].text.includes("stalled"), folded[0].text);
  assert.ok(folded[1].text.includes("Decide with this"), folded[1].text);
  assert.ok(!folded.some((line) => line.text.startsWith("Pi Sigma fixer")), "no headline echo in the fold");
  assert.ok(collapsedLines(card, 5).length >= folded.length);

  const expanded = expandedLines(card);
  assert.ok(expanded.some((line) => line.text === "last phase: running npm test"));
  assert.ok(expanded.some((line) => line.text === "task status: running (running, not cancelled)"));
  assert.ok(expanded.some((line) => line.text.includes("Decide with this")));
  assert.ok(expanded.some((line) => line.text === "transcript: /tmp/pi-sigma/s.jsonl"));
});

// ── degradation: the renderer must never throw at pi ───────────────────────
test("a long report is capped when expanded, and the card says so", () => {
  const report = Array.from({ length: MAX_BODY_LINES + 37 }, (_, index) => `line ${index}`).join("\n");
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, report))!;
  // The blank line that separates the pushed head from the report is part of the
  // body too, so exactly one more line than `+37` falls off the cap.
  assert.equal(card.bodyLines.length, MAX_BODY_LINES + 1);
  assert.match(card.bodyLines.at(-1)!, /38 more line\(s\) not shown/);
  assert.ok(expandedLines(card).some((line) => line.text === "line 0"));
  assert.ok(!expandedLines(card).some((line) => line.text === `line ${MAX_BODY_LINES}`));
});

test("renderCard's expanded flag selects the folded vs the expanded line set", () => {
  const input: CardInput = {
    customType: RESULT_CUSTOM_TYPE,
    content: resultContent({ sessionPath: "/tmp/pi-sigma/s.jsonl" }),
    details: { taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243, sessionPath: "/tmp/pi-sigma/s.jsonl" },
    expanded: false,
  };
  const previous = process.env.PI_SIGMA_CARD_LINES;
  process.env.PI_SIGMA_CARD_LINES = "1";
  try {
    assert.equal(renderCardLines(input).length, 2);
    assert.ok(renderCardLines({ ...input, expanded: true }).length > 2);
  } finally {
    if (previous === undefined) delete process.env.PI_SIGMA_CARD_LINES;
    else process.env.PI_SIGMA_CARD_LINES = previous;
  }
});

test("an unknown custom type renders as the original plain text", () => {
  const render = renderCard({ customType: "sigma_other", content: "some text", details: {}, expanded: true });
  assert.deepEqual(render, { mode: "text", text: "some text" });
  assert.deepEqual(renderCardLines({ customType: "sigma_other", content: "some text", details: {}, expanded: true }), [{ tone: "plain", text: "some text" }]);
});

test("a details object whose accessor throws degrades to plain text, never rethrows", () => {
  const content = resultContent();
  const hostile = new Proxy({}, { get() { throw new Error("hostile details"); } }) as unknown as Record<string, unknown>;
  const render = renderCard({ customType: RESULT_CUSTOM_TYPE, content, details: hostile, expanded: true });
  assert.deepEqual(render, { mode: "text", text: content });
  assert.deepEqual(renderCardLines({ customType: RESULT_CUSTOM_TYPE, content, details: hostile, expanded: true }), [{ tone: "plain", text: content }]);
});

test("a content accessor that throws degrades to an empty plain-text render instead of escaping", () => {
  const hostileInput: CardInput = {
    customType: RESULT_CUSTOM_TYPE,
    get content(): never {
      throw new Error("hostile content");
    },
    details: {},
    expanded: false,
  };
  assert.deepEqual(renderCard(hostileInput), { mode: "text", text: "" });
  assert.deepEqual(renderCardLines(hostileInput), [{ tone: "plain", text: "" }]);
});

test("malformed details shapes are read as missing fields, not as a crash", () => {
  const details = cardDetails({ taskId: 123, role: {}, status: null, idleSeconds: "nope", elapsedSeconds: -5, stalled: "yes" });
  assert.deepEqual(details, {
    taskId: undefined, role: undefined, status: undefined, selfReport: undefined, stalled: undefined,
    idleSeconds: undefined, thresholdSeconds: undefined, sessionPath: undefined,
    parentSessionPath: undefined, elapsedSeconds: undefined,
    title: undefined, model: undefined, attemptNumber: undefined, reviveCount: undefined,
    fallbackLines: undefined, reportPath: undefined, interruptedAt: undefined, attributedTo: undefined,
    error: undefined,
  });
  assert.equal(buildCard(RESULT_CUSTOM_TYPE, details, "just a report")!.header, "◆ child · unknown · settled");
});

test("numeric details arrive as numeric strings and still format", () => {
  const details = cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: "243" });
  assert.equal(details.elapsedSeconds, 243);
  assert.equal(buildCard(RESULT_CUSTOM_TYPE, details, resultContent())!.header, "✓ fixer · d41d8cd9 · run completed (4m03s)");
});

// ── the real report shape: numbered sections, no markdown hashes ────────────
// Measured on a live push: the folded card quoted "1. Conclusion" because every
// child report opens with that contract label. The substance is on the next line.
test("a numbered section label is not a summary; the conclusion body is", () => {
  const body = ["1. Conclusion", "MEMORIZED 7", "", "2. Evidence / sources", "无"].join("\n");
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "explorer", status: "completed" }), resultContent({}, body))!;
  assert.equal(card.summary, "MEMORIZED 7");
});

test("the same holds for the Chinese section labels the contract allows", () => {
  const body = ["1. 结论", "围栏已生效", "2. 证据 / 来源"].join("\n");
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "explorer", status: "completed" }), resultContent({}, body))!;
  assert.equal(card.summary, "围栏已生效");
});

test("a numbered line that reads like a sentence is kept, not swallowed", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, "1. 因为 claim 的 TTL 与墙钟上限齐平，所以后半程失去保护。"))!;
  assert.equal(card.summary, "1. 因为 claim 的 TTL 与墙钟上限齐平，所以后半程失去保护。");
});

test("a long numbered line is content, not a label", () => {
  const line = `1. ${"y".repeat(60)}`;
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, line))!;
  assert.equal(card.summary, line);
});

test("label skipping is bounded — it never wanders past 5 labels", () => {
  const body = ["1. Conclusion", "2. Evidence", "3. Findings", "4. Uncertainty", "5. Next steps", "6. Extra"].join("\n");
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, body))!;
  // The budget is spent on the first five; the sixth is quoted rather than a
  // scan that could swallow an arbitrarily long stretch of the report.
  assert.equal(card.summary, "6. Extra");
});

test("a report of only a couple of labels falls back to the first one verbatim", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, "1. Conclusion\n2. Evidence"))!;
  assert.equal(card.summary, "1. Conclusion");
});

test("isSectionLabel: labels yes, sentences and prose no", () => {
  for (const label of ["1. Conclusion", "## Evidence / sources", "5. Next steps", "3、发现", "**1. Conclusion**"]) {
    assert.equal(isSectionLabel(label), true, label);
  }
  for (const prose of ["the fence works", "1. 因为 TTL 齐平。", "MEMORIZED 7", "", "   "]) {
    assert.equal(isSectionLabel(prose), false, JSON.stringify(prose));
  }
});

// ── the configurable fold budget ────────────────────────────────────────────
test("cardPreviewLineCount: default 1, honoured, clamped, never zero", () => {
  assert.equal(cardPreviewLineCount(), CARD_LINES_DEFAULT);
  assert.equal(CARD_LINES_DEFAULT, 1, "the agreed default");
  const settings = loadSettings().settings;
  const write = (value: unknown) => {
    (settings.display as { cardLines: unknown }).cardLines = value;
    saveSettings(settings);
    invalidateSettingsCache();
  };
  write(8);
  assert.equal(cardPreviewLineCount(), 8);
  write(CARD_LINES_MAX);
  assert.equal(cardPreviewLineCount(), CARD_LINES_MAX);
  write(999);
  assert.equal(cardPreviewLineCount(), CARD_LINES_MAX, "clamped, not unlimited");
  write(0);
  assert.equal(cardPreviewLineCount(), CARD_LINES_DEFAULT, "never zero");
  // Junk is clamped on load rather than reaching the render path.
  for (const junk of ["many", "Infinity", "3.5.1", null, -4]) {
    write(junk);
    assert.equal(cardPreviewLineCount(), CARD_LINES_DEFAULT, String(junk));
  }
});

test("CardExpansionState follows global state and isolates per-card clicks", () => {
  const state = new CardExpansionState();
  const result = cardExpansionKey(RESULT_CUSTOM_TYPE, "same-time");
  const stalled = cardExpansionKey(STALLED_CUSTOM_TYPE, "same-time");
  assert.notEqual(result, stalled, "type is part of the key");
  assert.equal(state.effective(result), false, "default follows the global collapsed state");
  assert.equal(state.effective(stalled), false);

  assert.equal(state.toggle(result), true);
  assert.equal(state.effective(result), true);
  assert.equal(state.effective(stalled), false, "one card never changes another");
  assert.equal(state.toggle(result), false, "second toggle returns to the global value");

  state.toggle(result);
  state.syncGlobal(true);
  assert.equal(state.effective(result), true, "a global change clears the card override");
  assert.equal(state.effective(stalled), true, "all cards follow the new global state");
  state.syncGlobal(false);
  assert.equal(state.effective(result), false);
});

test("previewLines skips leading section labels, honours the budget, truncates per line", () => {
  const body = ["1. Conclusion", "", "first result line", "second result line", "third", `fifth is long: ${"z".repeat(140)}`].join("\n");
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, body))!;
  assert.deepEqual(previewLines(card, 2).map((line) => line.text), ["first result line", "second result line"]);
  const five = previewLines(card, 5).map((line) => line.text);
  assert.equal(five.length, 4, "the report only has four content lines");
  assert.ok(five.at(-1)!.endsWith("…"), "each preview line stays one readable line");
  assert.ok(five.at(-1)!.length <= 100);
});

test("an empty report still folds to the placeholder, whatever the budget", () => {
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed" }), resultContent({}, ""))!;
  assert.deepEqual(previewLines(card, 5).map((line) => line.text), ["(no report)"]);
});

test("report envelope round-trips structured facts while preserving raw report", () => {
  const envelope = buildReportEnvelope({
    kind: "result",
    taskId: TASK_ID,
    role: "fixer",
    title: "update auth middleware",
    status: "completed",
    summary: "All checks passed",
    rawReport: "## Conclusion\nAll checks passed.",
    elapsedSeconds: 12,
    model: "provider/model",
    attemptNumber: 2,
    reviveCount: 1,
    fallbackLines: ["quota — tier 1 → tier 2"],
    transcriptPath: "/tmp/child.jsonl",
    reportPath: "/tmp/report.md",
    actions: [],
  });
  const text = formatReportEnvelope(envelope);
  const parsed = stripReportEnvelope(text);
  assert.equal(parsed.report, envelope.rawReport);
  assert.equal(parsed.envelope?.title, envelope.title);
  assert.equal(parsed.envelope?.model, envelope.model);
  assert.deepEqual(parsed.envelope?.fallbackLines, envelope.fallbackLines);
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails({}), text)!;
  assert.match(card.header, /update auth middleware/);
  assert.ok(card.metaLines.some((line) => line === "model: provider/model"));
});

test("firstReportLine picks the first non-blank line, tolerating a missing report", () => {
  assert.equal(firstReportLine(undefined), undefined);
  assert.equal(firstReportLine(""), undefined);
  assert.equal(firstReportLine("\n\n  \n") , undefined);
  assert.equal(firstReportLine("\n\n  # Conclusion\n\nthe change works"), "  # Conclusion");
  assert.equal(firstReportLine("only line"), "only line");
});

test("buildResultEnvelope derives the summary and rawReport from the same report", () => {
  const envelope = buildResultEnvelope({
    kind: "result",
    taskId: TASK_ID,
    status: "completed",
    report: "\n\n1. Conclusion\nthe change works",
    actions: [],
  });
  // The summary source is the report's first non-blank line, like the push did.
  assert.equal(envelope.summary, "1. Conclusion");
  assert.equal(envelope.rawReport, "\n\n1. Conclusion\nthe change works");
  // No fallback lines supplied means the same empty list the harvest/status used.
  assert.deepEqual(envelope.fallbackLines, []);
  assert.deepEqual(envelope.actions, []);
  assert.equal(envelope.version, 1);
});

test("buildResultEnvelope keeps the harvest's missing-report substitute without faking a summary", () => {
  const envelope = buildResultEnvelope({
    kind: "result",
    taskId: TASK_ID,
    status: "failed",
    report: undefined,
    missingReport: "(no report artifact)",
    actions: ["inspect with /live"],
  });
  assert.equal(envelope.summary, "");
  assert.equal(envelope.rawReport, "(no report artifact)");
  // `formatReportEnvelope` still renders the shared placeholder for the summary.
  assert.match(formatReportEnvelope(envelope), /summary: \(no report\)/);
  assert.deepEqual(envelope.actions, ["inspect with /live"]);
});

test("buildResultEnvelope preserves optional fields only when supplied", () => {
  const bare = buildResultEnvelope({ kind: "result", taskId: TASK_ID, status: "completed", report: "ok", actions: [] });
  assert.deepEqual(
    { model: bare.model, attemptNumber: bare.attemptNumber, reviveCount: bare.reviveCount, transcriptPath: bare.transcriptPath, reportPath: bare.reportPath, error: bare.error },
    { model: undefined, attemptNumber: undefined, reviveCount: undefined, transcriptPath: undefined, reportPath: undefined, error: undefined },
  );
  const full = buildResultEnvelope({
    kind: "result", taskId: TASK_ID, role: "fixer", title: "t", status: "completed", report: "ok",
    elapsedSeconds: 12, model: "provider/model", attemptNumber: 2, reviveCount: 1,
    fallbackLines: ["quota — tier 1 → tier 2"], error: "boom", transcriptPath: "/tmp/child.jsonl",
    reportPath: "/tmp/report.md", actions: [],
  });
  assert.equal(full.model, "provider/model");
  assert.equal(full.attemptNumber, 2);
  assert.equal(full.reviveCount, 1);
  assert.deepEqual(full.fallbackLines, ["quota — tier 1 → tier 2"]);
  assert.equal(full.error, "boom");
  assert.equal(full.transcriptPath, "/tmp/child.jsonl");
  assert.equal(full.reportPath, "/tmp/report.md");
});

test("reportCardDetailsFromEnvelope projects the push details from the envelope", () => {
  const envelope = buildResultEnvelope({
    kind: "result", taskId: TASK_ID, role: "fixer", title: "t", status: "failed", report: "boom",
    elapsedSeconds: 12, model: "provider/model", attemptNumber: 2, reviveCount: 1,
    fallbackLines: ["x"], error: "boom", transcriptPath: "/tmp/child.jsonl", reportPath: "/tmp/report.md",
    actions: [],
  });
  assert.deepEqual(reportCardDetailsFromEnvelope(envelope, { parentSessionPath: "/tmp/parent.jsonl" }), {
    taskId: TASK_ID,
    role: "fixer",
    title: "t",
    status: "failed",
    selfReport: undefined,
    sessionPath: "/tmp/child.jsonl",
    reportPath: "/tmp/report.md",
    parentSessionPath: "/tmp/parent.jsonl",
    elapsedSeconds: 12,
    model: "provider/model",
    attemptNumber: 2,
    reviveCount: 1,
    fallbackLines: ["x"],
    error: "boom",
  });
  // The projection feeds the same card surface the raw details object did.
  const card = buildCard(RESULT_CUSTOM_TYPE, cardDetails(reportCardDetailsFromEnvelope(envelope)), formatReportEnvelope(envelope))!;
  assert.equal(card.header, "✗ fixer · d41d8cd9 · failed (12s) · t");
  // `parentSessionPath` is not an envelope field: omitted it stays undefined.
  assert.equal(reportCardDetailsFromEnvelope(envelope).parentSessionPath, undefined);
});

test("reportCardDetailsFromEnvelope leaves unavailable facts undefined and keeps model content separate", () => {
  const envelope = buildResultEnvelope({ kind: "result", report: "body only", actions: ["inspect with /live"] });
  const details = reportCardDetailsFromEnvelope(envelope);
  assert.deepEqual(details, {
    taskId: undefined,
    role: undefined,
    title: undefined,
    status: undefined,
    selfReport: undefined,
    sessionPath: undefined,
    reportPath: undefined,
    parentSessionPath: undefined,
    elapsedSeconds: undefined,
    model: undefined,
    attemptNumber: undefined,
    reviveCount: undefined,
    fallbackLines: [],
    error: undefined,
  });
  assert.equal("rawReport" in details, false);
  assert.equal("summary" in details, false);
  assert.equal("actions" in details, false);
  assert.equal(envelope.rawReport, "body only");
  assert.deepEqual(envelope.actions, ["inspect with /live"]);
});

test("formatReportEnvelope preserves supplied empty and whitespace-rich result bodies verbatim", () => {
  for (const report of ["", " \r\n\t", "\r\n  # Conclusion\r\n\r\n  body with trailing spaces  \r\n"]) {
    const envelope = buildResultEnvelope({
      kind: "result",
      report,
      missingReport: "(no report artifact)",
      actions: [],
    });
    assert.equal(envelope.rawReport, report, "a supplied body is never replaced by the missing-report substitute");
    const text = formatReportEnvelope(envelope);
    const bodyStart = text.indexOf("[/Pi Sigma report envelope]\n\n") + "[/Pi Sigma report envelope]\n\n".length;
    assert.equal(text.slice(bodyStart), report, "the formatter must not normalize the model's report body");
  }
});

test("interrupted messages use the same collapsible card surface", () => {
  const card = buildCard(
    INTERRUPTED_CUSTOM_TYPE,
    cardDetails({ taskId: TASK_ID, role: "explorer", title: "inspect runtime", attributedTo: "parent" }),
    "The child is stopped at its prompt and needs a real next instruction.",
  )!;
  assert.equal(card.kind, "interrupted");
  assert.match(card.header, /interrupted/);
  assert.match(card.header, /inspect runtime/);
  assert.ok(expandedLines(card).some((line) => line.text.includes("real follow-up")));
});

test("delivery and verification declarations are separate from completed run status on every surface", () => {
  for (const delivery of ["partial", "blocked", "completed"] as const) {
    const selfReport = { delivery, verification: "passed" as const };
    const envelope = buildResultEnvelope({ kind: "result", status: "completed", selfReport, report: "42", actions: [] });
    const text = formatReportEnvelope(envelope);
    assert.match(text, /^status: completed$/m);
    assert.match(text, /^status_scope: run status only; not delivery or verification$/m);
    assert.match(text, new RegExp(`^delivery_self_report: ${delivery}$`, "m"));
    assert.match(text, /^verification_self_report: passed$/m);
    assert.match(text, /child declaration; not independently verified/);
    assert.deepEqual(stripReportEnvelope(text).envelope?.selfReport, selfReport);
    const details = reportCardDetailsFromEnvelope(envelope);
    assert.deepEqual(details.selfReport, selfReport);
    assert.deepEqual(cardDetails(details).selfReport, selfReport);
    for (const metadata of [details, {}]) {
      const card = buildCard(RESULT_CUSTOM_TYPE, metadata, text)!;
      assert.match(card.header, /run completed/);
      assert.ok(card.metaLines.includes(`Delivery (child self-report): ${delivery}`));
      assert.ok(card.metaLines.includes("Verification (child self-report; not independently verified): passed"));
      assert.deepEqual(card.bodyLines, ["42"]);
      assert.equal(collapsedLines(card, 1).length, 2);
    }
  }
});

test("missing and malformed declarations stay unknown, even when the report claims tests passed", () => {
  for (const selfReport of [undefined, null, [], { delivery: "completed" }, { delivery: "done", verification: "passed" }, { delivery: "completed", verification: true }]) {
    const envelope = buildResultEnvelope({ kind: "result", status: "completed", selfReport: selfReport as never, report: "Delivery completed. Tests passed.", actions: [] });
    assert.equal(envelope.selfReport, undefined);
    assert.equal(cardDetails({ selfReport }).selfReport, undefined);
    // Formatter and details projection must also reject hand-made envelopes.
    const malformed = { ...envelope, selfReport: selfReport as never };
    assert.equal(reportCardDetailsFromEnvelope(malformed).selfReport, undefined);
    const text = formatReportEnvelope(malformed);
    assert.match(text, /^delivery_self_report: unknown$/m);
    assert.match(text, /^verification_self_report: unknown$/m);
    assert.doesNotMatch(text, /not_run/);
    const card = buildCard(RESULT_CUSTOM_TYPE, {}, text)!;
    assert.ok(card.metaLines.includes("Verification (child self-report; not independently verified): unknown"));
  }
  const legacy = "[Pi Sigma report envelope]\nstatus: completed\n[/Pi Sigma report envelope]\n\nTests passed.";
  assert.equal(stripReportEnvelope(legacy).envelope?.selfReport, undefined);
  const malformed = legacy.replace("status: completed", "status: completed\ndelivery_self_report: completed\nverification_self_report: green");
  assert.equal(stripReportEnvelope(malformed).envelope?.selfReport, undefined);
  for (const text of [legacy, malformed]) {
    const card = buildCard(RESULT_CUSTOM_TYPE, {}, text)!;
    assert.ok(card.metaLines.includes("Delivery (child self-report): unknown"));
    assert.ok(card.metaLines.includes("Verification (child self-report; not independently verified): unknown"));
  }
});

test("explicit not_run is distinguishable from unknown and failed remains only a declaration", () => {
  for (const verification of ["unknown", "not_run", "failed"] as const) {
    const envelope = buildResultEnvelope({ kind: "result", status: "completed", selfReport: { delivery: "partial", verification }, report: "body", actions: [] });
    const text = formatReportEnvelope(envelope);
    assert.match(text, new RegExp(`^verification_self_report: ${verification}$`, "m"));
    assert.equal(stripReportEnvelope(text).envelope?.selfReport?.verification, verification);
    assert.equal(envelope.status, "completed");
  }
});

test("envelope parsing preserves JSON, integer, CRLF and whitespace bodies byte for byte", () => {
  for (const report of ["{\"answer\":42}", "42", "", " \r\n\t", "\r\n  # Conclusion\r\n\r\n  body  \r\n", "Pi Sigma is part of this report.\nTranscript: literal-body-text"]) {
    const envelope = buildResultEnvelope({ kind: "result", selfReport: { delivery: "partial", verification: "not_run" }, report, actions: [] });
    const text = formatReportEnvelope(envelope);
    assert.equal(stripReportEnvelope(text).report, report);
    assert.equal(stripReportEnvelope(text).envelope?.rawReport, report);
    const card = buildCard(RESULT_CUSTOM_TYPE, {}, text)!;
    assert.deepEqual(card.bodyLines, report.split(/\r?\n/));
  }
});
