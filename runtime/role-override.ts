/**
 * How a per-role override in the settings document resolves against the shipped
 * role profile. The IO half lives in `settings.ts`; this module is pure.
 *
 * `composeRolePin` treats model and thinking as independent axes:
 *
 * | Axis | First choice | Second choice | Final choice |
 * | --- | --- | --- | --- |
 * | base model | override model | profile pin base | no pin |
 * | thinking | explicit override | override-model suffix | profile suffix |
 *
 * The override-model suffix tier makes this pure boundary robust when called
 * with hand-built data, while the persisted v1 format keeps `model` suffix-free.
 */
import { splitThinkingSuffix, type ThinkingEffort } from "./model-default.ts";
import { settingsPath, type RoleOverride } from "./settings.ts";
import { ROLES, type SigmaRole } from "./types.ts";

export type { RoleOverride };

export function composeRolePin(
  profilePin: string | undefined,
  override: RoleOverride | undefined,
): { pin?: string; thinkingInert?: boolean } {
  if (!override) return profilePin === undefined ? {} : { pin: profilePin };

  const profile = profilePin === undefined ? undefined : splitThinkingSuffix(profilePin);
  const overrideModel = override.model === undefined ? undefined : splitThinkingSuffix(override.model);
  const base = overrideModel?.base || profile?.base;
  if (!base) {
    return override.thinking !== undefined ? { thinkingInert: true } : {};
  }
  const thinking = override.thinking ?? overrideModel?.thinking ?? profile?.thinking;
  return { pin: `${base}${thinking ? `:${thinking}` : ""}` };
}

export function overrideDroppedNotice(
  pinned: string,
  reason: string,
  profilePin: string | undefined,
  parent: string | undefined,
): string {
  const fallback = profilePin
    ? `the child falls back to the role profile pin ${profilePin}`
    : parent
      ? `the child inherits the parent model ${parent}`
      : "the child uses pi's own default";
  return (
    `Pi Sigma role config pins ${pinned}, but the override was dropped: ${reason}; ${fallback}.`
    + ` Fix it via /pi-sigma (${settingsPath()}), or pass \`model\` explicitly.`
  );
}

export function resolveRolePin(input: {
  profilePin?: string;
  override?: RoleOverride;
  vet: (ref: string) => { ok: boolean; reason?: string };
  parent?: string;
}): { pin?: string; notice?: string; thinkingInert?: boolean } {
  const override = input.override;
  if (!override || (override.model === undefined && override.thinking === undefined)) {
    return { pin: input.profilePin };
  }

  const composed = composeRolePin(input.profilePin, override);
  if (composed.thinkingInert) {
    return {
      pin: input.profilePin,
      thinkingInert: true,
      notice: `Pi Sigma role config sets thinking "${override.thinking}" for this role, but there is no model to attach it to (the role profile pins no model); the thinking override is inert until a model is set.`,
    };
  }
  if (!composed.pin) return { pin: input.profilePin };

  const verdict = input.vet(composed.pin);
  if (verdict.ok) return { pin: composed.pin };
  return {
    pin: input.profilePin,
    notice: overrideDroppedNotice(
      composed.pin,
      verdict.reason ?? "the model is unavailable",
      input.profilePin,
      input.parent,
    ),
  };
}
