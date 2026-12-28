/**
 * Model fallback chain — Step 1 scope (invariants: `docs/MAINTENANCE.md` §1.2; design doc
 * deleted, recovery command in `docs/HISTORY.md` §3): `resolveModelPlan`, the
 * `classifyProviderFailure` classifier and the `limits.modelFallbacks`
 * budget. Step 1 never advances `plan.index`; the runtime advance is Step 2.
 *
 * The transport fixture is the real-machine capture from design appendix A
 * (2026-09-09 fixer task f6d7a03e): four `Error: fetch failed` lines plus
 * `Error: Retry failed after 3 attempts: fetch failed`, as captured by
 * `pane-runner.ts` and stored in the attempt's `error` text.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { invalidateSettingsCache, loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";
import { isolateAgentDir, resetSettingsFile } from "../isolate-agent-dir.ts";

isolateAgentDir();
import { resolveChildModel } from "../../runtime/sigma/model-default.ts";
import {
  classifyProviderFailure,
  looksLikeProviderQuotaError,
  modelFallbackBudget,
  resolveModelPlan,
} from "../../runtime/modules/subagent/model-chain.ts";
import { MAX_MODEL_FALLBACKS, MAX_MODEL_TIERS } from "../../runtime/modules/subagent/types.ts";

const AVAILABLE = new Set([
  "opencode-go/omen-alpha",
  "opencode-go/deepseek-v4-flash",
  "qwen-token-plan-cn/qwen3.8-flash",
]);
const isAvailable = (provider: string, modelId: string) => AVAILABLE.has(`${provider}/${modelId}`);
const PARENT = "qwen-token-plan-cn/qwen3.8-flash";

// ────────────────────────────────────────────────────── resolveModelPlan ─────

test("an explicit model leads the chain: verbatim and unprobed, declared fallbacks still follow (Q3)", () => {
  const probed: string[] = [];
  const result = resolveModelPlan({
    requested: "brand-new-provider/new-model",
    pinned: "opencode-go/omen-alpha",
    fallbacks: ["opencode-go/deepseek-v4-flash"],
    parent: PARENT,
    isAvailable: (provider, modelId) => {
      probed.push(`${provider}/${modelId}`);
      return AVAILABLE.has(`${provider}/${modelId}`);
    },
  });
  assert.deepEqual(result.plan.tiers, [
    { model: "brand-new-provider/new-model", source: "requested", declared: "brand-new-provider/new-model" },
    { model: "opencode-go/deepseek-v4-flash", source: "fallback", declared: "opencode-go/deepseek-v4-flash" },
  ]);
  assert.equal(result.plan.declared, true);
  assert.equal(result.plan.index, 0);
  // The requested model itself is never vetted; the declared fallback is.
  assert.deepEqual(probed, ["opencode-go/deepseek-v4-flash"]);
  // The requested path never grows the implicit parent tier: the parent safety
  // net belongs to the dropped-pin case only, and a requested tier is never
  // dropped (Q3).
  assert.ok(!result.plan.tiers.some((tier) => tier.model === PARENT), "no implicit parent tier under an explicit model");
  assert.equal(result.notice, undefined);

  // No declared fallbacks: the explicit model still behaves exactly like today.
  const alone = resolveModelPlan({
    requested: "brand-new-provider/new-model",
    pinned: "opencode-go/omen-alpha",
    parent: PARENT,
    isAvailable,
  });
  assert.deepEqual(alone.plan.tiers, [
    { model: "brand-new-provider/new-model", source: "requested", declared: "brand-new-provider/new-model" },
  ]);
  assert.equal(alone.plan.declared, false);
  assert.equal(alone.notice, undefined);

  // Whitespace-only requested is "not provided", so the chain still applies.
  assert.equal(
    resolveModelPlan({ requested: "  ", pinned: "opencode-go/omen-alpha", parent: PARENT, isAvailable }).plan.tiers[0]?.source,
    "profile",
  );

  // A declared fallback duplicating the explicit model is still dropped.
  const duplicate = resolveModelPlan({
    requested: "opencode-go/deepseek-v4-flash",
    fallbacks: ["opencode-go/deepseek-v4-flash"],
    parent: PARENT,
    isAvailable,
  });
  assert.deepEqual(duplicate.plan.tiers.map((tier) => tier.model), ["opencode-go/deepseek-v4-flash"]);
  assert.equal(duplicate.plan.declared, false);
  assert.match(duplicate.notice ?? "", /duplicate of an earlier tier/);
});

test("a working pin leads the chain and the declared fallbacks follow in profile order", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    fallbacks: ["parent", "opencode-go/deepseek-v4-flash"],
    parent: PARENT,
    isAvailable,
  });
  assert.deepEqual(result.plan.tiers, [
    { model: "opencode-go/omen-alpha", source: "profile", declared: "opencode-go/omen-alpha" },
    { model: PARENT, source: "fallback", declared: "parent" },
    { model: "opencode-go/deepseek-v4-flash", source: "fallback", declared: "opencode-go/deepseek-v4-flash" },
  ]);
  assert.equal(result.plan.declared, true);
  assert.equal(result.plan.index, 0);
  assert.equal(result.notice, undefined, "a fully honoured chain stays quiet");
});

test("a dropped pin makes the first usable declared fallback tier 1, with a notice line", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/gone-model",
    fallbacks: ["opencode-go/not-there-either", "opencode-go/deepseek-v4-flash", "opencode-go/omen-alpha"],
    parent: PARENT,
    isAvailable,
  });
  assert.equal(result.plan.tiers[0]?.model, "opencode-go/deepseek-v4-flash");
  assert.equal(result.plan.tiers[0]?.source, "fallback");
  assert.equal(result.plan.tiers.length, 2);
  assert.equal(result.plan.declared, true);
  assert.match(result.notice ?? "", /dropped role profile fallback "opencode-go\/not-there-either"/);
  assert.match(result.notice ?? "", /pin was dropped/);
  assert.match(result.notice ?? "", /starts on the next declared tier opencode-go\/deepseek-v4-flash/);
  assert.match(result.notice ?? "", /configured role model is opencode-go\/gone-model/);
  assert.match(result.notice ?? "", /Change the current-session override or persistent default via \/pi-sigma/);
  assert.match(result.notice ?? "", /pass `model` explicitly/);
  assert.doesNotMatch(result.notice ?? "", /role profile pins|runtime\/agents\/|"model:" line/);
});

test("a dropped pin with no declared fallback inherits the parent model with today's verbatim notice", () => {
  const planned = resolveModelPlan({ pinned: "opencode-go/gone-model", parent: PARENT, isAvailable });
  const classic = resolveChildModel({ pinned: "opencode-go/gone-model", parent: PARENT, isAvailable });
  assert.deepEqual(planned.plan.tiers, [{ model: PARENT, source: "parent", declared: PARENT }]);
  assert.equal(planned.notice, classic.notice, "the sentence must be the one shared copy, verbatim");
  assert.match(planned.notice ?? "", /configured role model is opencode-go\/gone-model/);
  assert.match(planned.notice ?? "", /current-session override or persistent default via \/pi-sigma/);
  assert.doesNotMatch(planned.notice ?? "", /role profile pins|runtime\/agents\/|"model:" line/);
  // With no parent model either, the same degradation, pi's own default.
  const noParent = resolveModelPlan({ pinned: "opencode-go/gone-model", isAvailable });
  assert.deepEqual(noParent.plan.tiers, []);
  assert.equal(noParent.notice, resolveChildModel({ pinned: "opencode-go/gone-model", isAvailable }).notice);
});

test("a parent token without a parent session model is dropped with a notice line", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    fallbacks: ["parent"],
    isAvailable,
  });
  assert.deepEqual(result.plan.tiers.map((tier) => tier.model), ["opencode-go/omen-alpha"]);
  assert.equal(result.plan.declared, false);
  assert.match(result.notice ?? "", /dropped role profile fallback "parent"/);
  assert.match(result.notice ?? "", /parent session has no model/);
});

test("declaring fallbacks without a pin keeps the parent model as the chain head", () => {
  // No resolved configuration pin means "inherit the parent model": a declared
  // fallback list must not silently replace that head of the chain (design §5.2).
  const result = resolveModelPlan({
    fallbacks: ["opencode-go/omen-alpha"],
    parent: PARENT,
    isAvailable,
  });
  assert.deepEqual(result.plan.tiers, [
    { model: PARENT, source: "parent", declared: PARENT },
    { model: "opencode-go/omen-alpha", source: "fallback", declared: "opencode-go/omen-alpha" },
  ]);
  assert.equal(result.plan.declared, true);
  assert.equal(result.notice, undefined, "a fully honoured chain stays quiet");

  // No parent model to inherit and no pin: the declared fallback is all there is.
  const orphan = resolveModelPlan({ fallbacks: ["opencode-go/omen-alpha"], isAvailable });
  assert.deepEqual(orphan.plan.tiers, [
    { model: "opencode-go/omen-alpha", source: "fallback", declared: "opencode-go/omen-alpha" },
  ]);
  assert.equal(orphan.plan.declared, false);
});

test("a registry probe that throws counts as unavailable and never breaks plan resolution", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    fallbacks: ["opencode-go/deepseek-v4-flash"],
    parent: PARENT,
    isAvailable: () => {
      throw new Error("registry not ready");
    },
  });
  assert.deepEqual(result.plan.tiers, [{ model: PARENT, source: "parent", declared: PARENT }]);
  assert.match(result.notice ?? "", /dropped/);
});

test("duplicate tiers are kept once, by verbatim model string (C3 dedup)", () => {
  // No resolved configuration pin: the parent model is tier 1, so the
  // redundant declared fallback is the
  // duplicate — only the first occurrence survives, and with one tier the chain
  // is not declared.
  const deduped = resolveModelPlan({ fallbacks: [PARENT], parent: PARENT, isAvailable });
  assert.deepEqual(deduped.plan.tiers, [{ model: PARENT, source: "parent", declared: PARENT }]);
  assert.equal(deduped.plan.declared, false);
  assert.match(deduped.notice ?? "", /duplicate of an earlier tier/);

  // A thinking suffix is part of the verbatim string: both tiers survive.
  const suffixed = resolveModelPlan({
    pinned: "opencode-go/deepseek-v4-flash",
    fallbacks: ["opencode-go/deepseek-v4-flash:high"],
    parent: PARENT,
    isAvailable,
  });
  assert.equal(suffixed.plan.tiers.length, 2);
  assert.equal(suffixed.plan.declared, true);

  // A duplicate declared fallback is dropped with a notice, not silently.
  const duplicate = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    fallbacks: ["opencode-go/deepseek-v4-flash", "opencode-go/deepseek-v4-flash"],
    parent: PARENT,
    isAvailable,
  });
  assert.equal(duplicate.plan.tiers.length, 2);
  assert.match(duplicate.notice ?? "", /duplicate of an earlier tier/);
});

test("maxFallbacks 0 drops every declared fallback but keeps the parent safety net", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/gone-model",
    fallbacks: ["opencode-go/deepseek-v4-flash", "opencode-go/omen-alpha"],
    parent: PARENT,
    maxFallbacks: 0,
    isAvailable,
  });
  assert.deepEqual(result.plan.tiers, [{ model: PARENT, source: "parent", declared: PARENT }]);
  assert.match(result.notice ?? "", /dropped role profile fallback "opencode-go\/deepseek-v4-flash": the limits\.modelFallbacks budget \(0\)/);
  assert.match(result.notice ?? "", /dropped role profile fallback "opencode-go\/omen-alpha": the limits\.modelFallbacks budget \(0\)/);
  assert.match(result.notice ?? "", /pin was dropped/);
});

test("the chain stops at MAX_MODEL_TIERS with a notice (defense in depth)", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    fallbacks: [
      "opencode-go/deepseek-v4-flash",
      "qwen-token-plan-cn/qwen3.8-flash",
      "qwen-token-plan-cn/qwen3.8-flash:max",
    ],
    parent: PARENT,
    maxFallbacks: MAX_MODEL_FALLBACKS + 1,
    isAvailable,
  });
  assert.equal(result.plan.tiers.length, MAX_MODEL_TIERS);
  assert.match(result.notice ?? "", /hard cap of 3 tiers/);
});

test("without declared fallbacks the plan equals resolveChildModel exactly (regression net)", () => {
  const cases: Array<{ name: string; input: Parameters<typeof resolveChildModel>[0] }> = [
    { name: "no pin, parent present", input: { parent: PARENT, isAvailable } },
    { name: "no pin, no parent", input: { isAvailable } },
    { name: "working pin, parent present", input: { pinned: "opencode-go/omen-alpha", parent: PARENT, isAvailable } },
    { name: "working suffixed pin", input: { pinned: "opencode-go/deepseek-v4-flash:high", parent: PARENT, isAvailable } },
    { name: "unavailable pin, parent present", input: { pinned: "opencode-go/gone-model", parent: PARENT, isAvailable } },
    { name: "unavailable pin, no parent", input: { pinned: "opencode-go/gone-model", isAvailable } },
    { name: "malformed pin, parent present", input: { pinned: "omen-alpha", parent: PARENT, isAvailable } },
    { name: "whitespace-only pin", input: { pinned: "   ", parent: PARENT, isAvailable } },
    {
      name: "registry probe throws",
      input: {
        pinned: "opencode-go/omen-alpha",
        parent: PARENT,
        isAvailable: () => {
          throw new Error("registry not ready");
        },
      },
    },
    {
      name: "explicit model wins",
      input: { requested: "brand-new-provider/new-model", pinned: "opencode-go/gone-model", parent: PARENT, isAvailable },
    },
  ];
  for (const { name, input } of cases) {
    const classic = resolveChildModel(input);
    const planned = resolveModelPlan(input);
    const tier = planned.plan.tiers[0];
    assert.deepEqual(
      { model: tier?.model, source: tier?.source ?? "none" },
      { model: classic.model, source: classic.source },
      `${name}: model/source`,
    );
    assert.deepEqual(planned.notice, classic.notice, `${name}: notice`);
  }
});

// ──────────────────────────────────────────────────── classifyProviderFailure ──

test("the real-machine transport fixture classifies as transport (design appendix A)", () => {
  const fixture = [
    " Error: fetch failed",
    " Error: fetch failed",
    " Error: fetch failed",
    " Error: fetch failed",
    " Error: Retry failed after 3 attempts: fetch failed",
  ].join("\n");
  const verdict = classifyProviderFailure({ failureKind: "missing_report", report: "", stderr: fixture });
  assert.equal(verdict?.class, "transport");
  assert.match(verdict?.reason ?? "", /transport/);
  assert.match(verdict?.evidence ?? "", /Error: (fetch failed|Retry failed after 3 attempts: fetch failed)/);
  // Each real line hits on its own, through both eligible failure kinds.
  for (const line of ["Error: fetch failed", "Error: Retry failed after 3 attempts: fetch failed"]) {
    assert.equal(classifyProviderFailure({ failureKind: "process_error", report: "", stderr: line })?.class, "transport");
    assert.equal(classifyProviderFailure({ failureKind: "premature_exit", report: "", stderr: line })?.class, "transport");
  }
});

test("quota lines classify as quota (the same string table as test/subagent/revive-model.test.ts)", () => {
  for (const text of [
    "429 Monthly usage limit reached",
    "provider rejected the request: You exceeded your current quota",
    "Rate limit exceeded, please retry later",
    "rate-limited by the upstream provider",
    "Too Many Requests",
    "insufficient credits for this provider",
    "HTTP 503: monthly limit on the account",
  ]) {
    const verdict = classifyProviderFailure({ failureKind: "process_error", report: "", stderr: `Error: ${text}` });
    assert.equal(verdict?.class, "quota", text);
    assert.match(verdict?.reason ?? "", /quota/);
  }
});

test("auth lines classify as auth", () => {
  for (const text of [
    "Error: 401 Unauthorized",
    "Error: 403 Forbidden",
    "Error: invalid api key",
    "Error: API key not valid",
    "Error: no credentials provided",
    "Error: authentication failed",
    "Error: token expired",
    "Error: token invalid",
  ]) {
    const verdict = classifyProviderFailure({ failureKind: "premature_exit", report: "", stderr: text });
    assert.equal(verdict?.class, "auth", text);
    assert.match(verdict?.reason ?? "", /authentication/);
  }
});

test("class priority is quota over auth over transport on the same line", () => {
  assert.equal(
    classifyProviderFailure({ failureKind: "process_error", report: "", stderr: "Error: 429 authentication failed" })?.class,
    "quota",
  );
  assert.equal(
    classifyProviderFailure({ failureKind: "process_error", report: "", stderr: "Error: 401 fetch failed" })?.class,
    "auth",
  );
});

test("the classifier refuses everything outside its narrow admission window", () => {
  const refuse = (input: Parameters<typeof classifyProviderFailure>[0], why: string) =>
    assert.equal(classifyProviderFailure(input), undefined, why);
  // A non-empty report body never participates, even when it names the failure.
  refuse(
    { failureKind: "missing_report", report: "the provider answered 429 quota exceeded", stderr: "Error: fetch failed" },
    "report body must never be judged",
  );
  // Failure kinds outside the whitelist.
  refuse({ failureKind: "wall_timeout", report: "", stderr: "Error: fetch failed" }, "wall_timeout");
  refuse({ failureKind: "startup_timeout", report: "", stderr: "Error: fetch failed" }, "startup_timeout");
  refuse({ failureKind: "spawn_error", report: "", stderr: "Error: fetch failed" }, "spawn_error");
  // No failure kind at all.
  refuse({ report: "", stderr: "Error: fetch failed" }, "missing failureKind");
  // A child-side TypeError is not a provider failure.
  refuse({ failureKind: "process_error", report: "", stderr: "TypeError: opts.map is not a function" }, "bare TypeError");
  refuse(
    { failureKind: "process_error", report: "", stderr: "Error: TypeError: opts.map is not a function" },
    "Error:-prefixed TypeError",
  );
  // Quota text without the Error: line prefix is invisible to the classifier.
  refuse({ failureKind: "process_error", report: "", stderr: "429 token plan exhausted" }, "quota line without Error:");
});

test("evidence is the matched line, trimmed and capped at 200 characters", () => {
  const long = `Error: fetch failed ${"x".repeat(300)}`;
  const verdict = classifyProviderFailure({ failureKind: "missing_report", report: "", stderr: `  ${long}  ` });
  assert.equal(verdict?.class, "transport");
  assert.ok(verdict && verdict.evidence.length <= 200, "evidence must be capped");
  assert.ok(verdict?.evidence.startsWith("Error: fetch failed"), "evidence must be the matching line, trimmed");
});

// ────────────────────────────────────────────────────── modelFallbackBudget ───

test("modelFallbackBudget reads the settings cap and never exceeds the declared chain", () => {
  assert.deepEqual(modelFallbackBudget(), { cap: MAX_MODEL_FALLBACKS });
  const write = (value: unknown) => {
    const current = loadSettings().settings;
    (current.limits as { modelFallbacks: unknown }).modelFallbacks = value;
    saveSettings(current);
    invalidateSettingsCache();
  };
  write(0);
  assert.deepEqual(modelFallbackBudget(), { cap: 0 }, "0 disables the chain");
  write(1);
  assert.deepEqual(modelFallbackBudget(), { cap: 1 });
  write(2);
  assert.deepEqual(modelFallbackBudget(), { cap: 2 });
  // A hand-edited cap is clamped on load, so dispatch never sees a value that
  // would grow the declared chain; junk falls back to the default.
  write(9);
  assert.equal(modelFallbackBudget().cap, MAX_MODEL_FALLBACKS, "9 clamps down to the ceiling");
  write("junk");
  assert.equal(modelFallbackBudget().cap, MAX_MODEL_FALLBACKS, "junk falls back to the default");
  write(-3);
  assert.equal(modelFallbackBudget().cap, 0, "a negative cap clamps to the legal floor");
  resetSettingsFile();
});

test("looksLikeProviderQuotaError keeps its exact pre-move behaviour", () => {
  for (const text of [
    "429 Monthly usage limit reached",
    "provider rejected the request: You exceeded your current quota",
    "Rate limit exceeded, please retry later",
    "rate-limited by the upstream provider",
    "Too Many Requests",
    "insufficient credits for this provider",
    "HTTP 503: monthly limit on the account",
  ]) {
    assert.equal(looksLikeProviderQuotaError(text), true, `expected a provider-shaped error: ${text}`);
  }
  for (const text of [
    "child exited with code 1: TypeError: opts.map is not a function",
    "child exceeded wall clock",
    "no preserved child session to revive",
    "task reached the revive limit (3)",
    "permission envelope no longer matches its original fingerprint",
    "ENOENT: no such file or directory, open '/tmp/missing.jsonl'",
    "",
    undefined,
  ]) {
    assert.equal(looksLikeProviderQuotaError(text), false, `must not be read as a provider failure: ${text ?? "<undefined>"}`);
  }
});

// ─────────────────────────────── child usability (design appendix B) ─────────

/**
 * A provider an extension registered in this session exists only in the parent
 * process, and nothing carries that config across the process boundary — so a
 * declared tier on it must be dropped loudly at dispatch instead of launching a
 * child into a guaranteed first-request 401 (exit 0).
 */
const EXTENSION_PROVIDER = "ext/custom-model";
const childUsable = (provider: string) => provider === "ext"
  ? { ok: false, reason: `provider "${provider}" is registered by an extension in this session, and children load no extensions` }
  : { ok: true };

test("a declared pin on an extension-registered provider is dropped, and the next tier leads", () => {
  const result = resolveModelPlan({
    pinned: EXTENSION_PROVIDER,
    fallbacks: ["opencode-go/omen-alpha"],
    parent: PARENT,
    isAvailable: () => true,
    isChildUsable: childUsable,
  });
  assert.deepEqual(result.plan.tiers, [
    { model: "opencode-go/omen-alpha", source: "fallback", declared: "opencode-go/omen-alpha" },
  ]);
  assert.match(result.notice ?? "", /pin was dropped/);
  assert.match(result.notice ?? "", /registered by an extension in this session/);
});

test("a declared fallback on an extension-registered provider is dropped with its own notice", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    fallbacks: [EXTENSION_PROVIDER, "opencode-go/deepseek-v4-flash"],
    parent: PARENT,
    isAvailable: () => true,
    isChildUsable: childUsable,
  });
  assert.deepEqual(result.plan.tiers.map((tier) => tier.model), [
    "opencode-go/omen-alpha",
    "opencode-go/deepseek-v4-flash",
  ]);
  assert.match(result.notice ?? "", /dropped role profile fallback "ext\/custom-model"/);
  assert.match(result.notice ?? "", /registered by an extension in this session/);
});

test("an inherited parent model on an extension-registered provider is dropped rather than promised", () => {
  const result = resolveModelPlan({
    fallbacks: ["opencode-go/omen-alpha"],
    parent: EXTENSION_PROVIDER,
    isAvailable: () => true,
    isChildUsable: childUsable,
  });
  assert.deepEqual(result.plan.tiers, [
    { model: "opencode-go/omen-alpha", source: "fallback", declared: "opencode-go/omen-alpha" },
  ]);
  assert.match(result.notice ?? "", /dropped the inherited parent session model/);

  // Nothing else to run on: the plan is empty and the notice says so instead of
  // claiming an inheritance that cannot happen.
  const bare = resolveModelPlan({ parent: EXTENSION_PROVIDER, isAvailable: () => true, isChildUsable: childUsable });
  assert.deepEqual(bare.plan.tiers, []);
  assert.match(bare.notice ?? "", /dropped the inherited parent session model/);

  // Pin dropped *and* the parent fallback unusable: the shared sentence takes its
  // "pi's own default" branch rather than claiming the parent model was inherited.
  const pinned = resolveModelPlan({
    pinned: "opencode-go/gone-model",
    parent: EXTENSION_PROVIDER,
    isAvailable,
    isChildUsable: childUsable,
  });
  assert.deepEqual(pinned.plan.tiers, []);
  assert.match(pinned.notice ?? "", /uses pi's own default/);
});

test("an explicitly requested model is never dropped, only warned about", () => {
  const result = resolveModelPlan({
    requested: EXTENSION_PROVIDER,
    pinned: "opencode-go/omen-alpha",
    parent: PARENT,
    isAvailable: () => true,
    isChildUsable: childUsable,
  });
  // H3b: the operator's model is forwarded verbatim — but the dispatch result
  // says out loud that this provider cannot be resolved by a child.
  assert.equal(result.plan.tiers[0]?.model, EXTENSION_PROVIDER);
  assert.equal(result.plan.tiers[0]?.source, "requested");
  assert.match(result.notice ?? "", /explicitly requested model ext\/custom-model/);
  assert.match(result.notice ?? "", /most likely fail on its first request/);
});

test("an unprobeable capability check drops the tier loudly instead of guessing", () => {
  const result = resolveModelPlan({
    pinned: "opencode-go/omen-alpha",
    parent: PARENT,
    isAvailable: () => true,
    // Only the pinned provider's probe fails: the parent fallback is separate.
    isChildUsable: (provider) => {
      if (provider === "opencode-go") throw new Error("registry not ready");
      return { ok: true };
    },
  });
  assert.deepEqual(result.plan.tiers.map((tier) => tier.model), [PARENT]);
  assert.match(result.notice ?? "", /could not be probed for child usability/);
});

test("without the capability probe nothing is filtered (historical behaviour)", () => {
  const result = resolveModelPlan({
    pinned: EXTENSION_PROVIDER,
    parent: PARENT,
    isAvailable: () => true,
  });
  assert.deepEqual(result.plan.tiers, [
    { model: EXTENSION_PROVIDER, source: "profile", declared: EXTENSION_PROVIDER },
  ]);
  assert.equal(result.notice, undefined);
});
