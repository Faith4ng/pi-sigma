import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { ChildTranscriptReader, findSessionFile, newestSessionFile, readTranscriptTail, TRANSCRIPT_TAIL_BYTES } from "../../runtime/sigma/transcript-reader.ts";
import { transcriptToolInFlightMs } from "../../runtime/modules/subagent/pane-runner.ts";
import { tempDir, test } from "../temp-dir.ts";
import { extractMessageText, matchesSessionHeader, SESSION_HEADER_BYTES, sessionCandidates, transcriptTail } from "../../runtime/sigma/transcript.ts";

const sessionId = "12345678-1234-1234-1234-123456789abc";
const header = () => JSON.stringify({ type: "session", id: sessionId }) + "\n";
const message = (text: string) => JSON.stringify({ type: "message", message: { role: "user", content: text } }) + "\n";
const write = (dir: string, name: string, content = header()) => {
  const path = join(dir, name);
  fs.writeFileSync(path, content);
  return path;
};

test("shared transcript parsing accepts UTF-8 BOM and CRLF but never trusts a filename or partial header", () => {
  const filename = sessionId + ".jsonl";
  assert.deepEqual(sessionCandidates(["old.jsonl", "meta.json", filename], sessionId), [[filename], ["old.jsonl"]]);
  const line = "\uFEFF" + header().trimEnd();
  assert.equal(matchesSessionHeader(Buffer.from(line + "\r\n"), sessionId), true);
  assert.equal(matchesSessionHeader(Buffer.from(line), "another"), false);
  assert.equal(matchesSessionHeader(Buffer.from(line + " ".repeat(SESSION_HEADER_BYTES)), sessionId), false);
  assert.equal(matchesSessionHeader(Buffer.from("not json\n" + line), sessionId), false);
  assert.equal(transcriptTail(Buffer.from("🙂\r\n中文").subarray(2), 2).toString(), "中文");
  assert.equal(extractMessageText({ content: [{ type: "text", text: "a" }, { type: "toolCall" }, { type: "text", text: "b" }] }), "a b");
});

test("stall fallback reads at most 64 KiB of a giant transcript and still detects its final tool call", (t) => {
  const dir = tempDir("pi-sigma-stall-tail-");
  const path = write(dir, "giant.jsonl");
  fs.truncateSync(path, 256 * 1024 * 1024);
  const startedAt = "2026-10-17T12:00:00.000Z";
  fs.appendFileSync(path, "\n" + JSON.stringify({ type: "message", timestamp: startedAt,
    message: { role: "assistant", content: [{ type: "toolCall", name: "run" }] } }) + "\n");
  const original = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", ((...args: any[]) => {
    const count = (original as any)(...args); bytes += count; return count;
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(transcriptToolInFlightMs(path), Date.parse(startedAt));
  assert.ok(bytes > 0 && bytes <= TRANSCRIPT_TAIL_BYTES, `read ${bytes} bytes`);
  fs.appendFileSync(path, JSON.stringify({ type: "message", message: { role: "toolResult", content: [] } }) + "\n");
  assert.equal(transcriptToolInFlightMs(path), undefined);
});

test("bounded tails discard truncated records and preserve UTF-8 without manufacturing tool evidence", () => {
  const dir = tempDir("pi-sigma-stall-tail-");
  const path = write(dir, "large.jsonl", header() + message("中文🙂".repeat(20_000)) + message("tail 中文🙂"));
  assert.equal(readTranscriptTail(path).length, 1);
  assert.equal(readTranscriptTail(path)[0].message.content, "tail 中文🙂");
  assert.equal(transcriptToolInFlightMs(path), undefined);
  fs.writeFileSync(path, "x".repeat(TRANSCRIPT_TAIL_BYTES * 2));
  assert.deepEqual(readTranscriptTail(path), []);
  fs.writeFileSync(path, "null\n[]\n{bad\n" + message("complete") + '{"type":');
  assert.equal(readTranscriptTail(path).length, 1);
});

test("session discovery reads bounded headers even for giant unrelated files", (t) => {
  const dir = tempDir("pi-sigma-transcript-");
  const unrelated = write(dir, "a-unrelated.jsonl", JSON.stringify({ type: "session", id: "unrelated" }) + "\n");
  fs.truncateSync(unrelated, 256 * 1024 * 1024);
  const matching = write(dir, "z-legacy-name.jsonl");
  const reads: number[] = [];
  const original = fs.readSync;
  t.mock.method(fs, "readSync", (...args: any[]) => {
    reads.push(args[3]);
    return (original as any)(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  try {
    assert.equal(findSessionFile(dir, sessionId), matching);
    assert.equal(newestSessionFile(dir, sessionId), matching);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(reads.length >= 4);
  assert.ok(reads.every((length) => length <= 64 * 1024));
});

test("id-bearing candidates avoid even opening unrelated transcripts", (t) => {
  const dir = tempDir("pi-sigma-transcript-");
  write(dir, "a-unrelated.jsonl", "bad\n");
  const matching = write(dir, `z-${sessionId}.jsonl`);
  const original = fs.openSync;
  const opened: string[] = [];
  t.mock.method(fs, "openSync", (...args: any[]) => {
    opened.push(String(args[0]));
    return (original as any)(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(findSessionFile(dir, sessionId), matching);
  assert.equal(newestSessionFile(dir, sessionId), matching);
  assert.deepEqual(opened, [matching, matching]);
});

test("a header beyond the limit and malformed candidates fall back safely", () => {
  const dir = tempDir("pi-sigma-transcript-");
  write(dir, `a-${sessionId}.jsonl`, "x".repeat(128 * 1024) + "\n");
  write(dir, `b-${sessionId}.jsonl`, "{broken\n");
  const matching = write(dir, "legacy.jsonl");
  assert.equal(findSessionFile(dir, sessionId), matching);
  assert.equal(newestSessionFile(dir, sessionId), matching);
});

test("known paths do not rescan the directory or reread historical bytes while unchanged", async (t) => {
  const dir = tempDir("pi-sigma-transcript-");
  const path = write(dir, `${sessionId}.jsonl`, header() + message("first"));
  const reader = new ChildTranscriptReader(dir, sessionId, path);
  const originalOpen = fsPromises.open;
  const positions: number[] = [];
  t.mock.method(fsPromises, "open", async (...args: any[]) => {
    const file = await (originalOpen as any)(...args);
    const originalRead = file.read.bind(file);
    t.mock.method(file, "read", (...readArgs: any[]) => {
      positions.push(readArgs[3]);
      return originalRead(...readArgs);
    });
    return file;
  });
  const scans = t.mock.method(fs, "readdirSync", fs.readdirSync);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const first = await reader.read();
  assert.equal(first.entries.length, 2);
  const readCount = positions.length;
  await reader.read();
  await reader.read();
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(positions.length, readCount);
  const priorSize = fs.statSync(path).size;
  fs.appendFileSync(path, message("second"));
  const appended = await reader.read();
  assert.equal(appended.entries.length, 3);
  assert.equal(first.entries.length, 2, "earlier results are stable snapshots");
  assert.ok(positions.slice(readCount).every((position) => position >= priorSize - 64));
  assert.equal(scans.mock.callCount(), 0);
});

test("byte-incremental reads preserve half JSON records and split UTF-8 characters", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const path = write(dir, `${sessionId}.jsonl`);
  const reader = new ChildTranscriptReader(dir, sessionId);
  assert.equal((await reader.read()).entries.length, 1);
  const bytes = Buffer.from(message("前缀🙂中文后缀"));
  const split = bytes.indexOf(Buffer.from("🙂")) + 2;
  fs.appendFileSync(path, bytes.subarray(0, split));
  assert.equal((await reader.read()).entries.length, 1);
  fs.appendFileSync(path, bytes.subarray(split, bytes.length - 1));
  assert.equal((await reader.read()).entries.length, 1, "JSON without its newline remains pending");
  fs.appendFileSync(path, bytes.subarray(-1));
  const result = await reader.read();
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[1].message.content, "前缀🙂中文后缀");
});

test("large records cross chunk boundaries and malformed complete records are skipped", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const long = "中文🙂".repeat(30_000);
  const path = write(dir, `${sessionId}.jsonl`, header() + message(long) + "{bad}\nnull\n[]\n" + message("last"));
  const result = await new ChildTranscriptReader(dir, sessionId, path).read();
  assert.equal(result.entries.length, 3);
  assert.equal(result.entries[1].message.content, long);
  assert.equal(result.entries[2].message.content, "last");
});

test("concurrent readers serialize their offsets instead of consuming records twice", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const path = write(dir, `${sessionId}.jsonl`, header() + message("large".repeat(50_000)));
  const reader = new ChildTranscriptReader(dir, sessionId, path);
  const results = await Promise.all([reader.read(), reader.read(), reader.read()]);
  assert.ok(results.every((result) => result.entries.length === 2));
  fs.appendFileSync(path, message("appended"));
  const appended = await Promise.all([reader.read(), reader.read()]);
  assert.ok(appended.every((result) => result.entries.length === 3));
});

test("truncate and inode replacement rebuild entries and discard an unfinished old tail", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const path = write(dir, `${sessionId}.jsonl`, header() + message("old") + '{"type":');
  const reader = new ChildTranscriptReader(dir, sessionId, path);
  assert.equal((await reader.read()).entries.length, 2);
  fs.writeFileSync(path, header());
  assert.equal((await reader.read()).entries.length, 1);
  fs.appendFileSync(path, message("new"));
  assert.equal((await reader.read()).entries[1].message.content, "new");
  const replacement = write(dir, "replacement.tmp", header() + message("replaced"));
  fs.renameSync(replacement, path);
  const result = await reader.read();
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[1].message.content, "replaced");
});

test("truncate followed by a larger rewrite rebuilds instead of treating it as an append", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const path = write(dir, `${sessionId}.jsonl`, header() + message("old"));
  const reader = new ChildTranscriptReader(dir, sessionId, path);
  await reader.read();
  fs.writeFileSync(path, header() + message("a much longer rewritten record"));
  const result = await reader.read();
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[1].message.content, "a much longer rewritten record");
});

test("a resumed session switches to its new id-bearing file after a directory change", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const first = write(dir, `a-${sessionId}.jsonl`, header() + message("first"));
  fs.utimesSync(first, 1000, 1000);
  const reader = new ChildTranscriptReader(dir, sessionId, first);
  await reader.read();
  const resumed = write(dir, `b-${sessionId}.jsonl`, header() + message("resumed"));
  fs.utimesSync(dir, 2000, 2000);
  const result = await reader.read();
  assert.equal(result.path, resumed);
  assert.equal(result.entries[1].message.content, "resumed");
});

test("same-tick directory additions are discovered by the low-frequency fallback", async (t) => {
  const dir = tempDir("pi-sigma-transcript-");
  const first = write(dir, `a-${sessionId}.jsonl`, header() + message("first"));
  fs.utimesSync(first, 1000, 1000);
  const reader = new ChildTranscriptReader(dir, sessionId, first);
  const original = fs.statSync;
  const originalDirStat = fs.statSync(dir, { bigint: true });
  t.mock.method(fs, "statSync", (...args: any[]) => String(args[0]) === dir
    ? originalDirStat : (original as any)(...args));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await reader.read();
  const resumed = write(dir, `b-${sessionId}.jsonl`, header() + message("resumed"));
  // Freeze directory metadata to reproduce files created within one FS tick.
  t.mock.method(performance, "now", () => 1_000_000);
  const result = await reader.read();
  assert.equal(result.path, resumed);
  assert.equal(result.entries[1].message.content, "resumed");
});

test("invalid initial or preferred paths fall back to a valid transcript", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const broken = write(dir, `broken-${sessionId}.jsonl`, "{broken\n");
  const valid = write(dir, `valid-${sessionId}.jsonl`, header() + message("valid"));
  const reader = new ChildTranscriptReader(dir, sessionId, broken);
  assert.equal((await reader.read()).path, valid);
  const other = write(dir, "wrong-session.jsonl", '{"type":"session","id":"another"}\n');
  assert.equal((await reader.read(other)).path, valid);
});

test("a new preferred path wins immediately even when an old cached file has a later mtime", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const old = write(dir, `a-${sessionId}.jsonl`, header() + message("cached"));
  const reader = new ChildTranscriptReader(dir, sessionId, old);
  await reader.read();
  const preferred = write(dir, `b-${sessionId}.jsonl`, header() + message("preferred"));
  fs.utimesSync(preferred, 1000, 1000);
  fs.utimesSync(dir, 2000, 2000);
  const result = await reader.read(preferred);
  assert.equal(result.path, preferred);
  assert.equal(result.entries[1].message.content, "preferred");
});

test("a stale repeated launch-path hint does not undo discovery of a resumed file", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const old = write(dir, `a-${sessionId}.jsonl`, header() + message("launch"));
  fs.utimesSync(old, 1000, 1000);
  const reader = new ChildTranscriptReader(dir, sessionId, old);
  await reader.read(old);
  const resumed = write(dir, `b-${sessionId}.jsonl`, header() + message("resumed"));
  fs.utimesSync(dir, 2000, 2000);
  assert.equal((await reader.read(old)).path, resumed);
  assert.equal((await reader.read(old)).path, resumed);
});

test("missing paths recover when a transcript becomes available", async () => {
  const dir = tempDir("pi-sigma-transcript-");
  const reader = new ChildTranscriptReader(dir, sessionId, join(dir, "missing.jsonl"));
  assert.deepEqual(await reader.read(), { path: undefined, entries: [] });
  const path = write(dir, `${sessionId}.jsonl`, header() + message("available"));
  assert.equal((await reader.read()).path, path);
});
