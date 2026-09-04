/**
 * Child model resolution (`runtime/model-default.ts`): the three tiers, and the
 * contract that an unusable role pin degrades to the parent model *loudly*.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveChildModel, splitModelRef } from "../runtime/model-default.ts";

const AVAILABLE = new Set(["opencode-go/omen-alpha", "qwen-token-plan-cn/qwen3.8-flash"]);
const isAvailable = (provider: string, modelId: string) => AVAILABLE.has(`${provider}/${modelId}`);
const PARENT = "qwen-token-plan-cn/qwen3.8-flash";

// ─────────────────────────────────────────────────────────── splitModelRef ─────

test("splitModelRef takes only the first segment as the provider and rejects bare ids", () => {
  assert.deepEqual(splitModelRef("opencode-go/omen-alpha"), { provider: "opencode-go", modelId: "omen-alpha" });
  // Model ids may contain slashes; the provider is still the head.
  assert.deepEqual(splitModelRef("proxy/v1/deepseek"), { provider: "proxy", modelId: "v1/deepseek" });
  for (const bad of ["omen-alpha", "", "   ", "opencode-go/", "opencode-go/", "a b/c", "opencode-go/omen alpha"]) {
    assert.equal(splitModelRef(bad), undefined, `${JSON.stringify(bad)} must not be accepted as a pin`);
  }
});

// ───────────────────────────────────────────────────────────────── tiers ───────

test("an explicit model argument wins and is forwarded verbatim, validated or not", () => {
  // Deliberately NOT probed against the registry: `resume` with a working-model
  // override must keep working for ids this session has never listed.
  const forced = resolveChildModel({ requested: "brand-new-provider/new-model", pinned: "opencode-go/omen-alpha", parent: PARENT, isAvailable });
  assert.deepEqual(forced, { model: "brand-new-provider/new-model", source: "requested" });

  // A bare id is the user's problem, not the resolver's — pi resolves it.
  assert.equal(
    resolveChildModel({ requested: "omen-alpha", pinned: "opencode-go/omen-alpha", parent: PARENT, isAvailable }).model,
    "omen-alpha",
  );
  // Whitespace-only is "not provided", so it must not become an empty --model.
  assert.equal(
    resolveChildModel({ requested: "   ", pinned: "opencode-go/omen-alpha", parent: PARENT, isAvailable }).source,
    "profile",
  );
});

test("an honoured pin replaces the parent model, which is what makes the pin worth having", () => {
  const resolved = resolveChildModel({ pinned: "opencode-go/omen-alpha", parent: PARENT, isAvailable });
  assert.equal(resolved.model, "opencode-go/omen-alpha");
  assert.equal(resolved.source, "profile");
  assert.equal(resolved.notice, undefined, "a working pin must stay quiet");
});

test("an unavailable pin is dropped to the parent model with a notice that says how to fix it", () => {
  const resolved = resolveChildModel({ pinned: "opencode-go/gone-model", parent: PARENT, isAvailable });
  assert.equal(resolved.model, PARENT, "the child still runs, on the parent model");
  assert.equal(resolved.source, "parent");
  assert.match(resolved.notice ?? "", /opencode-go\/gone-model/);
  assert.match(resolved.notice ?? "", /no resolved credentials|not available/);
  assert.match(resolved.notice ?? "", /inherits the parent model qwen-token-plan-cn\/qwen3.8-flash/);
  assert.match(resolved.notice ?? "", /runtime\/agents\/<role>\.md/, "the notice must point at the file to edit");
});

test("a malformed pin fails the same way instead of reaching the child as a bad --model", () => {
  // parseRoleProfile rejects this, so reaching the resolver means an older or
  // hand-fed profile: degrade rather than launch a child pi will only 401 on.
  const resolved = resolveChildModel({ pinned: "omen-alpha", parent: PARENT, isAvailable });
  assert.equal(resolved.model, PARENT);
  assert.match(resolved.notice ?? "", /fully qualified/);
});

test("with no pin the behaviour is exactly the historical parent inheritance", () => {
  assert.deepEqual(resolveChildModel({ parent: PARENT, isAvailable }), { model: PARENT, source: "parent" });
  // No parent model loaded either: pass through and let pi decide.
  assert.deepEqual(resolveChildModel({ isAvailable }), { source: "none" });
  assert.deepEqual(resolveChildModel({ pinned: "  ", isAvailable }), { source: "none" });
});

test("a pin survives when there is no parent model to inherit (independent defaults)", () => {
  const resolved = resolveChildModel({ pinned: "opencode-go/omen-alpha", isAvailable });
  assert.equal(resolved.source, "profile");
  assert.equal(resolved.model, "opencode-go/omen-alpha");
});

test("an unavailable pin with no parent model degrades to pi's default and still reports", () => {
  const resolved = resolveChildModel({ pinned: "opencode-go/gone-model", isAvailable });
  assert.equal(resolved.model, undefined);
  assert.equal(resolved.source, "none");
  assert.match(resolved.notice ?? "", /pi's own default/);
});

test("a registry probe that throws counts as unavailable and never breaks dispatch", () => {
  const resolved = resolveChildModel({
    pinned: "opencode-go/omen-alpha",
    parent: PARENT,
    isAvailable: () => {
      throw new Error("registry not ready");
    },
  });
  assert.equal(resolved.model, PARENT);
  assert.match(resolved.notice ?? "", /dropped/);
});
