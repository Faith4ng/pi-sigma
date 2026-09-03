/**
 * Unit tests for runtime/report-card.ts (H2): the data half of the terminal /
 * stalled result card. The module is pure on purpose (no `pi`, no `pi-tui`),
 * so the header, the folding shape, the colour-key mapping and the plain-text
 * degradation are all testable here; only the component construction in
 * `main.ts` is not.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RESULT_CUSTOM_TYPE,
  STALLED_CUSTOM_TYPE,
  buildCard,
  cardDetails,
  cardTone,
  MAX_BODY_LINES,
  collapsedLines,
  contentText,
  expandedLines,
  formatElapsedSeconds,
  metaTone,
  renderCard,
  renderCardLines,
  statusIcon,
  isSectionLabel,
  summarizeLine,
  type CardInput,
  type ReportCardDetails,
} from "../runtime/report-card.ts";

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

// ── elapsed formatting (moved out of main.ts unchanged) ────────────────────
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
  assert.equal(card.header, "✓ fixer · d41d8cd9 · completed (4m03s)");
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
  assert.equal(collapsedLines(card).length, 2);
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
test("collapsed shows header + summary only; expanded adds meta, body, transcript, hint", () => {
  const details = cardDetails({
    taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: 243,
    sessionPath: "/tmp/pi-sigma/session.jsonl",
  });
  const card = buildCard(RESULT_CUSTOM_TYPE, details, resultContent({ sessionPath: "/tmp/pi-sigma/session.jsonl" }))!;

  const folded = collapsedLines(card);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].tone, "accent");
  assert.ok(!folded.some((line) => line.text.includes("All green")));

  const expanded = expandedLines(card);
  assert.ok(expanded.length > folded.length);
  assert.ok(expanded.some((line) => line.text.includes("wall time: 4m03s")));
  assert.ok(expanded.some((line) => line.text.includes("All green.")));
  assert.ok(expanded.some((line) => line.text === "transcript: /tmp/pi-sigma/session.jsonl"));
  assert.equal(expanded.at(-1)!.text, "ctrl+o: expand / collapse");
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
  const folded = collapsedLines(card);
  assert.equal(folded.length, 2);
  assert.ok(folded[1].text.includes("no activity for 180s"));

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
  assert.equal(renderCardLines(input).length, 2);
  assert.ok(renderCardLines({ ...input, expanded: true }).length > 2);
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
    taskId: undefined, role: undefined, status: undefined, stalled: undefined,
    idleSeconds: undefined, thresholdSeconds: undefined, sessionPath: undefined,
    parentSessionPath: undefined, elapsedSeconds: undefined, error: undefined,
  });
  assert.equal(buildCard(RESULT_CUSTOM_TYPE, details, "just a report")!.header, "◆ child · unknown · settled");
});

test("numeric details arrive as numeric strings and still format", () => {
  const details = cardDetails({ taskId: TASK_ID, role: "fixer", status: "completed", elapsedSeconds: "243" });
  assert.equal(details.elapsedSeconds, 243);
  assert.equal(buildCard(RESULT_CUSTOM_TYPE, details, resultContent())!.header, "✓ fixer · d41d8cd9 · completed (4m03s)");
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
