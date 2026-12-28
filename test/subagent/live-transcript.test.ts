import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { LiveTranscriptReader, LIVE_TRANSCRIPT_BYTES, liveTaskSessionPath } from "../../runtime/modules/subagent/live-transcript.ts";
import { MAX_LIVE_DISPLAY_LINES, SigmaLiveViewer, parseTranscriptLines, readTranscript } from "../../runtime/modules/subagent/live-viewer.ts";
import { test, tempDir } from "../temp-dir.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";

const message = (text: string) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
const task = (id: string, path?: string, sessionId = id): TaskRecord => ({ taskId: id, taskTitle: id, role: "explorer", status: "running",
  prompt: "fixture", updatedAt: "2026-10-17T00:00:00Z", attempts: [{ attemptId: id, sessionId, sessionPath: path }] } as TaskRecord);
const header = (id: string) => JSON.stringify({ type: "session", id }) + "\n";

function mockFs(t: Parameters<Parameters<typeof test>[1]>[0]): void {
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test("live display reads at most 2 MiB asynchronously and does not reread unchanged history", async (t) => {
  const dir = tempDir("sigma-live-tail-");
  const path = join(dir, "large.jsonl"); fs.writeFileSync(path, header("child"));
  fs.truncateSync(path, 256 * 1024 * 1024);
  fs.appendFileSync(path, "\n" + message("latest 中文🙂"));
  const originalOpen = fsp.open;
  let bytes = 0;
  t.mock.method(fsp, "open", async (...args: any[]) => {
    const handle = await (originalOpen as any)(...args);
    const originalRead = handle.read.bind(handle);
    handle.read = async (...readArgs: any[]) => { const result = await originalRead(...readArgs); bytes += result.bytesRead; return result; };
    return handle;
  });
  mockFs(t);
  const reader = new LiveTranscriptReader(dir);
  const first = await reader.read(task("child", path));
  assert.equal(first.truncated, true);
  assert.deepEqual(parseTranscriptLines(first.text), ["child latest 中文🙂"]);
  assert.ok(bytes > 0 && bytes <= LIVE_TRANSCRIPT_BYTES, `read ${bytes} bytes`);
  const consumed = bytes;
  assert.equal(await reader.read(task("child", path)), first, "unchanged files reuse the snapshot object and parsed UI lines");
  assert.equal(bytes, consumed);
  assert.match((await readTranscript(path)).join("\n"), /limited to the last 2 MiB/);
});

test("partial JSON and split UTF-8 never manufacture a live message; append and replacement recover", async () => {
  const dir = tempDir("sigma-live-append-"); const path = join(dir, "child.jsonl");
  const reader = new LiveTranscriptReader(dir);
  const full = Buffer.from(message("中文🙂"));
  const split = full.indexOf(Buffer.from("中")) + 1;
  fs.writeFileSync(path, Buffer.concat([Buffer.from(header("child")), full.subarray(0, split)]));
  assert.deepEqual(parseTranscriptLines((await reader.readPath(path)).text), []);
  fs.appendFileSync(path, full.subarray(split));
  assert.deepEqual(parseTranscriptLines((await reader.readPath(path)).text), ["child 中文🙂"]);
  fs.writeFileSync(path, header("child") + message("replacement"));
  assert.deepEqual(parseTranscriptLines((await reader.readPath(path)).text), ["child replacement"]);
  fs.renameSync(path, join(dir, "old.jsonl")); fs.writeFileSync(path, header("child") + message("new inode"));
  assert.deepEqual(parseTranscriptLines((await reader.readPath(path)).text), ["child new inode"]);
});

test("an oversized single record is explicitly truncated rather than parsed as a partial message", async () => {
  const dir = tempDir("sigma-live-record-"); const path = join(dir, "child.jsonl");
  fs.writeFileSync(path, header("child") + message("x".repeat(LIVE_TRANSCRIPT_BYTES + 100)));
  const displayed = await readTranscript(path);
  assert.equal(displayed.length, 1);
  assert.match(displayed[0], /limited to the last 2 MiB/);
});

test("known current paths bypass directory scans; async discovery prefers the latest attempt over a previous sibling", async (t) => {
  const dir = tempDir("sigma-live-discovery-");
  const old = join(dir, "old.jsonl"), current = join(dir, "timestamp-newchild.jsonl");
  fs.writeFileSync(old, header("old")); fs.writeFileSync(current, header("newchild"));
  const originalReadDir = fsp.readdir; let scans = 0;
  t.mock.method(fsp, "readdir", (...args: any[]) => { scans++; return (originalReadDir as any)(...args); }); mockFs(t);
  assert.equal(await liveTaskSessionPath(task("a", current), dir), current);
  assert.equal(scans, 0);
  const target = task("a", undefined, "newchild"); target.childSessionPath = old;
  assert.equal(await liveTaskSessionPath(target, dir), current);
  assert.equal(scans, 1);
});

test("an old sibling fallback is not cached as the current attempt when its new file appears later", async () => {
  const dir = tempDir("sigma-live-sibling-"); const old = join(dir, "old.jsonl");
  fs.writeFileSync(old, header("old"));
  const target = task("a", undefined, "newchild"); target.childSessionPath = old;
  const reader = new LiveTranscriptReader(dir);
  assert.equal((await reader.read(target)).path, old);
  const current = join(dir, "timestamp-newchild.jsonl"); fs.writeFileSync(current, header("newchild"));
  // The discovery throttle is private bookkeeping, not a fake timer or injected body.
  (reader as any).selection.nextDiscovery = 0;
  assert.equal((await reader.read(target)).path, current);
});

test("live parsing is recent-message bounded, ignores JSON scalars and bounds rendered newline fanout", () => {
  const records = message("old") + "null\n[]\ntrue\n{bad\n" + message("new");
  assert.deepEqual(parseTranscriptLines(records, 1), ["child new"]);
  assert.deepEqual(parseTranscriptLines(records, 2), ["child old", "child new"]);
  const display = parseTranscriptLines(message("\n".repeat(5500) + "tail"));
  assert.ok(display.length <= MAX_LIVE_DISPLAY_LINES + 1);
  assert.match(display[0], /omitted older rendered lines/);
  assert.equal(display.at(-1), "child tail");
});

function viewer(tasks: TaskRecord[], read: (task: TaskRecord) => Promise<any>) {
  let renders = 0, closed = 0;
  const instance = new SigmaLiveViewer({ manager: { getSessionDir: () => "/nonexistent", list: () => tasks, reusable: () => false } as any,
    theme: { fg: (_color: string, value: string) => value }, keybindings: { matches: () => false } as any,
    tui: { requestRender: () => { renders++; } }, done: () => { closed++; }, transcriptReader: { read } });
  return { instance, renders: () => renders, closed: () => closed };
}

test("slow live I/O coalesces refreshes, never blocks render/input, and a previous selection cannot overwrite the new one", async (t) => {
  const tasks = [task("a"), task("b")];
  const pending: Array<{ task: TaskRecord; resolve: (snapshot: any) => void }> = [];
  const h = viewer(tasks, (task) => new Promise((resolve) => pending.push({ task, resolve })));
  t.after(() => h.instance.dispose());
  h.instance.handleInput("\r"); // inspect first task without waiting for I/O
  for (let i = 0; i < 20; i++) (h.instance as any).refresh();
  assert.equal(pending.length, 1, "at most one read is in flight");
  assert.ok(h.instance.render(90).some((line) => line.includes("a")));
  h.instance.handleInput("\x1b"); h.instance.handleInput("\x1b[B"); h.instance.handleInput("\r");
  assert.equal(pending.length, 1, "the latest selection waits without queuing every refresh");
  pending[0].resolve({ path: "/a", text: message("STALE-A"), truncated: false });
  await nextTurn();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].task.taskId, "b");
  assert.doesNotMatch(h.instance.render(90).join("\n"), /STALE-A/);
  pending[1].resolve({ path: "/b", text: message("FRESH-B"), truncated: false });
  await nextTurn();
  assert.match(h.instance.render(90).join("\n"), /FRESH-B/);
  h.instance.handleInput("\x1b"); h.instance.handleInput("\x1b");
  assert.equal(h.closed(), 1);
});

test("closing the viewer during a pending read prevents late render callbacks", async (t) => {
  let complete!: (snapshot: any) => void;
  const h = viewer([task("a")], () => new Promise((resolve) => { complete = resolve; }));
  t.after(() => h.instance.dispose());
  h.instance.handleInput("\r");
  h.instance.dispose(); const renders = h.renders();
  complete({ path: "/a", text: message("late"), truncated: false });
  await nextTurn();
  assert.equal(h.renders(), renders);
});
