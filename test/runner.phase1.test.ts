import assert from "node:assert/strict";
import test from "node:test";
import { makeChildPrompt } from "../runtime/runner.ts";
import type { SigmaRole } from "../runtime/types.ts";

const REJECTION_INSTRUCTION = "If the task is outside your role or cannot be completed with your available tools, stop early and report the reason.";

test("all child roles receive the task rejection discipline", () => {
  for (const role of ["explorer", "librarian", "fixer"] satisfies SigmaRole[]) {
    const prompt = makeChildPrompt(role, "Do the task", ["/tmp/work"], ["/tmp/work"], "/tmp/scratch");
    assert.match(prompt, new RegExp(REJECTION_INSTRUCTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(prompt, /Do not attempt partial work that pretends to satisfy the task\./);
  }
});
