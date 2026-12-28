import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import { ROLES } from "../runtime/sigma/roles.ts";

export const SELF_REPORT_BODIES = {
  explorer: '  \n{"role":"explorer","value":42}\n\t ',
  librarian: "\t42\n\n",
  fixer: " \nfixture free-format report\n  ",
} as const;
export const WITHOUT_DECLARATION = "\n resumed without declaration \n";

/** Real model tool calls/real children; all content originates from loopback fixtures. */
export async function exerciseSelfReports(options: {
  manager: TaskManager;
  managerOptions: ConstructorParameters<typeof TaskManager>[0];
  model: string;
  root: string;
  ownTask: (id: string) => void;
  pass: (name: string) => void;
}): Promise<void> {
  const { manager, managerOptions, model, root, ownTask, pass } = options;
  const ids: string[] = [];
  const declared = { delivery: "completed", verification: "not_run" };
  for (const role of ROLES) {
    const spawned = manager.spawn({ role, task: `SIGMA_SELF_REPORT_${role}: call self_report alone with delivery completed and verification not_run, then return the exact local fixture body.`,
      model, workspaceRoot: root, timeoutSeconds: 60 }, { allowedReadRoots: [root], allowedWriteRoots: [] });
    ownTask(spawned.task.taskId); ids.push(spawned.task.taskId);
    const result = await manager.awaitTerminal(spawned.task.taskId, AbortSignal.timeout(65_000));
    assert.equal(result?.task.status, "completed", result?.task.error);
    assert.equal(result?.report, SELF_REPORT_BODIES[role]);
    assert.deepEqual(result?.task.attempts.at(-1)?.selfReport, declared);
    assert.equal(readFileSync(result!.task.attempts.at(-1)!.reportPath!, "utf8"), SELF_REPORT_BODIES[role]);
    pass(`real ${role} self_report tool is accepted without changing the raw ${role === "explorer" ? "JSON" : role === "librarian" ? "integer" : "free-format"} report`);
  }
  const first = manager.get(ids[0])!, session = first.childSessionPath, originalArtifact = first.attempts[0].reportPath;
  const continued = await manager.revive({ taskId: ids[0], message: "SIGMA_SELF_REPORT_SKIP: return the next fixture body without calling any tools.", timeoutSeconds: 60 }, AbortSignal.timeout(65_000));
  assert.equal(continued.task.status, "completed", continued.task.error);
  assert.equal(continued.task.childSessionPath, session);
  assert.equal(continued.report, WITHOUT_DECLARATION);
  assert.equal(continued.task.attempts.at(-1)?.selfReport, undefined, "a previous turn's declaration cannot leak into a tool-free continuation");
  assert.equal(readFileSync(originalArtifact!, "utf8"), SELF_REPORT_BODIES.explorer);
  pass("real tool-free continuation drops the previous declaration while preserving the original attempt artifact");

  manager.releaseOwnership();
  const restored = new TaskManager(managerOptions);
  try {
    const collected = restored.harvest(ids);
    assert.deepEqual(collected.unfinished, []);
    for (const item of collected.items) {
      assert.equal(item.status, "completed");
      assert.equal(item.report, item.role === "explorer" ? WITHOUT_DECLARATION : SELF_REPORT_BODIES[item.role]);
      assert.deepEqual(item.selfReport, item.role === "explorer" ? undefined : declared);
      assert.deepEqual(restored.get(item.taskId)?.attempts.at(-1)?.selfReport, item.selfReport);
    }
    assert.equal(collected.items.length, 3);
    pass("real persisted task restore and harvest preserve raw reports and fresh optional declarations");
  } finally { restored.releaseOwnership(); }
}
