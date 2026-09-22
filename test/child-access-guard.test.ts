/**
 * Child-side boundary semantics, unit-level.
 *
 * Nothing under `test/` exercised `guardToolPath` or `assertPathAllowed`
 * directly before this file: `role-profile.test.ts` and `pane-runner.test.ts`
 * only reference the guard's *tool list* plumbing, so the path verdicts
 * themselves — including the one that cost the 0.85 audit two dead-ended
 * sub-agents — had no regression cover at all.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { tempDir, test } from "./temp-dir.ts";
import {
  assertPathAllowed,
  assertWriteAllowed,
  automaticAgentReadRoots,
  automaticReadRoots,
  automaticWriteRoots,
  canonicalExistingAncestor,
  isWithin,
  resolveAccessRoot,
  resolveAuthorizedReadRoots,
  resolveAuthorizedRoots,
  resolveDefaultAccessRoot,
  resolveWorkspaceRoot,
  safeTempRoot,
  WRITE_DENY_ROOTS,
} from "../runtime/path-policy.ts";
import registerAccessGuard, { guardToolPath, workspaceCoherenceWarning } from "../runtime/child/access-guard.ts";
import { childEnv } from "../runtime/pane-runner.ts";

interface Fixture {
  root: string;
  /** The authorized root: what a child is allowed to touch. */
  workspace: string;
  /** A real directory *outside* `workspace`, reachable only through a symlink. */
  secretDir: string;
  /** `workspace/link` -> `secretDir` (a symlinked **directory** segment). */
  link: string;
}

function createFixture(): Fixture {
  const root = tempDir("pi-sigma-guard-test-");
  const workspace = join(root, "workspace");
  const secretDir = join(root, "outside-target");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(secretDir, "secret.txt"), "not-yours\n", "utf8");
  const link = join(workspace, "link");
  symlinkSync(secretDir, link);
  return { root, workspace, secretDir, link };
}

const cleanup = (f: Fixture) => rmSync(f.root, { recursive: true, force: true });

test("the guard resolves a relative path against the session cwd it is handed", () => {
  const f = createFixture();
  try {
    // Inside: allowed, and reported against the cwd argument — not process.cwd().
    writeFileSync(join(f.workspace, "package.json"), "{}\n", "utf8");
    assert.equal(guardToolPath("read", { path: "package.json" }, f.workspace, [f.workspace], "read"), undefined);
    // Outside: blocked, and the message names the resolved absolute path.
    const blocked = guardToolPath("read", { path: "package.json" }, "/tmp", [f.workspace], "read");
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /resolves to \/tmp\/package\.json/);
  } finally {
    cleanup(f);
  }
});

test("`ls`/`grep`/`find` with no path default to the session cwd, not the process cwd", () => {
  const f = createFixture();
  try {
    const blocked = guardToolPath("ls", {}, "/tmp", [f.workspace], "read");
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /requested \./);
    assert.match(blocked!.reason, /resolves to \/tmp;/);
    assert.equal(guardToolPath("ls", {}, f.workspace, [f.workspace], "read"), undefined);
  } finally {
    cleanup(f);
  }
});

/**
 * The shape that actually bit the 0.85 audit: a request that lives *under* an
 * authorized root but transits a symlinked directory. Canonicalization is
 * supposed to block it; the complaint is that the old message gave the reader
 * nothing to do about it.
 *
 * Note this is only true for a symlinked *ancestor segment*:
 * `canonicalExistingAncestor` realpaths the nearest existing ancestor, so a
 * terminal symlinked file is not the failing case.
 */
test("a symlinked directory segment still blocks, and now says how to allow it", () => {
  const f = createFixture();
  try {
    const requested = join(f.workspace, "link", "secret.txt");
    // Precondition: the request is lexically inside the authorized root...
    assert.ok(requested.startsWith(f.workspace + "/"));
    // ...and canonicalization is what pulls it out.
    assert.equal(canonicalExistingAncestor(requested), join(f.secretDir, "secret.txt"));

    let message = "";
    try {
      assertPathAllowed(resolve(requested), [f.workspace], "read", requested);
      assert.fail("a symlink escaping the authorized root must not be allowed");
    } catch (error) {
      message = (error as Error).message;
    }
    assert.match(message, /matched root: none/);
    // The actionable half: name the realpath and the knob that accepts it.
    assert.match(message, /lexically inside authorized root/);
    assert.match(message, new RegExp(`add "${f.secretDir}/secret\\.txt"`));
    assert.match(message, /authorizedPaths/);
  } finally {
    cleanup(f);
  }
});

test("an ordinary outside path gets no symlink note", () => {
  const f = createFixture();
  try {
    const requested = join(dirname(f.root), "definitely-outside", "x.txt");
    assert.throws(
      () => assertPathAllowed(resolve(requested), [f.workspace], "read", requested),
      (error: Error) => !/lexically inside authorized root/.test(error.message) && /matched root: none/.test(error.message),
    );
  } finally {
    cleanup(f);
  }
});

test("authorizing the realpath is what the hint tells you to do, and it works", () => {
  const f = createFixture();
  try {
    const requested = join(f.workspace, "link", "secret.txt");
    const real = canonicalExistingAncestor(requested);
    // Both granularities the hint offers are accepted (it says "or its directory").
    assert.equal(assertPathAllowed(resolve(real), [real], "read", requested), real);
    assert.equal(assertPathAllowed(resolve(real), [f.secretDir], "read", requested), real);
  } finally {
    cleanup(f);
  }
});

test("the workspace coherence check only fires when the two trees differ", () => {
  const f = createFixture();
  try {
    assert.equal(workspaceCoherenceWarning(f.workspace, f.workspace), undefined);
    assert.equal(workspaceCoherenceWarning(f.workspace, `${f.workspace}/`), undefined);

    const warning = workspaceCoherenceWarning(f.workspace, f.secretDir);
    assert.ok(warning);
    assert.match(warning, /workspace mismatch/);
    assert.match(warning, new RegExp(f.workspace));
    assert.match(warning, new RegExp(f.secretDir));
    // Phrased so the reader knows which side to fix, not just that something is off.
    assert.match(warning, /relative tool paths resolve here/);
    assert.match(warning, /edits one tree and verifies another/);
  } finally {
    cleanup(f);
  }
});

test("the coherence check is wired up: parent env -> guard -> exactly one notify", async () => {
  // A function that exists is not a producer that runs. Pin the whole chain:
  // `childEnv` must still publish the key, and `registerAccessGuard` must
  // actually consult it on a tool call - once, not on every call.
  const f = createFixture();
  const saved = { ...process.env };
  try {
    const published = childEnv({
      role: "explorer",
      taskId: "t-1",
      workspaceRoot: f.workspace,
    } as never);
    assert.ok("PI_SIGMA_WORKSPACE_ROOT" in published, "the runner must still publish the key the guard reads");

    process.env.PI_SIGMA_WORKSPACE_ROOT = published.PI_SIGMA_WORKSPACE_ROOT;
    process.env.PI_SIGMA_ROLE = "explorer";
    process.env.PI_SIGMA_ALLOWED_TOOLS = JSON.stringify(["read"]);
    delete process.env.PI_SIGMA_ALLOWED_READ_ROOTS;
    delete process.env.PI_SIGMA_BLOCKED_READ_ROOTS;
    delete process.env.PI_SIGMA_SCRATCH_ROOT;

    const notices: string[] = [];
    let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    registerAccessGuard({
      on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (event === "tool_call") handler = fn;
      },
    } as never);
    assert.ok(handler, "registerAccessGuard must subscribe to tool_call");

    // The child's session cwd is a *different* tree than the published root.
    const ctx = { cwd: f.secretDir, ui: { notify: (message: string) => { notices.push(message); } } };
    await handler!({ toolName: "read", input: { path: "secret.txt" } }, ctx);
    await handler!({ toolName: "read", input: { path: "secret.txt" } }, ctx);
    assert.equal(notices.filter((m) => /workspace mismatch/.test(m)).length, 1,
      `expected the coherence warning exactly once, got: ${JSON.stringify(notices)}`);
    // The per-call block notifications are guardToolPath's own business; keep
    // them out of the count but assert the warning text itself is complete.
    const [warning] = notices.filter((m) => /workspace mismatch/.test(m));
    assert.match(warning!, new RegExp(f.workspace));
    assert.match(warning!, new RegExp(f.secretDir));
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    cleanup(f);
  }
});

test("a coherent dispatch stays silent: the guard warns only on a real split", async () => {
  const f = createFixture();
  const saved = { ...process.env };
  try {
    process.env.PI_SIGMA_WORKSPACE_ROOT = f.workspace;
    process.env.PI_SIGMA_ROLE = "explorer";
    process.env.PI_SIGMA_ALLOWED_TOOLS = JSON.stringify(["read"]);
    process.env.PI_SIGMA_ALLOWED_READ_ROOTS = JSON.stringify([f.workspace]);
    delete process.env.PI_SIGMA_BLOCKED_READ_ROOTS;
    delete process.env.PI_SIGMA_SCRATCH_ROOT;

    const notices: string[] = [];
    let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    registerAccessGuard({
      on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (event === "tool_call") handler = fn;
      },
    } as never);

    // Post-fix dispatch shape: session cwd and workspaceRoot name one tree.
    writeFileSync(join(f.workspace, "ok.txt"), "{}\n", "utf8");
    const ctx = { cwd: f.workspace, ui: { notify: (message: string) => { notices.push(message); } } };
    const verdict = await handler!({ toolName: "read", input: { path: "ok.txt" } }, ctx);
    assert.equal(verdict, undefined, "the read should go through");
    assert.deepEqual(notices, [], "a coherent child must not be warned");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    cleanup(f);
  }
});

test("the coherence check never throws out of a diagnostic, and stays conservative", () => {
  const f = createFixture();
  try {
    // `canonicalExistingAncestor` walks up to the nearest existing ancestor
    // instead of failing, so a not-yet-created workspace is still a *reportable*
    // mismatch (it genuinely is a different tree). The contract that matters
    // here is that no input shape throws: a diagnostic must never become a
    // verdict or crash the guard.
    assert.doesNotThrow(() => workspaceCoherenceWarning(f.workspace, join(f.root, "never-created")));
    assert.match(workspaceCoherenceWarning(f.workspace, join(f.root, "never-created")) ?? "", /workspace mismatch/);
    // Blank values both resolve to the process cwd, so they compare equal. The
    // registration site additionally skips the check when the env is empty.
    assert.equal(workspaceCoherenceWarning("", ""), undefined);
    assert.doesNotThrow(() => workspaceCoherenceWarning("", f.workspace));
  } finally {
    cleanup(f);
  }
});

// ─────────────────────────────────── temp write guidance (path-policy "A") ──

test("a write aimed at the system temp top level is blocked with actionable scratch guidance", () => {
  const f = createFixture();
  try {
    const scratch = join(f.root, "scratch");
    // The target does not exist yet and nothing is written: the guard only
    // returns a verdict; canonicalization walks up to the active temp root.
    const blocked = guardToolPath(
      "write",
      { path: join(safeTempRoot(), "pi-sigma-guard-top-level-notes.txt") },
      f.workspace,
      [f.workspace],
      "write",
      undefined,
      scratch,
    );
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /Pi Sigma blocked write/);
    assert.match(blocked!.reason, /system temp top level/);
    // The recovery half: where transient files may actually go.
    assert.match(blocked!.reason, /private scratch directory/);
    assert.match(blocked!.reason, new RegExp(scratch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(blocked!.reason, /concrete subdirectory/);
  } finally {
    cleanup(f);
  }
});

test("a write under the granted scratch root is allowed even inside the temp root", () => {
  const f = createFixture();
  try {
    const scratch = join(f.root, "scratch");
    // Authorized write roots are the workspace plus the task scratch; a path
    // below the scratch root is exactly what the guidance points at.
    const verdict = guardToolPath(
      "write",
      { path: join(scratch, "notes.txt") },
      f.workspace,
      [f.workspace, scratch],
      "write",
      undefined,
      scratch,
    );
    assert.equal(verdict, undefined);
  } finally {
    cleanup(f);
  }
});

test("a write into another task's private scratch namespace names the boundary", () => {
  const f = createFixture();
  try {
    const scratch = join(f.root, "scratch");
    const sibling = join(dirname(scratch), "other-task", "notes.txt");
    const blocked = guardToolPath(
      "write",
      { path: sibling },
      f.workspace,
      [f.workspace, scratch],
      "write",
      undefined,
      scratch,
    );
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /another task's private scratch directory is not writable/);
    assert.match(blocked!.reason, /system temp top level/);
  } finally {
    cleanup(f);
  }
});

// ─────────────────────────────────────────────── sensitive child paths ──

test("every sensitive segment pattern is blocked case-insensitively for read and write", () => {
  const f = createFixture();
  const cases: Array<[string, string]> = [
    [".ENV", ".env"], [".env.local", ".env.*"], ["server.PEM", "*.pem"], ["server.KEY", "*.key"],
    ["Credentials.json", "credentials*"], ["Secrets-v2", "secrets*"], ["data.SQLITE", "*.sqlite"],
    ["data.SQLITE3", "*.sqlite3"], ["data.DB", "*.db"], ["debug.LOG", "*.log"], ["ID_RSA", "id_rsa"],
    ["ID_DSA", "id_dsa"], ["ID_ECDSA", "id_ecdsa"], ["ID_ED25519", "id_ed25519"], [".SSH/config", ".ssh"],
  ];
  try {
    for (const [relativePath, pattern] of cases) {
      const absolute = join(f.workspace, relativePath);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, "safe fixture\n", "utf8");
      for (const [tool, action] of [["read", "read"], ["write", "write"]] as const) {
        const blocked = guardToolPath(tool, { path: relativePath }, f.workspace, [f.workspace], action);
        assert.equal(blocked?.block, true, `${tool} should block ${relativePath}`);
        assert.match(blocked!.reason, new RegExp(`protected sensitive path \\(${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
        assert.doesNotMatch(blocked!.reason, /safe fixture/);
      }
    }
  } finally {
    cleanup(f);
  }
});

test("sensitive matching covers nested credentials and .env segments", () => {
  const f = createFixture();
  try {
    for (const relativePath of ["credentials/token.txt", "src/.env.local/value.txt"]) {
      const blocked = guardToolPath("read", { path: relativePath }, f.workspace, [f.workspace], "read");
      assert.equal(blocked?.block, true);
      assert.match(blocked!.reason, /protected sensitive path/);
    }
  } finally {
    cleanup(f);
  }
});

test("private-key sniff is first-line-only: a prose marker later in a file is allowed", () => {
  const f = createFixture();
  try {
    writeFileSync(join(f.workspace, "report.txt"), "Documentation only\n-----BEGIN OPENSSH PRIVATE KEY-----\n", "utf8");
    assert.equal(guardToolPath("read", { path: "report.txt" }, f.workspace, [f.workspace], "read"), undefined);
  } finally {
    cleanup(f);
  }
});

test("private-key sniff blocks a file starting with an OPENSSH private-key header", () => {
  const f = createFixture();
  try {
    writeFileSync(join(f.workspace, "key-material.txt"), "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n", "utf8");
    const blocked = guardToolPath("read", { path: "key-material.txt" }, f.workspace, [f.workspace], "read");
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /protected sensitive path \(SSH private-key header\)/);
    assert.doesNotMatch(blocked!.reason, /secret\n/);
  } finally {
    cleanup(f);
  }
});

test("a file this process cannot inspect is not turned into a policy block", (t) => {
  if (process.getuid?.() === 0) {
    t.skip("running as root: mode 000 stays readable");
    return;
  }
  const f = createFixture();
  const target = join(f.workspace, "unreadable.txt");
  try {
    writeFileSync(target, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot inspectable\n", "utf8");
    chmodSync(target, 0o000);
    // Fail open on inspection only: the read tool itself still reports EACCES.
    assert.equal(guardToolPath("read", { path: "unreadable.txt" }, f.workspace, [f.workspace], "read"), undefined);
  } finally {
    try {
      chmodSync(target, 0o600);
    } catch {
      // The fixture may already be gone; cleanup below is authoritative.
    }
    cleanup(f);
  }
});

test("directory grep without a narrowing glob is blocked with an actionable fix", () => {
  const f = createFixture();
  try {
    const blocked = guardToolPath("grep", { path: ".", pattern: "needle" }, f.workspace, [f.workspace], "read");
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /pass glob \(e\.g\. "\*\.ts"\) or search a specific file/);
  } finally {
    cleanup(f);
  }
});

test("catch-all grep globs and find patterns are blocked", () => {
  const f = createFixture();
  try {
    for (const [tool, field, value] of [["grep", "glob", "**/*"], ["find", "pattern", "*.*"]] as const) {
      const blocked = guardToolPath(tool, { path: ".", [field]: value }, f.workspace, [f.workspace], "read");
      assert.equal(blocked?.block, true);
      assert.match(blocked!.reason, /recursive search catch-all/);
    }
  } finally {
    cleanup(f);
  }
});

test("sensitive grep globs and find patterns are blocked", () => {
  const f = createFixture();
  try {
    for (const [tool, field, value] of [["grep", "glob", "*.log"], ["grep", "glob", ".env*"], ["find", "pattern", "secrets*"]] as const) {
      const blocked = guardToolPath(tool, { path: ".", [field]: value }, f.workspace, [f.workspace], "read");
      assert.equal(blocked?.block, true);
      assert.match(blocked!.reason, /can select protected sensitive paths/);
    }
  } finally {
    cleanup(f);
  }
});

test("a narrow TypeScript glob over a directory is allowed", () => {
  const f = createFixture();
  try {
    assert.equal(guardToolPath("grep", { path: ".", pattern: "needle", glob: "*.ts" }, f.workspace, [f.workspace], "read"), undefined);
  } finally {
    cleanup(f);
  }
});

test("grep of a single non-sensitive file is allowed without a glob", () => {
  const f = createFixture();
  try {
    writeFileSync(join(f.workspace, "source.ts"), "const needle = true;\n", "utf8");
    assert.equal(guardToolPath("grep", { path: "source.ts", pattern: "needle" }, f.workspace, [f.workspace], "read"), undefined);
  } finally {
    cleanup(f);
  }
});

// ───────────────────────────────────────────── immutable write regions ──

test("writes to Git metadata files and refs are blocked", () => {
  const f = createFixture();
  try {
    for (const relativePath of ["repo/.git/index", "repo/.git/config", "repo/.git/refs/heads/main"]) {
      assert.throws(
        () => assertPathAllowed(join(f.workspace, relativePath), [f.workspace], "write", relativePath),
        /Git metadata is immutable for Pi Sigma children/,
      );
    }
  } finally {
    cleanup(f);
  }
});

test("an authorized write root inside .git is refused", () => {
  const f = createFixture();
  try {
    assert.throws(
      () => resolveAuthorizedRoots(f.workspace, f.workspace, [join(f.workspace, ".git")]),
      /Git metadata is immutable for Pi Sigma children/,
    );
  } finally {
    cleanup(f);
  }
});

test("ordinary git-named source writes and Git metadata reads remain allowed", () => {
  const f = createFixture();
  try {
    assert.equal(assertPathAllowed(join(f.workspace, "repo/src/gitignore.ts"), [f.workspace], "write"), join(f.workspace, "repo/src/gitignore.ts"));
    assert.equal(assertPathAllowed(join(f.workspace, "repo/.git/config"), [f.workspace], "read"), join(f.workspace, "repo/.git/config"));
  } finally {
    cleanup(f);
  }
});

test("the default miniconda3 tree is permanently read-only and its sibling is allowed", () => {
  const denyRoot = join(homedir(), "miniconda3");
  const denied = join(denyRoot, "pkgs/example.txt");
  const sibling = join(homedir(), "miniconda3-backup/x");
  assert.throws(
    () => assertPathAllowed(denied, [denyRoot], "write", denied),
    /miniconda3 is permanently read-only for Pi Sigma children/,
  );
  assert.throws(
    () => resolveAuthorizedRoots(process.cwd(), process.cwd(), [join(denyRoot, "pkgs")]),
    /miniconda3 is permanently read-only for Pi Sigma children/,
  );
  assert.equal(assertPathAllowed(sibling, [join(homedir(), "miniconda3-backup")], "write", sibling), sibling);
});

test("a workspaceRoot inside miniconda3 is refused before child dispatch", () => {
  const denyRoot = tempDir("pi-sigma-workspace-deny-");
  const previous = process.env.PI_SIGMA_WRITE_DENY_ROOTS;
  try {
    process.env.PI_SIGMA_WRITE_DENY_ROOTS = JSON.stringify([denyRoot]);
    assert.throws(() => resolveWorkspaceRoot(denyRoot, "/"), /permanently read-only for Pi Sigma children/);
    assert.equal(WRITE_DENY_ROOTS.includes(join(homedir(), "miniconda3")), true);
  } finally {
    if (previous === undefined) delete process.env.PI_SIGMA_WRITE_DENY_ROOTS;
    else process.env.PI_SIGMA_WRITE_DENY_ROOTS = previous;
  }
});

test("PI_SIGMA_WRITE_DENY_ROOTS extends the permanent write denylist", () => {
  const f = createFixture();
  const previous = process.env.PI_SIGMA_WRITE_DENY_ROOTS;
  try {
    process.env.PI_SIGMA_WRITE_DENY_ROOTS = JSON.stringify([f.secretDir]);
    assert.throws(
      () => assertPathAllowed(join(f.secretDir, "new.txt"), [f.secretDir], "write", "new.txt"),
      /permanently read-only for Pi Sigma children/,
    );
  } finally {
    if (previous === undefined) delete process.env.PI_SIGMA_WRITE_DENY_ROOTS;
    else process.env.PI_SIGMA_WRITE_DENY_ROOTS = previous;
    cleanup(f);
  }
});

test("malformed PI_SIGMA_WRITE_DENY_ROOTS throws WorkspacePolicyError", () => {
  const f = createFixture();
  const previous = process.env.PI_SIGMA_WRITE_DENY_ROOTS;
  try {
    process.env.PI_SIGMA_WRITE_DENY_ROOTS = "not-json";
    assert.throws(
      () => assertPathAllowed(join(f.workspace, "x.txt"), [f.workspace], "write"),
      (error: Error) => error.name === "WorkspacePolicyError" && /invalid JSON/.test(error.message),
    );
  } finally {
    if (previous === undefined) delete process.env.PI_SIGMA_WRITE_DENY_ROOTS;
    else process.env.PI_SIGMA_WRITE_DENY_ROOTS = previous;
    cleanup(f);
  }
});

// ────────────────────────────── filesystem-root rejection & auto read roots ──

/** Every rejection must name the offending path and the `filesystem root` phrase. */
const isFilesystemRootReject = (pathFragment: string) => (error: Error): boolean =>
  error.name === "WorkspacePolicyError"
  && /filesystem root/.test(error.message)
  && error.message.includes(pathFragment);

test("the filesystem root is refused as a workspace / access / default root", () => {
  // `/` exists and is a directory, and is never `$HOME`, so it used to reach the
  // dispatcher as `workspaceRoot="/"`. All three entry points must refuse it.
  assert.throws(() => resolveWorkspaceRoot("/", "/"), isFilesystemRootReject("/"));
  assert.throws(() => resolveAccessRoot("/", process.cwd()), isFilesystemRootReject("/"));
  assert.throws(() => resolveDefaultAccessRoot("/"), isFilesystemRootReject("/"));
});

test("an explicitly authorized filesystem root is refused for read and write", () => {
  const f = createFixture();
  try {
    assert.throws(() => resolveAuthorizedRoots(f.workspace, f.workspace, ["/"]), isFilesystemRootReject("/"));
    assert.throws(() => resolveAuthorizedReadRoots(f.workspace, f.workspace, ["/"]), isFilesystemRootReject("/"));
  } finally {
    cleanup(f);
  }
});

test("an env-delivered filesystem root in PI_SIGMA_ALLOWED_READ_ROOTS is refused", () => {
  // `readRootsFromEnv` runs at guard registration; a `/` root there would open
  // the whole tree to a child even though the tool allowlist passed.
  const saved = { ...process.env };
  try {
    process.env.PI_SIGMA_ALLOWED_READ_ROOTS = JSON.stringify(["/"]);
    delete process.env.PI_SIGMA_ALLOWED_WRITE_ROOTS;
    delete process.env.PI_SIGMA_BLOCKED_READ_ROOTS;
    delete process.env.PI_SIGMA_SCRATCH_ROOT;
    assert.throws(
      () => registerAccessGuard({ on: () => {} } as never),
      isFilesystemRootReject("/"),
    );
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
});

test("automaticReadRoots includes the existing agent read roots and never $HOME itself", () => {
  const f = createFixture();
  try {
    const roots = automaticReadRoots(f.workspace);
    assert.ok(roots.includes(f.workspace), "the workspace itself stays an automatic read root");
    assert.ok(roots.includes(safeTempRoot()), "the temp root stays an automatic read root");

    const agentRoots = automaticAgentReadRoots();
    for (const root of agentRoots) {
      assert.ok(roots.includes(root), `automaticReadRoots must contain the agent read root ${root}`);
      assert.ok(existsSync(root), `${root} was returned as an automatic agent read root but does not exist`);
    }
    // The bare home directory must never become an automatic read root.
    assert.equal(roots.includes(canonicalExistingAncestor(homedir())), false);
    // Exactly workspace + temp + existing agent roots; no stray widening.
    assert.deepEqual(roots, [f.workspace, safeTempRoot(), ...agentRoots]);
  } finally {
    cleanup(f);
  }
});

test("the agent auto-read roots are never auto-write roots, and writes there stay blocked", () => {
  const f = createFixture();
  try {
    const agentRoots = automaticAgentReadRoots();
    const writeRoots = automaticWriteRoots(f.workspace);
    for (const root of agentRoots) {
      assert.equal(writeRoots.includes(root), false, `${root} must not be an automatic write root`);
      assert.equal(writeRoots.some((candidate) => isWithin(candidate, root)), false, `${root} must not sit under an automatic write root`);
    }

    // With at least one agent root present, the write side really denies it.
    const existing = agentRoots.find((root) => existsSync(root));
    if (existing) {
      const target = statSync(existing).isDirectory() ? join(existing, "nested", "note.txt") : existing;
      assert.throws(
        () => assertWriteAllowed(target, writeRoots),
        (error: Error) => error.name === "WorkspacePolicyError" && /write blocked outside authorized roots/.test(error.message),
      );
    } else {
      // Vacuous only on a machine with no agent config at all; the loop above
      // still pins that nothing was silently promoted to a write root.
      assert.deepEqual(agentRoots, []);
    }
  } finally {
    cleanup(f);
  }
});
