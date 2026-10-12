/**
 * `/pi-sigma` — the settings command and its non-TUI fallback.
 *
 * Two kinds of role value are edited here:
 *
 *  - the **persistent defaults** in `<agentDir>/pi-sigma.json`
 *    (`settings.roles`), written by the panel's global `commit`;
 *  - the **temporary overrides for this parent session only**, written as a pi
 *    session custom entry through `pi.appendEntry` (see
 *    `runtime/session-role-settings.ts`). They apply to every new task this
 *    session dispatches, survive a reload and a resume of the same session, and
 *    are deliberately absent from a new session or a fork.
 *
 * The panel itself lives in `sigma-ui.ts`; this module wires it to the command,
 * resolves the model candidates the model picker filters over, and builds the
 * non-TUI summary. It never reads the role *profile* for a pin any more: the
 * persistent defaults are the only lower tier, and the profile's own model is
 * migrated into them once (handled where `settings.roles` is read).
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { composeRolePin } from "./role-override.ts";
import { splitThinkingSuffix } from "./model-default.ts";
import {
  loadSettings,
  saveSettings,
  settingsPath,
  type RoleOverride,
  type RoleOverrides,
  type PiSigmaSettings,
  type SettingsLanguage,
} from "./settings.ts";
import {
  readSessionRoleOverrides,
  writeSessionRoleOverrides,
  type AppendEntryTarget,
} from "./session-role-settings.ts";
import { SigmaSettingsUi, pick, saveFailureMessage, type Bilingual, type SigmaUiCallbacks } from "./sigma-ui.ts";
import { ROLES, type SigmaRole } from "./types.ts";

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

/** The parent session model as `provider/id`, for the summary and the panel's "default" hint. */
function parentModel(ctx: ExtensionCommandContext): string | undefined {
  return modelReference(ctx.model);
}

const SUMMARY_LABELS = {
  defaultModel: { zh: "默认", en: "default" },
  sessionModel: { zh: "会话", en: "session" },
  effective: { zh: "生效", en: "effective" },
  thinking: { zh: "思考", en: "thinking" },
  inert: { zh: "未生效（无模型）", en: "inert (no model)" },
  none: { zh: "(未设置)", en: "(unset)" },
  piDefault: { zh: "(pi 默认)", en: "(pi default)" },
  modelDefault: { zh: "模型默认值", en: "model default" },
  config: { zh: "配置", en: "Config" },
} satisfies Record<string, Bilingual>;

/**
 * One non-TUI line per role: the persistent default, the session's temporary
 * value, the effective model and which tier produced it, then the effective
 * thinking and its own source. There is no profile pin line any more — the
 * profile's model is a persistent default once migrated.
 */
export function sessionRoleSummaryLine(
  role: SigmaRole,
  defaults: RoleOverride | undefined,
  session: RoleOverride | undefined,
  parent: string | undefined,
  language: SettingsLanguage,
): string {
  const composed = composeRolePin(defaults, session, parent);
  const effective = composed.pin ? splitThinkingSuffix(composed.pin) : undefined;
  const unset = pick(SUMMARY_LABELS.none, language);
  const thinkingLabel = pick(SUMMARY_LABELS.thinking, language);
  const configuredThinking = session?.thinking ?? defaults?.thinking;
  const thinking = composed.thinkingInert
    ? `${configuredThinking} — ${pick(SUMMARY_LABELS.inert, language)}`
    : effective?.thinking ?? pick(SUMMARY_LABELS.modelDefault, language);
  return `${role} · ${pick(SUMMARY_LABELS.defaultModel, language)}: ${defaults?.model ?? unset}`
    + ` [${thinkingLabel}: ${defaults?.thinking ?? unset}]`
    + ` · ${pick(SUMMARY_LABELS.sessionModel, language)}: ${session?.model ?? unset}`
    + ` [${thinkingLabel}: ${session?.thinking ?? unset}]`
    + ` · ${pick(SUMMARY_LABELS.effective, language)}: ${effective?.base ?? pick(SUMMARY_LABELS.piDefault, language)} (${composed.modelSource})`
    + ` · ${thinkingLabel}: ${thinking} (${composed.thinkingSource})`;
}

/**
 * Honest wording for a failed session-entry write. pi's `appendEntry` may have
 * already updated the in-memory entry list before throwing, so this must not
 * claim the value is unchanged; and it must say the global file was untouched.
 */
export function sessionCommitFailureMessage(error: string | undefined, language: SettingsLanguage): string {
  const detail = error ? ` (${error})` : "";
  return language === "en"
    ? `This session's temporary role settings could not be confirmed on disk${detail}; the current session's values may already have changed, and the global settings file was NOT touched.`
    : `本会话的临时角色设置未能确认落盘${detail}；当前会话的取值可能已经改变，全局设置文件未被改动。`;
}

/** A brand-new session has no file yet: the entry is flushed with the first message. */
export function sessionPendingPersistenceMessage(language: SettingsLanguage): string {
  return language === "en"
    ? "Temporary role settings are held in memory until pi persists the first message in a file-backed session; exiting without a message leaves nothing to restore."
    : "临时角色设置暂存于内存，将随文件会话的首条消息持久化；无消息就退出将无法恢复。";
}

/**
 * Append a temporary snapshot for the current session and report the outcome.
 * A failed write notifies with wording that never claims the in-memory value is
 * unchanged. On `false`, the panel should re-read the session snapshot.
 */
export function commitSessionRoles(
  pi: AppendEntryTarget,
  ctx: Pick<ExtensionCommandContext, "sessionManager" | "ui">,
  roles: RoleOverrides,
  language: SettingsLanguage,
): boolean {
  const outcome = writeSessionRoleOverrides(pi, ctx.sessionManager, roles);
  if (!outcome.ok) {
    ctx.ui.notify(sessionCommitFailureMessage(outcome.error, language), "error");
    return false;
  }
  if (!outcome.durable) {
    ctx.ui.notify(sessionPendingPersistenceMessage(language), "info");
  }
  return true;
}

export interface RoleSettingsCallbackDeps {
  ctx: ExtensionCommandContext;
  pi: AppendEntryTarget;
  language: SettingsLanguage;
  configPath: string;
  theme: Theme;
  modelCandidates: () => readonly string[];
  requestRender: () => void;
  close: () => void;
}

/**
 * Build the panel callbacks. Exported so the command wiring — global commit vs
 * session commit vs parent-model hint — is testable against a realistic typed
 * `ExtensionCommandContext` without driving the TUI. `theme` is injected by the
 * `custom()` factory because it is only available there.
 */
export function buildRoleSettingsCallbacks(deps: RoleSettingsCallbackDeps): SigmaUiCallbacks {
  const { ctx, pi, configPath } = deps;
  let language = deps.language;
  return {
    theme: deps.theme,
    configPath,
    getSettings: () => {
      const settings = loadSettings(configPath).settings;
      language = settings.language;
      return settings;
    },
    commit: (settings: PiSigmaSettings) => {
      // Persistent defaults are independent of the session-entry snapshot.
      if (saveSettings(settings, configPath)) {
        language = settings.language;
        return true;
      }
      ctx.ui.notify(saveFailureMessage(settings.language, configPath), "error");
      return false;
    },
    getSessionRoles: () => readSessionRoleOverrides(ctx.sessionManager),
    commitSessionRoles: (roles) => commitSessionRoles(pi, ctx, roles, language),
    parentModel: () => parentModel(ctx),
    modelCandidates: deps.modelCandidates,
    notify: (message, level) => ctx.ui.notify(message, level),
    requestRender: deps.requestRender,
    close: deps.close,
  };
}

export async function openRoleSettings(ctx: ExtensionCommandContext, pi: AppendEntryTarget): Promise<void> {
  const path = settingsPath();
  const loaded = loadSettings();

  if (!ctx.hasUI || ctx.mode !== "tui") {
    const parent = parentModel(ctx);
    const session = readSessionRoleOverrides(ctx.sessionManager);
    const summary = [
      loaded.settings.language === "en"
        ? "Configured values for new tasks; dispatch still checks availability and an explicit model takes precedence."
        : "以下为新任务的生效配置；派发时仍校验可用性，显式 model 参数优先。",
      ...ROLES.map((role) => sessionRoleSummaryLine(
        role,
        loaded.settings.roles[role],
        session[role],
        parent,
        loaded.settings.language,
      )),
      `${pick(SUMMARY_LABELS.config, loaded.settings.language)}: ${path}`,
      ...loaded.warnings.map((warning) => `Warning: ${warning.message}`),
    ].join("\n");
    ctx.ui.notify(summary, loaded.warnings.length > 0 ? "warning" : "info");
    return;
  }

  for (const warning of loaded.warnings) ctx.ui.notify(warning.message, "warning");
  const candidates = modelCandidates(ctx);
  // No overlay: `/pi-sigma` is a full-width inline page, exactly like `/board`.
  await ctx.ui.custom<void>((tui, theme, _kb, done) => new SigmaSettingsUi(buildRoleSettingsCallbacks({
    ctx,
    pi,
    language: loaded.settings.language,
    configPath: path,
    theme,
    modelCandidates: () => candidates,
    requestRender: () => tui.requestRender(),
    close: () => done(undefined),
  })));
}

export function registerRoleSettingsCommand(pi: Pick<ExtensionAPI, "registerCommand" | "appendEntry">): void {
  pi.registerCommand("pi-sigma", {
    description: "Configure Pi Sigma settings, role models and thinking effort",
    handler: async (_args, ctx) => openRoleSettings(ctx, pi),
  });
}

/** Re-exported so tests and callers can reach the language type without a second import. */
export type { SettingsLanguage };
