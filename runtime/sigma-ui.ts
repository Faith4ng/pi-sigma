/**
 * The Pi Sigma settings UI: one `/pi-sigma` panel over `PiSigmaSettings`.
 *
 * Shape follows the `open-tui` settings panel next door — a full-width inline
 * frame (no overlay, like `/board`), a flat tab bar switched with left/right,
 * `SelectList` navigation, an inline `Input` for free-form values, and a
 * filterable `SelectList` for model references.
 *
 * Every non-role tab is deliberately generic: it renders whatever
 * `SIGMA_SETTING_FIELDS` declares and writes through `withPath`, so adding a
 * setting is a catalog entry, not a new branch. Every mutation is funneled
 * through `clampSettings` before it is persisted, which is why the UI cannot
 * save an out-of-range value even if a control is wrong.
 *
 * The Roles tab is the one deliberate exception: it is a layered view
 * (role → scope → model/thinking) over a session temp tier and the persisted
 * default tier, because six flat rows plus a profile pin read as one
 * undifferentiated blob. It stays catalog-compatible — the six role rows remain
 * in `SIGMA_SETTING_FIELDS` for the pure tests — but it does not render through
 * the generic list.
 *
 * Every user-facing string is bilingual, and the panel's own language is itself
 * a setting (`language`, default `zh`) edited on its own tab — the same
 * self-hosting trick `open-tui` uses.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  Key,
  matchesKey,
  SelectList,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type SelectItem,
  type SelectListTruncatePrimaryContext,
} from "@earendil-works/pi-tui";
import {
  THINKING_EFFORT_LEVELS,
  splitModelRef,
  splitThinkingSuffix,
  type ThinkingEffort,
} from "./model-default.ts";
import { composeRolePin } from "./role-override.ts";
import {
  DEFAULT_SETTINGS,
  clampSettings,
  withRoleAxis,
  type PiSigmaSettings,
  type RoleOverride,
  type RoleOverrides,
  type SettingsLanguage,
} from "./settings.ts";
import { ROLES, type SigmaRole } from "./types.ts";

/** `""` is how an unset thinking override is displayed and edited. */
const INHERIT = "";

export type { SettingsLanguage };

/** A string in both supported languages. */
export interface Bilingual {
  zh: string;
  en: string;
}

export function pick(text: Bilingual, language: SettingsLanguage): string {
  return language === "en" ? text.en : text.zh;
}

export type ControlSpec =
  | { type: "boolean" }
  | { type: "enum"; options: readonly string[]; labels?: BilingualLabels }
  | { type: "number"; min: number; max: number; step: number; presets?: readonly number[]; unit?: "ms" | "seconds" | "minutes" | "count" }
  | { type: "text"; placeholder?: string }
  | { type: "model"; role: SigmaRole };

/** Option value → display name, per language. */
export type BilingualLabels = Bilingual & Record<string, string>;

export type GroupId =
  | "roles"
  | "limits"
  | "supervision"
  | "panes"
  | "notifications"
  | "librarian"
  | "display"
  | "language";

/** Tab order; the Language tab sits last so the common tabs stay leftmost. */
export const SIGMA_GROUPS: readonly GroupId[] = [
  "roles",
  "limits",
  "supervision",
  "panes",
  "notifications",
  "librarian",
  "display",
  "language",
];

const GROUP_LABELS: Record<GroupId, Bilingual> = {
  roles: { zh: "角色", en: "Roles" },
  limits: { zh: "调度上限", en: "Limits" },
  supervision: { zh: "监管", en: "Supervision" },
  panes: { zh: "面板", en: "Panes" },
  notifications: { zh: "通知", en: "Notifications" },
  librarian: { zh: "网络检索", en: "Librarian" },
  display: { zh: "显示", en: "Display" },
  language: { zh: "语言", en: "Language" },
};

export interface SigmaSettingField {
  /** Dotted path inside `PiSigmaSettings`, e.g. `panes.finishedPaneTtlMs`. */
  key: string;
  group: GroupId;
  label: Bilingual;
  description: Bilingual;
  control: ControlSpec;
}

function ms(min: number, max: number, presets: readonly number[]): ControlSpec {
  return { type: "number", min, max, step: 1, presets, unit: "ms" };
}

/**
 * The 30 user-facing settings, grouped as the panel renders them. Order inside
 * a group is the render order.
 */
export const SIGMA_SETTING_FIELDS: readonly SigmaSettingField[] = [
  ...ROLES.flatMap((role): SigmaSettingField[] => [
    {
      key: `roles.${role}.model`,
      group: "roles",
      label: { zh: `${role} · 模型`, en: `${role} · model` },
      description: {
        zh: "角色默认模型；未设置时沿用父会话模型。当前会话临时覆盖优先。",
        en: "Default role model; unset inherits the parent model. Session overrides take precedence.",
      },
      control: { type: "model", role },
    },
    {
      key: `roles.${role}.thinking`,
      group: "roles",
      label: { zh: `${role} · 思考档位`, en: `${role} · thinking` },
      description: {
        zh: "角色默认思考档位；未设置时沿用模型默认值。当前会话临时覆盖优先。",
        en: "Default thinking effort; unset uses the model default. Session overrides take precedence.",
      },
      control: {
        type: "enum",
        options: [INHERIT, ...THINKING_EFFORT_LEVELS],
        labels: { zh: "(继承)", en: "(inherit)" },
      },
    },
  ]),
  {
    key: "limits.maxActiveChildren",
    group: "limits",
    label: { zh: "并发子任务上限", en: "Concurrent children" },
    description: {
      zh: "同时处于活动状态的子任务上限；超出部分在队列中等待。",
      en: "Ceiling on simultaneously active child tasks; extras wait in the queue.",
    },
    control: { type: "number", min: 1, max: 32, step: 1, unit: "count" },
  },
  {
    key: "limits.maxAttempts",
    group: "limits",
    label: { zh: "每任务尝试次数", en: "Attempts per task" },
    description: {
      zh: "任务被记为失败之前的自动尝试次数。",
      en: "Automatic attempts before a task is recorded as failed.",
    },
    control: { type: "number", min: 1, max: 10, step: 1, unit: "count" },
  },
  {
    key: "limits.maxRevives",
    group: "limits",
    label: { zh: "每任务 revive 次数", en: "Revives per task" },
    description: {
      zh: "已结束的任务可在其保留的子会话中续跑的次数。",
      en: "How often a settled task may be resumed in its preserved child session.",
    },
    control: { type: "number", min: 0, max: 10, step: 1, unit: "count" },
  },
  {
    key: "limits.modelFallbacks",
    group: "limits",
    label: { zh: "模型回退档位", en: "Model fallbacks" },
    description: {
      zh: "主模型失败后可用的回退档位；0 表示关闭回退链。",
      en: "Fallback tiers offered after the primary model fails; 0 disables the chain.",
    },
    control: { type: "enum", options: ["0", "1", "2"] },
  },
  {
    key: "limits.reuseSessionsPerRole",
    group: "limits",
    label: { zh: "续跑推荐·每角色上限", en: "Resume recommendations per role" },
    description: {
      zh: "每个角色的续跑推荐数量上限；0 隐藏推荐，不禁止显式 resume。续跑仍需满足权限、保留会话及 revive 预算。",
      en: "Resume recommendation cap per role; 0 hides recommendations, not explicit resume. Permissions, a preserved session and revive budget still apply.",
    },
    control: { type: "number", min: 0, max: 32, step: 1, unit: "count" },
  },
  {
    key: "limits.reuseWindowMinutes",
    group: "limits",
    label: { zh: "续跑推荐·新近窗口", en: "Resume recommendation recency window" },
    description: {
      zh: "推荐新近会话的时间窗，不限制旧会话显式 resume；续跑仍需满足权限、保留会话及 revive 预算。",
      en: "Recency window for recommendations, not an age limit on explicit resume of older sessions; permissions, a preserved session and revive budget still apply.",
    },
    control: { type: "number", min: 0, max: 10_080, step: 1, unit: "minutes" },
  },
  {
    key: "limits.defaultTimeoutSeconds",
    group: "limits",
    label: { zh: "默认墙钟", en: "Default wall clock" },
    description: {
      zh: "派发时未指定 timeoutSeconds 所采用的墙钟预算。",
      en: "Wall-clock budget applied when a dispatch omits timeoutSeconds.",
    },
    control: { type: "number", min: 1, max: 86_400, step: 1, unit: "seconds" },
  },
  {
    key: "supervision.stalledMs",
    group: "supervision",
    label: { zh: "静默阈值", en: "Stalled threshold" },
    description: {
      zh: "explorer 与 librarian 无活动多久后上报卡住。",
      en: "No-activity budget for explorer and librarian before a stall is reported.",
    },
    control: ms(1_000, 86_400_000, [60_000, 120_000, 180_000, 300_000]),
  },
  {
    key: "supervision.stalledMsFixer",
    group: "supervision",
    label: { zh: "静默阈值（fixer）", en: "Stalled threshold (fixer)" },
    description: {
      zh: "fixer 专属的无活动预算，与全局静默阈值相互独立。",
      en: "Fixer's own no-activity budget, kept independent of the global value.",
    },
    control: ms(1_000, 86_400_000, [180_000, 300_000, 600_000]),
  },
  {
    key: "supervision.doneGraceMs",
    group: "supervision",
    label: { zh: "done 宽限窗", en: "Done grace window" },
    description: {
      zh: "子任务发出 done 之后、正式结束之前仍被观察的时长。",
      en: "How long a child may emit done and still be observed before settling.",
    },
    control: ms(0, 600_000, [0, 15_000, 30_000, 60_000]),
  },
  {
    key: "authorization.enabled",
    group: "supervision",
    label: { zh: "路径授权·自动处理", en: "Path authorization · auto-answer" },
    description: {
      zh: "开启后，未作答的「Authorize Pi Sigma child path?」弹窗将按下方超时策略自动回答；默认关闭，弹窗仍只由真人回答。仅影响该路径授权弹窗，普通问答与等待通知不变。",
      en: "When on, an unanswered \u201cAuthorize Pi Sigma child path?\u201d dialog is auto-answered by the timeout policy below. Off by default, so the dialog stays human-only. Affects only that path dialog, never ordinary prompts or waiting notices.",
    },
    control: { type: "boolean" },
  },
  {
    key: "authorization.timeoutMs",
    group: "supervision",
    label: { zh: "路径授权·超时(ms)", en: "Path authorization · timeout (ms)" },
    description: {
      zh: "弹窗出现后等待多久。仅在上方开关开启时生效；1000-86400000 ms，0 不是关闭（关闭靠开关）。",
      en: "How long to wait once the dialog appears. Only used when the switch above is on; 1000-86400000 ms, 0 is not \u201coff\u201d (the switch is).",
    },
    control: ms(1_000, 86_400_000, [10_000, 30_000, 60_000, 300_000]),
  },
  {
    key: "authorization.timeoutAction",
    group: "supervision",
    label: { zh: "路径授权·超时动作", en: "Path authorization · timeout action" },
    description: {
      zh: "真正超时后的动作：deny 拒绝（默认）/ accept 放行。手动拒绝与外部取消永不自动放行。",
      en: "What a real timeout does: deny (default) or accept. A manual refusal or external cancel is never turned into an approval.",
    },
    control: { type: "enum", options: ["deny", "accept"] },
  },
  {
    key: "panes.finishedPaneTtlMs",
    group: "panes",
    label: { zh: "完成 pane 保留时长", en: "Finished pane retention" },
    description: {
      zh: "已完成的子 pane 可跳回查看的时长；0 表示报告落地后立即关闭。",
      en: "How long a finished child tab stays jumpable; 0 closes it as soon as the report lands.",
    },
    control: ms(0, 86_400_000, [0, 60_000, 300_000, 600_000]),
  },
  {
    key: "notifications.stalledPush",
    group: "notifications",
    label: { zh: "卡住推送", en: "Stalled push" },
    description: {
      zh: "子任务静默时唤醒父会话；关闭后该观察只留在看板上。",
      en: "Wake the parent when a child goes quiet; off leaves the observation as board state only.",
    },
    control: { type: "boolean" },
  },
  {
    key: "notifications.stalledPushLimit",
    group: "notifications",
    label: { zh: "卡住推送预算", en: "Stalled push budget" },
    description: {
      zh: "每段卡住状态最多推送几次。",
      en: "Pushes per stalled episode.",
    },
    control: { type: "number", min: 0, max: 100, step: 1, unit: "count" },
  },
  {
    key: "notifications.interruptPush",
    group: "notifications",
    label: { zh: "打断推送", en: "Interrupt push" },
    description: {
      zh: "子任务被打断时唤醒父会话。",
      en: "Wake the parent when a child is interrupted.",
    },
    control: { type: "boolean" },
  },
  {
    key: "notifications.blockedRepeatMs",
    group: "notifications",
    label: { zh: "等待真人·重复间隔", en: "Waiting notice interval" },
    description: {
      zh: "「等待真人处理」通知的重复间隔。",
      en: "Repeat interval for the \u201cwaiting for a human\u201d notice.",
    },
    control: ms(0, 86_400_000, [60_000, 300_000, 600_000]),
  },
  {
    key: "notifications.blockedNotifyLimit",
    group: "notifications",
    label: { zh: "等待真人·通知预算", en: "Waiting notice budget" },
    description: {
      zh: "每段等待最多通知几次；0 表示静默，看板仍保留该状态。",
      en: "Notices per waiting episode; 0 silences them while the board keeps the state.",
    },
    control: { type: "number", min: 0, max: 100, step: 1, unit: "count" },
  },
  {
    key: "librarian.webProvider",
    group: "librarian",
    label: { zh: "搜索供应商", en: "Search provider" },
    description: {
      zh: "librarian 的 web_search 工具首选后端。",
      en: "Preferred backend for the librarian's web_search tool.",
    },
    control: { type: "enum", options: ["exa", "tavily", "duckduckgo"] },
  },
  {
    key: "librarian.egressTrust",
    group: "librarian",
    label: { zh: "出网信任", en: "Egress trust" },
    description: {
      zh: "信任透明代理的 fake-IP 网段，而不是拒绝它们。",
      en: "Trust the transparent proxy's fake-IP ranges instead of rejecting them.",
    },
    control: { type: "enum", options: [INHERIT, "proxy"], labels: { zh: "(不信任)", en: "(none)" } },
  },
  {
    key: "librarian.trustedEgressCidrs",
    group: "librarian",
    label: { zh: "额外放行 CIDR", en: "Extra egress CIDRs" },
    description: {
      zh: "额外放行出网守卫的 CIDR，逗号分隔。",
      en: "Comma-separated CIDRs additionally allowed through the egress guard.",
    },
    control: { type: "text", placeholder: "198.18.0.0/15,fdfe:dcba:9876::/48" },
  },
  {
    key: "display.cardLines",
    group: "display",
    label: { zh: "报告卡折叠行数", en: "Report card lines" },
    description: {
      zh: "报告卡折叠状态下显示的行数，限制在 1-20。",
      en: "Collapsed report-card preview lines, clamped to 1-20.",
    },
    control: { type: "number", min: 1, max: 20, step: 1, unit: "count" },
  },
  {
    key: "language",
    group: "language",
    label: { zh: "面板语言", en: "Panel language" },
    description: {
      zh: "本设置面板使用的语言。",
      en: "Language used by this settings panel.",
    },
    // Proper nouns, so the option names are not themselves translated.
    control: { type: "enum", options: ["zh", "en"], labels: { zh: "中文", en: "English" } },
  },
];

export function fieldsForGroup(group: GroupId): SigmaSettingField[] {
  return SIGMA_SETTING_FIELDS.filter((field) => field.group === group);
}

export function groupLabel(group: GroupId, language: SettingsLanguage): string {
  return pick(GROUP_LABELS[group], language);
}

/**
 * The Roles tab's own vocabulary. Kept separate from the generic catalog so
 * the layered role view owns its wording (role → scope → model/thinking).
 */
interface RoleUiCopy {
  role: string;
  scope: string;
  model: string;
  thinking: string;
  clearSession: string;
  defaultTier: string;
  sessionTier: string;
  effectiveTier: string;
  sourceLabel: string;
  sourceSession: string;
  sourceDefault: string;
  sourceParent: string;
  sourceModel: string;
  sourceNone: string;
  scopeSession: string;
  scopeDefault: string;
  scopeSessionHint: string;
  scopeDefaultHint: string;
  shadowWarning: string;
  thinkingInert: string;
  nothingToClear: string;
  sessionSaveFailed: string;
  modelDispatchNote: string;
  inheritDefault: string;
  inheritParent: string;
  modelDefault: string;
  clearHint: string;
  clearNote: string;
  clearNone: string;
}

/** Chrome strings, kept out of the field catalog. */
interface UiCopy {
  title: string;
  config: (path: string) => string;
  hint: string;
  filter: string;
  value: string;
  presets: string;
  pickerHint: string;
  choiceHint: string;
  promptHint: string;
  inherit: string;
  none: string;
  piDefault: string;
  noMatch: string;
  clamped: (label: string, value: string) => string;
  rejected: (label: string, raw: string) => string;
  saveFailed: string;
  role: RoleUiCopy;
}

const UI_COPY: Record<SettingsLanguage, UiCopy> = {
  zh: {
    title: "Pi Sigma 设置",
    config: (path) => `配置：${path}`,
    hint: "Tab/←/→ 切换标签 · ↑/↓ 移动 · Enter/Space 编辑 · Esc/q 关闭",
    filter: "筛选",
    value: "值",
    presets: "预设",
    pickerHint: "输入以筛选 · ↑/↓ 移动 · Enter 应用 · Esc 返回",
    choiceHint: "↑/↓ 移动 · Enter/Space 应用 · Esc 返回",
    promptHint: "Enter 应用 · Esc 取消",
    inherit: "(继承)",
    none: "(无)",
    piDefault: "(pi 默认)",
    noMatch: "无匹配项",
    clamped: (label, value) => `${label}：已收敛到 ${value}`,
    rejected: (label, raw) => `${label}：「${raw}」不是可用的值`,
    saveFailed: "无法保存设置，保留原有取值。",
    role: {
      role: "角色",
      scope: "编辑范围",
      model: "模型",
      thinking: "思考档位",
      clearSession: "清除本角色临时覆盖",
      defaultTier: "默认配置",
      sessionTier: "临时覆盖",
      effectiveTier: "最终生效",
      sourceLabel: "来源",
      sourceSession: "临时覆盖",
      sourceDefault: "默认配置",
      sourceParent: "父模型",
      sourceModel: "模型默认",
      sourceNone: "无",
      scopeSession: "当前会话",
      scopeDefault: "默认配置",
      scopeSessionHint: "仅后续新任务；reload/恢复保留；新会话不继承。",
      scopeDefaultHint: "默认配置用于后续新任务；本会话临时覆盖仍优先。",
      shadowWarning: "临时覆盖优先；保存默认不保证当前生效。",
      thinkingInert: "没有模型可挂载；思考档位暂不生效。",
      nothingToClear: "当前角色没有临时覆盖。",
      sessionSaveFailed: "会话临时覆盖未能确认保存；当前值可能已改变，已重新读取。全局配置未改动。",
      modelDispatchNote: "派发仍校验模型/凭据；resume 保留原模型，除非显式指定。",
      inheritDefault: "(沿用默认)",
      inheritParent: "(父模型)",
      modelDefault: "(模型默认)",
      clearHint: "按 Enter 清除",
      clearNote: "仅清除此角色临时覆盖；默认和其他角色不变。",
      clearNone: "无",
    },
  },
  en: {
    title: "Pi Sigma Settings",
    config: (path) => `Config: ${path}`,
    hint: "Tab/←/→ tab · ↑/↓ move · Enter/Space edit · Esc/q close",
    filter: "Filter",
    value: "Value",
    presets: "Presets",
    pickerHint: "Type to filter · ↑/↓ move · Enter apply · Esc back",
    choiceHint: "↑/↓ move · Enter/Space apply · Esc back",
    promptHint: "Enter apply · Esc cancel",
    inherit: "(inherit)",
    none: "(none)",
    piDefault: "(pi default)",
    noMatch: "no match",
    clamped: (label, value) => `${label}: clamped to ${value}`,
    rejected: (label, raw) => `${label}: \u201c${raw}\u201d is not a value I can use`,
    saveFailed: "Pi Sigma settings could not be saved; keeping the previous values.",
    role: {
      role: "Role",
      scope: "Scope",
      model: "Model",
      thinking: "Thinking",
      clearSession: "Clear this role's session overrides",
      defaultTier: "Default",
      sessionTier: "Session override",
      effectiveTier: "Effective",
      sourceLabel: "source",
      sourceSession: "session",
      sourceDefault: "default",
      sourceParent: "parent",
      sourceModel: "model default",
      sourceNone: "none",
      scopeSession: "Current session",
      scopeDefault: "Default config",
      scopeSessionHint: "New tasks only; survives reload/resume; not inherited by new sessions.",
      scopeDefaultHint: "New-task defaults; session overrides still take precedence.",
      shadowWarning: "Session overrides win; saving defaults may not change effective values.",
      thinkingInert: "No model: configured thinking is inert.",
      nothingToClear: "This role has no session override.",
      sessionSaveFailed: "Session overrides could not be confirmed saved; live values may have changed and were re-read. Global config was not changed.",
      modelDispatchNote: "Dispatch vets model/auth; resume keeps its model unless explicitly changed.",
      inheritDefault: "(inherit default)",
      inheritParent: "(parent model)",
      modelDefault: "(model default)",
      clearHint: "press Enter to clear",
      clearNote: "Clear only this role's session overrides; defaults and other roles stay.",
      clearNone: "none",
    },
  },
};

/** Immutable dotted-path read; a missing segment yields `undefined`. */
export function readPath(source: unknown, key: string): unknown {
  let current: unknown = source;
  for (const segment of key.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Immutable dotted-path write; `undefined` deletes the leaf. */
export function withPath<T>(source: T, key: string, value: unknown): T {
  const segments = key.split(".");
  const clone = structuredClone(source) as Record<string, unknown>;
  let cursor: Record<string, unknown> = clone;
  for (const segment of segments.slice(0, -1)) {
    const child = cursor[segment];
    cursor = (typeof child === "object" && child !== null ? child : (cursor[segment] = {})) as Record<string, unknown>;
  }
  const leaf = segments[segments.length - 1]!;
  if (value === undefined) delete cursor[leaf];
  else cursor[leaf] = value;
  return clone as T;
}

/** Drop role entries whose override object went empty after an edit. */
function pruneRoles(settings: PiSigmaSettings): PiSigmaSettings {
  const roles = { ...settings.roles };
  for (const role of Object.keys(roles) as SigmaRole[]) {
    const override = roles[role];
    if (!override || (override.model === undefined && override.thinking === undefined)) delete roles[role];
  }
  return { ...settings, roles };
}

function humanDuration(ms: number): string {
  if (ms === 0) return "0";
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function optionLabel(control: ControlSpec, value: string, language: SettingsLanguage, copy: UiCopy): string {
  if (control.type === "enum" && control.labels) {
    const label = (control.labels as Record<string, string | undefined>)[value];
    if (label !== undefined) return label;
  }
  return value === INHERIT ? copy.inherit : value;
}

export function formatFieldValue(
  field: SigmaSettingField,
  settings: PiSigmaSettings,
  language: SettingsLanguage = settings.language,
): string {
  const copy = UI_COPY[language];
  const raw = readPath(settings, field.key);
  switch (field.control.type) {
    case "boolean":
      return raw ? "on" : "off";
    case "model":
      // Kept short: the row label shares one line with the description.
      return typeof raw === "string" ? raw : copy.inherit;
    case "text":
      return typeof raw === "string" && raw !== "" ? raw : copy.none;
    case "enum": {
      const value = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : INHERIT;
      return optionLabel(field.control, value, language, copy);
    }
    case "number": {
      const value = typeof raw === "number" ? raw : Number(raw ?? NaN);
      if (!Number.isFinite(value)) return copy.piDefault;
      if (field.control.unit === "ms") return `${value} ms (${humanDuration(value)})`;
      if (field.control.unit === "seconds") return `${value}s (${humanDuration(value * 1_000)})`;
      if (field.control.unit === "minutes") return `${value}m`;
      return String(value);
    }
    default:
      return copy.none;
  }
}

/** Commit one edited value, clamped and pruned, or `undefined` when the edit is rejected. */
export function applyEditedValue(
  settings: PiSigmaSettings,
  field: SigmaSettingField,
  raw: string,
): PiSigmaSettings | undefined {
  const control = field.control;
  let value: unknown = raw;
  if (control.type === "boolean") {
    if (raw !== "true" && raw !== "false") return undefined;
    value = raw === "true";
  }
  if (control.type === "number") {
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return undefined;
    value = Math.min(control.max, Math.max(control.min, Math.floor(parsed)));
  }
  if (control.type === "enum") {
    // Coerce to the type the default declares, so a numeric enum (model
    // fallbacks) is not silently reset by the string an option list carries.
    if (typeof readPath(DEFAULT_SETTINGS, field.key) === "number") value = Number(raw);
  }
  if (control.type === "model" && raw !== INHERIT && !raw.trim()) return undefined;
  const next = pruneRoles(withPath(settings, field.key, value === INHERIT ? undefined : value));
  return clampSettings(next);
}

export interface SigmaUiCallbacks {
  getSettings(): PiSigmaSettings;
  /**
   * Persist a clamped document; `false` means the panel keeps the previous
   * state. `changedKey` is the dotted path just edited, so a sparse save can
   * mark exactly that key explicit while leaving every other key resolving to
   * its env override.
   */
  commit(settings: PiSigmaSettings, changedKey?: string): boolean;
  /** Optional side channel for rejects and clamps the panel did not take verbatim. */
  notify?(message: string, level: "info" | "warning"): void;
  theme: Theme;
  configPath: string;
  modelCandidates(): readonly string[];
  /**
   * Session-scoped role overrides — the *temporary* tier. Read on every render
   * and after every write, including failure: appendEntry can change live
   * memory before persistence fails, so failure does not imply rollback.
   */
  getSessionRoles(): RoleOverrides;
  /**
   * Persist the session-scoped overrides; `false` means persistence failed,
   * not necessarily that live state is unchanged. Never announce success.
   */
  commitSessionRoles(roles: RoleOverrides): boolean;
  /** The parent session model as `provider/id`; the "parent" source for a child. */
  parentModel(): string | undefined;
  requestRender(): void;
  close(): void;
}

function listTheme(theme: Theme, copy: UiCopy) {
  return {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("muted", text),
    scrollInfo: (text: string) => theme.fg("dim", text),
    // SelectList's built-in wording is command-palette text ("No matching
    // commands"); the panel supplies its own localized line.
    noMatch: () => theme.fg("warning", copy.noMatch),
  };
}

/** Localized "could not save" line, so the command layer need not own copy. */
export function saveFailureMessage(language: SettingsLanguage, path: string): string {
  return `${UI_COPY[language].saveFailed} (${path})`;
}

/**
 * List geometry. `truncatePrimary` is supplied because SelectList's built-in
 * truncation can cut inside a color escape and leak a stray reset into the
 * description column when a long model id overflows the primary width; ours
 * truncates the plain label, then re-applies the row color.
 */
function listLayout(theme: Theme) {
  return {
    minPrimaryColumnWidth: 34,
    maxPrimaryColumnWidth: 64,
    truncatePrimary: (context: SelectListTruncatePrimaryContext): string => {
      const plain = truncateToWidth(context.item.label, context.maxWidth, "\u2026");
      return context.isSelected ? theme.fg("accent", plain) : plain;
    },
  };
}

interface Prompt {
  field: SigmaSettingField;
  input: Input;
}

type RoleScope = "session" | "default";
type RoleField = "role" | "scope" | "model" | "thinking" | "clear";
interface RolePicker {
  field: Exclude<RoleField, "clear">;
  list: SelectList;
  input?: Input;
}

/** Below this width the value moves onto the label, like the open-tui panel. */
const COMPACT_WIDTH = 64;

/**
 * Visible rows in a generic settings tab. Fixed, so the non-role tabs do not
 * change height as you move between them. The role summary is separate. A tab with
 * fewer fields pads with blanks; a longer one scrolls, and the position is
 * reported on the hint line rather than in an extra row `SelectList` would
 * otherwise append (that extra row is what made the height vary).
 */
const VISIBLE_ROWS = 5;

/**
 * The settings panel.
 *
 * Navigation mirrors the `open-tui` settings panel exactly, so the muscle
 * memory carries over: a flat tab bar switched with left/right (or Tab), a
 * SelectList of the active tab's settings, Enter/Space to edit, Esc/q to close.
 * Left/right moves the *axis*, up/down moves within a tab — there is no
 * separate group screen.
 */
export class SigmaSettingsUi implements Component, Focusable {
  private settings: PiSigmaSettings;
  private tab = 0;
  private prompt: Prompt | undefined;
  private list: SelectList;
  private compact = false;
  private role: SigmaRole = ROLES[0]!;
  private scope: RoleScope = "session";
  private rolePicker: RolePicker | undefined;
  private hasFocus = false;

  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) {
    this.hasFocus = value;
    if (this.prompt) this.prompt.input.focused = value;
    if (this.rolePicker?.input) this.rolePicker.input.focused = value;
  }
  /** Selection memory per tab, so switching tabs and back restores the row. */
  private readonly cursor = new Map<string, number>();
  private readonly callbacks: SigmaUiCallbacks;

  constructor(callbacks: SigmaUiCallbacks) {
    this.callbacks = callbacks;
    this.settings = callbacks.getSettings();
    this.list = this.buildList();
  }

  invalidate(): void {
    this.list.invalidate();
    this.prompt?.input.invalidate();
    this.rolePicker?.input?.invalidate();
    this.rolePicker?.list.invalidate();
  }

  private get language(): SettingsLanguage {
    return this.settings.language;
  }

  private get copy(): UiCopy {
    return UI_COPY[this.language];
  }

  handleInput(data: string): void {
    if (this.rolePicker) {
      this.handleRolePickerInput(data);
      this.invalidate();
      this.callbacks.requestRender();
      return;
    }
    if (this.prompt) {
      this.handlePromptInput(data);
      this.invalidate();
      this.callbacks.requestRender();
      return;
    }
    // Tab axis first, exactly like the open-tui panel: left/right or Tab/Shift+Tab.
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.switchTab(1);
      this.invalidate();
      this.callbacks.requestRender();
      return;
    }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      this.switchTab(-1);
      this.invalidate();
      this.callbacks.requestRender();
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.callbacks.close();
      return;
    }
    // Space edits the selected row, matching open-tui; Enter reaches it via onSelect.
    if (matchesKey(data, "space") || data === " ") {
      const selected = this.list.getSelectedItem();
      if (selected) this.editSelected(selected.value);
    } else {
      this.list.handleInput?.(data);
    }
    this.invalidate();
    this.callbacks.requestRender();
  }

  render(width: number): string[] {
    width = Math.max(0, Math.floor(width));
    if (width === 0) return [""];
    const compact = width <= COMPACT_WIDTH;
    if (compact !== this.compact || this.activeGroup === "roles") {
      this.compact = compact;
      this.list = this.buildList();
    }
    const theme = this.callbacks.theme;
    const border = (text: string) => theme.fg("border", text);
    const accent = (text: string) => theme.bold(theme.fg("accent", text));
    const muted = (text: string) => theme.fg("muted", text);
    const copy = this.copy;
    const lines: string[] = [
      accent(copy.title),
      this.tabBar(width),
      muted(copy.config(this.callbacks.configPath)),
      "",
    ];
    if (this.rolePicker) {
      const picker = this.rolePicker;
      lines.push(accent(`${this.role} · ${this.scopeLabel()} · ${this.roleFieldLabel(picker.field)}`));
      if (picker.input) {
        lines.push(`${copy.filter}: ${picker.input.render(Math.max(1, width - visibleWidth(copy.filter) - 2))[0] ?? ""}`);
      }
      lines.push(...picker.list.render(width));
      if (picker.field === "model") {
        const selected = picker.list.getSelectedItem();
        if (selected?.value) {
          const parts = this.modelParts(selected.value);
          lines.push(`${copy.role.model}: ${parts.model}`, `provider: ${parts.provider}`);
        }
      }
      lines.push("", muted(picker.input ? copy.pickerHint : copy.choiceHint));
    } else if (this.prompt) {
      const field = this.prompt.field;
      lines.push(accent(`${pick(field.label, this.language)} · ${formatFieldValue(field, this.settings, this.language)}`));
      lines.push(muted(pick(field.description, this.language)));
      lines.push("");
      lines.push(`${copy.value}: ${this.prompt.input.render(Math.max(1, width - visibleWidth(copy.value) - 2))[0] ?? ""}`);
      const presets = this.prompt.field.control.type === "number" ? this.prompt.field.control.presets : undefined;
      if (presets?.length) lines.push(muted(`${copy.presets}: ${presets.join(" · ")}`));
      lines.push("", muted(copy.promptHint));
    } else {
      // Fixed height. SelectList scrolls the window to keep the selected row
      // visible, so its output must not be sliced — doing that showed the wrong
      // window and dropped the highlight. When a tab overflows it appends one
      // `(n/m)` row; dropping that last row is what keeps every tab the same
      // height. The position then moves to the hint line via `hintWithPosition`.
      const rendered = this.list.render(width);
      const rows = rendered.length > VISIBLE_ROWS ? rendered.slice(0, VISIBLE_ROWS) : rendered.slice();
      while (rows.length < VISIBLE_ROWS) rows.push("");
      lines.push(...rows);
      if (this.activeGroup === "roles") lines.push("", ...this.roleSummary(width));
      if (this.activeGroup === "roles" && width < COMPACT_WIDTH) {
        // Keep all advertised keys visible at 40 columns, without wrapping
        // the summary or changing any navigation behavior.
        lines.push("", ...[
          this.language === "zh" ? "Tab/←/→ 标签 · ↑/↓ 字段" : "Tab/←/→ tabs · ↑/↓ fields",
          this.language === "zh" ? "Enter/Space 编辑 · Esc/q 关闭" : "Enter/Space edit · Esc/q close",
        ].map(muted));
      } else lines.push("", muted(this.hintWithPosition(copy.hint)));
    }
    lines.push(border("─".repeat(Math.max(1, width))));
    return lines.map((line) => truncateToWidth(line, width));
  }

  /**
   * The hint line, plus `(3/7)` when the active tab does not fit in the fixed
   * row budget. Reported here instead of inside the list so it costs no height.
   */
  private hintWithPosition(hint: string): string {
    const total = this.activeGroup === "roles" ? VISIBLE_ROWS : fieldsForGroup(this.activeGroup).length;
    if (total <= VISIBLE_ROWS) return hint;
    const position = Math.min(this.cursor.get(this.activeGroup) ?? 0, total - 1) + 1;
    return `${hint} · (${position}/${total})`;
  }

  /** `[Active] Other Other`, the open-tui tab strip, clipped safely at narrow widths. */
  private tabBar(width: number): string {
    const theme = this.callbacks.theme;
    const bar = SIGMA_GROUPS.map((group, index) => {
      const label = groupLabel(group, this.language);
      return index === this.tab ? theme.fg("accent", `[${label}]`) : theme.fg("dim", ` ${label} `);
    }).join(" ");
    // truncateToWidth, not slice(): a raw cut can land inside a color escape.
    return truncateToWidth(bar, Math.max(1, width), "\u2026");
  }

  private get activeGroup(): GroupId {
    return SIGMA_GROUPS[this.tab] ?? SIGMA_GROUPS[0]!;
  }

  private buildList(): SelectList {
    const group = this.activeGroup;
    const items: SelectItem[] = group === "roles" ? this.roleItems() : fieldsForGroup(group).map((field) => ({
      value: field.key,
      // Compact width loses the description column, so the value moves up.
      label: this.compact
        ? `${pick(field.label, this.language)}: ${formatFieldValue(field, this.settings, this.language)}`
        : pick(field.label, this.language),
      description: this.compact ? undefined : formatFieldValue(field, this.settings, this.language),
    }));
    // Sized to the fixed row budget so SelectList's own windowing keeps the
    // selected row visible. When a tab overflows it appends one `(n/m)` row,
    // which `render` drops — that is what keeps every tab the same height.
    const list = new SelectList(items, VISIBLE_ROWS, listTheme(this.callbacks.theme, this.copy), listLayout(this.callbacks.theme));
    const index = this.cursor.get(group) ?? 0;
    if (index >= 0 && index < items.length) list.setSelectedIndex(index);
    list.onSelectionChange = (item) => {
      const position = items.findIndex((candidate) => candidate.value === item.value);
      if (position >= 0) this.cursor.set(group, position);
    };
    // Enter on a row is "edit", the same as open-tui's onSelect.
    list.onSelect = (item) => this.editSelected(item.value);
    return list;
  }

  /** Cycle tabs; `offset` is ±1 from left/right or Tab/Shift+Tab. */
  private switchTab(offset: number): void {
    this.tab = (this.tab + offset + SIGMA_GROUPS.length) % SIGMA_GROUPS.length;
    this.list = this.buildList();
  }

  private editSelected(key: string): void {
    if (this.activeGroup === "roles") {
      this.editRole(key as RoleField);
      return;
    }
    const field = fieldsForGroup(this.activeGroup).find((candidate) => candidate.key === key);
    if (field) this.edit(field);
  }

  private edit(field: SigmaSettingField): void {
    const control = field.control;
    if (control.type === "boolean" || control.type === "enum") {
      this.commitField(field, control.type === "boolean"
        ? (readPath(this.settings, field.key) ? "false" : "true")
        : nextEnumValue(control.options, readPath(this.settings, field.key)));
      return;
    }
    const input = new Input({ placeholder: control.type === "text" ? (control.placeholder ?? "") : "" });
    input.focused = this.focused;
    const current = readPath(this.settings, field.key);
    // Type the current value rather than setValue(): Input.setValue leaves the
    // cursor at column 0, so the first keystroke would prepend ("7" onto "3" = "73").
    if (current !== undefined) for (const char of String(current)) input.handleInput(char);
    this.prompt = { field, input };
  }

  private scopeLabel(): string {
    return this.scope === "session" ? this.copy.role.scopeSession : this.copy.role.scopeDefault;
  }

  private roleFieldLabel(field: RoleField): string {
    return field === "clear" ? this.copy.role.clearSession : this.copy.role[field];
  }

  private inheritLabel(axis: "model" | "thinking", scope = this.scope): string {
    const copy = this.copy.role;
    return scope === "session" ? copy.inheritDefault : axis === "model" ? copy.inheritParent : copy.modelDefault;
  }

  private editingOverride(): RoleOverride | undefined {
    return this.scope === "session" ? this.callbacks.getSessionRoles()[this.role] : this.settings.roles[this.role];
  }

  private modelParts(ref: string | undefined): { model: string; provider: string } {
    const base = ref ? splitThinkingSuffix(ref).base : undefined;
    const split = splitModelRef(base);
    return { model: split?.modelId ?? base ?? this.copy.none, provider: split?.provider ?? this.copy.none };
  }

  private roleItems(): SelectItem[] {
    const value = this.editingOverride();
    const session = this.callbacks.getSessionRoles()[this.role];
    const entries: [RoleField, string][] = [
      ["role", this.role],
      ["scope", this.scopeLabel()],
      ["model", value?.model ? this.modelParts(value.model).model : this.inheritLabel("model")],
      ["thinking", value?.thinking ?? this.inheritLabel("thinking")],
      ["clear", session?.model !== undefined || session?.thinking !== undefined ? this.copy.role.clearHint : this.copy.role.clearNone],
    ];
    // Values stay with their field even when SelectList hides descriptions.
    return entries.map(([field, value]) => ({ value: field, label: `${this.roleFieldLabel(field)}: ${value}` }));
  }

  private roleSummary(width: number): string[] {
    const copy = this.copy.role;
    const theme = this.callbacks.theme;
    const defaults = this.settings.roles[this.role];
    const session = this.callbacks.getSessionRoles()[this.role];
    const composed = composeRolePin(defaults, session, this.callbacks.parentModel());
    const effective = composed.pin ? splitThinkingSuffix(composed.pin) : undefined;
    const lines: string[] = [];
    const tier = (label: string, model: string | undefined, thinking: string, unset: string) => {
      const parts = this.modelParts(model);
      lines.push(`${theme.fg("accent", label)}: ${model ? parts.model : unset}`);
      const thinkingText = ` · ${copy.thinking}: ${thinking}`;
      const providerText = `  provider: ${model ? parts.provider : "—"}`;
      // Reserve the thinking axis before clipping a long provider. Model ids
      // remain on their own line; the model picker retains its full detail view.
      lines.push(truncateToWidth(providerText, Math.max(0, width - visibleWidth(thinkingText))) + thinkingText);
    };
    tier(copy.defaultTier, defaults?.model, defaults?.thinking ?? copy.modelDefault, copy.inheritParent);
    tier(copy.sessionTier, session?.model, session?.thinking ?? copy.inheritDefault, copy.inheritDefault);
    tier(copy.effectiveTier, effective?.base,
      effective?.thinking ?? session?.thinking ?? defaults?.thinking ?? copy.modelDefault, this.copy.piDefault);
    const sources = {
      session: copy.sourceSession, default: copy.sourceDefault, parent: copy.sourceParent,
      model: copy.sourceModel, none: copy.sourceNone,
    };
    lines.push(`${copy.sourceLabel}: ${copy.model} ← ${sources[composed.modelSource]} · ${copy.thinking} ← ${sources[composed.thinkingSource]}`);
    if (session?.model !== undefined || session?.thinking !== undefined) {
      lines.push(theme.fg("warning", copy.shadowWarning));
    }
    if (composed.thinkingInert) lines.push(theme.fg("warning", copy.thinkingInert));
    // One contextual hint, not every lifecycle/dispatch paragraph on each frame.
    // With both warnings the entire main role panel is 23 lines at 80 columns.
    const field = this.cursor.get("roles") ?? 0;
    const note = field === 2 ? copy.modelDispatchNote
      : field === 3 ? `${copy.thinking}: ${this.copy.inherit} → ${this.inheritLabel("thinking")}`
      : field === 4 ? copy.clearNote
      : this.scope === "session" ? copy.scopeSessionHint : copy.scopeDefaultHint;
    lines.push(theme.fg("dim", note));
    return lines.map((line) => truncateToWidth(line, width));
  }

  private editRole(field: RoleField): void {
    if (field === "clear") {
      const roles = this.callbacks.getSessionRoles();
      if (!roles[this.role]) {
        this.callbacks.notify?.(this.copy.role.nothingToClear, "info");
        return;
      }
      const next = { ...roles };
      delete next[this.role];
      this.saveSessionRoles(next);
      return;
    }
    const input = field === "model" ? new Input({ placeholder: this.copy.filter }) : undefined;
    if (input) input.focused = this.focused;
    this.rolePicker = { field, input, list: this.buildRolePicker(field, "") };
  }

  private buildRolePicker(field: Exclude<RoleField, "clear">, filter: string): SelectList {
    let items: SelectItem[];
    let current: string | undefined;
    if (field === "role") {
      items = ROLES.map((role) => ({ value: role, label: role }));
      current = this.role;
    } else if (field === "scope") {
      items = [
        { value: "session", label: this.copy.role.scopeSession },
        { value: "default", label: this.copy.role.scopeDefault },
      ];
      current = this.scope;
    } else if (field === "thinking") {
      items = [
        { value: INHERIT, label: this.inheritLabel("thinking") },
        ...THINKING_EFFORT_LEVELS.map((value) => ({ value, label: value })),
      ];
      current = this.editingOverride()?.thinking ?? INHERIT;
    } else {
      current = this.editingOverride()?.model ?? INHERIT;
      const candidates = [...new Set([...(current ? [current] : []), ...this.callbacks.modelCandidates()])];
      items = [
        { value: INHERIT, label: this.inheritLabel("model") },
        ...candidates.map((value) => {
          const parts = this.modelParts(value);
          // Distinct columns; the selected-item detail also shows the provider
          // at widths where SelectList hides its description column.
          return { value, label: parts.model, description: `provider: ${parts.provider}` };
        }),
      ];
      // SelectList.setFilter is prefix-only; match either half case-insensitively.
      const needle = filter.trim().toLowerCase();
      if (needle) items = items.filter((item) => `${item.value} ${item.label}`.toLowerCase().includes(needle));
    }
    const list = new SelectList(items, 10, listTheme(this.callbacks.theme, this.copy), listLayout(this.callbacks.theme));
    if (!filter.trim()) {
      const index = items.findIndex((item) => item.value === current);
      if (index >= 0) list.setSelectedIndex(index);
    }
    return list;
  }

  private handleRolePickerInput(data: string): void {
    const picker = this.rolePicker!;
    if (matchesKey(data, "escape")) {
      if (picker.input) picker.input.focused = false;
      this.rolePicker = undefined;
      return;
    }
    if (matchesKey(data, "enter") || data === "\r" || (!picker.input && (matchesKey(data, "space") || data === " "))) {
      const selected = picker.list.getSelectedItem();
      if (!selected) return; // No match must never save or choose an old row.
      if (picker.field === "role") this.role = selected.value as SigmaRole;
      else if (picker.field === "scope") this.scope = selected.value as RoleScope;
      else this.commitRoleAxis(picker.field, selected.value);
      if (picker.input) picker.input.focused = false;
      this.rolePicker = undefined;
      this.list = this.buildList();
      return;
    }
    if (!picker.input || matchesKey(data, "up") || matchesKey(data, "down")) {
      picker.list.handleInput(data);
      return;
    }
    const previous = picker.input.getValue();
    picker.input.handleInput(data);
    if (previous !== picker.input.getValue()) picker.list = this.buildRolePicker(picker.field, picker.input.getValue());
  }

  private commitRoleAxis(axis: "model" | "thinking", raw: string): void {
    // Use the same immutable axis writer for both tiers; only the persistence
    // callback changes. Session edits must not call getSettings/global commit.
    const roles = this.scope === "session" ? this.callbacks.getSessionRoles() : this.settings.roles;
    const base = { ...this.settings, roles };
    const next = axis === "model"
      ? withRoleAxis(base, this.role, axis, raw || undefined)
      : withRoleAxis(base, this.role, axis, raw ? raw as ThinkingEffort : undefined);
    if (this.scope === "session") this.saveSessionRoles(next.roles);
    else {
      const ok = this.callbacks.commit(next, `roles.${this.role}.${axis}`);
      this.settings = ok ? next : this.callbacks.getSettings();
      if (!ok) this.callbacks.notify?.(this.copy.saveFailed, "warning");
    }
  }

  private saveSessionRoles(roles: RoleOverrides): void {
    const ok = this.callbacks.commitSessionRoles(roles);
    // Rebuild from live state even on false: appendEntry can mutate memory
    // before a disk error. There is deliberately no success toast here.
    this.list = this.buildList();
    if (!ok) this.callbacks.notify?.(this.copy.role.sessionSaveFailed, "warning");
  }

  private handlePromptInput(data: string): void {
    const prompt = this.prompt;
    if (!prompt) return;
    if (matchesKey(data, "escape")) {
      prompt.input.focused = false;
      this.prompt = undefined;
      return;
    }
    if (matchesKey(data, "enter") || data === "\r") {
      this.commitField(prompt.field, prompt.input.getValue());
      prompt.input.focused = false;
      this.prompt = undefined;
      return;
    }
    prompt.input.handleInput(data);
  }

  /** Reject an unparseable edit without changing anything; otherwise persist. */
  private commitField(field: SigmaSettingField, raw: string): void {
    const label = pick(field.label, this.language);
    const next = applyEditedValue(this.settings, field, raw);
    if (!next) {
      this.callbacks.notify?.(this.copy.rejected(label, raw), "warning");
      return;
    }
    // Clamping is silent otherwise, which reads as a typo the editor accepted.
    const stored = readPath(next, field.key);
    const entered = field.control.type === "number" ? Number(raw) : raw;
    if (field.control.type === "number" && Number.isFinite(entered as number) && entered !== stored) {
      this.callbacks.notify?.(this.copy.clamped(label, String(stored)), "info");
    }
    if (this.callbacks.commit(next, field.key)) this.settings = next;
    else this.settings = this.callbacks.getSettings();
    this.list = this.buildList();
  }
}

function nextEnumValue(options: readonly string[], current: unknown): string {
  const value = typeof current === "string" || typeof current === "number" ? String(current) : INHERIT;
  const index = options.indexOf(value);
  const next = options[(index + 1) % options.length];
  return next === undefined ? INHERIT : next;
}

/** Present for symmetry with the role panel; role pins display the resolved chain. */
export function roleThinkingLabel(effort: ThinkingEffort | undefined): string {
  return effort ?? "(inherit)";
}
