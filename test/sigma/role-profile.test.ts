/**
 * H3 role profiles: the parse, the two failure tiers, and the wiring that keeps
 * `--tools`, the child guard's env boundary, and the assembled prompt all
 * sourced from the *same* profile object the manager resolved once per attempt.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { CHILD_DISCIPLINE, ROLE_INSTRUCTIONS, makeChildPrompt, makeRevivePrompt } from "../../runtime/modules/subagent/child-prompt.ts";
import { buildPaneChildArgs, childEnv, childToolBoundary } from "../../runtime/modules/subagent/pane-runner.ts";
import {
  KNOWN_CHILD_TOOLS,
  ROLE_PROFILE_DIR,
  builtinRoleProfile,
  loadRoleProfile,
  loadRoleProfileFrom,
  parseRoleProfile,
  profileFallbackNotice,
  type RoleProfile,
} from "../../runtime/sigma/role-profile.ts";
import { checkRoleFallbacks, renderRoleFallbacks } from "../../scripts/generate-role-fallbacks.ts";
import { ROLES, ROLE_TOOLS, type ChildRunOptions, type SigmaRole } from "../../runtime/modules/subagent/types.ts";

const base = {
  role: "explorer",
  taskId: "1f0e7b8c-2d3a-4e5f-9a0b-1c2d3e4f5a6b",
  sessionId: "85c8b9c2-7809-4038-bcf1-eaa7b507563f",
  sessionDir: "/tmp/sessions",
  name: "explorer: profile wiring",
  parentSessionPath: "/tmp/parent.jsonl",
  timeoutSeconds: 60,
  signal: new AbortController().signal,
} as ChildRunOptions;

// ─────────────────────────────────────────────────── frontmatter parsing ──────

test("a valid profile parses both the block list and the inline comma form", () => {
  const block = parseRoleProfile(
    "explorer",
    ["---", "tools:", "  - read", "  - grep, find", "  - ls", "---", "", "You are Pi Sigma's explorer role.", "Body line."].join("\n"),
    "test:block",
  );
  // Inline commas inside the block form, de-duplicated, all land in one list.
  assert.deepEqual(block.tools, ["read", "grep", "find", "ls"]);
  assert.equal(block.instructions, "You are Pi Sigma's explorer role.\nBody line.");

  const inline = parseRoleProfile("explorer", "---\ntools: read, grep, find, ls\n---\n\nRead-only body.\n", "test:inline");
  assert.deepEqual(inline.tools, ["read", "grep", "find", "ls"]);
  assert.equal(inline.instructions, "Read-only body.");
});

test("a retired model pin parses only for migration diagnostics, and absence stays undefined", () => {
  const pinned = parseRoleProfile("explorer", "---\ntools: read\nmodel: opencode-go/omen-alpha\n---\nbody\n", "test:model");
  assert.equal(pinned.model, "opencode-go/omen-alpha");
  // A model id containing slashes keeps the first segment as the provider.
  const slashed = parseRoleProfile("explorer", "---\ntools: read\nmodel: proxy/v1/deepseek\n---\nbody\n", "test:slashed");
  assert.equal(slashed.model, "proxy/v1/deepseek");

  const suffixed = parseRoleProfile("explorer", "---\ntools: read\nmodel: opencode-go/deepseek-v4-flash:high\n---\nbody\n", "test:suffix");
  assert.equal(suffixed.model, "opencode-go/deepseek-v4-flash:high");

  // Profile absence does not choose a model; settings/session resolution does.
  assert.equal(parseRoleProfile("explorer", "---\ntools: read\n---\nbody\n", "test:no-model").model, undefined);
});

test("a corrupt profile is refused with the role name and the reason (every shape)", () => {
  const corrupt: Array<[string, string, RegExp]> = [
    ["no opening frontmatter", "tools: read\n\nbody", /role profile for "explorer" must open with a "---"/],
    ["unclosed frontmatter", "---\ntools: read\n\nbody", /frontmatter for role "explorer" is never closed/],
    ["unknown key", "---\ntheme: dark\ntools: read\n---\nbody", /unknown frontmatter key "theme" for role "explorer"/],
    ["model without provider", "---\ntools: read\nmodel: sonnet\n---\nbody", /"model" for role "explorer" must be a fully qualified "provider\/model\[:thinking\]" reference/],
    ["suffixed model without provider", "---\ntools: read\nmodel: deepseek-v4-flash:high\n---\nbody", /fully qualified "provider\/model\[:thinking\]" reference/],
    ["empty model", "---\ntools: read\nmodel:\n---\nbody", /"model" for role "explorer" is empty/],
    ["duplicate model", "---\ntools: read\nmodel: a/b\nmodel: c/d\n---\nbody", /duplicate "model" key for role "explorer"/],
    ["missing tools", "---\n---\nbody", /has no "tools" key/],
    ["empty tools list", "---\ntools:\n---\nbody", /"tools" list for role "explorer" is empty/],
    ["unparseable line", "---\ntools: read\nnot a key\n---\nbody", /cannot parse frontmatter line/],
    ["unknown tool", "---\ntools: read, bash\n---\nbody", /declares unknown tool "bash"/],
    ["empty body", "---\ntools: read\n---\n", /empty instruction body/],
  ];
  for (const [name, text, reason] of corrupt) {
    assert.throws(() => parseRoleProfile("explorer", text, `test:${name}`), reason, name);
  }
});

test("an unknown tool in a file profile is rejected at load, not silently dropped", () => {
  const dir = tempDir("sigma-profile-unknown-");
  writeFileSync(join(dir, "fixer.md"), "---\ntools: read, sudo\n---\nbody\n", "utf8");
  assert.throws(() => loadRoleProfileFrom(dir, "fixer"), /role "fixer" declares unknown tool "sudo"/);
});

// ──────────────────────────────────────────────── modelFallbacks frontmatter ──

test("modelFallbacks parses in both block-list and inline forms", () => {
  const block = parseRoleProfile(
    "explorer",
    ["---", "tools: read", "model: opencode-go/omen-alpha", "modelFallbacks:", "  - parent", "  - opencode-go/deepseek-v4-flash:high", "---", "body"].join("\n"),
    "test:block-fallbacks",
  );
  assert.deepEqual(block.modelFallbacks, ["parent", "opencode-go/deepseek-v4-flash:high"]);

  const inline = parseRoleProfile(
    "explorer",
    "---\ntools: read\nmodel: opencode-go/omen-alpha\nmodelFallbacks: parent, opencode-go/deepseek-v4-flash\n---\nbody\n",
    "test:inline-fallbacks",
  );
  assert.deepEqual(inline.modelFallbacks, ["parent", "opencode-go/deepseek-v4-flash"]);

  // Absent stays undefined: no fallback chain is declared.
  assert.equal(parseRoleProfile("explorer", "---\ntools: read\nmodel: a/b\n---\nbody\n", "test:no-fallbacks").modelFallbacks, undefined);

  // A declared chain without a "model:" pin is legal (tier 1 is the implicit parent).
  const noModel = parseRoleProfile("explorer", "---\ntools: read\nmodelFallbacks: parent\n---\nbody\n", "test:fallbacks-no-model");
  assert.deepEqual(noModel.modelFallbacks, ["parent"]);
  assert.equal(noModel.model, undefined);
});

test("modelFallbacks corruption shapes all throw with role, origin and a fix", () => {
  const corrupt: Array<[string, string, RegExp]> = [
    ["empty list", "---\ntools: read\nmodelFallbacks:\n---\nbody", /"modelFallbacks" list for role "explorer" is empty \(omit the key to disable runtime fallback\)/],
    ["whitespace-only list", "---\ntools: read\nmodelFallbacks:\n  -   \n---\nbody", /"modelFallbacks" list for role "explorer" is empty/],
    ["duplicate key", "---\ntools: read\nmodelFallbacks: parent\nmodelFallbacks: parent\n---\nbody", /duplicate "modelFallbacks" key for role "explorer"/],
    ["three entries", "---\ntools: read\nmodelFallbacks: a/b, c/d, e/f\n---\nbody", /at most 2 fallback tiers are supported \(3 tiers total including the initial model\)/],
    ["bare id", "---\ntools: read\nmodelFallbacks: parent, deepseek-v4-flash\n---\nbody", /"modelFallbacks" entry for role "explorer" must be "parent" or a fully qualified "provider\/model\[:thinking\]" reference/],
    ["parent as model pin", "---\ntools: read\nmodel: parent\n---\nbody", /fully qualified "provider\/model\[:thinking\]" reference/],
  ];
  for (const [name, text, reason] of corrupt) {
    assert.throws(() => parseRoleProfile("explorer", text, `test:${name}`), reason, name);
  }
});

test("the unknown-key error names the new supported key", () => {
  assert.throws(
    () => parseRoleProfile("explorer", "---\ntheme: dark\ntools: read\n---\nbody\n", "test:unknown-key"),
    /supported keys: tools, modelFallbacks/,
  );
});

test("the built-in fallback profile declares no modelFallbacks (pre-fallback behaviour verbatim)", () => {
  assert.equal(builtinRoleProfile("explorer").modelFallbacks, undefined);
  assert.equal("modelFallbacks" in builtinRoleProfile("explorer"), false);
});

test("a file profile's modelFallbacks pass through loadRoleProfileFrom", () => {
  const dir = tempDir("sigma-profile-fallbacks-");
  writeFileSync(
    join(dir, "explorer.md"),
    "---\ntools: read\nmodel: opencode-go/omen-alpha\nmodelFallbacks: parent\n---\nbody\n",
    "utf8",
  );
  const profile = loadRoleProfileFrom(dir, "explorer");
  assert.equal(profile.source, "file");
  assert.deepEqual(profile.modelFallbacks, ["parent"]);
});

// ────────────────────────────────────────────────── missing-file fallback ─────

test("a missing profile file falls back to the built-ins with a one-time stderr note", () => {
  const dir = tempDir("sigma-profile-missing-");
  const stderr: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    for (let round = 0; round < 3; round += 1) {
      const profile = loadRoleProfileFrom(dir, "librarian");
      assert.equal(profile.source, "builtin");
      assert.deepEqual([...profile.tools], [...ROLE_TOOLS.librarian]);
      assert.equal(profile.instructions, ROLE_INSTRUCTIONS.librarian);
    }
  } finally {
    process.stderr.write = original;
  }
  // `reportSuppressed` style: it reports, and it never repeats per (dir, role).
  assert.equal(stderr.length, 1, `expected exactly one fallback note, got ${stderr.length}`);
  assert.match(stderr[0], /\[pi-sigma\] role profile .+librarian\.md not found; role "librarian" falls back/);
});

test("the generated fallback module is exactly what the shipped profiles render (drift guard)", () => {
  // The three Markdown files are the only hand-maintained source; the fallback
  // tables are generated from them. This is the guard that they were actually
  // regenerated after the last Markdown edit — not "two human texts agree".
  const rendered = renderRoleFallbacks();
  const check = checkRoleFallbacks();
  assert.ok(check.ok, check.reason);
  // Deterministic: the same inputs always render byte-identically.
  assert.equal(renderRoleFallbacks(), rendered, "the generator must be deterministic");

  for (const role of ROLES as readonly SigmaRole[]) {
    const file = loadRoleProfileFrom(ROLE_PROFILE_DIR, role);
    assert.equal(file.source, "file", `${role}.md must exist in the shipped profile dir`);
    // The fallback file the runtime actually serves is the generated one, and
    // it matches the on-disk profile it was produced from.
    assert.deepEqual([...file.tools], [...ROLE_TOOLS[role]], `${role} file tools must match the generated fallback table`);
    assert.equal(file.instructions, builtinRoleProfile(role).instructions, `${role} file body must match the generated fallback text`);
    // Hard boundary, unchanged: no Markdown edit can add a tool name the code
    // whitelist has never vetted (`bash` can never appear here).
    for (const tool of file.tools) {
      assert.ok(KNOWN_CHILD_TOOLS.includes(tool), `${role}.md declares tool "${tool}" outside the code-owned whitelist`);
    }
    assert.equal(file.model, undefined, `${role}.md must not configure a model default`);
    assert.deepEqual(file.modelFallbacks, ["parent"], `${role}.md keeps its existing fallback policy`);
  }
  assert.equal(loadRoleProfile("explorer").source, "file");
  for (const role of ROLES) assert.equal(loadRoleProfile(role).model, undefined);
});

test("the shared drift checker rejects stale and missing output without rewriting either", () => {
  const path = join(tempDir("sigma-role-drift-"), "fallbacks.ts");
  assert.equal(checkRoleFallbacks(path).ok, false);
  assert.match(checkRoleFallbacks(path).reason!, /cannot be read/);
  assert.equal(existsSync(path), false);
  for (const content of ["stale fixture\n", renderRoleFallbacks()]) {
    writeFileSync(path, content);
    const before = statSync(path, { bigint: true });
    const result = checkRoleFallbacks(path);
    assert.equal(result.ok, content !== "stale fixture\n");
    if (!result.ok) assert.match(result.reason!, /is stale/);
    assert.equal(readFileSync(path, "utf8"), content);
    assert.equal(statSync(path, { bigint: true }).mtimeNs, before.mtimeNs);
  }
});

test("self_report is authorized for every shipped role and fallback without widening other capabilities", () => {
  const expected = {
    explorer: ["read", "grep", "find", "ls", "self_report"],
    librarian: ["read", "grep", "find", "ls", "web_search", "web_fetch", "self_report"],
    fixer: ["read", "grep", "find", "ls", "edit", "write", "run", "self_report"],
  };
  assert.deepEqual([...KNOWN_CHILD_TOOLS], ["read", "grep", "find", "ls", "web_search", "web_fetch", "edit", "write", "run", "self_report"]);
  const missingDir = tempDir("sigma-self-report-profile-");
  for (const role of ROLES) {
    assert.deepEqual([...loadRoleProfile(role).tools], expected[role]);
    assert.deepEqual([...builtinRoleProfile(role).tools], expected[role]);
    const fallback = loadRoleProfileFrom(missingDir, role);
    assert.deepEqual([...fallback.tools], expected[role]);
    assert.equal(fallback.model, undefined);
    assert.equal(fallback.modelFallbacks, undefined);
    assert.deepEqual(parseRoleProfile(role, "---\ntools: self_report\n---\nbody", "test:self-report").tools, ["self_report"]);
    for (const tool of ["bash", "powershell", "sudo", "subagent"]) {
      assert.throws(() => parseRoleProfile(role, `---\ntools: self_report, ${tool}\n---\nbody`, "test:boundary"), /declares unknown tool/);
    }
  }
});

test("the built-in fallback carries no model pin (settings remain the default source)", () => {
  const dir = tempDir("sigma-profile-nopin-");
  assert.equal(builtinRoleProfile("explorer").model, undefined);
  assert.equal(loadRoleProfileFrom(dir, "explorer").model, undefined, "missing file must not invent a default model");
});

// ─────────────────────────── unreadable profile is visible in the dispatch result ──

test("a profile that declares no pin stays silent; a profile that could not be read does not", () => {
  const fileNoPin: RoleProfile = { tools: ["read", "grep"], instructions: "body", source: "file" };
  assert.equal(
    profileFallbackNotice("explorer", fileNoPin, "acme/model"),
    undefined,
    "a role that deliberately declares no model must not be reported as degraded",
  );

  const missing = builtinRoleProfile("explorer");
  const notice = profileFallbackNotice("explorer", missing, "qwen-token-plan-cn/qwen3.8-flash", "/nowhere/agents");
  assert.ok(notice, "an unreadable profile must produce a notice, not a silent default");
  // The notice has to be actionable: which file, which role, what the child is
  // actually running on, and the fact that tools/instructions degraded too.
  assert.match(notice, /\/nowhere\/agents\/explorer\.md/);
  assert.match(notice, /tool allowlist, instructions, or modelFallbacks/);
  assert.match(notice, /default model is unaffected/);
  assert.match(notice, /qwen-token-plan-cn\/qwen3\.8-flash/);
});

test("retired model frontmatter produces an actionable migration notice without changing fallback policy", () => {
  const dir = tempDir("sigma-profile-retired-model-");
  writeFileSync(join(dir, "explorer.md"), "---\ntools: read\nmodel: old/model:high\nmodelFallbacks: old/model:high, parent\n---\nbody\n");
  const profile = loadRoleProfileFrom(dir, "explorer");
  assert.equal(profile.model, "old/model:high");
  assert.deepEqual(profile.modelFallbacks, ["old/model:high", "parent"]);
  const notice = profileFallbackNotice("explorer", profile, "current/model", dir);
  assert.match(notice ?? "", /retired "model:" line \(old\/model:high\)/);
  assert.match(notice ?? "", /ignored and does not participate in resolution/);
  assert.match(notice ?? "", /Move this default to \/pi-sigma/);
  assert.ok(notice?.includes(join(dir, "explorer.md")));
});

test("a child with no resolved model is still named honestly in the notice", () => {
  const notice = profileFallbackNotice("librarian", builtinRoleProfile("librarian"), undefined);
  assert.ok(notice);
  assert.match(notice, /pi's own default/);
  assert.match(notice, /librarian\.md/);
});

test("the subagent extension composes both degradation notices instead of only the resolver's", () => {
  // Precedent for a source-level assertion: test/probe-stalled.test.ts reads its
  // subject. The wiring is the fix here, and it is not reachable as an import.
  const source = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");
  assert.match(source, /profileFallbackNotice\(params\.role, profile, model\)/);
  assert.match(
    source,
    /modelNotice: notices\.length > 0 \? notices\.join\("\\n"\) : undefined/,
    "a dropped pin and an unreadable profile must both reach the dispatch result",
  );
  // The tool description must tell the parent model this is reported, or the
  // parent has no reason to look for it.
  assert.match(source, /unreadable profiles also produce a notice/);
});

// ────────────────────────────────────── `--tools` / guard same-source wiring ──
test("--tools, PI_SIGMA_ALLOWED_TOOLS and options.profile are one boundary, not three", () => {
  const profile: RoleProfile = { tools: ["read", "grep", "ls"], instructions: "custom body", source: "file" };

  const args = buildPaneChildArgs({ ...base, profile }, "/agent", "/src");
  const toolsArg = args[args.indexOf("--tools") + 1];
  assert.equal(toolsArg, "read,grep,ls", "argv must carry the profile tools, not the built-in explorer list");

  const env = childEnv({ ...base, profile });
  assert.deepEqual(JSON.parse(env.PI_SIGMA_ALLOWED_TOOLS), [...profile.tools]);
  // The exact same-source claim: whatever argv advertises, the guard enforces.
  assert.deepEqual(JSON.parse(env.PI_SIGMA_ALLOWED_TOOLS), toolsArg.split(","));
  assert.deepEqual([...childToolBoundary({ ...base, profile })], [...profile.tools]);

  // No profile (old tests, probes, hand-built options): both channels fall
  // back to the built-in table for the role — nothing dangles.
  const fallbackArgs = buildPaneChildArgs(base, "/agent", "/src");
  assert.equal(fallbackArgs[fallbackArgs.indexOf("--tools") + 1], ROLE_TOOLS.explorer.join(","));
  assert.deepEqual(JSON.parse(childEnv(base).PI_SIGMA_ALLOWED_TOOLS), [...ROLE_TOOLS.explorer]);
});

test("the child access guard honours the env boundary and only falls back without it", async () => {
  const { allowedToolsForChild } = await import("../../runtime/child/access-guard.ts");
  const saved = process.env.PI_SIGMA_ALLOWED_TOOLS;
  try {
    process.env.PI_SIGMA_ALLOWED_TOOLS = JSON.stringify(["read", "grep", "ls"]);
    assert.deepEqual([...allowedToolsForChild("explorer")], ["read", "grep", "ls"], "profile-driven env wins over the table");
    // Malformed or empty env never widens: it degrades to the built-in table.
    process.env.PI_SIGMA_ALLOWED_TOOLS = "not json";
    assert.deepEqual([...allowedToolsForChild("explorer")], [...ROLE_TOOLS.explorer]);
    process.env.PI_SIGMA_ALLOWED_TOOLS = JSON.stringify([]);
    assert.deepEqual([...allowedToolsForChild("fixer")], [...ROLE_TOOLS.fixer]);
    delete process.env.PI_SIGMA_ALLOWED_TOOLS;
    assert.deepEqual([...allowedToolsForChild("fixer")], [...ROLE_TOOLS.fixer], "no env: built-in table fallback");
    assert.equal(allowedToolsForChild("wizard").size, 0, "unknown role with no env gets no tools at all");
  } finally {
    if (saved === undefined) delete process.env.PI_SIGMA_ALLOWED_TOOLS;
    else process.env.PI_SIGMA_ALLOWED_TOOLS = saved;
  }
});

// ─────────────────────────────────────────────── fixed assembly order ─────────

test("prompt assembly order is envelope → profile body → code-injected discipline", () => {
  const profile: RoleProfile = { tools: ["read"], instructions: "PROFILE_BODY_MARKER_XYZZY", source: "file" };
  const prompt = makeChildPrompt("explorer", "Do the thing", [], ["/tmp/work"], "/tmp/scratch", profile);

  const envelope = prompt.indexOf("Authorized read roots:");
  const task = prompt.indexOf("Task:\nDo the thing");
  const guidance = prompt.indexOf("No fixed report sections are required.");
  const body = prompt.indexOf("PROFILE_BODY_MARKER_XYZZY");
  const discipline = prompt.indexOf(CHILD_DISCIPLINE[0]);
  assert.ok(0 <= envelope && envelope < task && task < guidance && guidance < body, "profile body comes after the envelope");
  assert.ok(body < discipline, "discipline clauses come after the profile body");
  assert.equal(prompt.split("No fixed report sections are required.").length - 1, 1, "report guidance is injected exactly once");
  assert.doesNotMatch(prompt, /Default report sections/);
  for (let index = 0; index < CHILD_DISCIPLINE.length; index += 1) {
    assert.equal(prompt.split(CHILD_DISCIPLINE[index]).length - 1, 1, `discipline clause ${index} is injected exactly once`);
    if (index > 0) assert.ok(prompt.indexOf(CHILD_DISCIPLINE[index - 1]) < prompt.indexOf(CHILD_DISCIPLINE[index]));
  }

  // The clauses are code's — a profile can neither drop them nor replace Task
  // priority with the old topical rejection rule.
  assert.doesNotMatch(prompt, /If the task is outside your role/);
  assert.equal(prompt.split("PROFILE_BODY_MARKER_XYZZY").length - 1, 1);

  // Built-in fallback keeps the same order and the same single injection.
  const fallback = makeChildPrompt("explorer", "Do the thing", [], ["/tmp/work"], "/tmp/scratch");
  assert.ok(fallback.indexOf(ROLE_INSTRUCTIONS.explorer) < fallback.indexOf(CHILD_DISCIPLINE[0]));
  assert.equal(fallback.split("You may receive parent follow-up messages").length - 1, 1);

  // Revive envelopes ride the same assembly: the marker body still sits
  // between the envelope and the discipline clauses.
  const revived = makeRevivePrompt("explorer", "original", "wall_timeout", "continue", [], ["/tmp/work"], "/tmp/scratch", profile);
  assert.ok(revived.indexOf("[Pi Sigma revive — resuming your previous session]") < bodyOf(revived));
  assert.ok(bodyOf(revived) < revived.indexOf(CHILD_DISCIPLINE[0]));
});

function bodyOf(prompt: string): number {
  return prompt.indexOf("PROFILE_BODY_MARKER_XYZZY");
}
