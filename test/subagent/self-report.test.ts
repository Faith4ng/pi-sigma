/** Protocol and tool tests using mock registration, without a live pi/herdr session. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DELIVERY_STATUSES,
  SELF_REPORT_DETAILS_KIND,
  SELF_REPORT_DETAILS_VERSION,
  SELF_REPORT_TOOL_NAME,
  UNKNOWN_SELF_REPORT,
  VERIFICATION_STATUSES,
  buildSelfReportDetails,
  parseSelfReport,
  parseSelfReportDetails,
  type ChildSelfReport,
  type DeliveryStatus,
  type VerificationStatus,
} from "../../runtime/modules/subagent/self-report.ts";
import registerSelfReport, { SELF_REPORT_ANNOTATIONS, selfReportTool } from "../../runtime/modules/subagent/child/self-report.ts";

// ───────────────────────────── protocol: parseSelfReport ────────────────────

test("every declared enum pair is a valid self-report", () => {
  for (const delivery of DELIVERY_STATUSES) {
    for (const verification of VERIFICATION_STATUSES) {
      const parsed = parseSelfReport({ delivery, verification });
      assert.deepEqual(parsed, { delivery, verification });
    }
  }
  // The closed sets themselves: exactly what the protocol claims.
  assert.deepEqual([...DELIVERY_STATUSES], ["unknown", "completed", "partial", "blocked"]);
  assert.deepEqual([...VERIFICATION_STATUSES], ["unknown", "not_run", "passed", "failed"]);
});

test("missing or malformed fields are refused, never rounded to unknown", () => {
  const refusals: unknown[] = [
    undefined,
    null,
    0,
    "completed",
    '{"delivery":"completed","verification":"passed"}',
    { exitCode: 0, stdout: "passed" },
    [],
    {},
    { delivery: "completed" },
    { verification: "passed" },
    { delivery: "completed", verification: undefined },
    { verification: "passed", delivery: null },
    // Out-of-enum values are rejected, not coerced.
    { delivery: "done", verification: "passed" },
    { delivery: "completed", verification: "verified" },
    { delivery: "COMPLETED", verification: "passed" },
    { delivery: "completed", verification: "PASSED" },
    { delivery: true, verification: "passed" },
    { delivery: "completed", verification: 1 },
    // A foreign delivery/verification slot does not make an incomplete pair valid.
    { status: "completed", verification: "passed" },
  ];
  for (const value of refusals) {
    assert.equal(parseSelfReport(value), undefined, `expected refusal for ${JSON.stringify(value)}`);
  }
});

test("extra keys are dropped, so no free text rides along with a valid pair", () => {
  const parsed = parseSelfReport({ delivery: "completed", verification: "passed", note: "trust me" });
  assert.deepEqual(parsed, { delivery: "completed", verification: "passed" });
  assert.equal(parsed !== undefined && "note" in parsed, false);
});

test("unknown and not_run are distinct declarations, not synonyms", () => {
  const undeclared = parseSelfReport({ delivery: "unknown", verification: "unknown" });
  const declaredNoRun = parseSelfReport({ delivery: "unknown", verification: "not_run" });
  assert.deepEqual(undeclared, { delivery: "unknown", verification: "unknown" });
  assert.deepEqual(declaredNoRun, { delivery: "unknown", verification: "not_run" });
  assert.notDeepEqual(undeclared, declaredNoRun);
});

test("the unknown default is frozen and parsing returns a separate value", () => {
  assert.deepEqual(UNKNOWN_SELF_REPORT, { delivery: "unknown", verification: "unknown" });
  assert.equal(Object.isFrozen(UNKNOWN_SELF_REPORT), true);
  assert.equal(Reflect.set(UNKNOWN_SELF_REPORT, "delivery", "completed"), false);
  assert.equal(UNKNOWN_SELF_REPORT.delivery, "unknown");
  const parsed = parseSelfReport(UNKNOWN_SELF_REPORT);
  assert.deepEqual(parsed, UNKNOWN_SELF_REPORT);
  assert.notEqual(parsed, UNKNOWN_SELF_REPORT);
});

test("exit codes and prose do not override unknown fields", () => {
  assert.deepEqual(parseSelfReport({
    ...UNKNOWN_SELF_REPORT, exitCode: 0, stdout: "passed", text: "completed",
  }), UNKNOWN_SELF_REPORT);
});

// ──────────────────────── protocol: details marker + version ────────────────

test("buildSelfReportDetails stamps the marker and the current version", () => {
  const details = buildSelfReportDetails({ delivery: "partial", verification: "failed" });
  assert.deepEqual(details, {
    kind: "pi-sigma:self-report",
    version: 1,
    delivery: "partial",
    verification: "failed",
  });
  assert.equal(details.kind, SELF_REPORT_DETAILS_KIND);
  assert.equal(details.version, SELF_REPORT_DETAILS_VERSION);
});

test("parseSelfReportDetails round-trips every valid declaration", () => {
  for (const delivery of DELIVERY_STATUSES) {
    for (const verification of VERIFICATION_STATUSES) {
      const report: ChildSelfReport = { delivery, verification };
      assert.deepEqual(parseSelfReportDetails(buildSelfReportDetails(report)), report);
    }
  }
});

test("a foreign kind, a wrong version, or an invalid field is refused", () => {
  const refusals: unknown[] = [
    undefined,
    null,
    [],
    {},
    { kind: SELF_REPORT_DETAILS_KIND, delivery: "completed", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: 1, delivery: "completed" },
    { delivery: "completed", verification: "passed" },
    // Wrong / missing marker: an unrelated tool result must not be read as ours.
    { kind: "pi-sigma:other", version: 1, delivery: "completed", verification: "passed" },
    { kind: "self-report", version: 1, delivery: "completed", verification: "passed" },
    { version: 1, delivery: "completed", verification: "passed" },
    // Right marker, unsupported versions.
    { kind: SELF_REPORT_DETAILS_KIND, version: 0, delivery: "completed", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: 2, delivery: "completed", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: "1", delivery: "completed", verification: "passed" },
    // Current marker/version but a bad enum underneath.
    { kind: SELF_REPORT_DETAILS_KIND, version: SELF_REPORT_DETAILS_VERSION, delivery: "shipped", verification: "passed" },
    { kind: SELF_REPORT_DETAILS_KIND, version: SELF_REPORT_DETAILS_VERSION, delivery: "completed", verification: "sure" },
  ];
  for (const value of refusals) {
    assert.equal(parseSelfReportDetails(value), undefined, `expected refusal for ${JSON.stringify(value)}`);
  }
});

// ────────────────────────────── tool shell: execute ─────────────────────────

/** Bypass schema validation deliberately; host context and updates must remain unused. */
async function execute(params: unknown, options: { signal?: AbortSignal } = {}) {
  return selfReportTool.execute(
    "test-call",
    params as Parameters<typeof selfReportTool.execute>[1],
    options.signal ?? new AbortController().signal,
    () => assert.fail("self_report must not emit partial updates"),
    new Proxy({}, {
      get() { return assert.fail("self_report must not access host context"); },
      set() { return assert.fail("self_report must not mutate host context"); },
    }) as Parameters<typeof selfReportTool.execute>[4],
  );
}

test("a valid call returns short confirmation content plus the marker'd details", async () => {
  const result = await execute({ delivery: "completed", verification: "passed" });
  assert.deepEqual(result.details, {
    kind: "pi-sigma:self-report",
    version: 1,
    delivery: "completed",
    verification: "passed",
  });
  assert.equal(result.content.length, 1);
  const content = result.content[0];
  assert.ok(content.type === "text");
  assert.match(content.text, /Recorded self-report: delivery=completed, verification=passed/);
  assert.match(content.text, /self-report only/i);
  assert.match(content.text, /not independent verification/);
  assert.deepEqual(Object.keys(result).sort(), ["content", "details"]);
  assert.equal("terminate" in result, false);
});

test("the tool result carries only the marker'd report, no free-text side channel", async () => {
  const result = await execute({ delivery: "partial", verification: "not_run" });
  assert.ok(result.details && typeof result.details === "object");
  const keys = Object.keys(result.details).sort();
  assert.deepEqual(keys, ["delivery", "kind", "verification", "version"]);
  // No note / stdout / log / prose field may be smuggled into details.
  for (const forbidden of ["note", "notes", "stdout", "stderr", "log", "message", "text", "summary"]) {
    assert.equal(forbidden in result.details, false, `details must not carry ${forbidden}`);
  }
});

test("execute refuses out-of-enum values even when schema validation is skipped", async () => {
  for (const params of [
    { delivery: "done", verification: "passed" },
    { delivery: "completed", verification: "verified" },
    { delivery: "completed" },
    { verification: "passed" },
    {},
    null,
  ]) {
    await assert.rejects(() => execute(params), /Invalid self_report/);
  }
});

test("an aborted turn refuses the declaration and claims nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => execute({ delivery: "completed", verification: "passed" }, { signal: controller.signal }),
    /self_report aborted/,
  );
});

test("repeated calls return equal but separate details without mutating input", async () => {
  const params = Object.freeze({ delivery: "blocked", verification: "not_run" });
  const first = await execute(params);
  const second = await execute(params);
  assert.deepEqual(first, second);
  assert.notEqual(first.details, second.details);
  assert.deepEqual(params, { delivery: "blocked", verification: "not_run" });
});

// ──────────────────── registration: no real pi/herdr required ───────────────

test("the extension registers self_report through the mocked ExtensionAPI", () => {
  const registered: Array<{ name?: string }> = [];
  const pi = {
    registerTool(tool: { name?: string }) {
      registered.push(tool);
    },
    on() {
      throw new Error("self_report must register no event handlers");
    },
  };
  // The default export only needs `registerTool`; nothing here reads env, herdr
  // or a session.
  registerSelfReport(pi as never);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, SELF_REPORT_TOOL_NAME);
  assert.equal(selfReportTool.name, "self_report");
  assert.equal(selfReportTool.label, "Child Self-Report");
});

test("the tool's description states every boundary the contract relies on", () => {
  const description = selfReportTool.description;
  // Optional, self-report-only, callable before the final answer.
  assert.match(description, /Optional/);
  assert.match(description, /Call alone, after other work, immediately before the final answer; otherwise it may not be used\./);
  assert.match(description, /later user message, tool activity, or ESC invalidates/);
  assert.match(description, /does not alter the final answer format/);
  assert.match(description, /grants no permission to execute verification/);
  assert.match(description, /self-report only/i);
  // Does not change status, does not end the task, is not independent verification.
  assert.match(description, /does not change the task status/);
  assert.match(description, /does not end the task/);
  assert.match(description, /not independent verification/);
  // Cannot be used to sidestep a Task's tool ban or explicit output protocol.
  assert.match(description, /forbids tools or requires an explicit output protocol/);
});

test("the tool declares the closed enum parameters and read-only annotations", () => {
  assert.deepEqual(SELF_REPORT_ANNOTATIONS, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(selfReportTool.annotations, SELF_REPORT_ANNOTATIONS);
  assert.equal(selfReportTool.defaultActive, false, "the role's tool list must explicitly activate self_report");
  const parameters = selfReportTool.parameters;
  assert.deepEqual(Object.keys(parameters.properties).sort(), ["delivery", "verification"]);
  assert.deepEqual(parameters.required, ["delivery", "verification"]);
  assert.deepEqual(parameters.properties.delivery.anyOf.map((member: { const: unknown }) => member.const), [...DELIVERY_STATUSES]);
  assert.deepEqual(parameters.properties.verification.anyOf.map((member: { const: unknown }) => member.const), [...VERIFICATION_STATUSES]);
  assert.match(parameters.properties.verification.description, /not_run \(no verification was run\)/);
});

/** A type-level guard that the exported enums line up with their unions. */
test("exported enum constants cover their declared union types", () => {
  const delivery: DeliveryStatus = "completed";
  const verification: VerificationStatus = "passed";
  assert.ok((DELIVERY_STATUSES as readonly DeliveryStatus[]).includes(delivery));
  assert.ok((VERIFICATION_STATUSES as readonly VerificationStatus[]).includes(verification));
});
