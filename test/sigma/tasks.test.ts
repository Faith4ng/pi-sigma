import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerTasksCommand, type TaskSource } from "../../runtime/sigma/tasks.ts";

function tasks(...sources: TaskSource[]) {
  let run: (args: string, ctx: ExtensionCommandContext) => void | Promise<void>;
  registerTasksCommand({ registerCommand(name, command) {
    assert.equal(name, "tasks");
    run = command.handler;
  } }, ...sources);
  return (ctx: unknown) => run("", ctx as ExtensionCommandContext);
}

test("/tasks preserves source order and invokes only the selected module action", async () => {
  const selected: string[] = [];
  const run = tasks(
    (_, rows) => rows.set("child", () => { selected.push("child"); }),
    (_, rows) => {
      rows.set("build", () => { selected.push("build"); });
      rows.set("job", async () => { selected.push("job"); });
    },
  );
  await run({
    sessionManager: { getSessionFile: () => "fixture.jsonl" },
    ui: { select: async (_title: string, labels: string[]) => {
      assert.deepEqual(labels, ["child", "build", "job"]);
      return "job";
    } },
  });
  assert.deepEqual(selected, ["job"]);
});

test("/tasks does not query any module for an in-memory parent", async () => {
  const run = tasks(() => assert.fail("unexpected task lookup"));
  const notices: string[] = [];
  await run({
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (text: string) => notices.push(text) },
  });
  assert.deepEqual(notices, ["No persisted Pi Sigma parent session"]);
});
