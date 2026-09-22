/**
 * `/pi-sigma` — the settings command and its non-TUI fallback.
 *
 * The panel itself lives in `sigma-ui.ts`; this module only wires it to the
 * command, resolves the model candidates the model picker filters over, and
 * keeps the pure role-axis transitions the role-config tests pin down.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  composeRolePin,
  type RoleConfig,
} from "./role-config.ts";
import { splitThinkingSuffix, type ThinkingEffort } from "./model-default.ts";
import { loadRoleProfile } from "./role-profile.ts";
import {
  loadSettings,
  saveSettings,
  settingsPath,
  type PiSigmaSettings,
  type SettingsLanguage,
} from "./settings.ts";
import { SigmaSettingsUi, pick, saveFailureMessage, type Bilingual } from "./sigma-ui.ts";
import { ROLES, type SigmaRole } from "./types.ts";

export type InheritSetting = "(inherit)";

function replaceRoleOverride(
  config: RoleConfig,
  role: SigmaRole,
  override: { model?: string; thinking?: ThinkingEffort },
): RoleConfig {
  const roles = { ...config.roles };
  if (override.model === undefined && override.thinking === undefined) delete roles[role];
  else roles[role] = override;
  return { version: 1, roles };
}

export function applyThinkingOverride(
  config: RoleConfig,
  role: SigmaRole,
  level: ThinkingEffort | InheritSetting,
): RoleConfig {
  const current = config.roles[role] ?? {};
  const next = { ...current };
  if (level === "(inherit)") delete next.thinking;
  else next.thinking = level;
  return replaceRoleOverride(config, role, next);
}

export function applyModelOverride(
  config: RoleConfig,
  role: SigmaRole,
  ref: string | InheritSetting,
): RoleConfig {
  const current = config.roles[role] ?? {};
  const next = { ...current };
  if (ref === "(inherit)") delete next.model;
  else next.model = ref;
  return replaceRoleOverride(config, role, next);
}

function modelReference(model: unknown): string | undefined {
  if (typeof model === "string") return model;
  if (!model || typeof model !== "object") return undefined;
  const value = model as { provider?: unknown; id?: unknown };
  return typeof value.provider === "string" && typeof value.id === "string"
    ? `${value.provider}/${value.id}`
    : undefined;
}

function modelCandidates(ctx: ExtensionCommandContext): string[] {
  const scoped = (ctx as any).scopedModels as Array<{ model?: unknown }> | undefined;
  const values = scoped?.length
    ? scoped.map((entry) => modelReference(entry.model))
    : ctx.modelRegistry.getAvailable().map((model) => modelReference(model));
  return [...new Set(values.filter((value): value is string => !!value))].sort();
}

const SUMMARY_LABELS = {
  model: { zh: "模型", en: "model" },
  thinking: { zh: "思考档位", en: "thinking" },
  profilePin: { zh: "档案 pin", en: "profile pin" },
  piDefault: { zh: "(pi 默认)", en: "(pi default)" },
  modelDefault: { zh: "模型默认值", en: "model default" },
  none: { zh: "(无)", en: "(none)" },
  config: { zh: "配置", en: "Config" },
} satisfies Record<string, Bilingual>;

function summaryLine(
  role: SigmaRole,
  profilePin: string | undefined,
  settings: PiSigmaSettings,
): string {
  const language = settings.language;
  const pin = composeRolePin(profilePin, settings.roles[role]).pin;
  const effective = pin ? splitThinkingSuffix(pin) : undefined;
  return `${role} · ${pick(SUMMARY_LABELS.model, language)}: ${effective?.base ?? pick(SUMMARY_LABELS.piDefault, language)}`
    + ` · ${pick(SUMMARY_LABELS.thinking, language)}: ${effective?.thinking ?? pick(SUMMARY_LABELS.modelDefault, language)}`
    + ` · ${pick(SUMMARY_LABELS.profilePin, language)}: ${profilePin ?? pick(SUMMARY_LABELS.none, language)}`;
}

export async function openRoleSettings(ctx: ExtensionCommandContext): Promise<void> {
  const profilePins = Object.fromEntries(
    ROLES.map((role) => [role, loadRoleProfile(role).model]),
  ) as Record<SigmaRole, string | undefined>;
  const path = settingsPath();
  const loaded = loadSettings();

  if (!ctx.hasUI || ctx.mode !== "tui") {
    const summary = [
      ...ROLES.map((role) => summaryLine(role, profilePins[role], loaded.settings)),
      `${pick(SUMMARY_LABELS.config, loaded.settings.language)}: ${path}`,
      ...loaded.warnings.map((warning) => `Warning: ${warning.message}`),
    ].join("\n");
    ctx.ui.notify(summary, loaded.warnings.length > 0 ? "warning" : "info");
    return;
  }

  for (const warning of loaded.warnings) ctx.ui.notify(warning.message, "warning");
  const candidates = modelCandidates(ctx);
  // No overlay: `/pi-sigma` is a full-width inline page, exactly like `/board`.
  await ctx.ui.custom<void>((tui, theme, _kb, done) => new SigmaSettingsUi({
    theme,
    configPath: path,
    getSettings: () => loadSettings().settings,
    commit: (settings) => {
      // Sparse by value: anything left at its default is written as absent, so
      // it keeps resolving to its env override (see `explicitPathsOf`).
      if (saveSettings(settings, path)) return true;
      ctx.ui.notify(saveFailureMessage(settings.language, path), "error");
      return false;
    },
    modelCandidates: () => candidates,
    roleProfilePin: (role) => profilePins[role],
    notify: (message, level) => ctx.ui.notify(message, level),
    requestRender: () => tui.requestRender(),
    close: () => done(undefined),
  }));
}

export function registerRoleSettingsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("pi-sigma", {
    description: "Configure Pi Sigma settings, role models and thinking effort",
    handler: async (_args, ctx) => openRoleSettings(ctx),
  });
}

/** Re-exported so tests and callers can reach the language type without a second import. */
export type { SettingsLanguage };
