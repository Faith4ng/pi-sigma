/**
 * Role model/thinking composition: the single pure boundary that turns the two
 * configured tiers into one effective child pin.
 *
 * Model and thinking are **independent axes**. Each axis resolves on its own
 * precedence chain:
 *
 * | Axis | First | Second | Third |
 * | --- | --- | --- | --- |
 * | model | session override | persisted role default | parent session model |
 * | thinking | session override | persisted role default | the chosen model's own suffix / default |
 *
 * The persisted role defaults (`settings.roles`) are the single persistent
 * source; the session override is the parent-session temporary value; the
 * shipped `runtime/agents/<role>.md` files no longer carry a `model:` pin, so
 * there is deliberately no profile tier here. A thinking-only configuration
 * attaches to whatever model the lower tier supplies (including the parent
 * model); when no model exists at all the thinking axis is inert and reported
 * as such instead of silently dropped.
 *
 * `composeRolePin` is the pure, unvetted view the settings UI shows ("what is
 * configured"); `resolveRolePin` is the dispatch-time registry
 * check, which vets the session and default model against the registry and
 * falls back a tier without ever adopting a profile pin.
 */
import { splitThinkingSuffix } from "./model-default.ts";
import { settingsPath, type RoleOverride } from "./settings.ts";

export type { RoleOverride };

/** Which tier supplied the child's model. */
export type RoleModelSource = "session" | "default" | "parent" | "none";
/** Which tier supplied the thinking effort. `"model"` = the model reference's own suffix (or its default). */
export type RoleThinkingSource = "session" | "default" | "model";

export interface RolePin {
  /** `provider/model[:thinking]`; absent when no model tier supplies one. */
  pin?: string;
  modelSource: RoleModelSource;
  thinkingSource: RoleThinkingSource;
  /** A thinking axis is configured but there is no model to attach it to. */
  thinkingInert?: boolean;
}

export interface ResolvedRolePin extends RolePin {
  /** Dropped settings and the resolved pin, before final chain checks. Absent when nothing degraded. */
  notice?: string;
}

/**
 * Assemble one pin from an already-chosen model reference plus the explicitly
 * configured thinking axis. The model reference may itself carry a thinking
 * suffix (a hand-built override, or the parent session model); an explicit
 * thinking value always wins over it.
 */
function assemble(
  modelRef: string | undefined,
  modelSource: RoleModelSource,
  explicitThinking: string | undefined,
  thinkingSource: RoleThinkingSource,
): RolePin {
  const split = modelRef === undefined ? undefined : splitThinkingSuffix(modelRef.trim());
  const base = split?.base;
  if (!base) {
    return explicitThinking !== undefined
      ? { modelSource: "none", thinkingSource, thinkingInert: true }
      : { modelSource: "none", thinkingSource: "model" };
  }
  const thinking = explicitThinking ?? split?.thinking;
  return {
    pin: `${base}${thinking ? `:${thinking}` : ""}`,
    modelSource,
    thinkingSource,
  };
}

/**
 * Compose the configured pin from the two tiers and the parent model, with no
 * registry check. Used by the settings panel to show the configuration state;
 * `resolveRolePin` is the dispatch-time, vetted counterpart.
 */
export function composeRolePin(
  defaults: RoleOverride | undefined,
  session: RoleOverride | undefined,
  parent?: string,
): RolePin {
  const explicitThinking = session?.thinking ?? defaults?.thinking;
  const thinkingSource: RoleThinkingSource =
    session?.thinking !== undefined ? "session" : defaults?.thinking !== undefined ? "default" : "model";
  const parentRef = parent?.trim() || undefined;
  const tier =
    session?.model !== undefined
      ? { ref: session.model, source: "session" as const }
      : defaults?.model !== undefined
        ? { ref: defaults.model, source: "default" as const }
        : parentRef !== undefined
          ? { ref: parentRef, source: "parent" as const }
          : undefined;
  return assemble(tier?.ref, tier?.source ?? "none", explicitThinking, thinkingSource);
}

function droppedModelLine(tier: "session" | "default", value: string, reason: string): string {
  return tier === "session"
    ? `Pi Sigma role model override for this session (${value}) was dropped: ${reason}.`
    : `Pi Sigma role default model (${value}) is not usable: ${reason}.`;
}

/**
 * Resolve the effective pin at dispatch, vetting each candidate model through
 * `vet`. A dropped session model falls back to the default, then the parent —
 * never to a profile pin, which no longer exists. A dropped default falls back
 * to the parent. An explicit thinking axis survives a dropped model (the axes
 * are independent), and a completely modelless thinking configuration is marked
 * inert. Never silently degrades: every drop produces a `notice`.
 */
export function resolveRolePin(input: {
  defaults?: RoleOverride;
  session?: RoleOverride;
  parent?: string;
  vet: (ref: string) => { ok: boolean; reason?: string };
}): ResolvedRolePin {
  const session = input.session;
  const defaults = input.defaults;
  const explicitThinking = session?.thinking ?? defaults?.thinking;
  const thinkingSource: RoleThinkingSource =
    session?.thinking !== undefined ? "session" : defaults?.thinking !== undefined ? "default" : "model";

  let chosenRef: string | undefined;
  let modelSource: RoleModelSource = "none";
  const dropped: string[] = [];

  const tryTier = (value: string | undefined, tier: "session" | "default"): boolean => {
    if (value === undefined) return false;
    const split = splitThinkingSuffix(value.trim());
    let verdict: { ok: boolean; reason?: string };
    try {
      verdict = input.vet(split.base);
    } catch (error) {
      verdict = { ok: false, reason: `model validation failed (${error instanceof Error ? error.message : String(error)})` };
    }
    if (verdict.ok) {
      chosenRef = value;
      modelSource = tier;
      return true;
    }
    dropped.push(droppedModelLine(tier, value, verdict.reason ?? "the model is unavailable"));
    return false;
  };

  if (!tryTier(session?.model, "session") && !tryTier(defaults?.model, "default")) {
    // The parent session is already running on its model, so it is the last
    // resort and is not probed: a probe failure here would leave the child with
    // no tier at all, which is strictly worse than inheriting the parent.
    const parentRef = input.parent?.trim() || undefined;
    if (parentRef !== undefined) {
      chosenRef = parentRef;
      modelSource = "parent";
    }
  }

  const composed = assemble(chosenRef, modelSource, explicitThinking, thinkingSource);

  if (dropped.length === 0 && !composed.thinkingInert) return composed;

  const lines = [...dropped];
  if (composed.thinkingInert) {
    lines.push(
      `Pi Sigma role config sets thinking "${explicitThinking}" for this role, but there is no model to attach it to`
      + ` (no session or default model, and no parent session model); the thinking override is inert until a model is set.`,
    );
  } else {
    lines.push(composed.pin
      ? `Role settings resolve to ${composed.pin} before child-capability and fallback checks.`
      : "Role settings provide no model; declared fallbacks or pi's own model default apply.");
  }
  lines.push(`Fix it via /pi-sigma (${settingsPath()}), or pass \`model\` explicitly.`);
  return { ...composed, notice: lines.join("\n") };
}
