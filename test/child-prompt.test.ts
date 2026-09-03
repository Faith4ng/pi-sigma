import assert from "node:assert/strict";
import test from "node:test";
import { makeChildPrompt, makeFollowUpPrompt, makeRevivePrompt } from "../runtime/child-prompt.ts";
import type { SigmaRole } from "../runtime/types.ts";

const REJECTION_INSTRUCTION = "If the task is outside your role or cannot be completed with your available tools, stop early and report the reason.";

test("all child roles receive the task rejection discipline", () => {
  for (const role of ["explorer", "librarian", "fixer"] satisfies SigmaRole[]) {
    const prompt = makeChildPrompt(role, "Do the task", ["/tmp/work"], ["/tmp/work"], "/tmp/scratch");
    assert.match(prompt, new RegExp(REJECTION_INSTRUCTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(prompt, /Do not attempt partial work that pretends to satisfy the task\./);
    assert.match(prompt, /You may receive parent follow-up messages during the task\./);
  }
});

test("follow-up envelope preserves the original task contract", () => {
  const prompt = makeFollowUpPrompt("Use the corrected source path.");
  assert.match(prompt, /^\[Pi Sigma parent follow-up — not a new task\]/);
  assert.match(prompt, /Use the corrected source path\./);
  assert.match(prompt, /does not change your role or authorized roots/);
  assert.match(prompt, /final report must still cover the original task/);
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
