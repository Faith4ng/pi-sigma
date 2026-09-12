/**
 * Per-role model settings kept outside the shipped role profiles.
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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  THINKING_EFFORT_LEVELS,
  splitModelRef,
  splitThinkingSuffix,
  type ThinkingEffort,
} from "./model-default.ts";
import { writeTextAtomically } from "./storage.ts";
import { ROLES, type SigmaRole } from "./types.ts";

export interface RoleOverride {
  model?: string;
  thinking?: ThinkingEffort;
}

export interface RoleConfig {
  version: 1;
  roles: Partial<Record<SigmaRole, RoleOverride>>;
}

export const EMPTY_ROLE_CONFIG: RoleConfig = { version: 1, roles: {} };

export interface RoleConfigWarning {
  role?: SigmaRole;
  message: string;
}

export function roleConfigPath(): string {
  return join(getAgentDir(), "pi-sigma.json");
}

function emptyConfig(): RoleConfig {
  return { version: 1, roles: {} };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function wholeFileWarning(path: string, detail: string): RoleConfigWarning {
  return {
    message: `Pi Sigma role config ${path} could not be parsed (${detail}); ignoring every role override.`,
  };
}

export function loadRoleConfig(filePath: string = roleConfigPath()): { config: RoleConfig; warnings: RoleConfigWarning[] } {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { config: emptyConfig(), warnings: [] };
    return {
      config: emptyConfig(),
      warnings: [wholeFileWarning(filePath, error?.message ?? String(error))],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      config: emptyConfig(),
      warnings: [wholeFileWarning(filePath, error instanceof Error ? error.message : String(error))],
    };
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.roles)) {
    const detail = !isPlainObject(parsed)
      ? "the document is not an object"
      : parsed.version !== 1
        ? `version is ${JSON.stringify(parsed.version)}, not 1`
        : '"roles" is not a plain object';
    return { config: emptyConfig(), warnings: [wholeFileWarning(filePath, detail)] };
  }

  const config = emptyConfig();
  const warnings: RoleConfigWarning[] = [];
  for (const [key, value] of Object.entries(parsed.roles)) {
    if (!(ROLES as readonly string[]).includes(key)) {
      warnings.push({
        message: `Pi Sigma role config ${filePath} contains unknown role "${key}"; ignoring that role override.`,
      });
      continue;
    }
    const role = key as SigmaRole;
    if (!isPlainObject(value)) {
      warnings.push({
        role,
        message: `Pi Sigma role config ${filePath} has a non-object override for role "${role}"; ignoring that role override.`,
      });
      continue;
    }

    const override: RoleOverride = {};
    if (Object.prototype.hasOwnProperty.call(value, "model")) {
      const model = value.model;
      const split = typeof model === "string" ? splitThinkingSuffix(model) : undefined;
      if (typeof model !== "string" || !splitModelRef(split?.base) || split?.thinking) {
        warnings.push({
          role,
          message: `Pi Sigma role config ${filePath} model for role "${role}" must be a suffix-free, fully qualified "provider/model" reference; ignoring that model override.`,
        });
      } else {
        override.model = model;
      }
    }

    if (Object.prototype.hasOwnProperty.call(value, "thinking")) {
      const thinking = value.thinking;
      if (typeof thinking !== "string" || !(THINKING_EFFORT_LEVELS as readonly string[]).includes(thinking)) {
        warnings.push({
          role,
          message: `Pi Sigma role config ${filePath} thinking for role "${role}" must be one of ${THINKING_EFFORT_LEVELS.join(", ")}; ignoring that thinking override.`,
        });
      } else {
        override.thinking = thinking as ThinkingEffort;
      }
    }

    if (override.model !== undefined || override.thinking !== undefined) config.roles[role] = override;
  }
  return { config, warnings };
}

export function saveRoleConfig(config: RoleConfig, filePath: string = roleConfigPath()): void {
  writeTextAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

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
    + ` Fix it via /pi-sigma (${roleConfigPath()}), or pass \`model\` explicitly.`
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
