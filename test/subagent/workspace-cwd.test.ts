/**
 * The child's session cwd is the tree its file tools act on.
 *
 * Regression cover for a split that every earlier harness structurally could
 * not observe: `createHarness()` in `task-manager.phase*.test.ts` always sets
 * `parentCwd === workspaceRoot`, and `test/subagent/fixer-exec.test.ts` injects
 * `ExecPolicyContext` by hand, so no test ever placed the parent cwd, the
 * workspace root and `process.cwd()` in three different places. Measured on a
 * real child (fixer, workspaceRoot `/tmp/sigma-085-probe`, parent cwd
 * `/home/oyxl`):
 *
 *   read "package.json"  ->  resolves to /home/oyxl/package.json
 *   run ["git","status"] ->  exit=0 inside /tmp/sigma-085-probe
 *
 * i.e. the built-in file tools and the restricted `run` executor worked on two
 * different trees, because pi turns the transcript header's `cwd` into the
 * child's `ctx.cwd` (`SessionManager.open` prefers `header.cwd` over the
 * process cwd) while the pane process starts in `workspaceRoot`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot, resolveAccessRoot } from "../../runtime/sigma/path-policy.ts";
import { writeChildSessionHeader } from "../../runtime/modules/subagent/pane-runner.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { submitAndWait } from "../manager-submit.ts";
import { isRowVisibleInCurrentScope } from "../../runtime/modules/subagent/live-policy.ts";
import { SigmaSessionPicker } from "../../runtime/modules/subagent/picker.ts";
import type { SessionRow } from "../../runtime/modules/subagent/session-index.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  TaskRecord,
} from "../../runtime/modules/subagent/types.ts";

class MemoryStore {
  readonly dir: string;
  readonly legacyDir: string;
  private readonly tasks = new Map<string, TaskRecord>();

  constructor(root: string) {
    this.dir = join(root, "state");
    this.legacyDir = join(root, "legacy");
  }

  load(): PersistedState {
    return { version: 1, tasks: Object.fromEntries(this.list().map((task) => [task.taskId, task])) };
  }

  upsert(task: TaskRecord): void {
    const copy = structuredClone(task);
    delete copy.finalReport;
    delete copy.partialReport;
    copy.attempts = copy.attempts.map((attempt) => {
      const next = { ...attempt };
      delete next.report;
      return next;
    });
    this.tasks.set(task.taskId, copy);
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = [...this.tasks.values()].map((task) => structuredClone(task));
    return parentSessionPath ? tasks.filter((task) => task.parentSessionPath === parentSessionPath) : tasks;
  }
}

interface Triangle {
  root: string;
  /** A: the parent session's working directory. */
  parentCwd: string;
  /** B: the child's own workspace root. */
  workspace: string;
  /** C: the process this test file runs in — asserted to differ from both. */
  processCwd: string;
  sessionDir: string;
  parentSessionPath: string;
  store: MemoryStore;
  manager: TaskManager;
  launched: ChildRunOptions[];
}

function createTriangle(): Triangle {
  const root = realpathSync.native(tempDir("pi-sigma-cwd-test-"));
  const parentCwd = join(root, "parent");
  const workspace = join(root, "child-ws");
  const sessionDir = join(root, "sessions");
  mkdirSync(parentCwd, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const store = new MemoryStore(root);
  const launched: ChildRunOptions[] = [];
  const manager = new TaskManager({
    parentSessionPath: join(root, "parent.jsonl"),
    parentCwd,
    sessionDir,
    store: store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      launched.push(options);
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        sessionPath: join(options.sessionDir, `${options.sessionId}.jsonl`),
        report: "done",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });
  return {
    root,
    parentCwd,
    workspace,
    processCwd: process.cwd(),
    sessionDir,
    parentSessionPath: join(root, "parent.jsonl"),
    store,
    manager,
    launched,
  };
}

function cleanup(t: Triangle): void {
  for (const task of t.store.list()) {
    if (!task.scratchRoot) continue;
    try {
      removeTaskScratchRoot(task.scratchRoot);
    } catch {
      // /tmp scratch cleanup is best effort in tests.
    }
  }
  rmSync(t.root, { recursive: true, force: true });
}

/** The precondition that makes this harness strictly stronger than phase1's. */
function assertThreeDistinctTrees(t: Triangle): void {
  assert.notEqual(t.parentCwd, t.workspace, "harness must separate parent cwd from workspaceRoot");
  assert.notEqual(t.processCwd, t.workspace, "harness must not run inside the child workspace");
  assert.notEqual(t.processCwd, t.parentCwd, "harness must not run inside the parent cwd");
}

test("a fixer's session cwd is its workspaceRoot, not the parent cwd", async () => {
  const t = createTriangle();
  try {
    assertThreeDistinctTrees(t);
    await submitAndWait(t.manager, 
      { role: "fixer", task: "Edit README.md in place", workspaceRoot: t.workspace, authorizedPaths: [] },
      new AbortController().signal,
    );
    assert.equal(t.launched.length, 1);
    const options = t.launched[0]!;
    assert.equal(options.cwd, t.workspace);
    assert.equal(options.workspaceRoot, t.workspace);
    assert.notEqual(options.cwd, t.parentCwd);
    // The pane process cwd is `options.workspaceRoot || options.cwd`; both must
    // name the same tree, otherwise `run` and the file tools split again.
    assert.equal(options.workspaceRoot || options.cwd, options.cwd);
  } finally {
    cleanup(t);
  }
});

test("the transcript header pi will read back as the child's ctx.cwd is the workspaceRoot", async () => {
  const t = createTriangle();
  try {
    assertThreeDistinctTrees(t);
    await submitAndWait(t.manager, 
      { role: "fixer", task: "Edit README.md in place", workspaceRoot: t.workspace, authorizedPaths: [] },
      new AbortController().signal,
    );
    const options = t.launched[0]!;
    // Exactly what `runPaneChild` pre-writes (`pane-runner.ts`), driven by the
    // options the manager hands it — this file's `cwd` is what
    // `SessionManager.open()` turns into `ctx.cwd`, measured to beat
    // `process.cwd()` (dist/core/session-manager.js: `cwdOverride ?? header.cwd
    // ?? process.cwd()`).
    const head = writeChildSessionHeader({
      sessionDir: options.sessionDir,
      sessionId: options.sessionId,
      cwd: options.cwd,
      parentSessionPath: options.parentSessionPath,
    });
    assert.ok(head.wrote);
    assert.ok(existsSync(head.path));
    const header = JSON.parse(readFileSync(head.path, "utf8").split("\n")[0]!) as { cwd?: string };
    assert.equal(header.cwd, t.workspace);
    assert.notEqual(header.cwd, t.parentCwd);
    // A relative tool call resolves against the header, so a relative write
    // lands inside the child's own write roots.
    assert.ok(t.store.list()[0]!.writeRoots?.some((root) => header.cwd === resolve(root)));
    rmSync(head.path, { force: true });
  } finally {
    cleanup(t);
  }
});

test("a relative workspaceRoot is normalized before it reaches the runner", async () => {
  const t = createTriangle();
  try {
    assertThreeDistinctTrees(t);
    const nested = join(t.parentCwd, "nested-ws");
    mkdirSync(nested, { recursive: true });
    await submitAndWait(t.manager, 
      { role: "fixer", task: "Work in a subdirectory", workspaceRoot: "nested-ws", authorizedPaths: [] },
      new AbortController().signal,
    );
    const options = t.launched[0]!;
    assert.ok(isAbsolute(options.cwd), `session cwd must be absolute, got ${options.cwd}`);
    assert.equal(options.cwd, nested);
    // Never the raw request string: herdr's `--cwd` and PI_SIGMA_WORKSPACE_ROOT
    // resolve a relative against their *own* bases, not the parent cwd.
    assert.ok(isAbsolute(options.workspaceRoot ?? ""), `workspaceRoot must be absolute, got ${options.workspaceRoot}`);
    assert.equal(options.workspaceRoot, nested);
  } finally {
    cleanup(t);
  }
});

test("a child without an explicit workspaceRoot still runs in the parent cwd", async () => {
  const t = createTriangle();
  try {
    assertThreeDistinctTrees(t);
    await submitAndWait(t.manager, 
      { role: "explorer", task: "Inspect the parent workspace", authorizedPaths: [] },
      new AbortController().signal,
    );
    const options = t.launched[0]!;
    assert.equal(options.cwd, t.parentCwd);
    assert.equal(options.workspaceRoot, t.parentCwd);
  } finally {
    cleanup(t);
  }
});

test("`/resume` current scope keeps children whose cwd is not the parent's", () => {
  const parent = "/srv/parent";
  const child = "/srv/elsewhere";
  // A managed child of *this* session: visible even though it works elsewhere.
  assert.equal(
    isRowVisibleInCurrentScope({ cwd: child, managedTask: { taskId: "abc" } }, parent),
    true,
  );
  // An unrelated thread from another project: still filtered out, so the
  // exemption does not turn `/resume` into an all-sessions list.
  assert.equal(isRowVisibleInCurrentScope({ cwd: child }, parent), false);
  assert.equal(isRowVisibleInCurrentScope({ cwd: "/srv/parent/" }, parent), true);
  // A header with no cwd at all stays out (legacy/empty rows must not leak in).
  // Assert it against the process cwd as well: `resolve("")` used to equal
  // `process.cwd()`, so the old `{ cwd: "" }`/`parent` case only passed because
  // this test process happens not to run in `/srv/parent`.
  assert.equal(isRowVisibleInCurrentScope({ cwd: "" }, parent), false);
  assert.equal(isRowVisibleInCurrentScope({ cwd: "" }, process.cwd()), false);
  assert.equal(isRowVisibleInCurrentScope({ cwd: "   " }, process.cwd()), false);
});

function pickerRow(path: string, cwd: string, title: string): SessionRow {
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

test("`/resume` current scope hides empty/whitespace cwd rows that All sessions still lists", async () => {
  const blank = pickerRow("/sessions/blank.jsonl", "", "Blank cwd session");
  const whitespace = pickerRow("/sessions/whitespace.jsonl", "   ", "Whitespace cwd session");
  const matching = pickerRow("/sessions/matching.jsonl", "/projects/current", "Matching cwd session");
  const forest = { roots: [blank, whitespace, matching], rows: [blank, whitespace, matching] };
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
    const scoped = picker.render(160).join("\n");
    assert.match(scoped, /Scope: Current folder/);
    assert.match(scoped, /Matching cwd session/);
    assert.doesNotMatch(scoped, /Blank cwd session/);
    assert.doesNotMatch(scoped, /Whitespace cwd session/);

    picker.handleInput("\t");
    const all = picker.render(160).join("\n");
    assert.match(all, /Scope: All sessions/);
    assert.match(all, /Blank cwd session/);
    assert.match(all, /Whitespace cwd session/);
  } finally {
    picker.dispose();
  }
});
