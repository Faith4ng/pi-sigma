import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskManager } from "../runtime/modules/subagent/task-manager.ts";

/** First real fixer writes a file then receives 429; a fresh sibling must preserve it. */
export async function exerciseFallback(options: {
  manager: TaskManager;
  provider: string;
  root: string;
  ownTask: (id: string) => void;
  fallbackBrief: () => string;
  pass: (name: string) => void;
}): Promise<void> {
  const { manager, provider, root, ownTask, fallbackBrief, pass } = options;
  const failing = `${provider}/fallback-fail`, passing = `${provider}/fallback-pass`;
  const task = manager.spawn({ role: "fixer", task: "SIGMA_FALLBACK_FIXTURE: the first local fixture writes its authorized side effect before a provider rejection; the fallback must not roll it back. Return the fixture report.",
    workspaceRoot: root, model: failing, timeoutSeconds: 60, modelPlan: { index: 0, declared: true, tiers: [
      { model: failing, source: "requested", declared: failing }, { model: passing, source: "fallback", declared: passing },
    ] } }, { allowedReadRoots: [root], allowedWriteRoots: [root] });
  ownTask(task.task.taskId);
  const result = await manager.awaitTerminal(task.task.taskId, AbortSignal.timeout(125_000));
  assert.equal(result?.task.status, "completed", `${result?.task.error}\n${JSON.stringify(result?.task.attempts)}`);
  assert.equal(result?.report, "\nFALLBACK-PRESERVED-SIDE-EFFECT\n");
  assert.equal(readFileSync(join(root, "side-effect.txt"), "utf8"), "first attempt side effect\n");
  assert.deepEqual(result?.task.attempts.map((attempt) => attempt.model), [failing, passing]);
  assert.notEqual(result?.task.attempts[0].sessionId, result?.task.attempts[1].sessionId, "fallback must start a fresh sibling");
  assert.equal(result?.task.modelAdvances?.length, 1);
  assert.equal(result?.task.modelAdvances?.[0].class, "quota");
  assert.deepEqual(result?.task.writeRoots?.filter((path) => path === root), [root]);
  assert.match(fallbackBrief(), /fresh session for the same Task/);
  assert.match(fallbackBrief(), /failure does not imply that nothing happened/);
  assert.match(fallbackBrief(), /progress and side effects remain unknown/);
  assert.ok(result?.task.systemSnapshot?.sources.includes("pi-sigma:retry-handoff"));
  pass("real provider fallback keeps the first fixer's side effect, permissions and explicit unverified handoff in a fresh sibling");
}
