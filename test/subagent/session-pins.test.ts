import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  hoistPinnedRows,
  loadSessionPins,
  MAX_SESSION_PINS,
  saveSessionPins,
  withPin,
  withoutPin,
  type SessionPin,
} from "../../runtime/modules/subagent/session-pins.ts";
import type { SessionRow } from "../../runtime/modules/subagent/session-index.ts";
import { tempDir, test } from "../temp-dir.ts";

function pin(id: string, pinnedAt = `time-${id}`): SessionPin {
  return { id, pinnedAt };
}

function row(id: string): SessionRow {
  const path = `/sessions/${id}.jsonl`;
  return {
    path,
    resolvedPath: path,
    id,
    cwd: "/project",
    title: id,
    firstMessage: id,
    created: new Date(0),
    modified: new Date(0),
    messageCount: 1,
    children: [],
    orphanedParent: false,
  };
}

function ids(rows: readonly SessionRow[]): string[] {
  return rows.map((item) => item.id);
}

test("loadSessionPins returns an empty list without warnings for a missing file", () => {
  const filePath = join(tempDir("pi-sigma-pins-"), "missing.json");
  assert.deepEqual(loadSessionPins(filePath), { pins: [], warnings: [] });
});

test("loadSessionPins rejects malformed documents with a warning", async (t) => {
  const root = tempDir("pi-sigma-pins-");
  const cases: Array<[string, string]> = [
    ["bad-json", "{"],
    ["wrong-version", JSON.stringify({ version: 2, pins: [] })],
    ["non-array-pins", JSON.stringify({ version: 1, pins: {} })],
  ];
  for (const [name, content] of cases) {
    await t.test(name, () => {
      const filePath = join(root, `${name}.json`);
      writeFileSync(filePath, content);
      const loaded = loadSessionPins(filePath);
      assert.deepEqual(loaded.pins, []);
      assert.equal(loaded.warnings.length, 1);
      assert.ok(loaded.warnings[0]!.length > 0);
    });
  }
});

test("loadSessionPins skips invalid entries and keeps valid pins", () => {
  const filePath = join(tempDir("pi-sigma-pins-"), "pins.json");
  writeFileSync(filePath, JSON.stringify({
    version: 1,
    pins: [
      { id: 4, pinnedAt: "now" },
      { id: "", pinnedAt: "now" },
      { id: "missing-time" },
      { id: "valid", path: "/valid.jsonl", title: "Valid", pinnedAt: "later" },
    ],
  }));

  const loaded = loadSessionPins(filePath);
  assert.deepEqual(loaded.pins, [{ id: "valid", path: "/valid.jsonl", title: "Valid", pinnedAt: "later" }]);
  assert.equal(loaded.warnings.length, 3);
});

test("saveSessionPins and loadSessionPins round trip optional metadata", () => {
  const filePath = join(tempDir("pi-sigma-pins-"), "pins.json");
  const pins = [
    pin("minimal", "2026-01-01T00:00:00.000Z"),
    { id: "detailed", path: "/sessions/detailed.jsonl", title: "Detailed", pinnedAt: "2026-01-02T00:00:00.000Z" },
  ];
  saveSessionPins(pins, filePath);
  assert.deepEqual(loadSessionPins(filePath), { pins, warnings: [] });
});

test("withPin replaces an existing id and caps storage at the newest pins", () => {
  assert.deepEqual(withPin([pin("a", "old"), pin("b")], pin("a", "new")), [pin("b"), pin("a", "new")]);

  let pins: SessionPin[] = [];
  for (let index = 0; index < MAX_SESSION_PINS + 3; index += 1) {
    pins = withPin(pins, pin(`pin-${index}`));
  }
  assert.equal(pins.length, MAX_SESSION_PINS);
  assert.equal(pins[0]!.id, "pin-3");
  assert.equal(pins.at(-1)!.id, `pin-${MAX_SESSION_PINS + 2}`);
});

test("withoutPin removes only the requested id", () => {
  assert.deepEqual(withoutPin([pin("a"), pin("b"), pin("c")], "b"), [pin("a"), pin("c")]);
});

test("hoistPinnedRows moves a pinned root with its unfolded descendants", () => {
  const before = row("before");
  const root = row("root");
  const child = row("child");
  const grandchild = row("grandchild");
  const after = row("after");
  const rows = [before, root, child, grandchild, after];
  const depths = new Map([[before.resolvedPath, 0], [root.resolvedPath, 0], [child.resolvedPath, 1], [grandchild.resolvedPath, 2], [after.resolvedPath, 0]]);

  assert.deepEqual(ids(hoistPinnedRows(rows, depths, new Set([root.id]))), ["root", "child", "grandchild", "before", "after"]);
  assert.deepEqual(ids(rows), ["before", "root", "child", "grandchild", "after"]);
});

test("hoistPinnedRows moves a pinned child while leaving its parent in place", () => {
  const parent = row("parent");
  const sibling = row("sibling");
  const child = row("child");
  const after = row("after");
  const rows = [parent, sibling, child, after];
  const depths = new Map([[parent.resolvedPath, 0], [sibling.resolvedPath, 1], [child.resolvedPath, 1], [after.resolvedPath, 0]]);

  assert.deepEqual(ids(hoistPinnedRows(rows, depths, new Set([child.id]))), ["child", "parent", "sibling", "after"]);
});

test("hoistPinnedRows does not duplicate a pinned child inside a pinned parent unit", () => {
  const before = row("before");
  const parent = row("parent");
  const child = row("child");
  const after = row("after");
  const rows = [before, parent, child, after];
  const depths = new Map([[before.resolvedPath, 0], [parent.resolvedPath, 0], [child.resolvedPath, 1], [after.resolvedPath, 0]]);

  assert.deepEqual(ids(hoistPinnedRows(rows, depths, new Set([parent.id, child.id]))), ["parent", "child", "before", "after"]);
});

test("hoistPinnedRows treats rows independently without tree depths", () => {
  const parent = row("parent");
  const child = row("child");
  const pinned = row("pinned");
  assert.deepEqual(ids(hoistPinnedRows([parent, child, pinned], undefined, new Set([child.id]))), ["child", "parent", "pinned"]);
});

test("hoistPinnedRows leaves order unchanged for empty or unknown pin sets", () => {
  const rows = [row("a"), row("b")];
  assert.deepEqual(ids(hoistPinnedRows(rows, undefined, new Set())), ["a", "b"]);
  assert.deepEqual(ids(hoistPinnedRows(rows, undefined, new Set(["missing"]))), ["a", "b"]);
});
