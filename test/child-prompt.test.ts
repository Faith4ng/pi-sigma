import assert from "node:assert/strict";
import test from "node:test";
import { makeChildPrompt, makeContinuationPrompt, makeFollowUpPrompt, makeRevivePrompt } from "../runtime/child-prompt.ts";
import type { SigmaRole } from "../runtime/types.ts";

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

test("an explorer custom output protocol overrides the five-section fallback without weakening hard boundaries", () => {
  const task = "Do not call tools.\nOutput one integer per line from 1 to 4200.\nDo not add report headings.";
  const prompt = makeChildPrompt("explorer", task, [], ["/workspace", "/tmp/private"], "/tmp/private");

  assert.match(prompt, /The Task's explicit goals, execution protocol, and output format take priority over the default report guidance below/);
  assert.match(prompt, /Follow any explicit Task output protocol exactly; do not add report headings, commentary, status text, or sections that it excludes\./);
  assert.match(prompt, /Default report sections \(use only when the Task does not specify an output format/);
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
  assert.ok(prompt.includes(`Task:\n${task}\n\nThe Task's explicit goals`));

  const resumed = [
    makeRevivePrompt("explorer", task, "wall_timeout", "continue", [], ["/workspace"]),
    makeContinuationPrompt("explorer", task, "previous", "continue", [], ["/workspace"]),
  ];
  for (const resumedPrompt of resumed) assert.ok(resumedPrompt.includes(`Original task: ${task}`));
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

test("revive and continuation do not re-impose five report sections over an explicit Task protocol", () => {
  const originalTask = "Do not call tools; output one integer per line and do not add report headings.";
  const prompts = [
    makeRevivePrompt("explorer", originalTask, "wall_timeout", "Resume at the next integer", [], ["/tmp/work"]),
    makeContinuationPrompt("explorer", originalTask, "Stopped at 2100", "Continue through 4200", [], ["/tmp/work"]),
  ];

  for (const prompt of prompts) {
    assert.match(prompt, new RegExp(originalTask.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(prompt.split("Default report sections").length - 1, 1, "only the shared fallback guidance should appear");
    assert.doesNotMatch(prompt, /(?:must|produce|using).*five report sections/i);
    assert.match(prompt, /explicit output protocol .* remains authoritative/i);
  }
});
