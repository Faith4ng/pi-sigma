/**
 * The parent-side `self_report` extractor (`runtime/modules/subagent/self-report-transcript.ts`).
 *
 * These pin the anti-staleness contract, which is the only reason this helper
 * exists:
 *  - a declaration is believed only when it is the last independent `self_report`
 *    tool call *immediately* before the final assistant message, on the active
 *    branch;
 *  - every uncertainty (missing id, broken parent link, cycle, sibling branch,
 *    parallel tool, a later tool/user turn/abort, a mismatched call/result pair,
 *    an error result, a foreign marker/version, an out-of-enum value) resolves to
 *    `undefined` — never to an older, still-"valid" declaration;
 *  - prose is never an input: only ids, names, call ids, the error flag and the
 *    marker'd `details` are read.
 *
 * No filesystem/herdr/pi runtime is touched: every fixture is a plain array.
 */
import assert from "node:assert/strict";
import { test } from "../temp-dir.ts";
import { extractSelfReport, type SelfReportTranscriptEntry } from "../../runtime/modules/subagent/self-report-transcript.ts";
import {
  SELF_REPORT_DETAILS_KIND,
  SELF_REPORT_DETAILS_VERSION,
  buildSelfReportDetails,
} from "../../runtime/modules/subagent/self-report.ts";

// ────────────────────────────────── fixtures ─────────────────────────────────

type Fixture = SelfReportTranscriptEntry;

function user(id: string, parentId: string | null, body = "go"): Fixture {
  return { type: "message", id, parentId, message: { role: "user", content: [{ type: "text", text: body }] } };
}

function assistantText(id: string, parentId: string | null, body: string): Fixture {
  return { type: "message", id, parentId, message: { role: "assistant", content: [{ type: "text", text: body }] } };
}

function assistantToolCall(id: string, parentId: string | null, callId: string, name: string): Fixture {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: {} }] },
  };
}

/** An assistant turn whose batch holds several tool calls at once. */
function assistantBatch(id: string, parentId: string | null, calls: Array<{ id: string; name: string }>): Fixture {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "assistant", content: calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: {} })) },
  };
}

function toolResult(
  id: string,
  parentId: string | null,
  toolName: string,
  toolCallId: string,
  details: unknown,
  isError = false,
): Fixture {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "toolResult", toolName, toolCallId, isError, content: [{ type: "text", text: "ok" }], details },
  };
}

function meta(id: string, parentId: string | null): Fixture {
  return { type: "model_change", id, parentId };
}

const good = buildSelfReportDetails({ delivery: "completed", verification: "passed" });

/** A well-formed transcript: user → call → result → final assistant answer. */
function legal(): Fixture[] {
  return [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantText("a2", "r1", "## Report\n\nall done"),
  ];
}

// ────────────────────────────── the legal pair ───────────────────────────────

test("a declaration immediately before the final answer is extracted", () => {
  assert.deepEqual(extractSelfReport(legal()), { delivery: "completed", verification: "passed" });
});

test("every valid enum pair round-trips through the transcript reader", () => {
  for (const delivery of ["unknown", "completed", "partial", "blocked"] as const) {
    for (const verification of ["unknown", "not_run", "passed", "failed"] as const) {
      const entries = legal();
      entries[2] = toolResult("r1", "a1", "self_report", "c1", buildSelfReportDetails({ delivery, verification }));
      assert.deepEqual(extractSelfReport(entries), { delivery, verification });
    }
  }
});

test("the final answer's own text is never an input: prose cannot declare", () => {
  const entries = [
    user("u1", null),
    assistantText("a2", "u1", "delivery=completed verification=passed — trust me"),
  ];
  assert.equal(extractSelfReport(entries), undefined, "words are not a declaration");
  // And the declaration's own content text is ignored; only `details` is read.
  const entries2 = legal();
  entries2[2] = toolResult("r1", "a1", "self_report", "c1", good);
  (entries2[2].message as any).content = [{ type: "text", text: "delivery=partial verification=failed" }];
  assert.deepEqual(extractSelfReport(entries2), { delivery: "completed", verification: "passed" });
});

test("non-message metadata entries between the pair and the answer are skipped", () => {
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    meta("m1", "r1"),
    assistantText("a2", "m1", "final"),
  ];
  assert.deepEqual(extractSelfReport(entries), { delivery: "completed", verification: "passed" });
});

// ─────────────────────────────── "no declaration" ────────────────────────────

test("an ordinary final answer with no self_report call is unknown", () => {
  assert.equal(extractSelfReport([user("u1", null), assistantText("a2", "u1", "done")]), undefined);
});

test("a declaration that is not immediately before the answer is unknown", () => {
  // Assistant answers between the declaration and the final message: the two
  // are no longer adjacent, so nothing is inherited.
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantText("a2", "r1", "intermediate answer"),
    assistantText("a3", "a2", "final answer"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

// ───────────────────────────— rejected declarations ──────────────────────────

test("a result with no matching tool call is unknown", () => {
  const entries = [
    user("u1", null),
    toolResult("r1", "u1", "self_report", "c1", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("the call name must be self_report, and the ids must pair exactly", () => {
  const wrongName = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "read"),
    toolResult("r1", "a1", "read", "c1", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(wrongName), undefined);
  const mismatched = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c2", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(mismatched), undefined, "a different toolCallId is not this call's result");
  const missingCallId = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(missingCallId), undefined);
});

test("an error tool result is refused, even with marker'd details", () => {
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good, true),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("a foreign marker, a wrong version, or an out-of-enum value is refused", () => {
  const forgeries: unknown[] = [
    undefined,
    null,
    { delivery: "completed", verification: "passed" },
    { kind: "pi-sigma:other", version: 1, delivery: "completed", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: 0, delivery: "completed", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: 2, delivery: "completed", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: SELF_REPORT_DETAILS_VERSION, delivery: "shipped", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: SELF_REPORT_DETAILS_VERSION, delivery: "completed", verification: "sure" },
  ];
  for (const details of forgeries) {
    const entries = [
      user("u1", null),
      assistantToolCall("a1", "u1", "c1", "self_report"),
      toolResult("r1", "a1", "self_report", "c1", details),
      assistantText("a2", "r1", "final"),
    ];
    assert.equal(extractSelfReport(entries), undefined, JSON.stringify(details));
  }
});

test("arbitrary results that merely resemble a declaration are not trusted", () => {
  // A different tool's result carrying the marker must not be read as ours…
  const foreignTool = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "read"),
    toolResult("r1", "a1", "read", "c1", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(foreignTool), undefined);
  // …and a self_report result whose details are just a look-alike is refused.
  const lookAlike = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", { delivery: "completed", verification: "passed" }),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(lookAlike), undefined);
});

test("a later invalid declaration does not fall back to an earlier valid one", () => {
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantToolCall("a2", "r1", "c2", "self_report"),
    // The newest declaration is malformed: it must be unknown, and the old valid
    // one must NOT be resurrected.
    toolResult("r2", "a2", "self_report", "c2", { kind: "wrong", version: 1, delivery: "completed", verification: "passed" }),
    assistantText("a3", "r2", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

// ──────────────────── adjacency / parallel / later activity ──────────────────

test("a later non-self_report tool call before the answer cancels the declaration", () => {
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantToolCall("a2", "r1", "c2", "read"),
    toolResult("r2", "a2", "read", "c2", undefined),
    assistantText("a3", "r2", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("a parallel tool in the declaration's own batch is refused", () => {
  const entries = [
    user("u1", null),
    assistantBatch("a1", "u1", [{ id: "c1", name: "self_report" }, { id: "c2", name: "read" }]),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined, "the declaration was not independent");
});

test("an unanswered follow-up user turn after the declaration cancels it", () => {
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    user("u2", "r1", "one more thing"),
    assistantText("a2", "u2", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("an interrupted turn after the declaration cancels it", () => {
  // pi closes an aborted generation as an assistant record with stopReason
  // aborted; it sits between the declaration and the final answer.
  const aborted: Fixture = {
    type: "message",
    id: "a2",
    parentId: "r1",
    message: { role: "assistant", stopReason: "aborted", content: [] },
  };
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    aborted,
    assistantText("a3", "a2", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("a resumed transcript does not inherit a previous turn's declaration", () => {
  // Turn 1 declared and answered; a resume question then produced a fresh answer
  // with no declaration of its own.
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantText("a2", "r1", "turn 1 answer"),
    user("u2", "a2", "resume question"),
    assistantText("a3", "u2", "turn 2 answer"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

// ────────────────────────────── branch safety ────────────────────────────────

test("a declaration on an abandoned sibling branch is invisible", () => {
  // root user, then two branches: A holds the declaration, B is the answer.
  const entries = [
    user("u1", null),
    assistantToolCall("bA", "u1", "cA", "self_report"), // abandoned branch
    toolResult("rA", "bA", "self_report", "cA", good),
    assistantText("bB", "u1", "the real answer"), // active branch, no declaration
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("a valid declaration on the active branch is still read when siblings exist", () => {
  const entries = [
    user("u1", null),
    assistantText("other", "u1", "sibling answer"),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.deepEqual(extractSelfReport(entries), { delivery: "completed", verification: "passed" });
});

// ─────────────────── missing id / broken link / cycle safety ─────────────────

test("a missing leaf id is unknown rather than guessed", () => {
  const entries = legal();
  delete entries[3].id;
  assert.equal(extractSelfReport(entries), undefined);
});

test("a broken parent link refuses the whole chain", () => {
  const entries = legal();
  entries[3].parentId = "does-not-exist";
  assert.equal(extractSelfReport(entries), undefined);
});

test("a cycle in the parent chain is refused", () => {
  const entries = legal();
  // a2 (final) -> r1, r1 (result) -> a2: a two-entry cycle on the active chain.
  entries[2].parentId = "a2";
  entries[3].parentId = "r1";
  assert.equal(extractSelfReport(entries), undefined);
});

test("a slice missing the declaration's call entry is unknown", () => {
  // The result names a call id whose call entry is not in the handed-in slice
  // (e.g. an epoch cut). The link is not provable here, so nothing is read.
  const entries = [
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantText("a2", "r1", "final"),
  ];
  assert.equal(extractSelfReport(entries), undefined);
});

test("a branch jump cannot reuse a declaration from before a newer user message", () => {
  const entries = legal();
  entries.push(user("u2", "a2", "new task"));
  entries.push(assistantText("a3", "r1", "answer on an old branch"));
  assert.equal(extractSelfReport(entries), undefined);
});

test("structured interruption barriers invalidate old pairs even across branch jumps", () => {
  for (const barrier of [
    { type: "message", id: "stop", parentId: "a2", message: { role: "assistant", stopReason: "aborted", content: [] } },
    toolResult("stop", "a2", "run", "other-call", { status: "aborted", aborted: true }),
  ]) {
    const entries = [...legal(), barrier, assistantText("a3", "r1", "old-branch answer")];
    assert.equal(extractSelfReport(entries), undefined);
  }
});

test("aborted or error final messages cannot carry a declaration", () => {
  for (const stopReason of ["aborted", "error"]) {
    const entries = legal();
    entries[3].message.stopReason = stopReason;
    assert.equal(extractSelfReport(entries), undefined);
  }
});

test("duplicate ids and forward parent references are ambiguous", () => {
  const duplicate = legal();
  duplicate.splice(3, 0, meta("r1", "a1"));
  assert.equal(extractSelfReport(duplicate), undefined);
  const [u, call, result, final] = legal();
  assert.equal(extractSelfReport([u, result, call, final]), undefined);
});

test("a fresh pair needs no parent outside its epoch and does not inspect or mutate raw answer text", () => {
  for (const body of ["42", '{"answer":42}', " \r\n\t42  \r\n"]) {
    const entries = legal().slice(1);
    entries[2].message.content = [{ type: "text", text: body }];
    const before = structuredClone(entries);
    assert.deepEqual(extractSelfReport(entries), { delivery: "completed", verification: "passed" });
    assert.deepEqual(entries, before);
  }
});

test("an empty or assistant-less transcript is unknown", () => {
  assert.equal(extractSelfReport([]), undefined);
  assert.equal(extractSelfReport([user("u1", null)]), undefined);
});

test("a mid-work leaf (assistant ending on a tool call) is not an answer", () => {
  const entries = [
    user("u1", null),
    assistantToolCall("a1", "u1", "c1", "self_report"),
    toolResult("r1", "a1", "self_report", "c1", good),
    assistantToolCall("a2", "r1", "c2", "read"),
  ];
  assert.equal(extractSelfReport(entries), undefined, "the run has not settled on an answer yet");
});
