import assert from "node:assert/strict";
import { appendFile, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getCachedSessionForest, invalidateSessionIndex, linkSessionRows, loadSessionForest, sessionFileMatches, type SessionForest,
} from "../../runtime/modules/subagent/session-index.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";
import { tempDir, test } from "../temp-dir.ts";

const cwd = "/projects/current";
const timestamp = "2026-01-01T00:00:00.000Z";

function header(id: string, directory = cwd, parentSession?: string) {
  return { type: "session", id, timestamp, cwd: directory, parentSession };
}

function message(role: "user" | "assistant", content: string, at = timestamp) {
  return { type: "message", timestamp: at, message: { role, content } };
}

function jsonl(...entries: object[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function task(id: string, childSessionPath: string, parentSessionPath: string): TaskRecord {
  return {
    taskId: id, role: "explorer", taskTitle: id, prompt: "fixture", status: "running", parentSessionPath,
    parentCwd: cwd, createdAt: timestamp, updatedAt: timestamp, attemptNumber: 0, attempts: [],
    timeoutSeconds: 60, authorizedPaths: [], childSessionPath,
  };
}

function ids(forest: SessionForest | undefined): string[] | undefined {
  return forest?.rows.map((row) => row.id).sort();
}

test("relinking the surviving rows removes stale links and preserves orphan visibility", async () => {
  const dir = tempDir("sigma-relink-");
  const parentPath = join(dir, "parent.jsonl");
  await writeFile(parentPath, jsonl(header("parent")));
  await writeFile(join(dir, "child.jsonl"), jsonl(header("child", cwd, parentPath)));
  const forest = await loadSessionForest([], dir);
  const parent = forest.rows.find(row => row.id === "parent")!;
  const child = forest.rows.find(row => row.id === "child")!;
  assert.deepEqual(parent.children, [child]);
  assert.deepEqual(linkSessionRows([child]).roots, [child]);
  assert.equal(child.orphanedParent, true);
  assert.deepEqual(linkSessionRows([parent, child]).roots, [parent]);
  assert.equal(child.orphanedParent, false);
  assert.deepEqual(parent.children, [child]);
  linkSessionRows([parent]);
  assert.deepEqual(parent.children, []);
});

test("cold preview includes local and known child sessions without widening the scan scope", async () => {
  const dir = tempDir("sigma-index-preview-");
  const agentDir = join(dir, "agent");
  const local = join(agentDir, "sessions", "project");
  const other = join(agentDir, "sessions", "other");
  await mkdir(local, { recursive: true });
  await mkdir(other, { recursive: true });
  const currentPath = join(local, "current.jsonl");
  const childPath = join(other, "child.jsonl");
  const parentPath = join(other, "parent.jsonl");
  const unrelatedPath = join(other, "unrelated.jsonl");
  const foreignPath = join(dir, "outside.jsonl");
  const files = [currentPath, childPath, parentPath, unrelatedPath, foreignPath];
  await Promise.all([
    writeFile(currentPath, jsonl(header("current"))),
    writeFile(childPath, jsonl(header("child", "/projects/child", parentPath))),
    writeFile(parentPath, jsonl(header("parent", "/projects/other"))),
    writeFile(unrelatedPath, jsonl(header("unrelated", "/projects/other"))),
    writeFile(foreignPath, jsonl(header("foreign"))),
  ]);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const tasks = [task("known", childPath, parentPath), task("foreign", foreignPath, currentPath)];
    const previews: SessionForest[] = [];
    const full = await loadSessionForest(tasks, undefined, {
      directory: local, currentSessionPath: currentPath,
      publish: (forest) => {
        assert.equal(getCachedSessionForest(tasks), undefined, "a partial index cannot seed other pickers");
        previews.push(forest);
      },
    });
    assert.equal(previews.length, 1);
    const partial = previews[0];
    assert.deepEqual(ids(partial), ["child", "current", "parent"]);
    assert.equal(partial?.roots.find((row) => row.id === "parent")?.children[0]?.managedTask?.taskId, "known");
    assert.deepEqual(ids(full), ["child", "current", "parent", "unrelated"]);

    let flatPartial: SessionForest | undefined;
    const flat = await loadSessionForest(tasks, local, {
      directory: other, currentSessionPath: currentPath, publish: (forest) => { flatPartial = forest; },
    });
    assert.deepEqual(ids(flatPartial), ["current"]);
    assert.deepEqual(ids(flat), ["current"]);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionIndex(files);
  }
});

test("verified appends agree with full parsing, including UTF-8 and message activity", async () => {
  const dir = tempDir("sigma-index-append-");
  const path = join(dir, "session.jsonl");
  const filler = message("assistant", "x".repeat(70 * 1024));
  const latest = "2026-02-01T00:00:00.000Z";
  const initial = jsonl(header("session"), message("user", "原始首条"), filler);
  const extra = jsonl(message("assistant", "追加内容", latest), { type: "session_info", name: "New name" });
  try {
    await writeFile(path, initial);
    await loadSessionForest([], dir);
    await appendFile(path, extra);
    const grown = (await loadSessionForest([], dir)).rows[0];
    assert.equal(grown?.firstMessage, "原始首条");
    assert.equal(grown?.title, "New name");
    assert.equal(grown?.messageCount, 3);
    assert.equal(grown?.modified.toISOString(), latest);
    invalidateSessionIndex([path]);
    assert.deepEqual(grown, (await loadSessionForest([], dir)).rows[0]);

    // A larger file on the same inode is not necessarily an append.
    const before = await stat(path);
    const rewritten = initial.replace("原始首条", "改写首条") + extra + jsonl(message("assistant", "later"));
    await writeFile(path, rewritten);
    const after = await stat(path);
    assert.equal(after.ino, before.ino);
    assert.ok(after.size > before.size);
    const reparsed = (await loadSessionForest([], dir)).rows[0];
    assert.equal(reparsed?.firstMessage, "改写首条");
    assert.equal(reparsed?.messageCount, 4);
  } finally { invalidateSessionIndex([path]); }
});

test("truncation, unfinished lines and replacement files cannot reuse stale session metadata", async () => {
  const dir = tempDir("sigma-index-rewrite-");
  const path = join(dir, "session.jsonl");
  try {
    await writeFile(path, jsonl(header("session"), message("user", "original"), message("assistant", "old answer")));
    await loadSessionForest([], dir);
    const line = JSON.stringify(message("user", "previously unfinished"));
    await writeFile(path, jsonl(header("session")) + line.slice(0, -2));
    await loadSessionForest([], dir);
    await appendFile(path, `${line.slice(-2)}\n`);
    const before = (await loadSessionForest([], dir)).rows[0]!;
    assert.equal(before.firstMessage, "previously unfinished");
    assert.equal(before.messageCount, 1);
    assert.equal(await sessionFileMatches(before), true);

    const replacement = join(dir, "replacement.part");
    await writeFile(replacement, jsonl(header("replacement"), message("user", "new session")));
    await rename(replacement, path);
    assert.equal(await sessionFileMatches(before), false);
    assert.deepEqual(ids(await loadSessionForest([], dir)), ["replacement"]);
  } finally { invalidateSessionIndex([path]); }
});
