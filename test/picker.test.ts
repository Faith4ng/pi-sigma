import assert from "node:assert/strict";
import { test } from "node:test";
import { SigmaSessionPicker } from "../runtime/picker.ts";
import type { SessionForest, SessionRow } from "../runtime/session-index.ts";

function row(path: string, cwd: string, title: string): SessionRow {
  return {
    path,
    resolvedPath: path,
    id: title,
    cwd,
    title,
    firstMessage: title,
    created: new Date(0),
    modified: new Date(0),
    messageCount: 1,
    children: [],
    orphanedParent: false,
  };
}

function childOf(parent: SessionRow, child: SessionRow): void {
  child.parentPath = parent.resolvedPath;
  parent.children.push(child);
}

function pickerFor(forest: SessionForest, cwd = "/projects/current"): SigmaSessionPicker {
  return new SigmaSessionPicker({
    cwd,
    load: async () => forest,
    rename: async () => {},
    deleteGroup: async () => [],
    done: () => {},
  }, {
    fg: (_color: string, text: string) => text,
  }, {
    matches: () => false,
  } as never, {
    requestRender: () => {},
  });
}

async function loadedRender(picker: SigmaSessionPicker): Promise<string> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return picker.render(160).join("\n");
}

test("session picker defaults to collapsed parent rows and can unfold them", async () => {
  const parent = row("/sessions/parent.jsonl", "/projects/current", "Parent session");
  const child = row("/sessions/child.jsonl", "/projects/current", "Hidden child session");
  childOf(parent, child);
  const picker = pickerFor({ roots: [parent], rows: [parent, child] });

  try {
    const initial = await loadedRender(picker);
    assert.match(initial, /▸ .*Parent session/);
    assert.doesNotMatch(initial, /Hidden child session/);

    picker.handleInput(" ");
    const expanded = picker.render(160).join("\n");
    assert.match(expanded, /▾ .*Parent session/);
    assert.match(expanded, /Hidden child session/);
  } finally {
    picker.dispose();
  }
});

test("threaded current scope does not promote filtered children past collapsed parents", async () => {
  const currentParent = row("/sessions/current-parent.jsonl", "/projects/current", "Current parent");
  const differentCwdChild = row("/sessions/different-cwd-child.jsonl", "/projects/child-worktree", "Different-cwd child");
  differentCwdChild.managedTask = {} as never;
  childOf(currentParent, differentCwdChild);

  const outsideParent = row("/sessions/outside-parent.jsonl", "/projects/other", "Outside parent context");
  const promotedChild = row("/sessions/promoted-child.jsonl", "/projects/child-worktree", "Previously promoted child");
  promotedChild.managedTask = {} as never;
  childOf(outsideParent, promotedChild);

  const forest: SessionForest = {
    roots: [currentParent, outsideParent],
    rows: [currentParent, differentCwdChild, outsideParent, promotedChild],
  };
  const picker = pickerFor(forest);

  try {
    const initial = await loadedRender(picker);
    assert.match(initial, /Current parent/);
    assert.match(initial, /Outside parent context/);
    assert.doesNotMatch(initial, /Different-cwd child/);
    assert.doesNotMatch(initial, /Previously promoted child/);
  } finally {
    picker.dispose();
  }
});

test("session picker defaults to the current project and Tab still reaches all sessions", async () => {
  const current = row("/sessions/current.jsonl", "/projects/current", "Current project session");
  const unrelated = row("/sessions/unrelated.jsonl", "/projects/other", "Unrelated project session");
  const forest: SessionForest = { roots: [current, unrelated], rows: [current, unrelated] };
  const picker = new SigmaSessionPicker({
    cwd: "/projects/current",
    load: async () => forest,
    rename: async () => {},
    deleteGroup: async () => [],
    done: () => {},
  }, {
    fg: (_color: string, text: string) => text,
  }, {
    matches: () => false,
  } as never, {
    requestRender: () => {},
  });

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const initial = picker.render(160).join("\n");
    assert.match(initial, /Scope: Current folder/);
    assert.match(initial, /Current project session/);
    assert.doesNotMatch(initial, /Unrelated project session/);

    picker.handleInput("\t");
    const afterTab = picker.render(160).join("\n");
    assert.match(afterTab, /Scope: All sessions/);
    assert.match(afterTab, /Unrelated project session/);
  } finally {
    picker.dispose();
  }
});
