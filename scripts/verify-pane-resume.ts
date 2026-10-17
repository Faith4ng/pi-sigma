/**
 * Does the pane backend really continue the same child session?
 * Step 1: a fresh explorer is told a number. Step 2: the same task is resumed
 * through manager.revive() (the path `subagent` + resume uses) and asked for it.
 *   node scripts/verify-pane-resume.ts
 *
 * Judging criteria (DESIGN-v2 §15 D17), all of them hard:
 *  - step 2 `status=completed` and its report contains the remembered number;
 *  - the transcript file is the *same* file (continued in place, not forked);
 *  - that file holds exactly **2** user messages: the original task and the one
 *    resume question. A third one means a prompt was re-sent, which is the
 *    failure mode D17's delivery discipline forbids (`DELIVERY_ROUNDS = 1`):
 *    an ambiguous probe must fail fast, never duplicate work.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { StateStore } from "../runtime/storage.ts";
import { TaskManager } from "../runtime/task-manager.ts";
import { Herdr, detectContext } from "../runtime/herdr.ts";
import { paneBackendAvailable, runPaneChild } from "../runtime/pane-runner.ts";

const root = join("/tmp", `sigma-resume-${randomUUID().slice(0, 8)}`);
const workspace = realpathSync(join(import.meta.dirname, ".."));
mkdirSync(join(root, "sessions"), { recursive: true });
mkdirSync(join(root, "state", "pi-sigma"), { recursive: true });
const parentSessionPath = join(root, "parent.jsonl");
writeFileSync(parentSessionPath, "{}\n", "utf8");

const gate = await paneBackendAvailable();
if (!gate.available) {
  console.error(`FAIL: no usable herdr environment (${gate.reason})`);
  process.exit(1);
}
const manager = new TaskManager({
  parentSessionPath,
  parentCwd: workspace,
  sessionDir: join(root, "sessions"),
  store: new StateStore(root),
  runChild: runPaneChild,
});
const signal = new AbortController().signal;
const options = { allowedReadRoots: ["/tmp"], allowedWriteRoots: [] };

/**
 * How many prompts the transcript actually received.
 *
 * `parsed` counts pi's `message`/`user` records (tool results are role
 * `toolResult`, so they never inflate this number); `raw` is the
 * `grep -c '"role":"user"'` equivalent over the file text. They must agree, and
 * the total is the delivery receipt for "we sent it exactly once".
 */
function userMessagesOf(sessionPath: string | undefined): { parsed: number; raw: number; path: string; texts: string[] } {
  if (!sessionPath || !existsSync(sessionPath)) return { parsed: -1, raw: -1, path: sessionPath ?? "<missing>", texts: [] };
  const text = readFileSync(sessionPath, "utf8");
  let parsed = 0;
  const texts: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === "message" && entry?.message?.role === "user") {
        parsed += 1;
        texts.push(JSON.stringify(entry.message.content).slice(0, 120));
      }
    } catch {
      /* a partially written tail line is normal while the child streams */
    }
  }
  return { parsed, raw: (text.match(/"role":"user"/g) ?? []).length, path: sessionPath, texts };
}

const first = manager.spawn(
  {
    role: "explorer",
    task: "记住这个数字：7。只回复 MEMORIZED，不要使用任何工具。",
    timeoutSeconds: 180,
  },
  options,
);
console.log("[tabs before step 2]", JSON.stringify(new Herdr(detectContext()).listTabs().map((t) => t.label)));
const settled = await manager.awaitTerminal(first.task.taskId, signal);
if (!settled || settled.task.status !== "completed") {
  console.error(`FAIL: first run did not complete (status=${settled?.task.status ?? "no terminal result"} error=${JSON.stringify(settled?.task.error ?? null)})`);
  console.error("report >>>\n" + (settled?.report ?? "").slice(0, 1200));
  process.exit(1);
}
const sessionOne = settled.task.childSessionPath;
const sizeOne = settled.task.attempts.at(-1)?.sessionId;
console.log(`[tabs after step 1]`, JSON.stringify(new Herdr(detectContext()).listTabs().map((t) => t.label)));
console.log(`[step 1] report=${JSON.stringify(settled.report.slice(0, 30))} session=${sessionOne}`);
const baseline = userMessagesOf(sessionOne);
console.log(`[step 1] transcript user messages parsed=${baseline.parsed} raw=${baseline.raw} (expected 1)`);
manager.reconcile(first.task.taskId);

const revived = await manager.revive(
  {
    taskId: first.task.taskId,
    message: "我刚才让你记住的是哪个数字？只回复那个数字，不要使用任何工具。",
    timeoutSeconds: 180,
  },
  signal,
  // ⚠ Previously this passed `options` (spawn permission roots) into the
  // `ReviveOptions` slot, where it type-checked only because the object had no
  // properties in common with the expected type. A resumed child inherits the
  // roots persisted on its task record, so the correct call is the two-argument
  // form — and this script was measuring the wrong thing until now.
);
const sessionTwo = revived.task.childSessionPath;
console.log(`[step 2] status=${revived.task.status}`);
console.log(`[step 2] error=${JSON.stringify(revived.task.error ?? null)}`);
console.log("[step 2] full report >>>");
console.log(revived.report);
console.log("<<< end report");
console.log(`[lineage] attempts=${revived.task.attempts.length} reviveCount=${revived.task.reviveCount ?? 0}`);
console.log(`[session] same file: ${sessionOne === sessionTwo} (${sessionTwo})`);
console.log(`[session id] preserved: ${sizeOne === revived.task.attempts.at(-1)?.sessionId}`);

const users = userMessagesOf(sessionTwo);
console.log(`[delivery receipt] ${users.path}`);
console.log(`[delivery receipt] user messages parsed=${users.parsed} raw=${users.raw} (expected 2: original task + resume question)`);
for (const [index, preview] of users.texts.entries()) console.log(`[delivery receipt]   user #${index + 1}: ${preview}`);
if (users.parsed !== users.raw) {
  console.error(`FAIL: parsed user count ${users.parsed} disagrees with the raw grep count ${users.raw}; the transcript probe is ambiguous`);
}

const sameFile = Boolean(sessionOne) && sessionOne === sessionTwo;
const ok =
  revived.task.status === "completed"
  && /\b7\b/.test(revived.report)
  && revived.task.attempts.length >= 2
  && sameFile
  && baseline.parsed === 1
  && users.parsed === 2
  && users.raw === 2;
console.log(`\n${ok ? "PASS" : "FAIL"} pane resume continues the same child session (one prompt per turn)`);

const herdr = new Herdr(detectContext());
for (const tab of herdr.listTabs().filter((entry) => /^[σ✓↺]/.test(entry.label ?? ""))) {
  herdr.owned.claimTab(tab.tab_id);
  try {
    herdr.closeTab(tab.tab_id);
  } catch {
    /* already gone */
  } finally {
    herdr.owned.releaseTab(tab.tab_id);
  }
}
process.exit(ok ? 0 : 1);
