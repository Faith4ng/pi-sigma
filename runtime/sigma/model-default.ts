/**
 * Child model selection helpers. `role-override.ts` composes the independent
 * session/default model and thinking axes before callers pass a resolved pin
 * here; Markdown profiles no longer configure the initial model.
 *
 * Precedence at this boundary (highest first):
 *
 *   1. `requested` — an explicit `model` on the tool call. Forwarded **verbatim,
 *      unvalidated**, exactly as before this module existed. An override must
 *      always be able to name a model the parent registry does not list yet (a
 *      freshly added provider, a custom id, a `resume` carrying a session onto a
 *      working model), so gating it here would break the P1 revive contract.
 *   2. `pinned` — the already-resolved session/default configuration pin,
 *      optionally with `:<thinking>` appended.
 *      Its base model is validated against the parent's registry: existence
 *      **and** resolved auth both have to hold. A pin that cannot be honoured is
 *      dropped in favour of the parent model, loudly (see `notice`).
 *   3. `parent` — the parent session's own `provider/id` (today's behaviour).
 *
 * Why validation happens here rather than after launch: `pi` does not fail on an
 * unknown model id. It prints
 * `Warning: Model "x" not found for provider "y". Using custom model id.` and
 * then dies on the first request with a `401` **while still exiting 0**. An exit
 * code cannot carry the signal, so the only reliable moment to notice a bad pin
 * is before the child is spawned.
 *
 * The runtime keeps a strict "never silently degrade" posture (same contract as
 * `role-profile.ts`): a dropped pin is reported through `notice`, which the
 * caller is expected to surface to the parent model, not swallow to stderr.
 */

/** `"profile"` is a historical compatibility label for a resolved configuration pin, not a Markdown model setting. */
export type ModelSource = "requested" | "profile" | "parent" | "none";

export interface ChildModelInput {
  /** Explicit `model` argument from the tool call. */
  requested?: string;
  /** Resolved session/default configuration pin as `provider/id` or `provider/id:<thinking>`. */
  pinned?: string;
  /** Parent session model as `provider/id`. */
  parent?: string;
  /**
   * Registry probe: is this exact provider+model pair usable right now? The
   * production implementation checks `ctx.modelRegistry` for membership in the
   * *available* snapshot, which is the catalogue filtered to providers with
   * resolved auth — so one call covers both "it exists" and "we can call it".
   */
  isAvailable: (provider: string, modelId: string) => boolean;
}

export interface ChildModelResolution {
  /** The model reference to launch the child with; `undefined` = let `pi` decide. */
  model?: string;
  /** Which tier produced `model`. */
  source: ModelSource;
  /**
   * Set only when a configured role pin was dropped. Phrased for the parent model: it
   * explains what the child is actually running on and how to change it.
   */
  notice?: string;
}

export type ThinkingEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_EFFORT_LEVELS: readonly ThinkingEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const THINKING_EFFORTS: ReadonlySet<string> = new Set(THINKING_EFFORT_LEVELS);

/**
 * Split the thinking suffix understood by `pi --model` from a model reference.
 * Only pi's seven known levels are structural: a genuine model id ending in one
 * of them necessarily collides, while every other colon suffix remains part of
 * the id so pi's own strict mode can reject it.
 */
export function splitThinkingSuffix(ref: string): { base: string; thinking?: ThinkingEffort } {
  const colon = ref.lastIndexOf(":");
  const suffix = colon >= 0 ? ref.slice(colon + 1) : "";
  if (!THINKING_EFFORTS.has(suffix)) return { base: ref };
  return { base: ref.slice(0, colon), thinking: suffix as ThinkingEffort };
}

/**
 * Split a `provider/model-id` reference. Model ids may themselves contain
 * slashes, so only the first segment is the provider. Returns `undefined` for a
 * bare model id or any empty half — a pin must be fully qualified because model
 * ids are not unique across providers in this install (`qwen3.8-flash` exists
 * under both `qwen-token-plan-cn` and `opencode-go`).
 */
export function splitModelRef(ref: string | undefined): { provider: string; modelId: string } | undefined {
  const trimmed = ref?.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  return { provider, modelId };
}

/**
 * Run the injected probe. A registry that is mid-refresh must degrade the pin to
 * the parent model, not turn into a dispatch failure: the guarantee lives here
 * rather than in each caller's wrapper, because the probe is part of this API.
 */
function probeAvailable(isAvailable: ChildModelInput["isAvailable"], provider: string, modelId: string): boolean {
  try {
    return isAvailable(provider, modelId);
  } catch {
    return false;
  }
}

/**
 * Result of vetting one declared model reference against the registry probe.
 * Exported because `runtime/modules/subagent/model-chain.ts` reuses this single definition for
 * its fallback tiers: the pin check and the fallback check must never drift
 * into two copies.
 */
export interface ModelReferenceVerdict {
  ok: boolean;
  /** Why the reference cannot be used; absent when `ok` is true. */
  reason?: string;
}

/**
 * Vet one model reference: split the thinking suffix, require a fully
 * qualified `provider/model[:thinking]` shape, and probe the registry. A probe
 * that throws counts as unavailable (same guarantee as `resolveChildModel`).
 * The two failure wordings are part of the public notice contract and must not
 * change without updating `test/sigma/model-default.test.ts`.
 */
export function vetModelReference(
  ref: string,
  isAvailable: (provider: string, modelId: string) => boolean,
): ModelReferenceVerdict {
  // The full reference is forwarded verbatim to `pi --model`; only its base is a
  // registry key. Pi's strict model parsing remains the authority on bad suffixes.
  const { base } = splitThinkingSuffix(ref);
  const parts = splitModelRef(base);
  if (!parts) {
    return { ok: false, reason: `it is not a fully qualified "provider/model[:thinking]" reference` };
  }
  if (!probeAvailable(isAvailable, parts.provider, parts.modelId)) {
    return {
      ok: false,
      reason: `provider "${parts.provider}" model "${parts.modelId}" is not available (unknown id, or no resolved credentials)`,
    };
  }
  return { ok: true };
}

/**
 * The verbatim "a declared pin was dropped" sentence, exported so
 * `runtime/modules/subagent/model-chain.ts` reuses this one copy when every declared tier is
 * dropped and the child lands on the parent model — the two modules must never
 * be able to phrase the same degradation differently.
 */
export function pinDroppedNotice(pinned: string, reason: string, parent: string | undefined): string {
  const fallback = parent ? ` the child inherits the parent model ${parent}` : " the child uses pi's own default";
  return (
    `Pi Sigma configured role model is ${pinned}, but the pin was dropped: ${reason};`
    + `${fallback}. Change the current-session override or persistent default via /pi-sigma, or pass \`model\` explicitly.`
  );
}

/**
 * Decide the child's model. Pure: the registry probe is injected.
 *
 * Equivalent to the no-declared-fallbacks case of `resolveModelPlan`
 * (`runtime/modules/subagent/model-chain.ts`): the two share `vetModelReference` and
 * `pinDroppedNotice`, so the tier-1 judgement and its notice wording exist in
 * exactly one place each.
 */
export function resolveChildModel(input: ChildModelInput): ChildModelResolution {
  const requested = input.requested?.trim();
  if (requested) return { model: requested, source: "requested" };

  const parent = input.parent?.trim();
  const pinned = input.pinned?.trim();
  if (!pinned) {
    return parent ? { model: parent, source: "parent" } : { source: "none" };
  }

  const verdict = vetModelReference(pinned, input.isAvailable);
  if (verdict.ok) return { model: pinned, source: "profile" };

  const model = parent || undefined;
  return {
    // `source: "none"` must carry no `model` key at all (the tests assert
    // `deepEqual(..., { source: "none" })`), so the key is conditional.
    ...(model ? { model } : {}),
    source: parent ? "parent" : "none",
    notice: pinDroppedNotice(pinned, verdict.reason ?? "", parent),
  };
}
