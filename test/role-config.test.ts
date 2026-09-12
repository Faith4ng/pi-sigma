import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  EMPTY_ROLE_CONFIG,
  composeRolePin,
  loadRoleConfig,
  overrideDroppedNotice,
  resolveRolePin,
  roleConfigPath,
  saveRoleConfig,
  type RoleConfig,
} from "../runtime/role-config.ts";
import { tempDir, test } from "./temp-dir.ts";

function useAgentDir(context: TestContext): string {
  const dir = tempDir("sigma-role-config-agent-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  return dir;
}

test("missing file returns an empty config without creating it", (context) => {
  const dir = useAgentDir(context);
  const path = join(dir, "missing", "pi-sigma.json");
  const loaded = loadRoleConfig(path);
  assert.deepEqual(loaded.config, EMPTY_ROLE_CONFIG);
  assert.deepEqual(loaded.warnings, []);
  assert.equal(existsSync(path), false);
});

test("valid config saves atomically, round-trips, and creates its parent privately", (context) => {
  const dir = useAgentDir(context);
  const path = join(dir, "nested", "agent", "pi-sigma.json");
  const config: RoleConfig = {
    version: 1,
    roles: {
      explorer: { model: "opencode-go/glm-5.3-flash", thinking: "max" },
      fixer: { thinking: "high" },
    },
  };

  saveRoleConfig(config, path);
  assert.deepEqual(loadRoleConfig(path), { config, warnings: [] });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, "nested", "agent")).filter((name) => name.endsWith(".tmp")), []);
  assert.equal(
    readFileSync(path, "utf8"),
    `${JSON.stringify(config, null, 2)}\n`,
  );
});

test("invalid JSON, wrong version, and array roles each degrade with one warning", (context) => {
  const dir = useAgentDir(context);
  const cases: Array<[string, string]> = [
    ["invalid.json", "{"],
    ["version.json", JSON.stringify({ version: 2, roles: {} })],
    ["roles.json", JSON.stringify({ version: 1, roles: [] })],
  ];
  for (const [name, text] of cases) {
    const path = join(dir, name);
    writeFileSync(path, text, "utf8");
    const loaded = loadRoleConfig(path);
    assert.deepEqual(loaded.config, EMPTY_ROLE_CONFIG, name);
    assert.equal(loaded.warnings.length, 1, name);
    assert.match(loaded.warnings[0].message, /ignoring every role override\.$/, name);
  }
});

test("bad role and fields warn at the right scope while valid sibling fields survive", (context) => {
  const dir = useAgentDir(context);
  const path = join(dir, "pi-sigma.json");
  writeFileSync(path, JSON.stringify({
    version: 1,
    roles: {
      wizard: { model: "a/b" },
      explorer: { model: "bare-id", thinking: "high" },
      librarian: { model: "acme/catalogue", thinking: "extreme" },
    },
  }), "utf8");

  const loaded = loadRoleConfig(path);
  assert.deepEqual(loaded.config, {
    version: 1,
    roles: {
      explorer: { thinking: "high" },
      librarian: { model: "acme/catalogue" },
    },
  });
  assert.equal(loaded.warnings.length, 3);
  assert.equal(loaded.warnings[0].role, undefined);
  assert.equal(loaded.warnings[1].role, "explorer");
  assert.equal(loaded.warnings[2].role, "librarian");
  assert.match(loaded.warnings[0].message, /unknown role "wizard"/);
  assert.match(loaded.warnings[1].message, /fully qualified/);
  assert.match(loaded.warnings[2].message, /thinking.*off, minimal, low, medium, high, xhigh, max/);
});

test("composeRolePin resolves model and thinking as independent axes", (context) => {
  useAgentDir(context);
  assert.deepEqual(
    composeRolePin("profile/base:high", { model: "override/model" }),
    { pin: "override/model:high" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:high", { thinking: "max" }),
    { pin: "profile/base:max" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:high", { model: "override/model", thinking: "low" }),
    { pin: "override/model:low" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:minimal", { model: "override/model:xhigh" }),
    { pin: "override/model:xhigh" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:minimal", { model: "override/model:xhigh", thinking: "off" }),
    { pin: "override/model:off" },
  );
  assert.deepEqual(composeRolePin(undefined, { model: "override/model" }), { pin: "override/model" });
  assert.deepEqual(composeRolePin(undefined, { thinking: "max" }), { thinkingInert: true });
  assert.deepEqual(composeRolePin("profile/base:high", undefined), { pin: "profile/base:high" });
});

test("resolveRolePin accepts, vetoes, and bypasses overrides without silent fallback", (context) => {
  useAgentDir(context);
  assert.deepEqual(resolveRolePin({
    profilePin: "profile/base:high",
    override: { model: "override/model", thinking: "max" },
    vet: () => ({ ok: true }),
    parent: "parent/model",
  }), { pin: "override/model:max" });

  const vetoed = resolveRolePin({
    profilePin: "profile/base:high",
    override: { model: "override/model" },
    vet: () => ({ ok: false, reason: "credentials are missing" }),
    parent: "parent/model",
  });
  assert.equal(vetoed.pin, "profile/base:high");
  assert.match(vetoed.notice ?? "", /override\/model:high/);
  assert.match(vetoed.notice ?? "", /role profile pin profile\/base:high/);

  let vetted = false;
  assert.deepEqual(resolveRolePin({
    profilePin: "profile/base:high",
    vet: () => {
      vetted = true;
      return { ok: false };
    },
  }), { pin: "profile/base:high" });
  assert.equal(vetted, false);
});

test("thinking-only override without any base is inert and visible", (context) => {
  useAgentDir(context);
  const resolved = resolveRolePin({
    override: { thinking: "max" },
    vet: () => ({ ok: true }),
  });
  assert.equal(resolved.pin, undefined);
  assert.equal(resolved.thinkingInert, true);
  assert.match(resolved.notice ?? "", /thinking "max"/);
  assert.match(resolved.notice ?? "", /inert until a model is set/);
});

test("override notices point to user config and never tell users to edit role profiles", (context) => {
  const dir = useAgentDir(context);
  assert.equal(roleConfigPath(), join(dir, "pi-sigma.json"));
  const notice = overrideDroppedNotice("bad/model", "unavailable", undefined, "parent/model");
  assert.match(notice, /bad\/model/);
  assert.match(notice, /parent model parent\/model/);
  assert.ok(notice.includes(roleConfigPath()));
  assert.doesNotMatch(notice, /runtime\/agents\//);
});
