import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import registerPiSigma from "../../runtime/main.ts";
import { hostState } from "../../runtime/sigma/host-runtime.ts";
import { currentSettings } from "../../runtime/sigma/settings.ts";
import { openLiveViewer, SigmaLiveViewer } from "../../runtime/modules/subagent/live-viewer.ts";
import { StateStore } from "../../runtime/modules/subagent/storage.ts";
import { deliveredReportRounds, reportRoundKey } from "../../runtime/modules/subagent/result-delivery.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";
import { tempDir, test } from "../temp-dir.ts";

// Sending is deliberately separate from persistence: Pi's sendMessage returns
// void, and a queued steer can still be lost before reaching the session file.
function api() {
  const handlers = new Map<string, Function[]>(), tools = new Map<string, any>();
  const messages: any[] = [];
  const pi: any = {
    events: { on() {} },
    on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {}, appendEntry() {}, getSessionName: () => "fixture",
    sendMessage(message: any) { messages.push(message); },
  };
  return { pi, messages, tools,
    async emit(name: string, event: any, ctx?: any) { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); },
  };
}

function fixture(t: Parameters<Parameters<typeof test>[1]>[0], overrides: Partial<TaskRecord> = {}) {
  const root = tempDir("sigma-result-delivery-"), parent = join(root, "parent.jsonl");
  const previous = new Map(["HERDR_ENV", "HERDR_SOCKET_PATH", "PI_SIGMA_TMP_ROOT"].map((key) => [key, process.env[key]]));
  process.env.HERDR_ENV = "0"; delete process.env.HERDR_SOCKET_PATH; process.env.PI_SIGMA_TMP_ROOT = root;
  const store = new StateStore(root), reportPath = join(root, "report.md");
  writeFileSync(reportPath, "preserved report");
  const now = new Date().toISOString();
  const task: TaskRecord = { taskId: "delivery-task", parentSessionPath: parent, parentCwd: root, role: "explorer",
    taskTitle: "fixture", prompt: "fixture", status: "completed", createdAt: now, updatedAt: now, finishedAt: now,
    attemptNumber: 0, attempts: [], timeoutSeconds: 60, authorizedPaths: [], reconciled: false, reportPath, ...overrides };
  store.upsert(task);
  const session = SessionManager.open(parent, root, root);
  session.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
  const ctx: any = { cwd: root, hasUI: false, ui: { notify() {}, setStatus() {} }, sessionManager: session };
  const runtimes = hostState(`runtimes:${join(import.meta.dirname, "../..", "runtime")}`, () => new Map<string, any>());
  let extension: ReturnType<typeof api> | undefined;
  const release = () => {
    const runtime = runtimes.get(parent);
    runtime?.manager.disposeWatch(); runtime?.manager.releaseOwnership(); runtimes.delete(parent);
  };
  const persist = (message: any) => ctx.sessionManager.appendCustomMessageEntry(
    message.customType, message.content, message.display, message.details,
  );
  t.after(async () => {
    try {
      await extension?.emit("session_shutdown", { reason: "reload" }, ctx);
    } finally {
      release();
      for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      // The store hashes our random cwd into a separate system-temp directory.
      rmSync(store.dir, { recursive: true, force: true });
    }
  });
  return { root, parent, task, store, ctx, runtimes, persist,
    async start(cold = false) {
      await extension?.emit("session_shutdown", { reason: "reload" }, ctx);
      if (cold) {
        // Drop the supervisor and all process-local delivery state. Reopen the
        // actual JSONL file; do not reuse the old SessionManager's entries.
        release(); ctx.sessionManager = SessionManager.open(parent, root, root);
      }
      extension = api(); registerPiSigma(extension.pi);
      await extension.emit("session_start", {}, ctx); await nextTurn();
      return extension;
    },
  };
}

test("push, status and explicit collect describe the same resumed attempt and its declaration", async (t) => {
  const h = fixture(t, {
    model: "provider/pinned", attemptNumber: 2, reviveCount: 1, startedAt: "2026-01-01T00:00:00Z",
    revivedFrom: { taskId: "delivery-task", attemptId: "old", reason: "continue" },
    attempts: [{ attemptId: "old", sessionId: "session", status: "completed" }, {
      attemptId: "new", sessionId: "session", status: "completed",
      startedAt: "2026-01-01T02:00:00Z", finishedAt: "2026-01-01T02:00:12Z",
      selfReport: { delivery: "partial", verification: "not_run" },
    }],
  });
  const extension = await h.start();
  const read = (params: object) => extension.tools.get("subagent_status").execute("tool", params, undefined, undefined, h.ctx);
  const status = await read({ taskId: h.task.taskId, includeReport: true });
  const collected = await read({ collect: [h.task.taskId] });
  for (const body of [extension.messages[0].content, status.content[0].text, collected.content[0].text]) {
    for (const field of ["model: provider/pinned", "attempt: 2", "revives: 1", "elapsed_seconds: 12",
      "delivery_self_report: partial", "verification_self_report: not_run", "preserved report"]) {
      assert.ok(body.includes(field), `missing ${field} in ${body}`);
    }
  }
});

test("a revive that ended before a new attempt cannot reissue the previous declaration", async (t) => {
  const h = fixture(t, {
    status: "failed", reviveCount: 1, revivedFrom: { taskId: "delivery-task", attemptId: "old", reason: "resume" },
    attempts: [{ attemptId: "old", sessionId: "session", status: "completed",
      selfReport: { delivery: "completed", verification: "passed" } }],
  });
  const extension = await h.start();
  const status = extension.tools.get("subagent_status");
  for (const params of [{ taskId: h.task.taskId, includeReport: true }, { collect: [h.task.taskId] }]) {
    const result = await status.execute("tool", params, undefined, undefined, h.ctx);
    assert.match(result.content[0].text, /delivery_self_report: unknown/);
  }
  assert.match(extension.messages[0].content, /verification_self_report: unknown/);
});

test("a new attempt without a start time cannot borrow the first round's clock", async (t) => {
  const h = fixture(t, {
    startedAt: "2026-01-01T00:00:00Z",
    attempts: [{ attemptId: "old", sessionId: "session", status: "completed", startedAt: "2026-01-01T00:00:00Z" }],
  });
  await h.start();
  const manager = h.runtimes.get(h.parent).manager;
  const task = manager.get(h.task.taskId);
  task.status = "starting";
  task.finishedAt = undefined;
  task.revivedFrom = { taskId: task.taskId, attemptId: "old", reason: "resume" };
  task.attempts.push({ attemptId: "new", sessionId: "session", status: "starting" });
  const now = Date.parse("2026-01-01T02:00:12Z");
  assert.equal(manager.status(task.taskId).elapsedSeconds, undefined);
  assert.equal(manager.board(now).active[0].activeForSeconds, 0);
  task.revivedFrom = undefined; // A fresh automatic retry has the same rule.
  assert.equal(manager.status(task.taskId).elapsedSeconds, undefined);
  task.attempts.at(-1).startedAt = "2026-01-01T02:00:00Z";
  assert.equal(manager.board(now).active[0].activeForSeconds, 12);
});

test("/live list and transcript read the configured limit and time only this attempt", async (t) => {
  const h = fixture(t, {
    model: "provider/pinned",
    attemptNumber: 2, reviveCount: 1, startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T02:00:12Z",
    attempts: [{ attemptId: "new", sessionId: "session", status: "completed",
      startedAt: "2026-01-01T02:00:00Z", finishedAt: "2026-01-01T02:00:12Z" }],
  });
  await h.start();
  const { limits } = currentSettings();
  const original = limits.maxRevives;
  t.after(() => { limits.maxRevives = original; });
  limits.maxRevives = 5;
  const notices: string[] = [];
  await openLiveViewer({ ...h.ctx, ui: { notify(text: string) { notices.push(text); } } }, h.runtimes.get(h.parent).manager);
  assert.match(notices.at(-1)!, /Provider: provider\nModel: pinned\nAttempt: 2 · Revives: 1\/5\nElapsed: 00m 12s/);
  for (const taskId of [undefined, h.task.taskId]) {
    const viewer = new SigmaLiveViewer({
      taskId, manager: h.runtimes.get(h.parent).manager, theme: { fg: (_: string, s: string) => s },
      keybindings: {} as never, tui: { requestRender() {} }, done() {},
      transcriptReader: { async read() { return { text: "", truncated: false }; } },
    });
    try {
      const rendered = viewer.render(250).join("\n");
      assert.match(rendered, taskId ? /Provider: provider · Model: pinned/ : /provider\/pinned/);
      assert.match(rendered, /attempt 2/i);
      assert.match(rendered, /revived 1\/5/i);
      assert.match(rendered, /00m 12s/);
      assert.doesNotMatch(rendered, /2h 00m/);
    } finally { viewer.dispose(); }
  }
});

test("cold restore uses historical sigma_result details without an envelope or new acknowledgement field", async (t) => {
  const h = fixture(t);
  h.persist({ customType: "sigma_result", content: "legacy report card", display: true,
    details: { taskId: h.task.taskId, parentSessionPath: h.parent, status: "completed", report: "preserved report" } });
  const extension = await h.start(true);
  assert.equal(extension.messages.length, 0, "an already persisted report must not be injected again");
  assert.equal(h.runtimes.get(h.parent).manager.list().length, 1, "delivery dedupe does not clear the board");
  assert.equal(h.store.load().tasks[h.task.taskId].reconciled, false, "automatic delivery does not consume the board report");
});

test("reload restores a persisted receipt even if the in-memory delivery cache was lost", async (t) => {
  const h = fixture(t), first = await h.start();
  assert.equal(first.messages.length, 1);
  h.persist(first.messages[0]);
  h.runtimes.get(h.parent).delivered.clear();
  const second = await h.start();
  assert.equal(second.messages.length, 0);
});

test("sendMessage returning void is not durable delivery; cold restore resends only until the report lands", async (t) => {
  const h = fixture(t), first = await h.start();
  assert.equal(first.messages.length, 1);
  assert.equal(h.ctx.sessionManager.getEntries().filter((entry: any) => entry.customType === "sigma_result").length, 0);
  const pendingReload = await h.start();
  assert.equal(pendingReload.messages.length, 0, "warm reload preserves in-process queued-send suppression");
  const second = await h.start(true);
  assert.equal(second.messages.length, 1, "a send without a persisted receipt must be recoverable");
  h.persist(second.messages[0]);
  const third = await h.start(true);
  assert.equal(third.messages.length, 0);
});

test("an old round's receipt does not swallow a resumed round, whose own receipt survives cold restore", async (t) => {
  const h = fixture(t, { reviveCount: 1 });
  h.persist({ customType: "sigma_result", content: "first round", display: true,
    details: { taskId: h.task.taskId, parentSessionPath: h.parent, reviveCount: 0 } });
  const extension = await h.start(true);
  assert.equal(extension.messages.length, 1);
  assert.equal(extension.messages[0].details.reviveCount, 1);
  h.persist(extension.messages[0]);
  assert.equal((await h.start(true)).messages.length, 0);
});

test("copied receipts owned by another parent session cannot suppress this session's report", async (t) => {
  const h = fixture(t);
  h.persist({ customType: "sigma_result", content: "foreign report", display: true,
    details: { taskId: h.task.taskId, parentSessionPath: join(h.root, "other-parent.jsonl"), reviveCount: 0 } });
  assert.equal((await h.start(true)).messages.length, 1);
});

test("manually consumed terminal reports stay consumed across cold restore", async (t) => {
  const h = fixture(t, { reconciled: true, reconciledAt: new Date().toISOString() });
  assert.equal((await h.start(true)).messages.length, 0);
});

test("a status read consumes only its current terminal round, not a future resumed round", async (t) => {
  const h = fixture(t), extension = await h.start();
  await extension.tools.get("subagent_status").execute("tool", { taskId: h.task.taskId, includeReport: true }, undefined, undefined, h.ctx);
  // Model the persisted terminal metadata from a later successful resume. This
  // test exercises delivery, not child execution or the revive state machine.
  const task = h.runtimes.get(h.parent).manager.get(h.task.taskId);
  task.reviveCount = 1; task.reconciled = false; delete task.reconciledAt; h.store.upsert(task);
  await extension.emit("session_start", {}, h.ctx); await nextTurn();
  assert.equal(extension.messages.length, 2, "the old includeReport call cannot suppress a later round");
  assert.equal(extension.messages[1].details.reviveCount, 1);
});

test("compaction cannot turn an old delivered report into an undelivered one", async (t) => {
  const h = fixture(t), first = await h.start();
  h.persist(first.messages[0]);
  const kept = h.ctx.sessionManager.appendMessage({ role: "user", content: "next turn", timestamp: Date.now() });
  h.ctx.sessionManager.appendCompaction("fixture summary", kept, 100);
  assert.equal(h.ctx.sessionManager.buildSessionContext().messages.some((message: any) => message.customType === "sigma_result"), false);
  assert.equal((await h.start(true)).messages.length, 0);
});

test("delivery is once per parent session, not once per history branch", async (t) => {
  const h = fixture(t), first = await h.start();
  const rootId = h.ctx.sessionManager.getEntries()[0].id;
  h.persist(first.messages[0]);
  h.ctx.sessionManager.branch(rootId);
  h.ctx.sessionManager.appendMessage({ role: "user", content: "other branch", timestamp: Date.now() });
  assert.equal(h.ctx.sessionManager.getBranch().some((entry: any) => entry.customType === "sigma_result"), false);
  assert.equal((await h.start(true)).messages.length, 0);
});

test("receipt recovery ignores unrelated entries, malformed metadata and report-body imitations", () => {
  const parent = "/tmp/receipt-parent.jsonl", details = { taskId: "task", parentSessionPath: parent, reviveCount: 0 };
  const receipt = (data: unknown) => ({ type: "custom_message", customType: "sigma_result", details: data });
  const entries: unknown[] = [null, 1, "sigma_result", {}, [], receipt(undefined), receipt(null), receipt([]),
    ...["sigma_stalled", "sigma_interrupted", "other"].map((customType) => ({ ...receipt(details), customType })),
    { ...receipt(details), type: "custom" }, { ...receipt(details), type: "message" },
    ...[undefined, null, "", " ", 1].map((taskId) => receipt({ ...details, taskId })),
    ...[undefined, null, "", " ", 1, "/tmp/foreign-parent.jsonl"].map((parentSessionPath) => receipt({ ...details, parentSessionPath })),
    ...[null, "0", -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((reviveCount) => receipt({ ...details, reviveCount })),
    { type: "custom_message", customType: "sigma_result", content: JSON.stringify(details) },
  ];
  assert.deepEqual([...deliveredReportRounds(entries, parent)], []);
});

test("receipt keys normalize owner paths, deduplicate copies and distinguish resume rounds", () => {
  const details = { taskId: "task", parentSessionPath: "/tmp/receipt-parent.jsonl" };
  const receipt = (data: unknown) => ({ type: "custom_message", customType: "sigma_result", details: data });
  const entries = [receipt(details), receipt({ ...details, reviveCount: 0 }), receipt({ ...details, reviveCount: 1 }),
    receipt({ ...details, parentSessionPath: "/tmp/nested/../receipt-parent.jsonl" })];
  assert.deepEqual([...deliveredReportRounds(entries, details.parentSessionPath)], [reportRoundKey("task"), reportRoundKey("task", 1)]);
});
