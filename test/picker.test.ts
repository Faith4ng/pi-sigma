import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SigmaSessionPicker } from "../runtime/picker.ts";
import { loadSessionForest, type SessionForest, type SessionRow } from "../runtime/session-index.ts";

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

function forestOf(rows: SessionRow[]): SessionForest {
  return { roots: rows.filter((row) => !row.parentPath), rows };
}

function pickerFor(
  forest: SessionForest,
  cwd = "/projects/current",
  currentSessionPath?: string,
  pins?: { ids: ReadonlySet<string>; toggle: (row: SessionRow, next: boolean) => Promise<void> },
): SigmaSessionPicker {
  return new SigmaSessionPicker({
    cwd,
    currentSessionPath,
    load: async () => forest,
    rename: async () => {},
    deleteGroup: async () => [],
    done: () => {},
    pins,
  }, {
    fg: (_color: string, text: string) => text,
  }, {
    matches: (data: string, action: string) => data === "\x1b[B" && action === "tui.select.down",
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

test("session picker defaults to the current project and Tab / Ctrl+I still reach all sessions", async () => {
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

    // Legacy terminals report Ctrl+I as the same 0x09 byte as Tab, so pressing
    // it twice must walk the scope back and forth.
    picker.handleInput("\t");
    assert.match(picker.render(160).join("\n"), /Scope: Current folder/);

    // A terminal that negotiated the Kitty keyboard protocol (or
    // modifyOtherKeys) reports Ctrl+I as its own key. Without the explicit
    // `ctrl+i` binding this byte sequence would fall through into the search
    // field and the scope would never move.
    picker.handleInput("\x1b[105;5u");
    assert.match(picker.render(160).join("\n"), /Scope: All sessions/);
    picker.handleInput("\x1b[27;5;105~");
    assert.match(picker.render(160).join("\n"), /Scope: Current folder/);

    // A plain `i` is a search character, not Ctrl+I: it must not move scope.
    picker.handleInput("i");
    assert.match(picker.render(160).join("\n"), /Scope: Current folder/);
  } finally {
    picker.dispose();
  }
});

test("fallback titles fold newlines into one line and leave firstMessage untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-sigma-picker-title-"));
  try {
    const header = { type: "session", id: "newline-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/projects/current" };
    const message = {
      type: "message",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "a\n\nb" }] },
    };
    await writeFile(join(dir, "newline-session.jsonl"), `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);

    const forest = await loadSessionForest([], dir);
    assert.equal(forest.rows.length, 1);
    const loaded = forest.rows[0]!;
    assert.equal(loaded.name, undefined);
    assert.equal(loaded.title, "a b");
    assert.equal(loaded.firstMessage, "a\n\nb");

    const picker = pickerFor(forest);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const lines = picker.render(160);
      assert.ok(lines.every((line) => !line.includes("\n")), "no rendered line may carry an embedded newline");
      const titleLine = lines.find((line) => line.includes("a b"));
      assert.ok(titleLine, "the folded title must render");
      assert.match(titleLine!, /\/projects\/current · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · 1 msg/);
      // Search reads `firstMessage`; sanitising the title must not touch it.
      assert.equal(loaded.firstMessage, "a\n\nb");
    } finally {
      picker.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session picker stars only the row whose path is the current session", async () => {
  const a = row("/sessions/a.jsonl", "/projects/current", "Session A");
  const b = row("/sessions/b.jsonl", "/projects/current", "Session B");
  const forest = forestOf([a, b]);

  const marked = pickerFor(forest, "/projects/current", "/sessions/b.jsonl");
  try {
    const rendered = await loadedRender(marked);
    assert.match(rendered, /\* .*Session B/);
    assert.doesNotMatch(rendered, /\* .*Session A/);
  } finally {
    marked.dispose();
  }

  const unmarked = pickerFor(forest, "/projects/current", "/sessions/elsewhere.jsonl");
  try {
    const rendered = await loadedRender(unmarked);
    assert.doesNotMatch(rendered, /\* /);
  } finally {
    unmarked.dispose();
  }
});

function sessionRows(count: number): SessionRow[] {
  return Array.from({ length: count }, (_, index) =>
    row(`/sessions/s${index}.jsonl`, "/projects/current", `Session ${String(index).padStart(2, "0")}`));
}

function renderedRowCount(rendered: string): number {
  return rendered.split("\n").filter((line) => /· \d+ msg/.test(line)).length;
}

test("session picker footnotes a full page and shrinks the page below 100 columns", async () => {
  const twenty = forestOf(sessionRows(20));

  const wide = pickerFor(twenty);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rendered = wide.render(160).join("\n");
    assert.match(rendered, /\(1\/20\)/);
    // Wide pages render 18 rows; the only cap left is the floor of 5.
    assert.equal(renderedRowCount(rendered), 18);
  } finally {
    wide.dispose();
  }

  const narrow = pickerFor(twenty);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rendered = narrow.render(100).join("\n");
    assert.match(rendered, /\(1\/20\)/);
    assert.equal(renderedRowCount(rendered), 12);
  } finally {
    narrow.dispose();
  }

  const fullPage = pickerFor(forestOf(sessionRows(18)));
  try {
    const rendered = await loadedRender(fullPage);
    assert.doesNotMatch(rendered, /\(\d+\/\d+\)/);
    assert.equal(renderedRowCount(rendered), 18);
  } finally {
    fullPage.dispose();
  }

  // The footnote threshold is the wide page size (18): a 19-row list paginates.
  const nineteen = pickerFor(forestOf(sessionRows(19)));
  try {
    const rendered = await loadedRender(nineteen);
    assert.match(rendered, /\(1\/19\)/);
    assert.equal(renderedRowCount(rendered), 18);
  } finally {
    nineteen.dispose();
  }
});

test("current scope keeps an out-of-scope ancestor of a matching child visible", async () => {
  const root = row("/sessions/home.jsonl", "/home", "Home root");
  const child = row("/sessions/home-proj.jsonl", "/home/proj", "Project child");
  childOf(root, child);
  const picker = pickerFor(forestOf([root, child]), "/home/proj");

  try {
    const initial = await loadedRender(picker);
    // The root's own cwd is not in scope; ancestor compensation still renders it.
    assert.match(initial, /Home root/);
    // Default collapse hides the matching child until the parent is unfolded.
    assert.doesNotMatch(initial, /Project child/);

    picker.handleInput(" ");
    const expanded = picker.render(160).join("\n");
    assert.match(expanded, /Home root/);
    assert.match(expanded, /Project child/);
  } finally {
    picker.dispose();
  }
});

test("session picker hoists pinned rows in threaded and recent modes", async () => {
  const first = row("/sessions/first.jsonl", "/projects/current", "First session");
  const pinned = row("/sessions/pinned.jsonl", "/projects/current", "Pinned session");
  const picker = pickerFor(forestOf([first, pinned]), "/projects/current", undefined, {
    ids: new Set([pinned.id]),
    toggle: async () => {},
  });

  try {
    const threaded = await loadedRender(picker);
    assert.ok(threaded.indexOf("Pinned session") < threaded.indexOf("First session"));

    picker.handleInput("\x13");
    const recent = picker.render(160).join("\n");
    assert.ok(recent.indexOf("Pinned session") < recent.indexOf("First session"));
  } finally {
    picker.dispose();
  }
});

test("session picker renders pin marks only when pins are enabled", async () => {
  const pinned = row("/sessions/pinned.jsonl", "/projects/current", "Pinned session");
  const enabled = pickerFor(forestOf([pinned]), "/projects/current", undefined, {
    ids: new Set([pinned.id]),
    toggle: async () => {},
  });
  const disabled = pickerFor(forestOf([pinned]));

  try {
    assert.match(await loadedRender(enabled), /★ .*Pinned session/);
    assert.doesNotMatch(await loadedRender(disabled), /★/);
  } finally {
    enabled.dispose();
    disabled.dispose();
  }
});

test("Ctrl+T toggles the selected session pin and restores order when unpinned", async () => {
  const first = row("/sessions/first.jsonl", "/projects/current", "First session");
  const second = row("/sessions/second.jsonl", "/projects/current", "Second session");
  const calls: Array<[SessionRow, boolean]> = [];
  const picker = pickerFor(forestOf([first, second]), "/projects/current", undefined, {
    ids: new Set(),
    toggle: async (selected, next) => { calls.push([selected, next]); },
  });

  try {
    await loadedRender(picker);
    picker.handleInput("\x1b[B");
    picker.handleInput("\x14");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pinned = picker.render(160).join("\n");
    assert.ok(pinned.indexOf("Second session") < pinned.indexOf("First session"));
    assert.deepEqual(calls[0], [second, true]);

    picker.handleInput("\x14");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const unpinned = picker.render(160).join("\n");
    assert.ok(unpinned.indexOf("First session") < unpinned.indexOf("Second session"));
    assert.deepEqual(calls[1], [second, false]);
  } finally {
    picker.dispose();
  }
});

test("session picker rolls back an optimistic pin when persistence fails", async () => {
  const first = row("/sessions/first.jsonl", "/projects/current", "First session");
  const second = row("/sessions/second.jsonl", "/projects/current", "Second session");
  const picker = pickerFor(forestOf([first, second]), "/projects/current", undefined, {
    ids: new Set(),
    toggle: async () => { throw new Error("save failed"); },
  });

  try {
    await loadedRender(picker);
    picker.handleInput("\x1b[B");
    picker.handleInput("\x14");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rendered = picker.render(160).join("\n");
    assert.ok(rendered.indexOf("First session") < rendered.indexOf("Second session"));
    assert.doesNotMatch(rendered, /★/);
  } finally {
    picker.dispose();
  }
});

test("session picker ignores pin ids absent from the forest", async () => {
  const first = row("/sessions/first.jsonl", "/projects/current", "First session");
  const second = row("/sessions/second.jsonl", "/projects/current", "Second session");
  const picker = pickerFor(forestOf([first, second]), "/projects/current", undefined, {
    ids: new Set(["missing-id"]),
    toggle: async () => {},
  });

  try {
    const rendered = await loadedRender(picker);
    assert.ok(rendered.indexOf("First session") < rendered.indexOf("Second session"));
  } finally {
    picker.dispose();
  }
});
