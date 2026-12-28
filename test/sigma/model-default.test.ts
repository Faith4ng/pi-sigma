/**
 * Child model resolution (`runtime/sigma/model-default.ts`): the three tiers, and the
 * contract that an unusable role pin degrades to the parent model *loudly*.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveChildModel, splitModelRef, splitThinkingSuffix, vetModelReference } from "../../runtime/sigma/model-default.ts";

const AVAILABLE = new Set([
  "opencode-go/omen-alpha",
  "opencode-go/deepseek-v4-flash",
  "qwen-token-plan-cn/qwen3.8-flash",
]);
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

test("splitThinkingSuffix recognizes only pi's known thinking levels", () => {
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    assert.deepEqual(splitThinkingSuffix(`opencode-go/model:${level}`), {
      base: "opencode-go/model",
      thinking: level,
    });
  }
  assert.deepEqual(splitThinkingSuffix("opencode-go/model:latest"), { base: "opencode-go/model:latest" });
  assert.deepEqual(splitThinkingSuffix("opencode-go/model"), { base: "opencode-go/model" });
  assert.deepEqual(splitThinkingSuffix("opencode-go/model:"), { base: "opencode-go/model:" });
  assert.deepEqual(splitThinkingSuffix("opencode-go/model:high:extra"), { base: "opencode-go/model:high:extra" });
  // Deliberate collision trade-off: only pi's seven known suffixes are structural.
  assert.deepEqual(splitThinkingSuffix("provider/model-id:max"), { base: "provider/model-id", thinking: "max" });
});

test("a suffixed pin probes its base and forwards the full pi model pattern", () => {
  const resolved = resolveChildModel({ pinned: "opencode-go/deepseek-v4-flash:high", parent: PARENT, isAvailable });
  assert.equal(resolved.model, "opencode-go/deepseek-v4-flash:high");
  assert.equal(resolved.source, "profile");
  assert.equal(resolved.notice, undefined);
});

test("a suffixed unavailable pin names the base in its notice", () => {
  const resolved = resolveChildModel({ pinned: "opencode-go/nope-model:high", parent: PARENT, isAvailable });
  assert.equal(resolved.model, PARENT);
  assert.equal(resolved.source, "parent");
  assert.match(resolved.notice ?? "", /provider "opencode-go" model "nope-model" is not available/);
  assert.match(resolved.notice ?? "", /Change the current-session override or persistent default via \/pi-sigma/);
  assert.doesNotMatch(resolved.notice ?? "", /role profile pins|runtime\/agents\/|"model:" line/);
});

test("an invalid thinking suffix stays part of the probed model id", () => {
  const probes: string[] = [];
  const resolved = resolveChildModel({
    pinned: "opencode-go/omen-alpha:bogus",
    parent: PARENT,
    isAvailable: (provider, modelId) => {
      probes.push(`${provider}/${modelId}`);
      return false;
    },
  });
  assert.deepEqual(probes, ["opencode-go/omen-alpha:bogus"]);
  assert.equal(resolved.model, PARENT);
  assert.equal(resolved.source, "parent");
});

test("a bare suffixed id is still not a fully qualified pin", () => {
  const resolved = resolveChildModel({ pinned: "omen-alpha:high", parent: PARENT, isAvailable });
  assert.equal(resolved.model, PARENT);
  assert.equal(resolved.source, "parent");
  assert.match(resolved.notice ?? "", /fully qualified/);
});

test("a suffixed model id may contain additional slashes", () => {
  const probes: string[] = [];
  const resolved = resolveChildModel({
    pinned: "proxy/v1/deepseek:low",
    parent: PARENT,
    isAvailable: (provider, modelId) => {
      probes.push(`${provider}/${modelId}`);
      return provider === "proxy" && modelId === "v1/deepseek";
    },
  });
  assert.deepEqual(probes, ["proxy/v1/deepseek"]);
  assert.equal(resolved.model, "proxy/v1/deepseek:low");
  assert.equal(resolved.source, "profile");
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
  assert.match(resolved.notice ?? "", /configured role model is opencode-go\/gone-model/);
  assert.match(resolved.notice ?? "", /current-session override or persistent default via \/pi-sigma/, "the notice must point at the unified settings entry");
  assert.match(resolved.notice ?? "", /pass `model` explicitly/);
});

test("a malformed pin fails the same way instead of reaching the child as a bad --model", () => {
  // Role override normalization rejects this, but a direct caller can still
  // supply it: degrade rather than launch a child pi will only 401 on.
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

// ────────────────────────────────────────────────── vetModelReference ─────────

test("vetModelReference accepts valid pins and reports the two verbatim reasons", () => {
  assert.deepEqual(vetModelReference("opencode-go/omen-alpha", isAvailable), { ok: true });
  assert.deepEqual(vetModelReference("opencode-go/deepseek-v4-flash:high", isAvailable), { ok: true });
  assert.deepEqual(vetModelReference("omen-alpha", isAvailable), {
    ok: false,
    reason: 'it is not a fully qualified "provider/model[:thinking]" reference',
  });
  assert.deepEqual(vetModelReference("opencode-go/gone-model", isAvailable), {
    ok: false,
    reason: 'provider "opencode-go" model "gone-model" is not available (unknown id, or no resolved credentials)',
  });
  // A throwing probe is "unavailable", never a crash.
  assert.equal(
    vetModelReference("opencode-go/omen-alpha", () => {
      throw new Error("registry not ready");
    }).ok,
    false,
  );
});
