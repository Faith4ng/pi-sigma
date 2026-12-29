import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SigmaSessionPicker, type SessionPickerResult } from "../../runtime/modules/subagent/picker.ts";
import { getCachedSessionForest, invalidateSessionIndex, loadSessionForest, type SessionForest, type SessionRow } from "../../runtime/modules/subagent/session-index.ts";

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
  options?: { loadCached?: () => SessionForest; done?: (result: SessionPickerResult) => void },
): SigmaSessionPicker {
  return new SigmaSessionPicker({
    cwd,
    currentSessionPath,
    load: async () => forest,
    rename: async () => {},
    deleteGroup: async () => [],
    done: () => {},
    pins,
    ...options,
  }, {
    fg: (_color: string, text: string) => text,
  }, {
    matches: (data: string, action: string) => (data === "\x1b[B" && action === "tui.select.down")
      || (data === "\r" && action === "tui.select.confirm"),
  } as never, {
    requestRender: () => {},
  });
}

async function loadedRender(picker: SigmaSessionPicker): Promise<string> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return picker.render(160).join("\n");
}

test("session picker previews cached rows and preserves selection when the fresh index arrives", async () => {
  const a = row("/sessions/a.jsonl", "/projects/current", "Cached A");
  const b = row("/sessions/b.jsonl", "/projects/current", "Cached B");
  const fresh = forestOf([row(b.path, b.cwd, "Fresh B"), row(a.path, a.cwd, "Fresh A")]);
  let completeRefresh!: (forest: SessionForest) => void;
  const refresh = new Promise<SessionForest>((resolve) => { completeRefresh = resolve; });
  const results: SessionPickerResult[] = [];
  const operations: string[] = [];
  const picker = new SigmaSessionPicker({
    cwd: a.cwd,
    loadCached: () => forestOf([a, b]),
    load: () => refresh,
    renameInput: async () => { operations.push("rename"); return undefined; },
    rename: async () => {},
    deleteGroup: async () => { operations.push("delete"); return []; },
    pins: { ids: new Set(), toggle: async () => { operations.push("pin"); } },
    done: (result) => results.push(result),
  }, { fg: (_color: string, text: string) => text }, {
    matches: (data: string, action: string) => (data === "\x1b[B" && action === "tui.select.down")
      || (data === "\r" && action === "tui.select.confirm"),
  } as never, { requestRender: () => {} });

  try {
    const initial = picker.render(160).join("\n");
    assert.match(initial, /^› Cached A /m);
    assert.match(initial, /Cached preview/);
    assert.doesNotMatch(initial, /Loading sessions/);

    picker.handleInput("\x12"); // Ctrl+R
    picker.handleInput("\x14"); // Ctrl+T
    picker.handleInput("\x04"); // Ctrl+D
    assert.doesNotMatch(picker.render(160).join("\n"), /group\? Enter confirm/);
    picker.handleInput("\r");
    assert.deepEqual(results, []);
    assert.deepEqual(operations, []);

    picker.handleInput("\x1b[B");
    assert.match(picker.render(160).join("\n"), /^› Cached B /m);
    completeRefresh(fresh);
    const refreshed = await loadedRender(picker);
    assert.match(refreshed, /^› Fresh B /m);
    assert.doesNotMatch(refreshed, /Cached preview|Cached [AB]/);
    picker.handleInput("\r");
    assert.deepEqual(results, [{ kind: "select", path: b.path }]);
  } finally {
    completeRefresh(fresh);
    picker.dispose();
  }
});

test("session picker marks cold partial results and keeps the final collapse defaults", async () => {
  const local = row("/sessions/local.jsonl", "/projects/current", "Local session");
  const outside = row("/sessions/outside.jsonl", "/projects/other", "Outside parent");
  const child = row("/sessions/child.jsonl", outside.cwd, "Outside child");
  childOf(outside, child);
  const fresh = forestOf([local, outside, child]);
  let publishPartial!: (value: SessionForest) => void;
  let completeRefresh!: (value: SessionForest) => void;
  const pending = new Promise<SessionForest>((resolve) => { completeRefresh = resolve; });
  const results: SessionPickerResult[] = [];
  const picker = new SigmaSessionPicker({
    cwd: local.cwd,
    load: (publish) => { if (publish) publishPartial = publish; return pending; },
    rename: async () => {},
    deleteGroup: async () => [],
    done: (value) => results.push(value),
  }, { fg: (_color: string, text: string) => text }, {
    matches: (data: string, action: string) => data === "\r" && action === "tui.select.confirm",
  } as never, { requestRender: () => {} });
  try {
    assert.match(picker.render(160).join("\n"), /Loading sessions/);
    assert.ok(publishPartial);
    publishPartial(forestOf([local]));
    const partial = picker.render(160).join("\n");
    assert.match(partial, /Local session/);
    assert.match(partial, /Partial index.*search is incomplete/);
    picker.handleInput("\r");
    assert.deepEqual(results, []);
    picker.handleInput("\t");
    completeRefresh(fresh);
    const full = await loadedRender(picker);
    assert.match(full, /Scope: All sessions/);
    assert.match(full, /▸ Outside parent/);
    assert.doesNotMatch(full, /Outside child|Partial index/);
    picker.handleInput("\r");
    assert.deepEqual(results, [{ kind: "select", path: local.path }]);
  } finally {
    completeRefresh(fresh);
    picker.dispose();
  }
});

test("task refresh reuses metadata between disk scans and rescans after invalidation", async (t) => {
  let now = 0;
  let tick!: () => void;
  const realInterval = setInterval;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", (handler: () => void, delay: number) => {
    assert.equal(delay, 5_000);
    tick = handler;
    return realInterval(() => {}, delay);
  });
  const task = row("/sessions/task.jsonl", "/projects/current", "Managed session");
  const running = { status: "running" } as NonNullable<SessionRow["managedTask"]>;
  task.managedTask = running;
  let cached: SessionForest | undefined;
  let scans = 0;
  const picker = new SigmaSessionPicker({
    cwd: task.cwd,
    loadCached: () => cached,
    load: async () => { scans += 1; return cached = forestOf([task]); },
    rename: async () => {},
    deleteGroup: async () => [],
    done: () => {},
  }, { fg: (_color: string, text: string) => text }, { matches: () => false } as never, { requestRender: () => {} });
  try {
    assert.match(await loadedRender(picker), /● Managed session/);
    assert.equal(scans, 1);
    cached = forestOf([{ ...task, managedTask: { ...running, status: "completed" } }]);
    now = 5_000;
    tick();
    assert.match(picker.render(160).join("\n"), /✓ Managed session/);
    assert.equal(scans, 1);

    now = 30_000;
    tick();
    await loadedRender(picker);
    assert.equal(scans, 2);

    cached = undefined;
    now = 35_000;
    tick();
    await loadedRender(picker);
    assert.equal(scans, 3);
  } finally { picker.dispose(); }
});

test("session picker defaults to collapsed parent rows and can unfold them", async () => {
  const parent = row("/sessions/parent.jsonl", "/projects/current", "Parent session");
  const child = row("/sessions/child.jsonl", "/projects/current", "Hidden child session");
  child.managedTask = { status: "running" } as NonNullable<SessionRow["managedTask"]>;
  childOf(parent, child);
  const picker = pickerFor({ roots: [parent], rows: [parent, child] });

  try {
    const initial = await loadedRender(picker);
    assert.match(initial, /^› ▸ Parent session /m);
    assert.doesNotMatch(initial, /Hidden child session/);

    picker.handleInput(" ");
    const expanded = picker.render(160).join("\n");
    assert.match(expanded, /^› ▾ {3}Parent session /m);
    assert.match(expanded, /^ {6}● Hidden child session /m);
  } finally {
    picker.dispose();
  }
});

test("board keeps cross-workspace descendants after switching to a new session with an empty task ledger", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-sigma-board-"));
  const cwd = join(dir, "project");
  const other = join(dir, "worktree");
  const parent = join(dir, "parent.jsonl");
  const child = join(dir, "child.jsonl");
  t.after(async () => {
    invalidateSessionIndex([parent]);
    await rm(dir, { recursive: true, force: true });
  });
  for (const [id, name, workspace, parentSession] of [
    ["parent", "Earlier session", cwd],
    ["child", "fixer: patch", other, parent],
    ["nested", "explorer: inspect", join(dir, "nested"), child],
    ["unrelated", "Unrelated session", other],
  ] as const) {
    const header = { type: "session", version: 3, id, cwd: workspace, parentSession, timestamp: "2026-01-01T00:00:00.000Z" };
    await writeFile(join(dir, id + ".jsonl"), [header, { type: "session_info", name }].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }
  const forest = await loadSessionForest([], dir);
  const picker = pickerFor(forest, cwd, join(dir, "new.jsonl"), { ids: new Set(), toggle: async () => {} });
  t.after(() => picker.dispose());
  const initial = await loadedRender(picker);
  assert.match(initial, /▸ Earlier session · 1 child ·/);
  assert.doesNotMatch(initial, /fixer: patch|explorer: inspect|Unrelated session/);

  picker.handleInput("\x1b[C");
  const expanded = picker.render(160).join("\n");
  assert.match(expanded, /▸ fixer: patch/);
  assert.doesNotMatch(expanded, /explorer: inspect|Unrelated session/);
  picker.handleInput("\x1b[B");
  picker.handleInput(" ");
  assert.match(picker.render(160).join("\n"), /explorer: inspect/);
  assert.ok(forest.rows.every((item) => !item.managedTask));

  picker.handleInput("\x13"); // Ctrl+S
  const recent = picker.render(160).join("\n");
  assert.match(recent, /fixer: patch/);
  assert.match(recent, /explorer: inspect/);
  assert.doesNotMatch(recent, /Unrelated session/);
  picker.handleInput("\t");
  assert.match(picker.render(160).join("\n"), /Unrelated session/);
});

test("board opens the current thread, preserves manual folds on refresh and enters live tasks", async (t) => {
  const parent = row("/sessions/active.jsonl", "/projects/current", "My session");
  const child = row("/sessions/fixer.jsonl", "/projects/worktree", "fixer: running");
  child.managedTask = { taskId: "job", status: "running" } as NonNullable<SessionRow["managedTask"]>;
  childOf(parent, child);
  const forest = forestOf([parent, child]);
  const results: SessionPickerResult[] = [];
  const picker = pickerFor(forest, parent.cwd, parent.path, { ids: new Set(), toggle: async () => {} }, {
    loadCached: () => forest,
    done: (result) => results.push(result),
  });
  t.after(() => picker.dispose());
  assert.match(picker.render(160).join("\n"), /● fixer: running/);
  picker.handleInput("\x1b[D");
  assert.doesNotMatch(await loadedRender(picker), /fixer: running/);
  picker.handleInput("\x1b[C");
  picker.handleInput("\x1b[B");
  picker.handleInput("\r");
  assert.deepEqual(results, [{ kind: "live", taskId: "job" }]);
});

test("a cached fold cannot hide the current branch when the full scan finds it", async (t) => {
  const root = row("/sessions/root.jsonl", "/projects/other", "Root");
  const sibling = row("/sessions/unrelated.jsonl", "/projects/other", "Unrelated");
  childOf(root, sibling);
  const cached = forestOf([root, sibling]);
  const freshRoot = row(root.path, root.cwd, root.title);
  const current = row("/sessions/current.jsonl", "/projects/current", "Current");
  const child = row("/sessions/child.jsonl", "/projects/worktree", "fixer: work");
  childOf(freshRoot, sibling);
  childOf(freshRoot, current);
  childOf(current, child);
  const fresh = forestOf([freshRoot, sibling, current, child]);
  const picker = pickerFor(fresh, current.cwd, current.path, undefined, { loadCached: () => cached });
  t.after(() => picker.dispose());
  assert.match(picker.render(160).join("\n"), /Cached preview/);
  const refreshed = await loadedRender(picker);
  assert.match(refreshed, /▾ Root/);
  assert.match(refreshed, /▾ Current/);
  assert.match(refreshed, /fixer: work/);
  assert.doesNotMatch(refreshed, /Unrelated/);
});

test("search includes a matched parent's full thread even when its matching child is newer", async (t) => {
  const root = row("/sessions/root.jsonl", "/projects/current", "Query root");
  const child = row("/sessions/child.jsonl", "/projects/other", "Query child");
  const sibling = row("/sessions/sibling.jsonl", "/projects/other", "Another child");
  childOf(root, child);
  childOf(root, sibling);
  const picker = pickerFor(forestOf([child, sibling, root]));
  t.after(() => picker.dispose());
  const initial = await loadedRender(picker);
  assert.match(initial, /Query root · 2 children ·/);
  assert.doesNotMatch(initial, /Another child/);
  picker.handleInput("q");
  assert.match(picker.render(160).join("\n"), /Another child/);
  picker.handleInput("\x1b[D");
  assert.doesNotMatch(picker.render(160).join("\n"), /Query child|Another child/);
  picker.handleInput("\x1b[C");
  assert.match(picker.render(160).join("\n"), /Query child/);
  picker.handleInput("\x7f");
  assert.doesNotMatch(picker.render(160).join("\n"), /Query child|Another child/);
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

test("session index caches a scoped snapshot independently of picker rows and task state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-sigma-picker-cache-"));
  const path = join(dir, "session.jsonl");
  const header = { type: "session", id: "cache-fixture", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/projects/current" };
  const transcript = (name: string) => `${JSON.stringify(header)}\n${JSON.stringify({ type: "session_info", name })}\n`;
  try {
    await writeFile(path, transcript("Original title"));
    assert.equal(getCachedSessionForest([], dir), undefined);
    await loadSessionForest([], dir);
    assert.equal(getCachedSessionForest([], dir)?.rows[0]?.title, "Original title");
    assert.equal(getCachedSessionForest([], join(dir, "other")), undefined);

    const task = {
      attempts: [], childSessionId: header.id, role: "explorer", taskTitle: "Live task", status: "running",
    } as NonNullable<SessionRow["managedTask"]>;
    const managed = getCachedSessionForest([task], dir)!.rows[0]!;
    assert.equal(managed.title, "explorer: Live task");
    assert.equal(managed.managedTask, task);
    managed.title = "Changed in this picker";
    const plain = getCachedSessionForest([], dir)!.rows[0]!;
    assert.equal(plain.title, "Original title");
    assert.equal(plain.managedTask, undefined);

    await writeFile(path, transcript("Updated title on disk"));
    assert.equal(getCachedSessionForest([], dir)?.rows[0]?.title, "Original title");
    await loadSessionForest([], dir);
    assert.equal(getCachedSessionForest([], dir)?.rows[0]?.title, "Updated title on disk");
    invalidateSessionIndex([path]);
    assert.equal(getCachedSessionForest([], dir), undefined);
  } finally {
    invalidateSessionIndex([path]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("session picker omits unused columns and stars only the current session", async () => {
  const a = row("/sessions/a.jsonl", "/projects/current", "Session A");
  const b = row("/sessions/b.jsonl", "/projects/current", "Session B");
  const forest = forestOf([a, b]);
  const pins = { ids: new Set<string>(), toggle: async () => {} };

  const marked = pickerFor(forest, "/projects/current", "/sessions/b.jsonl", pins);
  try {
    const rendered = await loadedRender(marked);
    assert.match(rendered, /^› {3}Session A /m);
    assert.match(rendered, /^ {2}\* Session B /m);
  } finally {
    marked.dispose();
  }

  const unmarked = pickerFor(forest, "/projects/current", "/sessions/elsewhere.jsonl", pins);
  try {
    const rendered = await loadedRender(unmarked);
    assert.match(rendered, /^› Session A /m);
    assert.match(rendered, /^ {2}Session B /m);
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

test("session picker keeps columns aligned when a marked row scrolls into view", async () => {
  const rows = sessionRows(20);
  const picker = pickerFor(forestOf(rows), "/projects/current", rows[19]!.path);
  try {
    const initial = await loadedRender(picker);
    assert.doesNotMatch(initial, /Session 19/);
    assert.match(initial, /^ {4}Session 10 /m);

    for (let index = 1; index < rows.length; index += 1) picker.handleInput("\x1b[B");
    const scrolled = picker.render(160).join("\n");
    assert.match(scrolled, /^› \* Session 19 /m);
    assert.match(scrolled, /^ {4}Session 10 /m);
  } finally {
    picker.dispose();
  }
});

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
  const sibling = row("/sessions/elsewhere.jsonl", "/elsewhere", "Unrelated sibling");
  childOf(root, child);
  childOf(root, sibling);
  const picker = pickerFor(forestOf([root, child, sibling]), "/home/proj");

  try {
    const initial = await loadedRender(picker);
    // The root's own cwd is not in scope; ancestor compensation still renders it.
    assert.match(initial, /Home root · 1 child ·/);
    // Default collapse hides the matching child until the parent is unfolded.
    assert.doesNotMatch(initial, /Project child/);

    picker.handleInput(" ");
    const expanded = picker.render(160).join("\n");
    assert.match(expanded, /Home root/);
    assert.match(expanded, /Project child/);
    assert.doesNotMatch(expanded, /Unrelated sibling/);
    picker.handleInput("\x13");
    const recent = picker.render(160).join("\n");
    assert.match(recent, /Project child/);
    assert.doesNotMatch(recent, /Home root|Unrelated sibling/);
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
    assert.match(pinned, /^› ★ Second session /m);
    assert.match(pinned, /^ {4}First session /m);
    assert.deepEqual(calls[0], [second, true]);

    picker.handleInput("\x14");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const unpinned = picker.render(160).join("\n");
    assert.ok(unpinned.indexOf("First session") < unpinned.indexOf("Second session"));
    assert.match(unpinned, /^› Second session /m);
    assert.match(unpinned, /^ {2}First session /m);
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
