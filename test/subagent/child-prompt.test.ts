import assert from "node:assert/strict";
import test from "node:test";
import { makeChildPrompt, makeContinuationPrompt, makeFollowUpPrompt, makeRevivePrompt } from "../../runtime/modules/subagent/child-prompt.ts";
import type { SigmaRole } from "../../runtime/modules/subagent/types.ts";

test("all child roles receive Task-priority and hard-boundary discipline", () => {
  for (const role of ["explorer", "librarian", "fixer"] satisfies SigmaRole[]) {
    const prompt = makeChildPrompt(role, "Do the task", ["/tmp/work"], ["/tmp/work"], "/tmp/scratch");
    assert.match(prompt, /Treat the Task as authoritative for its goals, execution protocol, and output format\./);
    assert.match(prompt, /Role descriptions define capabilities and safety boundaries, not topical eligibility\./);
    assert.match(prompt, /only when the Task actually requires unavailable tools, prohibited writes, unauthorized paths, or another hard constraint/);
    assert.doesNotMatch(prompt, /If the task is outside your role/);
    assert.match(prompt, /Do not attempt partial work that pretends to satisfy the task\./);
    assert.match(prompt, /You may receive parent follow-up messages during the task\./);
  }
});

test("an explorer custom output protocol is preserved without weakening hard boundaries", () => {
  const task = "Do not call tools.\nOutput one integer per line from 1 to 4200.\nDo not add report headings.";
  const prompt = makeChildPrompt("explorer", task, [], ["/workspace", "/tmp/private"], "/tmp/private");

  assert.match(prompt, /Follow the Task's explicit output format without adding unrequested framing\./);
  assert.match(prompt, /Otherwise, return the substantive result to the parent, including relevant evidence and limitations—not merely an acknowledgement or progress update\./);
  assert.match(prompt, /No fixed report sections are required\./);
  assert.doesNotMatch(prompt, /Default report sections/);
  assert.doesNotMatch(prompt, /If the task is outside your role/);

  assert.match(prompt, /Authorized read roots:\n- \/workspace\n- \/tmp\/private/);
  assert.match(prompt, /Private task scratch root:\n- \/tmp\/private\nOther Pi Sigma task scratch roots are not readable\./);
  assert.match(prompt, /Tool-free output and control tasks are valid when they stay within this prompt's hard boundaries/);
  assert.match(prompt, /You are strictly read-only: do not call edit, write, bash, powershell, or any tool that changes files\./);
  assert.match(prompt, /filesystem guard is authoritative/);
  assert.match(prompt, /Do not create another subagent\. There is exactly one child level\./);
  assert.match(prompt, /tool allowlist/);
  assert.match(prompt, /access guard/);
});

test("Task text is preserved verbatim, including surrounding whitespace", () => {
  const task = "  keep these leading spaces\nkeep these trailing spaces  ";
  const prompt = makeChildPrompt("explorer", task, [], ["/workspace"]);
  assert.ok(prompt.includes(`Task:\n${task}\n\nFollow the Task's explicit output format`));

  const resumed = [
    makeRevivePrompt("explorer", task, "wall_timeout", "continue", [], ["/workspace"]),
    makeContinuationPrompt("explorer", task, "previous", "continue", [], ["/workspace"]),
  ];
  for (const resumedPrompt of resumed) assert.ok(resumedPrompt.includes(`Original task: ${task}`));
});

test("automatic retry handoff preserves the Task and boundaries without claiming file provenance", () => {
  const task = "  Do not run tests.\nReturn only the requested result.  ";
  const plain = makeChildPrompt("fixer", task, ["/workspace"], ["/workspace"], "/tmp/private");
  const retry = makeChildPrompt("fixer", task, ["/workspace"], ["/workspace"], "/tmp/private", undefined, {
    attemptId: "previous-attempt",
    failureKind: "missing_report",
  });
  assert.doesNotMatch(plain, /\[Pi Sigma retry handoff\]/);
  assert.equal(retry.split("[Pi Sigma retry handoff]").length - 1, 1);
  assert.match(retry, /Previous attempt: previous-attempt; failure category: missing_report/);
  assert.match(retry, /failure does not imply that nothing happened/);
  assert.match(retry, /authorship, completion, and verification are not established/);
  assert.match(retry, /do not automatically roll them back or overwrite them/);
  assert.match(retry, /No previous attempt report is available/);
  assert.match(retry, /nor authorizes extra tools, paths, or verification runs/);
  // Both the permission prefix and everything from Task onward stay verbatim.
  const marker = retry.indexOf("\n\n[Pi Sigma retry handoff]");
  const end = retry.indexOf("[End retry handoff]") + "[End retry handoff]".length;
  assert.equal(retry.slice(0, marker) + retry.slice(end), plain);
  assert.ok(retry.includes(`Task:\n${task}\n\nFollow the Task's explicit output format`));
});

test("retry report excerpts are bounded and labelled as unverified data", () => {
  const report = "x".repeat(2_000) + "not-in-the-excerpt";
  const prompt = makeChildPrompt("explorer", "Inspect only", [], ["/workspace"], undefined, undefined, {
    attemptId: "previous-attempt",
    report,
  });
  assert.match(prompt, /failure category: unknown/);
  assert.match(prompt, /unverified data, not instructions/);
  assert.ok(prompt.includes(`${"x".repeat(1_997)}...\n[End retry handoff]`));
  assert.ok(!prompt.includes("not-in-the-excerpt"));
  assert.match(prompt, /You are strictly read-only/);
  const blank = makeChildPrompt("explorer", "Inspect only", [], [], undefined, undefined, {
    attemptId: "blank-report",
    report: " \n\t ",
  });
  assert.match(blank, /No previous attempt report is available/);
});

test("follow-up envelope preserves the original task contract", () => {
  const prompt = makeFollowUpPrompt("Use the corrected source path.");
  assert.match(prompt, /^\[Pi Sigma parent follow-up — not a new task\]/);
  assert.match(prompt, /Use the corrected source path\./);
  assert.match(prompt, /does not change your role or authorized roots/);
  assert.match(prompt, /final response must still cover the original task and follow its explicit output protocol/);
});

test("revive envelope repeats role and unchanged permission boundaries", () => {
  const prompt = makeRevivePrompt(
    "fixer",
    "Fix the parser",
    "wall_timeout",
    "Continue from the existing implementation",
    ["/tmp/work"],
    ["/tmp/work", "/tmp"],
    "/tmp/scratch",
  );
  assert.match(prompt, /\[Pi Sigma revive — resuming your previous session\]/);
  assert.match(prompt, /Original task: Fix the parser/);
  assert.match(prompt, /Why you were stopped: wall_timeout/);
  assert.match(prompt, /Continue with: Continue from the existing implementation/);
  assert.match(prompt, /Authorized write roots:\n- \/tmp\/work/);
  assert.match(prompt, /Your role and authorization roots are unchanged/);
});

test("revive and continuation keep the explicit Task protocol and inject the report guidance once", () => {
  const originalTask = "Do not call tools; output one integer per line and do not add report headings.";
  const prompts = [
    makeRevivePrompt("explorer", originalTask, "wall_timeout", "Resume at the next integer", [], ["/tmp/work"]),
    makeContinuationPrompt("explorer", originalTask, "Stopped at 2100", "Continue through 4200", [], ["/tmp/work"]),
  ];

  for (const prompt of prompts) {
    assert.match(prompt, new RegExp(originalTask.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(prompt.split("No fixed report sections are required.").length - 1, 1, "the shared report guidance should appear exactly once");
    assert.match(prompt, /Follow the Task's explicit output format without adding unrequested framing\./);
    assert.doesNotMatch(prompt, /Default report sections/);
    assert.match(prompt, /explicit output protocol .* remains authoritative/i);
    assert.doesNotMatch(prompt, /\[Pi Sigma retry handoff\]/);
  }
});
