import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as fixtureTest, tempDir } from "../temp-dir.ts";
import registerAccessGuard, { allowedToolsForChild } from "../../runtime/child/access-guard.ts";
import { ROLE_INSTRUCTIONS } from "../../runtime/modules/subagent/child-prompt.ts";
import { REVIEWER_PROFILE_FALLBACK } from "../../runtime/generated/role-fallbacks.ts";
import { buildPaneChildArgs, childToolBoundary } from "../../runtime/modules/subagent/pane-runner.ts";
import { loadReviewerProfile, reviewerConfig, type ReviewerScope } from "../../runtime/modules/reviewer/reviewer-role.ts";
import {
  builtinRoleProfile, loadRoleProfile, loadRoleProfileFrom, parseReviewerProfile, parseRoleProfile,
  reviewerProfileData, ROLE_PROFILE_DIR, REVIEWER_TOOLS,
} from "../../runtime/sigma/role-profile.ts";
import { normalizeRoleOverrides } from "../../runtime/sigma/settings.ts";
import { readSessionRoleOverrides, SESSION_ROLE_CUSTOM_TYPE } from "../../runtime/sigma/session-role-settings.ts";
import { ROLES, ROLE_TOOLS, type ChildRunOptions } from "../../runtime/modules/subagent/types.ts";
import { checkRoleFallbacks, GENERATED_PATH, renderRoleFallbacks } from "../../scripts/generate-role-fallbacks.ts";

const reads = ["read", "grep", "find", "ls"];
const forbidden = ["self_report", "write", "edit", "run", "bash", "powershell", "web_search", "web_fetch", "fetch",
  "subagent", "subagent_message", "subagent_status", "subagent_interrupt", "sigma_build", "sigma_job", "goal_step", "other"];

function isolatedRoot() {
  assert.match(tmpdir(), /^\/tmp(?:\/|$)/);
  return tempDir("sigma-reviewer-");
}

// Keep even metadata checks of agent, state and scratch roots inside this test.
function test(name: string, body: (system: string) => void | Promise<void>) {
  return fixtureTest(name, async ({ mock }) => {
    const root = isolatedRoot();
    const paths = {
      HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
      PI_CODING_AGENT_DIR: join(root, "agent"), XDG_STATE_HOME: join(root, "data"),
    };
    for (const path of Object.values(paths)) mkdirSync(path);
    // Redirect only fixed-root metadata lookups. Use real links, lstat and realpath
    // in the fixture, with no production override. TestContext restores both methods.
    const system = join(root, "system");
    const fixed = new Set(["/tmp", "/var/tmp", "/dev", "/proc", "/sys", "/run", "/etc", "/var/run"]);
    for (const path of fixed) mkdirSync(join(system, path), { recursive: true });
    fixed.add("/tmp/pi-sigma").add("/var/tmp/pi-sigma");
    const local = (path: fs.PathLike) => typeof path === "string" && fixed.has(path) ? join(system, path) : path;
    const stat = fs.lstatSync, realpath = fs.realpathSync.native;
    mock.method(fs, "lstatSync", (path, options) => stat(local(path), options));
    mock.method(fs.realpathSync, "native", (path, options) => realpath(local(path), options));
    await withEnv({ ...paths, TMP: undefined, TEMP: undefined }, () => body(system));
  });
}

test("dedicated source, generated missing-file fallback and read-only drift check agree", () => {
  const dir = isolatedRoot();
  const source = readFileSync(join(ROLE_PROFILE_DIR, "reviewer.md"), "utf8");
  const file = loadReviewerProfile();
  const fallback = loadReviewerProfile(dir);
  assert.deepEqual(REVIEWER_TOOLS, reads);
  assert.ok(Object.isFrozen(REVIEWER_TOOLS));
  assert.deepEqual(parseReviewerProfile(source, "shipped"), REVIEWER_PROFILE_FALLBACK);
  assert.deepEqual(file, { ...REVIEWER_PROFILE_FALLBACK, source: "file" });
  assert.deepEqual(fallback, { ...REVIEWER_PROFILE_FALLBACK, source: "builtin" });
  assert.deepEqual(file.tools, reads);
  assert.ok(file.instructions.includes("independent reviewer"));
  assert.notEqual(file.instructions, ROLE_INSTRUCTIONS.explorer);
  assert.equal(renderRoleFallbacks(), readFileSync(GENERATED_PATH, "utf8"));
  assert.ok(checkRoleFallbacks().ok);
  const stale = join(dir, "stale.txt");
  const drift = renderRoleFallbacks().replace("independent reviewer", "different reviewer");
  writeFileSync(stale, drift);
  const before = statSync(stale, { bigint: true });
  assert.equal(checkRoleFallbacks(stale).ok, false);
  assert.equal(readFileSync(stale, "utf8"), drift);
  assert.equal(statSync(stale, { bigint: true }).mtimeNs, before.mtimeNs);
});

test("a present damaged, overprivileged, pinned, linked or divergent profile cannot fall back", () => {
  const dir = isolatedRoot();
  const path = join(dir, "reviewer.md");
  const source = readFileSync(join(ROLE_PROFILE_DIR, "reviewer.md"), "utf8");
  writeFileSync(path, source);
  assert.equal(loadReviewerProfile(dir).source, "file");
  for (const malformed of ["", "---\ntools: read", "---\n---\nbody", source.replace("  - ls", ""),
    source.replace("  - ls", "  - read"), source.replace("  - ls", "  - ls,"), source.split("\n\n")[0],
    ...["model: a/b", "modelFallbacks: parent", "modelFallbacks:", "thinking: high", "tools: read", "permissions: all",
      ...forbidden.map((tool) => `  - ${tool}`)].map((line) => source.replace("  - ls", `  - ls\n${line}`))]) {
    writeFileSync(path, malformed);
    assert.throws(() => loadReviewerProfile(dir), /reviewer/);
    assert.throws(() => parseReviewerProfile(malformed, path), /reviewer/);
  }
  writeFileSync(path, source + "\nchanged body");
  assert.throws(() => loadReviewerProfile(dir), /disagree/);
  const linked = join(dir, "links");
  mkdirSync(linked);
  symlinkSync(join(dir, "missing"), join(linked, "reviewer.md"));
  assert.throws(() => loadReviewerProfile(linked), /regular reviewer profile/);
  for (const patch of [{ tools: [...reads, "write"] }, { tools: [...reads.slice(1), "write"] },
    { instructions: "" }, { model: "a/b" }, { modelFallbacks: ["parent"] }]) {
    assert.throws(() => reviewerProfileData({ ...REVIEWER_PROFILE_FALLBACK, ...patch }, "generated"), /reviewer/);
  }
});

const file = "src/item.ts";
const safeCalls: [string, Record<string, string>][] = [
  ["read", { path: file }], ["grep", { path: file, pattern: "limit" }],
  ["find", { path: "src", pattern: "item.ts" }], ["ls", { path: "src" }],
];

function fixture() {
  const root = isolatedRoot();
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, file), "export const limit = 3;\n");
  writeFileSync(join(workspace, "src/peer.md"), "Related material\n");
  writeFileSync(join(workspace, "unlisted.ts"), "outside the grant\n");
  writeFileSync(join(root, "outside.ts"), "outside the workspace\n");
  const scope = { workspace, files: [file, "src/peer.md"], directories: ["src"] };
  const config = reviewerConfig(scope);
  return { root, workspace, scope, config, env: config.env };
}

type Verdict = { block: true; reason: string } | undefined;
type Handler = (event: { toolName: string; input: unknown }, ctx: unknown) => Promise<Verdict>;

// Save and restore only the test's own environment keys, including on assertion failure.
async function withEnv(values: Record<string, string | undefined>, body: () => void | Promise<void>) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  function apply(map: typeof values) {
    for (const [key, value] of Object.entries(map)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  try { apply(values); await body(); } finally { apply(saved); }
}

// Capture the default extension's actual handler through a stub event bus.
function hook(cwd: string) {
  const handlers: Handler[] = [];
  registerAccessGuard({ on(name: string, handler: Handler) {
    assert.equal(name, "tool_call");
    handlers.push(handler);
  } } as never);
  assert.equal(handlers.length, 1);
  return async (toolName: string, input: unknown, session = cwd) =>
    handlers[0]({ toolName, input }, { cwd: session, ui: { notify() {} } });
}

async function denied(result: Promise<Verdict>, reason = /^Pi Sigma reviewer blocked: .+/) {
  const verdict = await result;
  assert.equal(verdict?.block, true);
  assert.match(verdict!.reason, reason);
}

test("internal reviewer stays out of ordinary loading, dispatch tables and settings; all three keep their tools", async () => {
  const { root, workspace } = fixture();
  const expected = {
    explorer: [...reads, "self_report"], librarian: [...reads, "web_search", "web_fetch", "self_report"],
    fixer: [...reads, "edit", "write", "run", "self_report"],
  };
  assert.deepEqual(ROLES, Object.keys(expected));
  assert.deepEqual(ROLE_TOOLS, expected);
  assert.deepEqual(Object.keys(ROLE_INSTRUCTIONS), ROLES);
  assert.throws(() => loadRoleProfile("reviewer" as never), /unknown Pi Sigma role/);
  assert.throws(() => builtinRoleProfile("reviewer" as never), /unknown Pi Sigma role/);
  assert.throws(() => parseRoleProfile("reviewer" as never, "", "ordinary"), /unknown Pi Sigma role/);
  const ordinary = Object.fromEntries(ROLES.map((role) => [role, { model: `demo/${role}` }]));
  const injected = { ...ordinary, reviewer: { model: "demo/other" } };
  assert.deepEqual(normalizeRoleOverrides(injected, [], "fixture"), ordinary);
  assert.deepEqual(readSessionRoleOverrides({ getSessionId: () => "session", getEntries: () => [{
    type: "custom", customType: SESSION_ROLE_CUSTOM_TYPE, data: { ownerSessionId: "session", version: 1, roles: injected },
  }] }), ordinary);
  for (const role of ROLES) {
    const profile = loadRoleProfile(role);
    const fallback = loadRoleProfileFrom(root, role);
    assert.deepEqual(profile.tools, expected[role]);
    assert.deepEqual(profile.modelFallbacks, ["parent"]);
    assert.deepEqual(fallback, { tools: expected[role], instructions: profile.instructions, source: "builtin" });
    await withEnv({ HOME: root, PI_CODING_AGENT_DIR: root, PI_SIGMA_REVIEWER_SCOPE: undefined,
      PI_SIGMA_ROLE: role, PI_SIGMA_ALLOWED_TOOLS: JSON.stringify(profile.tools), PI_SIGMA_WORKSPACE_ROOT: workspace,
      PI_SIGMA_ALLOWED_READ_ROOTS: JSON.stringify([workspace]), PI_SIGMA_ALLOWED_WRITE_ROOTS: "[]",
      PI_SIGMA_BLOCKED_READ_ROOTS: "[]", PI_SIGMA_SCRATCH_ROOT: "" }, async () => {
      const options = { role, profile, name: role, sessionDir: root, sessionId: "demo" } as ChildRunOptions;
      const args = buildPaneChildArgs(options, root, root);
      assert.equal(args[args.indexOf("--tools") + 1], expected[role].join(","));
      assert.deepEqual(childToolBoundary({ ...options, profile: undefined }), expected[role]);
      assert.deepEqual([...allowedToolsForChild(role)], expected[role]);
      const call = hook(workspace);
      assert.equal(await call("read", { path: file }), undefined);
      assert.equal(await call("self_report", {}), undefined);
      assert.equal((await call("bash", {}))?.block, true);
      assert.equal((await call("web_fetch", {}))?.block, role === "librarian" ? undefined : true);
      assert.equal((await call("run", {}))?.block, role === "fixer" ? undefined : true);
    });
  }
});

test("dedicated immutable config feeds the registered hook; all four scoped evidence calls are allowed", async () => {
  const { workspace, scope, config, env } = fixture();
  assert.equal(config.role, "reviewer");
  assert.ok(config.fresh && config.isolated && config.sameModel && config.readOnly);
  assert.deepEqual(config.extensions, [join(import.meta.dirname, "../..", "runtime/child/access-guard.ts")]);
  assert.deepEqual(config.tools, reads);
  assert.equal(config.instructions, loadReviewerProfile().instructions);
  assert.ok([config, config.tools, config.extensions, env].every(Object.isFrozen));
  for (const key of ["model", "modelFallbacks", "profile", "allowedWriteRoots"]) assert.ok(!(key in config));
  scope.files.push("unlisted.ts");
  await withEnv(env, async () => {
    const call = hook(workspace);
    assert.deepEqual([...allowedToolsForChild("reviewer")], reads);
    for (const [tool, input] of safeCalls) assert.equal(await call(tool, input), undefined, tool);
    for (const tool of forbidden) await denied(call(tool, { path: file }), /tool not allowed/);
    for (const tool of ["read", "grep"]) await denied(call(tool, { path: "unlisted.ts", ...(tool === "grep" ? { pattern: "limit" } : {}) }));
    await denied(call("find", { path: "other", pattern: "item.ts" }));
    await denied(call("ls", { path: "other" }));
    await denied(hook(workspace)("read", { path: file }, join(workspace, "src")), /workspace/);
    process.env.PI_SIGMA_ALLOWED_TOOLS = '["read","write"]';
    await denied(call("read", { path: file }), /changed/);
    await denied(call("write", { path: file }));
  });
});

test("missing, corrupt, conflicting or inflated environment still installs a denying hook", async () => {
  const { root, workspace, env } = fixture();
  const wire = env.PI_SIGMA_REVIEWER_SCOPE;
  const hostile: Record<string, string | undefined>[] = [
    ...Object.keys(env).map((key) => ({ [key]: undefined })),
    { PI_SIGMA_ROLE: "fixer" }, { PI_SIGMA_ROLE: "REVIEWER" }, { PI_SIGMA_WORKSPACE_ROOT: root },
    { PI_SIGMA_ALLOWED_READ_ROOTS: "not JSON" }, { PI_SIGMA_ALLOWED_WRITE_ROOTS: JSON.stringify([workspace]) },
    { PI_SIGMA_BLOCKED_READ_ROOTS: JSON.stringify([workspace]) }, { PI_SIGMA_SCRATCH_ROOT: root },
    { PI_SIGMA_ROLE: undefined, PI_SIGMA_REVIEWER_SCOPE: undefined, PI_SIGMA_ALLOWED_TOOLS: '["run"]' },
    ...["", "{", "null", "[]", "{}", wire.replace('"version":1', '"version":2'), wire.replace("reviewer", "explorer"),
      wire.replace('"version":1', '"version":1,"version":1'), wire.replace("src/item.ts", "../outside.ts"),
      wire.replace(/,"privateRootsHash":"[a-f0-9]{64}"/, ""), wire.replace('"privateRootsHash":"', '"privateRootsHash":"0'),
      wire.replace("src/item.ts", "src/peer.md"), wire.replace('"files":', '"write":true,"files":')]
      .map((value) => ({ PI_SIGMA_REVIEWER_SCOPE: value })),
    ...["", "null", "{", "[]", '["read",123]', JSON.stringify([...reads, ...forbidden])]
      .map((value) => ({ PI_SIGMA_ALLOWED_TOOLS: value })),
    ...[root, workspace, "/tmp"].map((path) => ({ PI_SIGMA_ALLOWED_READ_ROOTS: JSON.stringify([path]) })),
  ];
  for (const patch of hostile) await withEnv({ ...env, ...patch }, async () => {
    const call = hook(workspace);
    assert.equal(allowedToolsForChild("reviewer").size, 0);
    for (const [tool, input] of safeCalls) await denied(call(tool, input));
    for (const tool of forbidden) await denied(call(tool, { path: file }));
    Object.assign(process.env, env);
    await denied(call("read", { path: file })); // no recovery from invalid initialization
  });
});

test("no ordinary roots, sensitive names, private state or implicit grants, even inside the workspace", async () => {
  const { root, workspace, scope, env } = fixture();
  const reject = (patch: object) => assert.throws(() => reviewerConfig({ ...scope, ...patch } as ReviewerScope));
  for (const patch of [{ files: [] }, { files: [file, file] }, { files: Array(2) }, { files: [file, `${file}/x.ts`] },
    { directories: ["other"] }, { directories: ["src", "src"] }, { workspace: "/" }, { workspace: "/tmp" },
    { workspace: "." }, { workspace: `${workspace}/..` }, { workspace: "/tmp/pi-sigma/other" },
    { tools: reads }, { model: "a/b" }, { modelFallbacks: ["parent"] }, { allowedReadRoots: [root] }]) reject(patch);
  const paths = [".env", ".env.test", "key.pem", "data.key", "x.sqlite3", "x.db", "data.log", "id_rsa", "credentials.md",
    "Secrets/a.md", ".ssh/x.ts", ".pi/sigma/file.ts", ".git/config.md", "sessions/a.md", "state/task.ts", "history.md",
    "scratch/a.ts", "transcripts/t.md", "../outside.ts", "/tmp/outside.ts", "~/x.ts", "@src/item.ts", "file:///tmp/x.ts"];
  for (const path of paths) reject({ files: [...scope.files, path] });
  await withEnv({ HOME: root }, () => reject({ workspace: root }));
  await withEnv(env, async () => {
    const call = hook(workspace);
    assert.equal(await call("read", { path: file }), undefined);
    for (const path of paths) {
      await denied(call("read", { path }));
      const forged = JSON.parse(env.PI_SIGMA_REVIEWER_SCOPE);
      forged.files.push(path);
      await withEnv({ PI_SIGMA_REVIEWER_SCOPE: JSON.stringify(forged) }, async () => {
        const invalid = hook(workspace);
        await denied(invalid("read", { path: file }));
        await denied(invalid("ls", { path: "src" }));
      });
    }
    assert.equal(await call("read", { path: file }), undefined);
  });
});

test("private root sources are bound before registration; moving them away cannot revive the same hook", async () => {
  const { root, workspace, scope, env } = fixture();
  const src = join(workspace, "src"), alias = join(root, "alias"), other = isolatedRoot();
  symlinkSync(src, alias);
  await withEnv(env, async () => {
    for (const key of ["HOME", "TMPDIR", "TMP", "TEMP", "PI_CODING_AGENT_DIR", "XDG_STATE_HOME"]) {
      // A change to an unrelated safe location must still invalidate the original grant.
      const call = hook(workspace);
      assert.equal(await call("read", { path: file }), undefined);
      await withEnv({ [key]: other }, async () => {
        assert.equal(allowedToolsForChild("reviewer").size, 0);
        await denied(hook(workspace)("read", { path: file }), /inconsistent/);
        await denied(call("read", { path: file }), /private roots changed/);
      });
      await denied(call("read", { path: file }), /reinitialization/);
    }
    for (const key of ["PI_CODING_AGENT_DIR", "XDG_STATE_HOME"]) {
      for (const target of [src, alias]) {
        const call = hook(workspace);
        for (const [tool, input] of safeCalls) assert.equal(await call(tool, input), undefined);
        await withEnv({ [key]: target }, async () => {
          assert.throws(() => reviewerConfig(scope), /private target/);
          await denied(call("read", { path: file }), /private target/);
          const invalid = hook(workspace);
          for (const [tool, input] of safeCalls) await denied(invalid(tool, input), /private target/);
        });
        // Restored original environment, then a different non-overlapping root.
        for (const [tool, input] of safeCalls) await denied(call(tool, input), /reinitialization/);
        await withEnv({ [key]: other }, async () => {
          for (const [tool, input] of safeCalls) await denied(call(tool, input), /reinitialization/);
        });
      }
    }
    const call = hook(workspace);
    assert.equal(await call("ls", { path: "src" }), undefined);
    const scratch = join(tmpdir(), "pi-sigma");
    symlinkSync(src, scratch);
    await denied(call("read", { path: file }), /private target/);
    await denied(hook(workspace)("ls", { path: "src" }), /private target/);
    renameSync(scratch, join(root, "moved-scratch"));
    for (const [tool, input] of safeCalls) await denied(call(tool, input), /reinitialization/);
  });
});

test("a changed or unresolvable private link destination disables registration and existing hooks", async () => {
  const { root, workspace, scope } = fixture();
  const original = isolatedRoot(), other = isolatedRoot();
  for (const [index, target] of [other, join(workspace, "src"), join(root, "absent")].entries()) {
    const link = join(root, `data-${index}`);
    symlinkSync(original, link);
    await withEnv({ XDG_STATE_HOME: link }, async () => {
      const { env } = reviewerConfig(scope);
      assert.ok(!env.PI_SIGMA_REVIEWER_SCOPE.includes(link) && !env.PI_SIGMA_REVIEWER_SCOPE.includes(original));
      await withEnv(env, async () => {
        const call = hook(workspace);
        assert.equal(await call("read", { path: file }), undefined);
        renameSync(link, `${link}.original`);
        symlinkSync(target, link);
        const invalid = hook(workspace);
        assert.equal(allowedToolsForChild("reviewer").size, 0);
        await denied(call("read", { path: file }), /private roots changed|private target|cannot verify/);
        await denied(invalid("read", { path: file }));
        renameSync(link, `${link}.changed`);
        renameSync(`${link}.original`, link);
        for (const [tool, input] of safeCalls) {
          await denied(call(tool, input), /reinitialization/);
          await denied(invalid(tool, input));
        }
      });
    });
  }
});

test("reject ambiguous tool inputs, path aliases, recursive grep and find filters that can escape", async () => {
  const { workspace, env } = fixture();
  await withEnv(env, async () => {
    const call = hook(workspace);
    for (const tool of reads) {
      for (const input of [null, [], {}, { path: 1 }, { path: "." }, { path: "" }, { path: "../outside.ts" },
        { path: file, extra: true }, Object.create({ path: file }), { get path() { throw Error("not data"); } }]) {
        await denied(call(tool, input));
      }
    }
    for (const path of ["src/../src/item.ts", "src//item.ts", "src\\item.ts", "src/./item.ts", "src/item.ts\0", "src/item.ts\u00a0",
      join(workspace, file), "@" + file, "src", "src/%2e%2e/item.ts"]) await denied(call("read", { path }));
    for (const pattern of ["*", "**/*.ts", "../item.ts", "item.ts/../item.ts", "{item,other}.ts", "-L", "other.ts", "", 1]) {
      await denied(call("find", { path: "src", pattern }));
      await denied(call("grep", { path: file, pattern }));
    }
    await denied(call("read", { path: file, offset: 2 }));
    await denied(call("grep", { path: "src", pattern: "limit" }));
    await denied(call("grep", { path: file, pattern: "limit", glob: "*.ts" }));
    await denied(call("find", { path: "src", pattern: "item.ts", follow: true }));
    await denied(call("ls", { path: "src", limit: 1 }));
    await denied(call("ls", { path: file }));
  });
});

test("even explicitly named symlinks, hard links, missing targets and a local socket fail closed", async () => {
  const { root, workspace, scope } = fixture();
  const outside = join(root, "outside.ts");
  symlinkSync(outside, join(workspace, "linked.ts"));
  symlinkSync(join(workspace, file), join(workspace, "internal.ts"));
  symlinkSync(join(root, "absent"), join(workspace, "dangling.ts"));
  symlinkSync(root, join(workspace, "ancestor"));
  linkSync(outside, join(workspace, "hard.ts"));
  mkdirSync(join(workspace, "directory.ts"));
  // AF_UNIX fixture only: no port, remote connection, client or external command.
  const socket = createServer();
  const path = join(workspace, "socket.ts");
  socket.listen(path);
  try {
    await once(socket, "listening");
    assert.ok(lstatSync(path).isSocket());
    const files = ["linked.ts", "internal.ts", "dangling.ts", "ancestor/outside.ts", "hard.ts", "directory.ts", "missing.ts", "socket.ts"];
    await withEnv(reviewerConfig({ workspace, files, directories: [] }).env, async () => {
      const call = hook(workspace);
      for (const name of files) {
        await denied(call("read", { path: name }));
        await denied(call("grep", { path: name, pattern: "limit" }));
      }
    });
    const alias = join(root, "alias");
    symlinkSync(workspace, alias);
    await withEnv(reviewerConfig({ ...scope, workspace: alias }).env, async () => {
      await denied(hook(alias)("read", { path: file }), /linked/);
    });
  } finally {
    const closed = once(socket, "close");
    socket.close();
    await closed;
  }
});

test("closed directory checks refuse new, missing, nested, linked or ungranted members without disclosing names", async () => {
  for (const kind of ["regular", "nested", "link", "hard", "missing", "hidden"]) {
    const { root, workspace, scope } = fixture();
    if (kind === "missing") scope.files.push("src/absent.ts");
    const member = join(workspace, "src", kind === "hidden" ? ".hidden" : "unexpected.ts");
    await withEnv(reviewerConfig(scope).env, async () => {
      const call = hook(workspace);
      if (kind !== "missing") assert.equal(await call("ls", { path: "src" }), undefined);
      if (kind === "link") symlinkSync(join(root, "outside.ts"), member);
      if (kind === "hard") linkSync(join(workspace, file), member);
      if (kind === "nested") mkdirSync(member);
      if (kind === "regular" || kind === "hidden") writeFileSync(member, "synthetic");
      for (const [tool, input] of safeCalls.slice(2)) {
        const result = await call(tool, input);
        assert.equal(result?.block, true);
        assert.doesNotMatch(result!.reason, /unexpected|absent|hidden|outside\.ts|synthetic/);
      }
    });
  }
});

test("recheck text, protected content and size on each file call and for every directory member", async () => {
  const { workspace, env } = fixture();
  await withEnv(env, async () => {
    const call = hook(workspace);
    assert.equal(await call("read", { path: file }), undefined);
    for (const data of ["PRIVATE_KEY=synthetic", '"privateKey": "synthetic"', "SERVICE_PRIVATE_KEY_PEM = synthetic",
      "prefix\nprivate-key: synthetic", "export private.key=synthetic"]) {
      writeFileSync(join(workspace, file), data);
      for (const [tool, input] of safeCalls) await denied(call(tool, input), /protected or non-text content/);
    }
    for (const data of ["prefix\n-----BEGIN PRIVATE KEY-----\nfixture only", "api_key = synthetic", "a\0b",
      "SERVICE_TOKEN=synthetic", "clientSecret: synthetic", "Bearer synthetic", "secret_key = synthetic",
      Buffer.from([255, 254]), "x".repeat(1024 * 1024 + 1)]) {
      writeFileSync(join(workspace, file), data);
      for (const [tool, input] of safeCalls) await denied(call(tool, input));
    }
    writeFileSync(join(workspace, file), "plain text");
    writeFileSync(join(workspace, "src/peer.md"), "password: synthetic");
    assert.equal(await call("read", { path: file }), undefined);
    await denied(call("find", { path: "src", pattern: "item.ts" }), /protected/);
    await denied(call("ls", { path: "src" }), /protected/);
  });
});

test("compound credential assignments block all four calls, including a nonmatching directory member", async () => {
  const { workspace, env } = fixture();
  const item = join(workspace, file), peer = join(workspace, "src/peer.md");
  const clean = "export const limit = 3;\n";
  const compound = "AWS_SECRET_ACCESS_KEY=synthetic";
  const reason = /^Pi Sigma reviewer blocked: protected or non-text content$/;
  await withEnv(env, async () => {
    const call = hook(workspace);
    for (const [tool, input] of safeCalls) assert.equal(await call(tool, input), undefined, tool);
    for (const data of [compound, "export AWS_ACCESS_KEY_ID=synthetic", '"secretAccessKey": "synthetic"',
      "service.clientSecretValue = synthetic", "api-key-prod: synthetic", "db.password.current = synthetic",
      'process.env["SERVICE_TOKEN_VALUE"] = "synthetic"', "APP_CREDENTIALS_PATH=synthetic",
      'process.env.AWS_SECRET_ACCESS_KEY ??= "synthetic"', 'process.env["SERVICE_TOKEN"] ||= "synthetic"',
      "config.clientSecretValue &&= 'synthetic'", "API_KEY += 'synthetic'",
      "config.auth = synthetic", "DB_PWD=synthetic", "fixture://user:synthetic@example.invalid/"]) {
      writeFileSync(item, data);
      for (const [tool, input] of safeCalls) await denied(call(tool, input), reason);
    }

    // The find pattern names only the clean item. It must not waive inspection of its peer.
    writeFileSync(item, clean);
    for (const data of [compound, 'process.env.AWS_SECRET_ACCESS_KEY ??= "synthetic"',
      'process.env["SERVICE_TOKEN"] ||= "synthetic"', "config.clientSecretValue &&= 'synthetic'"]) {
      writeFileSync(peer, `Related material\n${data}\n`);
      for (const [tool, input] of safeCalls.slice(0, 2)) assert.equal(await call(tool, input), undefined, tool);
      for (const [tool, input] of safeCalls.slice(2)) await denied(call(tool, input), reason);
    }
    writeFileSync(peer, "Related material\n");
    for (const [tool, input] of safeCalls) assert.equal(await call(tool, input), undefined, tool);
  });
});

test("package metadata needs a literal grant and is screened as data, including escaped JSON", async () => {
  const { workspace, scope, env } = fixture();
  const path = "src/package.json";
  const valid = JSON.stringify({ name: "@example/view", version: "1.0.0", private: true, type: "module",
    pi: { extensions: ["./item.ts"] }, scripts: { test: "node --test" }, peerDependencies: { "@example/core": "*" } });
  writeFileSync(join(workspace, path), valid);
  for (const name of ["settings.json", "state.json", "package-lock.json", "PACKAGE.JSON", "my.package.json",
    "private/package.json", "credentials/package.json", "sessions/package.json"]) {
    assert.throws(() => reviewerConfig({ ...scope, files: [...scope.files, name] }));
  }
  await withEnv(env, async () => {
    const call = hook(workspace);
    await denied(call("read", { path }), /not explicitly granted/);
    await denied(call("ls", { path: "src" }), /ungranted/);
  });
  const calls: typeof safeCalls = [["read", { path }], ["grep", { path, pattern: "name" }], ...safeCalls.slice(2)];
  await withEnv(reviewerConfig({ ...scope, files: [...scope.files, path] }).env, async () => {
    const call = hook(workspace);
    for (const [tool, input] of calls) assert.equal(await call(tool, input), undefined, tool);
    for (const data of ["{", "null", "[]", '{"private":true}', '{"name":"x","history":[]}',
      String.raw`{"name":"x","\u006eame":"y"}`, String.raw`{"name":"x","pi":{"to\u006ben":"synthetic"}}`,
      String.raw`{"name":"x","scripts":{"check":"CLIENT_SECRET\u003dsynthetic"}}`,
      String.raw`{"name":"x","homepage":"https:\/\/u:synthetic\u0040example.invalid"}`,
      String.raw`{"name":"x","description":"Bearer\u0020synthetic"}`, '{"name":"x","pi":{"pass":true}}',
      '{"name":"x","scripts":{"install":"command --quiet --token synthetic"}}']) {
      writeFileSync(join(workspace, path), data);
      for (const [tool, input] of calls) await denied(call(tool, input), /protected or non-text content$/);
    }
    writeFileSync(join(workspace, path), valid);
    assert.equal(await call("read", { path }), undefined);
  });
});

test("JS/TS declarations, comparisons, computed indexes, predicates and usage counters are not credentials", async () => {
  const { workspace, env } = fixture();
  const lines = [
    "type Row = { key: string; pass: boolean; token: string };",
    "function pick(key: 'left' | 'right', projectKey: string) { table[key] = entry; this.key = projectKey; }",
    "const key = JSON.stringify([row.id, row.group]); const result = { pass: row.pass, token: ticket.token };",
    "const key = row.name.slice(1); const publicKey = createPublicKey({ key: Buffer.from(data, 'base64') });",
    "const key = name.slice(0, -4); const names = keys.map(key => table[key]);",
    "if (publicKey.asymmetricKeyType === 'ed25519' && key.asymmetricKeyType === 'rsa') return;",
    "const key = group.id; if (key === 'all' || a.key === b.key) return;",
    "const item = { key: `group:${id}`, token: randomUUID(), pass: true };",
    "if (lease?.token === current.token && typeof r.pass === 'boolean') r.pass = false;",
    "const pass = read(input, 'utf8').includes('ok'); const sample = '{\"pass\":true,\"id\":1}';",
    "const messages = { auth: '未通过认证。', totalTokens: '总数' };",
    "const tokenFields = ['input', 'output', 'totalTokens'] as const; type Tokens = Record<string, number>;",
    "const tokens: Tokens = {}; const count = { tokens: 400, totalTokens: stats.totalTokens };",
    "const row = { tokens: usage?.tokens, pass: false }; stats.tokens = { totalTokens: reply.tokens };",
  ];
  await withEnv(env, async () => {
    const call = hook(workspace);
    for (const line of lines) {
      writeFileSync(join(workspace, file), line);
      assert.equal(await call("read", { path: file }), undefined, line);
    }
    writeFileSync(join(workspace, file), lines.join("\n"));
    for (const [tool, input] of safeCalls) assert.equal(await call(tool, input), undefined, tool);
    writeFileSync(join(workspace, "src/peer.md"), "key: string; pass: true;");
    await denied(call("ls", { path: "src" }), /protected/);
  });
});

test("an innocuous JS use never excuses another assignment, a literal credential or an indexed secret", async () => {
  const { workspace, scope, env } = fixture();
  const values = ["key = synthetic", "const key = 'synthetic';", "const key = Buffer.from('synthetic');",
    "const key: string = 'synthetic';", "const key = `synthetic`;", "const token = 'synthetic';",
    "const key = name.slice(1) + 'synthetic';", "const counts: Tokens = { token: 'synthetic' };",
    "items.map(key => table[key]); config.token = 'synthetic';",
    "publicKey.asymmetricKeyType = 'synthetic';", "if (publicKey.asymmetricKeyType === 'synthetic') return;",
    "a.owner.token = 'other';", "a.pass = 'synthetic';", "auth: 'synthetic'", "config.key ||= 'synthetic';",
    "process.env['key'] = projectKey;", "process.env.TOKEN = randomUUID();", "x['pass'] = 'synthetic';",
    "process.env.SERVICE_TOKEN ??= 'synthetic';", "api.key = compute(input);", "private.key = row.key;",
    "const clientSecret = randomUUID();", "const secret = { pass: true };", "password: string;",
    "const x = { token: 'synthetic' };", "const key = build({ apiKey: 'synthetic' });",
    "const tokens = ['synthetic'];", "const totalTokens = 'synthetic';", "const pass = 'true';"];
  await withEnv(env, async () => {
    const call = hook(workspace);
    for (const value of values) {
      writeFileSync(join(workspace, file), `const key = row.id; ${value}`);
      for (const [tool, input] of safeCalls) await denied(call(tool, input), /protected or non-text content$/);
    }
  });
  const path = "src/locks.test.mjs";
  await withEnv(reviewerConfig({ ...scope, files: [...scope.files, path] }).env, async () => {
    const call = hook(workspace);
    writeFileSync(join(workspace, path), "lease.token = 'stale'; a.owner.token = 'other';");
    assert.equal(await call("read", { path }), undefined);
    for (const data of ["lease.token = 'synthetic';", "a.owner.token = 'other' + payload;", "session.token = 'other';",
      "lease.token = 'stale'; SERVICE_TOKEN = 'synthetic';", "config.auth = 'other';"]) {
      writeFileSync(join(workspace, path), data);
      await denied(call("read", { path }), /protected/);
      await denied(call("find", { path: "src", pattern: "item.ts" }), /protected/);
    }
  });
});

test("both fixed scratch namespaces and a separate TMPDIR bind their real targets until revocation", async (system) => {
  const { workspace, scope } = fixture();
  assert.equal(new Set([tmpdir(), "/tmp", "/var/tmp"]).size, 3);
  for (const base of [join(system, "/tmp"), join(system, "/var/tmp"), tmpdir()]) {
    const link = join(base, "pi-sigma");
    symlinkSync(isolatedRoot(), link);
    const { env } = reviewerConfig(scope);
    await withEnv(env, async () => {
      // Use a separate live hook for each tool so each must detect the overlap itself.
      const checks = safeCalls.map(([tool, input]) => ({ tool, input, call: hook(workspace) }));
      for (const { tool, input, call } of checks) assert.equal(await call(tool, input), undefined);
      renameSync(link, `${link}.original`);
      symlinkSync(join(workspace, "src"), link);
      assert.throws(() => reviewerConfig(scope), /private target/);
      assert.throws(() => reviewerConfig({ ...scope, directories: [] }), /private target/);
      assert.equal(allowedToolsForChild("reviewer").size, 0);
      const invalid = hook(workspace);
      for (const { tool, input, call } of checks) {
        await denied(call(tool, input), /private target/);
        await denied(invalid(tool, input), /private target/);
      }
      renameSync(link, `${link}.overlap`);
      renameSync(`${link}.original`, link);
      for (const { tool, input, call } of checks) {
        await denied(call(tool, input), /reinitialization/);
        await denied(invalid(tool, input));
      }

      // A non-overlapping destination change must also invalidate the bound hash.
      const fresh = safeCalls.map(([tool, input]) => ({ tool, input, call: hook(workspace) }));
      for (const { tool, input, call } of fresh) assert.equal(await call(tool, input), undefined);
      renameSync(link, `${link}.original`);
      symlinkSync(isolatedRoot(), link);
      const hash = (wire: string) => JSON.parse(wire).privateRootsHash;
      assert.notEqual(hash(reviewerConfig(scope).env.PI_SIGMA_REVIEWER_SCOPE), hash(env.PI_SIGMA_REVIEWER_SCOPE));
      const mismatched = hook(workspace);
      for (const { tool, input, call } of fresh) {
        await denied(call(tool, input), /private roots changed/);
        await denied(mismatched(tool, input), /inconsistent/);
      }
      renameSync(link, `${link}.different`);
      renameSync(`${link}.original`, link);
      const renewed = hook(workspace);
      for (const { tool, input, call } of fresh) {
        await denied(call(tool, input), /reinitialization/);
        await denied(mismatched(tool, input), /inconsistent/);
        assert.equal(await renewed(tool, input), undefined);
      }
    });
  }
});
