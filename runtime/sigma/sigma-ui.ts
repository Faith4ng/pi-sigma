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
 * The Roles tab is the one deliberate exception: all roles are visible in
 * one list, with direct model/thinking shortcuts and a session/default switch.
 * The six role fields remain in `SIGMA_SETTING_FIELDS` for pure field tests.
 *
 * Every user-facing string is bilingual, and the panel's own language is itself
 * a setting (`language`, default `zh`) edited on its own tab — the same
 * self-hosting trick `open-tui` uses.
 */
import { NUMERIC_SETTINGS } from "./setting-limits.ts";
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
import { ROLES, type SigmaRole } from "./roles.ts";

/** `""` selects inheritance instead of explicitly setting a value. */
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
  | { type: "text" | "json"; placeholder?: string }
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

function numeric(
  { min, max }: { min: number; max: number },
  unit: Extract<ControlSpec, { type: "number" }>["unit"],
  presets?: readonly number[],
): ControlSpec {
  return { type: "number", min, max, step: 1, unit, presets };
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
    control: numeric(NUMERIC_SETTINGS.maxActiveChildren, "count"),
  },
  {
    key: "limits.maxAttempts",
    group: "limits",
    label: { zh: "每任务尝试次数", en: "Attempts per task" },
    description: {
      zh: "任务被记为失败之前的自动尝试次数。",
      en: "Automatic attempts before a task is recorded as failed.",
    },
    control: numeric(NUMERIC_SETTINGS.maxAttempts, "count"),
  },
  {
    key: "limits.maxRevives",
    group: "limits",
    label: { zh: "每任务 revive 次数", en: "Revives per task" },
    description: {
      zh: "已结束的任务可在其保留的子会话中续跑的次数。",
      en: "How often a settled task may be resumed in its preserved child session.",
    },
    control: numeric(NUMERIC_SETTINGS.maxRevives, "count"),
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
    control: numeric(NUMERIC_SETTINGS.reuseSessionsPerRole, "count"),
  },
  {
    key: "limits.reuseWindowMinutes",
    group: "limits",
    label: { zh: "续跑推荐·新近窗口", en: "Resume recommendation recency window" },
    description: {
      zh: "推荐新近会话的时间窗，不限制旧会话显式 resume；续跑仍需满足权限、保留会话及 revive 预算。",
      en: "Recency window for recommendations, not an age limit on explicit resume of older sessions; permissions, a preserved session and revive budget still apply.",
    },
    control: numeric(NUMERIC_SETTINGS.reuseWindowMinutes, "minutes"),
  },
  {
    key: "limits.defaultTimeoutSeconds",
    group: "limits",
    label: { zh: "默认墙钟", en: "Default wall clock" },
    description: {
      zh: "派发时未指定 timeoutSeconds 所采用的墙钟预算。",
      en: "Wall-clock budget applied when a dispatch omits timeoutSeconds.",
    },
    control: numeric(NUMERIC_SETTINGS.defaultTimeoutSeconds, "seconds"),
  },
  {
    key: "supervision.stalledMs",
    group: "supervision",
    label: { zh: "静默阈值", en: "Stalled threshold" },
    description: {
      zh: "explorer 与 librarian 无活动多久后上报卡住。",
      en: "No-activity budget for explorer and librarian before a stall is reported.",
    },
    control: numeric(NUMERIC_SETTINGS.stalledMs, "ms", [60_000, 120_000, 180_000, 300_000]),
  },
  {
    key: "supervision.stalledMsFixer",
    group: "supervision",
    label: { zh: "静默阈值（fixer）", en: "Stalled threshold (fixer)" },
    description: {
      zh: "fixer 专属的无活动预算，与全局静默阈值相互独立。",
      en: "Fixer's own no-activity budget, kept independent of the global value.",
    },
    control: numeric(NUMERIC_SETTINGS.stalledMsFixer, "ms", [180_000, 300_000, 600_000]),
  },
  {
    key: "supervision.doneGraceMs",
    group: "supervision",
    label: { zh: "done 宽限窗", en: "Done grace window" },
    description: {
      zh: "子任务发出 done 之后、正式结束之前仍被观察的时长。",
      en: "How long a child may emit done and still be observed before settling.",
    },
    control: numeric(NUMERIC_SETTINGS.doneGraceMs, "ms", [0, 15_000, 30_000, 60_000]),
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
    control: numeric(NUMERIC_SETTINGS.timeoutMs, "ms", [10_000, 30_000, 60_000, 300_000]),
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
      zh: "已完成的子代理与 job 标签页保留时长；0 表示结果保存后立即尝试关闭。",
      en: "How long finished subagent and job tabs are retained; 0 attempts cleanup as soon as the result is saved.",
    },
    control: numeric(NUMERIC_SETTINGS.finishedPaneTtlMs, "ms", [0, 60_000, 300_000, 600_000]),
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
    control: numeric(NUMERIC_SETTINGS.stalledPushLimit, "count"),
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
    control: numeric(NUMERIC_SETTINGS.blockedRepeatMs, "ms", [60_000, 300_000, 600_000]),
  },
  {
    key: "notifications.blockedNotifyLimit",
    group: "notifications",
    label: { zh: "等待真人·通知预算", en: "Waiting notice budget" },
    description: {
      zh: "每段等待最多通知几次；0 表示静默，看板仍保留该状态。",
      en: "Notices per waiting episode; 0 silences them while the board keeps the state.",
    },
    control: numeric(NUMERIC_SETTINGS.blockedNotifyLimit, "count"),
  },
  {
    key: "librarian.searchBackends",
    group: "librarian",
    label: { zh: "搜索后端", en: "Search backends" },
    description: {
      zh: '获准的父会话搜索后端，例如 ["exa-rest"] 或 MCP 工具全名；按顺序尝试，[] 禁用。',
      en: 'Approved parent search backends, such as ["exa-rest"] or exact MCP tool names, in order. [] disables search.',
    },
    control: { type: "json", placeholder: '["exa-rest"]' },
  },
  {
    key: "librarian.egressTrust",
    group: "librarian",
    label: { zh: "出网信任", en: "Egress trust" },
    description: {
      zh: "仅 web_fetch：信任透明代理的 fake-IP 网段。",
      en: "web_fetch only: trust the transparent proxy's fake-IP ranges.",
    },
    control: { type: "enum", options: [INHERIT, "proxy"], labels: { zh: "(不信任)", en: "(none)" } },
  },
  {
    key: "librarian.trustedEgressCidrs",
    group: "librarian",
    label: { zh: "额外放行 CIDR", en: "Extra egress CIDRs" },
    description: {
      zh: "仅 web_fetch：额外放行的 CIDR，逗号分隔。",
      en: "web_fetch only: additional allowed CIDRs, comma-separated.",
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
    control: numeric(NUMERIC_SETTINGS.cardLines, "count"),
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

/** The role overview and its pickers use their own copy, not the field catalog. */
interface RoleUiCopy {
  scope: string;
  model: string;
  thinking: string;
  inherit: string;
  preview: string;
  sourceSession: string;
  sourceDefault: string;
  sourceParent: string;
  sourceModel: string;
  scopeSession: string;
  scopeDefault: string;
  hints: readonly string[];
  shadowWarning: string;
  thinkingInert: string;
  sessionModelNotListed: (ref: string) => string;
  clearSession: string;
  clearHint: string;
  nothingToClear: string;
  sessionSaveFailed: string;
}

/** Chrome strings, kept out of the field catalog. */
interface UiCopy {
  title: string;
  config: (path: string) => string;
  hints: readonly [string, string];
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
    hints: ["Tab/←/→ 切标签 · ↑/↓ 移动", "Enter/Space 编辑 · Esc/q 关闭"],
    filter: "筛选",
    value: "值",
    presets: "预设",
    pickerHint: "↑/↓ 选 · Enter 应用 · Esc 返回",
    choiceHint: "↑/↓ 选 · Enter/Space 应用 · Esc 返回",
    promptHint: "Enter 应用 · Esc 取消",
    inherit: "(继承)",
    none: "(无)",
    piDefault: "(pi 默认)",
    noMatch: "无匹配项",
    clamped: (label, value) => `${label}：已收敛到 ${value}`,
    rejected: (label, raw) => `${label}：「${raw}」不是可用的值`,
    saveFailed: "无法保存设置，保留原有取值。",
    role: {
      scope: "编辑范围",
      model: "模型",
      thinking: "思考档位",
      inherit: "继承",
      preview: "配置预览",
      sourceSession: "会话覆盖",
      sourceDefault: "默认配置",
      sourceParent: "父模型",
      sourceModel: "模型默认",
      scopeSession: "当前会话",
      scopeDefault: "默认配置（全局）",
      hints: ["↑/↓ 选角色 · Enter 模型 · t 思考", "Tab/←/→ 标签 · s 范围 · r 清会话 · Esc/q"],
      shadowWarning: "* 会话覆盖",
      thinkingInert: "未生效：无模型",
      sessionModelNotListed: (ref) => `会话覆盖（不在当前候选中）：${ref}`,
      clearSession: "清除本角色的会话覆盖？",
      clearHint: "Enter 清除会话值 · Esc 返回",
      nothingToClear: "当前角色没有临时覆盖。",
      sessionSaveFailed: "会话临时覆盖未能确认保存；当前值可能已改变。全局配置未改动。",
    },
  },
  en: {
    title: "Pi Sigma Settings",
    config: (path) => `Config: ${path}`,
    hints: ["Tab/←/→ tabs · ↑/↓ move", "Enter/Space edit · Esc/q close"],
    filter: "Filter",
    value: "Value",
    presets: "Presets",
    pickerHint: "↑/↓ select · Enter apply · Esc back",
    choiceHint: "↑/↓ select · Enter/Space apply · Esc",
    promptHint: "Enter apply · Esc cancel",
    inherit: "(inherit)",
    none: "(none)",
    piDefault: "(pi default)",
    noMatch: "no match",
    clamped: (label, value) => `${label}: clamped to ${value}`,
    rejected: (label, raw) => `${label}: \u201c${raw}\u201d is not a value I can use`,
    saveFailed: "Pi Sigma settings could not be saved; keeping the previous values.",
    role: {
      scope: "Scope",
      model: "Model",
      thinking: "Thinking",
      inherit: "Inherit",
      preview: "Config preview",
      sourceSession: "Session override",
      sourceDefault: "Default",
      sourceParent: "Parent model",
      sourceModel: "model default",
      scopeSession: "Current session",
      scopeDefault: "Default config (global)",
      hints: ["↑/↓ role · Enter model · t thinking", "Tab/←/→ · s scope · r clear temp · Esc/q"],
      shadowWarning: "* temp",
      thinkingInert: "inert: no model",
      sessionModelNotListed: (ref) => `Session override (outside this list): ${ref}`,
      clearSession: "Clear this role's session overrides?",
      clearHint: "Enter clear session · Esc back",
      nothingToClear: "This role has no session override.",
      sessionSaveFailed: "Session overrides could not be confirmed saved; live values may have changed. Global config was not changed.",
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
    case "json":
      return JSON.stringify(raw) ?? copy.none;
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
    value = parsed; // clampSettings below owns the bounds and integer conversion.
  }
  if (control.type === "enum") {
    // Coerce to the type the default declares, so a numeric enum (model
    // fallbacks) is not silently reset by the string an option list carries.
    if (typeof readPath(DEFAULT_SETTINGS, field.key) === "number") value = Number(raw);
  }
  if (control.type === "model" && raw !== INHERIT && !raw.trim()) return undefined;
  if (control.type === "json") {
    try { value = JSON.parse(raw); } catch { return undefined; }
  }
  const next = pruneRoles(withPath(settings, field.key, value === INHERIT ? undefined : value));
  const warnings: Parameters<typeof clampSettings>[1] = [];
  const normalized = clampSettings(next, warnings);
  return control.type === "json" && warnings.length ? undefined : normalized;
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
   * Read the temporary tier live, including when drawing the overview after a
   * failed write: appendEntry can change memory before persistence fails.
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
type RoleAxis = keyof RoleOverride;

interface ModelChoice extends SelectItem {
  search: string;
}

type RolePicker =
  | { axis: "thinking"; list: SelectList; input?: undefined }
  | {
    axis: "model";
    list: SelectList;
    input: Input;
    choices: ModelChoice[];
    current: string;
    visibleRows: number;
    inherited?: string;
    unlistedSessionModel?: string;
  };

/** Below this width the value moves onto the label, like the open-tui panel. */
const COMPACT_WIDTH = 64;

const PANEL_ROWS = 10;
const VISIBLE_ROWS = 5;
const THINKING_PICKER_ROWS = 5;
const MODEL_PICKER_ROWS = 3;

/**
 * The settings panel.
 *
 * Tabs follow `open-tui`: left/right or Tab to switch, up/down to move,
 * Enter/Space to edit, Esc/q to close. On Roles, Enter opens model search
 * directly and the separate scope and thinking actions have shortcuts.
 */
export class SigmaSettingsUi implements Component, Focusable {
  private settings: PiSigmaSettings;
  private tab = 0;
  private prompt: Prompt | undefined;
  private list: SelectList;
  private compact = false;
  private scope: RoleScope = "session";
  private rolePicker: RolePicker | undefined;
  private confirmingClear = false;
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
    } else if (this.prompt) {
      this.handlePromptInput(data);
    } else if (this.confirmingClear) {
      this.handleClearSessionInput(data);
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.switchTab(1);
    } else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      this.switchTab(-1);
    } else if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.callbacks.close();
      return;
    } else if (this.activeGroup === "roles" && matchesKey(data, "s")) {
      this.scope = this.scope === "session" ? "default" : "session";
    } else if (this.activeGroup === "roles" && matchesKey(data, "t")) {
      this.editRole("thinking");
    } else if (this.activeGroup === "roles" && matchesKey(data, "r")) {
      if (this.callbacks.getSessionRoles()[this.role]) this.confirmingClear = true;
      else this.callbacks.notify?.(this.copy.role.nothingToClear, "info");
    } else if (matchesKey(data, "space") || data === " ") {
      const selected = this.list.getSelectedItem();
      if (selected) this.editSelected(selected.value);
    } else {
      this.list.handleInput(data);
    }
    this.invalidate();
    this.callbacks.requestRender();
  }

  render(width: number): string[] {
    width = Math.max(0, Math.floor(width));
    if (width === 0) return [""];
    const compact = width <= COMPACT_WIDTH;
    if (compact !== this.compact) {
      this.compact = compact;
      if (this.activeGroup !== "roles") this.list = this.buildList();
    }
    const theme = this.callbacks.theme;
    const border = (text: string) => theme.fg("border", text);
    const accent = (text: string) => theme.bold(theme.fg("accent", text));
    const muted = (text: string) => theme.fg("muted", text);
    const copy = this.copy;
    const lines: string[] = [];
    let hints: readonly string[];
    if (this.rolePicker) {
      const picker = this.rolePicker;
      lines.push(accent(`${this.role} · ${copy.role[picker.axis]}`), this.roleScopeLine());
      if (picker.input) {
        lines.push(`${copy.filter}: ${picker.input.render(Math.max(1, width - visibleWidth(copy.filter) - 2))[0] ?? ""}`);
      }
      lines.push(...picker.list.render(width));
      if (picker.axis === "model") {
        const selected = picker.list.getSelectedItem();
        const ref = selected?.value === INHERIT ? picker.inherited : selected?.value;
        if (ref) {
          const parts = this.modelParts(ref);
          lines.push(`provider: ${parts.provider} · ${copy.role.model}: ${parts.model}`);
        }
        if (picker.unlistedSessionModel) lines.push(muted(copy.role.sessionModelNotListed(picker.unlistedSessionModel)));
      }
      hints = [picker.input ? copy.pickerHint : copy.choiceHint];
    } else if (this.confirmingClear) {
      lines.push(accent(`${this.role} · ${copy.role.clearSession}`));
      hints = [copy.role.clearHint];
    } else if (this.prompt) {
      const field = this.prompt.field;
      lines.push(accent(`${pick(field.label, this.language)} · ${formatFieldValue(field, this.settings, this.language)}`));
      lines.push(muted(pick(field.description, this.language)));
      lines.push("");
      lines.push(`${copy.value}: ${this.prompt.input.render(Math.max(1, width - visibleWidth(copy.value) - 2))[0] ?? ""}`);
      const presets = this.prompt.field.control.type === "number" ? this.prompt.field.control.presets : undefined;
      if (presets?.length) lines.push(muted(`${copy.presets}: ${presets.join(" · ")}`));
      hints = [copy.promptHint];
    } else {
      const tabs = this.tabBar(width);
      const heading = `${accent(copy.title)} · ${tabs}`;
      lines.push(visibleWidth(heading) <= width ? heading : tabs);
      if (this.activeGroup === "roles") {
        lines.push(...this.renderRoles(width));
        hints = copy.role.hints;
      } else {
        // SelectList scrolls inside VISIBLE_ROWS. Move only its extra position
        // line to the footer, leaving all visible settings intact.
        lines.push(muted(copy.config(this.callbacks.configPath)), ...this.list.render(width).slice(0, VISIBLE_ROWS));
        hints = [copy.hints[0], this.hintWithPosition(copy.hints[1])];
      }
    }
    const inline = hints.join(" · ");
    const footer = [...(visibleWidth(inline) <= width ? [inline] : hints).map(muted), border("─".repeat(width))];
    const bodyRows = PANEL_ROWS - footer.length;
    while (lines.length < bodyRows) lines.push("");
    return [...lines.slice(0, bodyRows), ...footer].map((line) => {
      const padded = truncateToWidth(line, width, "...", true);
      // Width clipping can insert a full SGR reset. Reapply the background
      // after it so the ellipsis and padding are tinted too.
      return padded.split("\x1b[0m").map((part) => theme.bg("customMessageBg", part)).join("\x1b[0m");
    });
  }

  /**
   * The hint line, plus `(3/7)` when the active tab does not fit in the fixed
   * row budget. Reported here instead of inside the list so it costs no height.
   */
  private hintWithPosition(hint: string): string {
    const total = fieldsForGroup(this.activeGroup).length;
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

  private get role(): SigmaRole {
    return ROLES[this.cursor.get("roles") ?? 0] ?? ROLES[0];
  }

  private buildList(): SelectList {
    const group = this.activeGroup;
    // Roles share SelectList's keyboard navigation but draw their own columns.
    const items: SelectItem[] = group === "roles" ? ROLES.map((role) => ({ value: role, label: role })) : fieldsForGroup(group).map((field) => ({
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
      this.editRole("model");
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
    const input = new Input({ placeholder: control.type === "text" || control.type === "json" ? (control.placeholder ?? "") : "" });
    input.focused = this.focused;
    const raw = readPath(this.settings, field.key);
    const current = control.type === "json" ? JSON.stringify(raw) : raw;
    // Type the current value rather than setValue(): Input.setValue leaves the
    // cursor at column 0, so the first keystroke would prepend ("7" onto "3" = "73").
    if (current !== undefined) for (const char of String(current)) input.handleInput(char);
    this.prompt = { field, input };
  }

  private roleScopeLine(masked = false): string {
    const copy = this.copy.role;
    const theme = this.callbacks.theme;
    const session = this.scope === "session";
    const label = theme.fg(session ? "accent" : "warning", `${copy.scope}: ${session ? copy.scopeSession : copy.scopeDefault}`);
    return masked ? `${label} · ${theme.fg("dim", copy.shadowWarning)}` : label;
  }

  private modelParts(ref: string): { model: string; provider: string } {
    const base = splitThinkingSuffix(ref).base;
    const split = splitModelRef(base);
    return { model: split?.modelId ?? base, provider: split?.provider ?? this.copy.none };
  }

  private renderRoles(width: number): string[] {
    const copy = this.copy.role;
    const theme = this.callbacks.theme;
    const session = this.callbacks.getSessionRoles();
    const editingDefaults = this.scope === "default";
    const roles = editingDefaults ? this.settings.roles : session;
    let masked = false;
    const rows: [string, string, string][] = [];
    for (const role of ROLES) {
      const modelMasked = editingDefaults && session[role]?.model !== undefined;
      const thinkingMasked = editingDefaults && session[role]?.thinking !== undefined;
      masked ||= modelMasked || thinkingMasked;
      rows.push([
        role,
        `${modelMasked ? "* " : ""}${roles[role]?.model ?? copy.inherit}`,
        `${thinkingMasked ? "* " : ""}${roles[role]?.thinking ?? copy.inherit}`,
      ]);
    }
    const roleWidth = Math.max(...rows.map(([role]) => visibleWidth(role)));
    const thinkingWidth = Math.max(...rows.map(([, , thinking]) => visibleWidth(thinking)));
    const modelWidth = Math.min(Math.max(...rows.map(([, model]) => visibleWidth(model))), width - roleWidth - thinkingWidth - 6);
    const lines = [this.roleScopeLine(masked)];
    for (const [role, model, thinking] of rows) {
      const selected = role === this.role;
      const prefix = selected ? "› " : "  ";
      let row = `${prefix}${role} · ${model} · ${thinking}`;
      if (modelWidth >= visibleWidth(copy.model)) {
        const clipped = truncateToWidth(model, modelWidth);
        row = `${prefix}${role}${" ".repeat(roleWidth - visibleWidth(role) + 2)}${clipped}`
          + `${" ".repeat(modelWidth - visibleWidth(clipped) + 2)}${thinking}`;
      }
      lines.push(selected ? theme.fg("accent", row) : row);
    }
    lines.push(...this.rolePreview(width, session[this.role]));
    return lines;
  }

  private rolePreview(width: number, session: RoleOverride | undefined): string[] {
    const copy = this.copy.role;
    const defaults = this.settings.roles[this.role];
    const composed = composeRolePin(defaults, session, this.callbacks.parentModel());
    const effective = composed.pin ? splitThinkingSuffix(composed.pin) : undefined;
    const sources = {
      session: copy.sourceSession, default: copy.sourceDefault, parent: copy.sourceParent, model: copy.sourceModel,
    };
    const modelSource = composed.modelSource === "none" ? "" : ` (${sources[composed.modelSource]})`;
    const model = effective?.base ?? this.copy.piDefault;
    const thinking = effective?.thinking ?? session?.thinking ?? defaults?.thinking;
    const effort = thinking ? `${thinking} (${sources[composed.thinkingSource]})` : copy.sourceModel;
    const inert = composed.thinkingInert ? ` · ${this.callbacks.theme.fg("warning", copy.thinkingInert)}` : "";
    const thinkingText = `${copy.thinking}: ${effort}${inert}`;
    const label = `${copy.preview}: `;
    const summary = `${label}${model}${modelSource} · ${thinkingText}`;
    return visibleWidth(summary) <= width ? [summary] : [
      `${label}${truncateToWidth(model, Math.max(0, width - visibleWidth(label + modelSource)))}${modelSource}`,
      thinkingText,
    ];
  }

  private editRole(axis: RoleAxis): void {
    const copy = this.copy.role;
    const session = this.callbacks.getSessionRoles()[this.role];
    const defaults = this.settings.roles[this.role];
    const editingSession = this.scope === "session";
    const current = (editingSession ? session : defaults)?.[axis] ?? INHERIT;
    if (axis === "thinking") {
      const inherited = editingSession ? defaults?.thinking : undefined;
      const items = [
        { value: INHERIT, label: `${copy.inherit} → ${inherited ? `${inherited} (${copy.sourceDefault})` : copy.sourceModel}` },
        ...THINKING_EFFORT_LEVELS.map((value) => ({ value, label: value })),
      ];
      this.rolePicker = { axis, list: this.roleChoiceList(items, current, THINKING_PICKER_ROWS) };
      return;
    }

    const inheritedDefault = editingSession ? defaults?.model : undefined;
    const inherited = inheritedDefault ?? this.callbacks.parentModel();
    const parts = inherited ? this.modelParts(inherited) : undefined;
    const inheritedSource = inheritedDefault ? copy.sourceDefault : copy.sourceParent;
    const candidates = new Set([...(current ? [current] : []), ...this.callbacks.modelCandidates()]);
    const items: SelectItem[] = [{
      value: INHERIT,
      label: `${copy.inherit} → ${parts ? `[${inheritedSource}] ${parts.model}` : this.copy.piDefault}`,
      description: parts && `provider: ${parts.provider}`,
    }];
    for (const value of candidates) {
      const badges = [
        value === session?.model ? `[${copy.sourceSession}] ` : "",
        value === defaults?.model ? `[${copy.sourceDefault}] ` : "",
      ].join("");
      const parts = this.modelParts(value);
      items.push({ value, label: `${badges}${parts.model}`, description: `provider: ${parts.provider}` });
    }
    // Inheritance is an action (clear the axis), not another explicit pin to
    // the same model. Index its target without changing its empty value.
    const choices = items.map((item) => ({ ...item, search: `${item.value || inherited || ""} ${item.label}`.toLowerCase() }));
    const input = new Input({ placeholder: this.copy.filter });
    input.focused = this.focused;
    const unlistedSessionModel = session?.model && !candidates.has(session.model) ? session.model : undefined;
    // The hint, scroll counter, and selected model details each need a line.
    const visibleRows = MODEL_PICKER_ROWS - (unlistedSessionModel ? 1 : 0);
    this.rolePicker = {
      axis, input, choices, current, visibleRows, inherited, unlistedSessionModel,
      list: this.roleChoiceList(choices, current, visibleRows),
    };
  }

  private roleChoiceList(items: SelectItem[], current: string | undefined, visibleRows: number): SelectList {
    const list = new SelectList(items, visibleRows, listTheme(this.callbacks.theme, this.copy), listLayout(this.callbacks.theme));
    const index = items.findIndex((item) => item.value === current);
    if (index >= 0) list.setSelectedIndex(index);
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
      this.commitRoleAxis(picker.axis, selected.value);
      if (picker.input) picker.input.focused = false;
      this.rolePicker = undefined;
      return;
    }
    if (picker.axis !== "model" || matchesKey(data, "up") || matchesKey(data, "down")) {
      picker.list.handleInput(data);
      return;
    }
    const previous = picker.input.getValue();
    picker.input.handleInput(data);
    if (previous !== picker.input.getValue()) {
      const needle = picker.input.getValue().trim().toLowerCase();
      const matches = needle ? picker.choices.filter((item) => item.search.includes(needle)) : picker.choices;
      // A model search should land on a matched explicit model, not silently
      // select the action to clear the override just because its target matched.
      const selected = needle
        ? (matches.find((item) => item.value.toLowerCase() === needle) ?? matches.find((item) => item.value !== INHERIT))?.value
        : picker.current;
      picker.list = this.roleChoiceList(matches, selected, picker.visibleRows);
    }
  }

  private handleClearSessionInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.confirmingClear = false;
    } else if (matchesKey(data, "enter") || data === "\r") {
      this.confirmingClear = false;
      const roles = this.callbacks.getSessionRoles();
      if (!roles[this.role]) return;
      const next = { ...roles };
      delete next[this.role];
      this.saveSessionRoles(next);
    }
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
    // The overview reads the live state on its next render, even if the write
    // could not be confirmed. A failure does not imply rollback.
    if (!this.callbacks.commitSessionRoles(roles)) this.callbacks.notify?.(this.copy.role.sessionSaveFailed, "warning");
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
