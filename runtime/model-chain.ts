/**
 * Provider/model fallback chain — Step 1 + Step 2. The spec is this module plus
 * `test/model-chain.test.ts` / `test/model-fallback.test.ts`; the design doc was
 * deleted (recovery command in `TODO.md` §6) and the invariants it must not
 * break are in `TODO.md` §4.2. Dispatch-time plan resolution, the
 * provider-failure classifier, the
 * `PI_SIGMA_MODEL_FALLBACKS` budget (an upper bound only) and the runtime
 * tier-advance predicate (`nextModelTier` — the attempt loop itself lives in
 * `task-manager.ts`).
 *
 * Pure functions only, no I/O. This module builds the plan, classifies
 * failures and answers "is there a next tier", but never mutates
 * `plan.index`: the advance *action* is Step 2 and lives in the manager.
 *
 * Dependency direction (one way only): `types.ts` / `model-default.ts` → here.
 * `model-default.ts` never imports back, so `resolveChildModel` and
 * `resolveModelPlan` share `vetModelReference` / `pinDroppedNotice` without a
 * cycle: the tier-1 judgement and its notice wording exist in one copy each.
 */
import { pinDroppedNotice, splitModelRef, splitThinkingSuffix, vetModelReference } from "./model-default.ts";
import {
  MAX_MODEL_FALLBACKS,
  MAX_MODEL_TIERS,
  PARENT_MODEL_TOKEN,
  type ChildFailureKind,
  type ModelPlan,
  type ModelTier,
  type ProviderFailureClass,
} from "./types.ts";

export interface ResolveModelPlanInput {
  /**
   * Explicit `model` argument from the tool call. Leads the chain verbatim and
   * unprobed (H3b); the declared fallbacks still follow it (Q3, 2026-09-10).
   */
  requested?: string;
  /** Role profile `model:` pin — the declared tier 1. */
  pinned?: string;
  /** Role profile `modelFallbacks:` entries in declared order; `"parent"` is the symbolic parent entry. */
  fallbacks?: readonly string[];
  /** Parent session model as `provider/id`. */
  parent?: string;
  /**
   * Env cap on fallback-source tiers (`PI_SIGMA_MODEL_FALLBACKS`); the env can
   * only shrink the declared chain. Defaults to `MAX_MODEL_FALLBACKS`.
   */
  maxFallbacks?: number;
  /**
   * Optional parent-side capability probe: can a *child* resolve this provider
   * at all? A child loads no extensions, so a provider an extension registered
   * in this process exists only in this process's memory — and the provider
   * bridge meant to carry it has never been delivered (design appendix B).
   * Declared tiers that fail this probe are dropped like any other unusable
   * tier; the explicit `requested` tier is never dropped (that contract is
   * verbatim forwarding, H3b) and collects a warning line instead. Absent ⇒ no
   * filtering, i.e. the historical behaviour, byte for byte.
   */
  isChildUsable?: (provider: string, modelId: string) => { ok: boolean; reason?: string };
  /** Registry probe: is this provider+model pair usable right now (existence + resolved auth)? */
  isAvailable: (provider: string, modelId: string) => boolean;
}

export interface ResolveModelPlanResult {
  plan: ModelPlan;
  /**
   * Multi-line report of every dropped tier, `\n`-joined. Absent (not empty)
   * when nothing was dropped — same style as `model-default.ts`.
   */
  notice?: string;
}

export interface ProviderFailureVerdict {
  class: ProviderFailureClass;
  /** One-sentence statement of the matching criterion, naming the class (Step 2 writes it into reports). */
  reason: string;
  /** The matching `Error:` line, trimmed and capped at 200 characters, so the judgement stays auditable. */
  evidence: string;
}

export interface ModelFallbackBudget {
  /** Maximum number of fallback-source tiers the chain may keep. */
  cap: number;
  /** Set when the env value was present but not one of off|0|1|2: the declared chain is used unchanged. */
  notice?: string;
}

/**
 * P1 (actionable failures): does this error read like a *provider* rejection —
 * quota, rate limit, usage limit — rather than a defect in the task? Kept
 * deliberately narrow so an ordinary child failure is never dressed up as one.
 *
 * This is not a failure classification: `CHILD_FAILURE_KINDS` stays as it is and
 * nothing here changes status, retryability or the retry budget. It only decides
 * whether the extra "override the model and resume" line is worth appending to a
 * terminal report (and to the resume failure notification in `main.ts`).
 */
export function looksLikeProviderQuotaError(text: string | undefined): boolean {
  if (!text) return false;
  return /\b(?:429|too many requests|usage limit|rate[ -]?limit(?:ed|ing)?|quota|insufficient (?:credits?|funds|balance)|monthly limit)\b/i.test(text);
}

/**
 * One-time stderr notes for invalid env values, same contract as
 * `noteBuiltinFallback` in `role-profile.ts`: report to stderr, never throw,
 * never repeat the same value.
 */
const INVALID_FALLBACK_ENV_NOTED = new Set<string>();

/**
 * Read the `PI_SIGMA_MODEL_FALLBACKS` cap. Unset → `MAX_MODEL_FALLBACKS`;
 * `off`/`0` → 0; `1`/`2` → that value; anything else (including `9`, `junk`)
 * → the default cap plus a notice, **never a throw**: dispatch must not fail
 * because of a misconfigured env.
 */
export function modelFallbackBudget(env: NodeJS.ProcessEnv = process.env): ModelFallbackBudget {
  const value = env.PI_SIGMA_MODEL_FALLBACKS?.trim();
  if (!value) return { cap: MAX_MODEL_FALLBACKS };
  if (value === "off" || value === "0") return { cap: 0 };
  if (value === "1" || value === "2") return { cap: Number(value) };
  const notice = `PI_SIGMA_MODEL_FALLBACKS=${value} is not one of off|0|1|2; the declared fallback chain is used unchanged.`;
  if (!INVALID_FALLBACK_ENV_NOTED.has(value)) {
    INVALID_FALLBACK_ENV_NOTED.add(value);
    try {
      process.stderr.write(`[pi-sigma] ${notice}\n`);
    } catch {
      // Reporting must never become the crash itself.
    }
  }
  return { cap: MAX_MODEL_FALLBACKS, notice };
}

/**
 * Ask the injected capability probe whether a child could run on this model.
 *
 * A probe that throws counts as "cannot be proven usable" — the same posture as
 * `isAvailable` (dispatch never fails because of a probe), and the tier is then
 * dropped loudly instead of being launched into a guaranteed first-request 401
 * with exit code 0 (the failure H3b and this design both refuse to leave silent).
 *
 * Shape note: like `ModelReferenceVerdict`, `reason` is optional rather than a
 * discriminated union — this tree type-checks with `strict: false`, where truthiness
 * does not narrow unions, so the callers read `reason ?? ""` instead.
 */
function childUsable(
  isChildUsable: ResolveModelPlanInput["isChildUsable"],
  model: string,
): { ok: boolean; reason?: string } {
  if (!isChildUsable) return { ok: true };
  const parts = splitModelRef(splitThinkingSuffix(model).base);
  if (!parts) return { ok: true };
  try {
    const verdict = isChildUsable(parts.provider, parts.modelId);
    if (verdict?.ok !== false) return { ok: true };
    return { ok: false, reason: verdict.reason ?? `provider "${parts.provider}" cannot be used by a child` };
  } catch {
    return { ok: false, reason: `provider "${parts.provider}" could not be probed for child usability` };
  }
}

/**
 * Resolve the model chain for one dispatch. Construction order is the priority
 * order: an explicit `requested` **leads** the chain verbatim (H3b:
 * unvalidated, so resume can name a registry-unknown model) and the declared
 * fallbacks still follow it (Q3); with no `requested`, the declared pin — or,
 * with no pin at all, the parent session model, because omitting `model:`
 * means "inherit the parent model" (H3) and a fallback list must not silently
 * become the head of the chain — then each declared fallback (the `parent`
 * token expands to `input.parent`), and finally the parent model as a last
 * resort in exactly one case: the pin and every declared fallback were
 * dropped (a requested tier is never dropped, so the explicit path gets no
 * parent tier). A passing pin gets **no** implicit parent tier (design §4.2).
 *
 * Dropped candidates do not occupy a slot: they accumulate notice lines. The
 * env cap cuts fallback-source tiers beyond `maxFallbacks`, dedup keeps the
 * first occurrence of each model string (C3), and `MAX_MODEL_TIERS` is a
 * defense-in-depth stop (the profile parser already caps declared fallbacks).
 */
export function resolveModelPlan(input: ResolveModelPlanInput): ResolveModelPlanResult {
  const requested = input.requested?.trim();

  const parent = input.parent?.trim() || undefined;
  const pinned = input.pinned?.trim() || undefined;
  const fallbacks = input.fallbacks ?? [];
  const maxFallbacks = input.maxFallbacks ?? MAX_MODEL_FALLBACKS;

  const tiers: ModelTier[] = [];
  const lines: string[] = [];
  let fallbackTiers = 0;
  let hardCapNoted = false;

  const append = (tier: ModelTier): boolean => {
    // C3: one task tries each model string at most once (verbatim compare; a
    // different thinking suffix is a different model).
    if (tiers.some((existing) => existing.model === tier.model)) return false;
    if (tiers.length >= MAX_MODEL_TIERS) {
      // Defense in depth: with the parser's ≤2 declared fallbacks this can only
      // trip on a hand-built input.
      if (!hardCapNoted) {
        hardCapNoted = true;
        lines.push(`Pi Sigma model chain stops at its hard cap of ${MAX_MODEL_TIERS} tiers; further declared tiers are dropped.`);
      }
      return false;
    }
    tiers.push(tier);
    if (tier.source === "fallback") fallbackTiers += 1;
    return true;
  };

  // Tier 1: an explicit `requested` model leads the chain verbatim and is
  // never probed (H3b); the declared fallbacks still follow it (Q3). With no
  // `requested`, the declared pin is tier 1, vetted exactly like today
  // (`resolveChildModel`). With no `model:` key at all the parent session
  // model is tier 1 and the declared fallbacks follow it: omitting the key
  // keeps meaning "inherit the parent model" (H3), so the parent model heads
  // the chain instead of being its last resort (design §5.2).
  let pinDropped: { pinned: string; reason: string } | undefined;
  if (requested) {
    append({ model: requested, source: "requested", declared: requested });
    // Never dropped (H3b: the operator's model is forwarded verbatim, which is
    // also how a resume carry a session onto a model this registry never listed),
    // but a provider the child cannot even resolve is worth saying out loud.
    const capability = childUsable(input.isChildUsable, requested);
    if (!capability.ok) {
      lines.push(
        `Pi Sigma is launching the child with the explicitly requested model ${requested}, but ${capability.reason ?? ""};`
        + ` it will most likely fail on its first request.`,
      );
    }
  } else if (pinned) {
    const verdict = vetModelReference(pinned, input.isAvailable);
    if (!verdict.ok) {
      pinDropped = { pinned, reason: verdict.reason ?? "" };
    } else {
      const capability = childUsable(input.isChildUsable, pinned);
      if (capability.ok) append({ model: pinned, source: "profile", declared: pinned });
      else pinDropped = { pinned, reason: capability.reason ?? `provider "${pinned}" cannot be used by a child` };
    }
  } else if (parent) {
    const capability = childUsable(input.isChildUsable, parent);
    if (capability.ok) append({ model: parent, source: "parent", declared: parent });
    else {
      lines.push(
        `Pi Sigma dropped the inherited parent session model ${parent}: ${capability.reason ?? ""};`
        + ` the child continues with the remaining tiers.`,
      );
    }
  }

  // Tiers 2..N: the declared fallbacks, in profile order. `parent` is a
  // symbolic entry resolved to the parent session model at dispatch; it is not
  // probed (the parent session is already running on it), only dropped when
  // there is no parent model to resolve against.
  for (const entry of fallbacks) {
    const declared = entry.trim();
    if (declared === PARENT_MODEL_TOKEN) {
      if (!parent) {
        lines.push(
          `Pi Sigma dropped role profile fallback "${declared}": the parent session has no model to resolve "parent" against; the child continues with the remaining tiers.`,
        );
        continue;
      }
      if (fallbackTiers >= maxFallbacks) {
        lines.push(`PI_SIGMA_MODEL_FALLBACKS=${maxFallbacks} dropped role profile fallback "${declared}".`);
        continue;
      }
      const capability = childUsable(input.isChildUsable, parent);
      if (!capability.ok) {
        lines.push(
          `Pi Sigma dropped role profile fallback "${declared}": ${capability.reason ?? ""};`
          + ` the child continues with the remaining tiers.`,
        );
        continue;
      }
      if (!append({ model: parent, source: "fallback", declared })) {
        lines.push(`Pi Sigma dropped role profile fallback "${declared}": duplicate of an earlier tier; the child continues with the remaining tiers.`);
      }
      continue;
    }
    const verdict = vetModelReference(declared, input.isAvailable);
    if (!verdict.ok) {
      lines.push(
        `Pi Sigma dropped role profile fallback "${declared}": ${verdict.reason ?? ""}; the child continues with the remaining tiers.`,
      );
      continue;
    }
    const capability = childUsable(input.isChildUsable, declared);
    if (!capability.ok) {
      lines.push(
        `Pi Sigma dropped role profile fallback "${declared}": ${capability.reason ?? ""}; the child continues with the remaining tiers.`,
      );
      continue;
    }
    if (fallbackTiers >= maxFallbacks) {
      lines.push(`PI_SIGMA_MODEL_FALLBACKS=${maxFallbacks} dropped role profile fallback "${declared}".`);
      continue;
    }
    if (!append({ model: declared, source: "fallback", declared })) {
      lines.push(`Pi Sigma dropped role profile fallback "${declared}": duplicate of an earlier tier; the child continues with the remaining tiers.`);
    }
  }

  const declaredSurvived = tiers.some((tier) => tier.source === "profile" || tier.source === "fallback");
  if (pinDropped && !declaredSurvived && parent) {
    // Implicit last resort, the one case left unchanged from today's
    // `resolveChildModel`: the pin and every declared fallback were dropped, so
    // the child inherits the parent model. A passing pin — and a surviving
    // declared tier — gets no parent tier (design §4.2).
    const capability = childUsable(input.isChildUsable, parent);
    if (capability.ok) append({ model: parent, source: "parent", declared: parent });
    else {
      lines.push(
        `Pi Sigma dropped the inherited parent session model ${parent}: ${capability.reason ?? ""};`
        + ` the child uses pi's own default.`,
      );
    }
  }

  // The implicit parent last resort is only ever offered when a *pin* was
  // dropped and no declared tier survived; a requested tier is never dropped,
  // so the explicit path never grows a parent tier (Q3).
  if (pinDropped) {
    const next = tiers.find((tier) => tier.source === "fallback");
    const parentTierUsed = tiers.some((tier) => tier.source === "parent");
    if (next) {
      lines.push(
        `Pi Sigma role profile pins ${pinDropped.pinned}, but the pin was dropped: ${pinDropped.reason};`
        + ` the child starts on the next declared tier ${next.declared} (tier 2/${1 + fallbacks.length}).`
        + ` Fix the "model:" line in runtime/agents/<role>.md, or pass \`model\` explicitly.`,
      );
    } else if (parentTierUsed) {
      // Every declared candidate was dropped and the child landed on the parent
      // model: reuse today's verbatim sentence, from the one copy that exists.
      lines.push(pinDroppedNotice(pinDropped.pinned, pinDropped.reason, parent));
    } else {
      // The parent model is unusable for children too: the same single copy of
      // the sentence, taking its "pi's own default" branch — claiming an
      // inheritance that did not happen is exactly the silent degradation this
      // module keeps refusing.
      lines.push(pinDroppedNotice(pinDropped.pinned, pinDropped.reason, undefined));
    }
  }

  const notice = lines.length > 0 ? lines.join("\n") : undefined;
  return {
    plan: { tiers, index: 0, declared: tiers.length > 1 },
    ...(notice ? { notice } : {}),
  };
}

/**
 * The tier the next attempt would run on if the chain advanced now, or
 * `undefined` when there is nothing to advance to: no plan, no declared chain
 * (`declared === false`), or the chain exhausted (`index` points at the last
 * tier). The Step 2 attempt loop in `task-manager.ts` is the only caller; the
 * advance *action* (bumping `index`, recording `modelAdvances`, persisting,
 * spawning the sibling) stays in the manager.
 */
export function nextModelTier(plan: ModelPlan | undefined): ModelTier | undefined {
  return plan && plan.declared && plan.index + 1 < plan.tiers.length
    ? plan.tiers[plan.index + 1]
    : undefined;
}

/** One line of a runner capture that may carry provider failure evidence. */
const PROVIDER_ERROR_LINE = /^\s*Error:/i;

/**
 * Only the lines a *provider* rejects on get classed: 401/403/key material.
 */
const PROVIDER_AUTH_FAILURE =
  /\b(?:401|403|unauthorized|forbidden|invalid api key|api key not valid|no credentials|authentication failed|token (?:expired|invalid))\b/i;

/**
 * Transport-level failures: the real-machine evidence is `Error: fetch failed`
 * and `Error: Retry failed after 3 attempts: fetch failed`.
 */
const PROVIDER_TRANSPORT_FAILURE =
  /\b(?:fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|other side closed|Retry failed after \d+ attempts)\b/i;

function providerVerdict(klass: ProviderFailureClass, line: string): ProviderFailureVerdict {
  return {
    class: klass,
    reason: klass === "quota"
      ? "the failure output matches the provider quota pattern (429 / quota / rate limit / usage limit)"
      : klass === "auth"
        ? "the failure output matches the provider authentication pattern (401 / 403 / invalid api key / expired token)"
        : "the failure output matches the provider transport pattern (fetch failed / ECONN* / retry exhausted)",
    evidence: line.trim().slice(0, 200),
  };
}

/**
 * Classify a child failure as a provider-side failure, or refuse to judge.
 *
 * Precision comes from the boundaries, not from clever regexes (design §8.1):
 * a non-empty report body returns immediately — the child's own words never
 * participate; only the three runner-level "the child produced nothing" kinds
 * are eligible; and only lines starting with `Error:` are scanned, so a stray
 * quota-looking line in the child's output is invisible. Priority
 * quota > auth > transport.
 */
export function classifyProviderFailure(result: {
  failureKind?: ChildFailureKind;
  report: string;
  stderr: string;
  error?: string;
}): ProviderFailureVerdict | undefined {
  if (result.report.trim() !== "") return undefined;
  if (
    result.failureKind !== "missing_report"
    && result.failureKind !== "premature_exit"
    && result.failureKind !== "process_error"
  ) {
    return undefined;
  }

  const lines = `${result.stderr}\n${result.error ?? ""}`
    .split(/\r?\n/)
    .filter((line) => PROVIDER_ERROR_LINE.test(line));

  const quotaLine = lines.find((line) => looksLikeProviderQuotaError(line));
  if (quotaLine !== undefined) return providerVerdict("quota", quotaLine);
  const authLine = lines.find((line) => PROVIDER_AUTH_FAILURE.test(line));
  if (authLine !== undefined) return providerVerdict("auth", authLine);
  const transportLine = lines.find((line) => PROVIDER_TRANSPORT_FAILURE.test(line));
  if (transportLine !== undefined) return providerVerdict("transport", transportLine);
  return undefined;
}
