import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  SelectList,
  truncateToWidth,
  type Component,
  type SelectItem,
} from "@earendil-works/pi-tui";
import {
  THINKING_EFFORT_LEVELS,
  splitThinkingSuffix,
  type ThinkingEffort,
} from "./model-default.ts";
import {
  composeRolePin,
  loadRoleConfig,
  roleConfigPath,
  saveRoleConfig,
  type RoleConfig,
} from "./role-config.ts";
import { loadRoleProfile } from "./role-profile.ts";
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

interface RoleSettingRow {
  value: string;
  role: SigmaRole;
  axis: "model" | "thinking";
}

interface RoleSettingsUiOptions {
  config: RoleConfig;
  candidates: readonly string[];
  profilePins: Record<SigmaRole, string | undefined>;
  configPath: string;
  save: (config: RoleConfig) => boolean;
  done: () => void;
  requestRender: () => void;
}

function selectTheme(theme: Theme) {
  return {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("muted", text),
    scrollInfo: (text: string) => theme.fg("dim", text),
    noMatch: (text: string) => theme.fg("warning", text),
  };
}

function rowValue(role: SigmaRole, axis: "model" | "thinking"): string {
  return `${role}:${axis}`;
}

export class RoleSettingsUi implements Component {
  private config: RoleConfig;
  private selectList: SelectList;
  private selectedRow = rowValue("explorer", "model");
  private picker: SelectList | undefined;
  private pickerInput: Input | undefined;
  private pickerRole: SigmaRole | undefined;
  private readonly theme: Theme;
  private readonly options: RoleSettingsUiOptions;

  constructor(theme: Theme, options: RoleSettingsUiOptions) {
    this.theme = theme;
    this.options = options;
    this.config = options.config;
    this.selectList = this.makeMainList();
  }

  invalidate(): void {
    this.selectList.invalidate();
    this.picker?.invalidate();
    this.pickerInput?.invalidate();
  }

  handleInput(data: string): void {
    if (this.picker && this.pickerInput && this.pickerRole) {
      // Route the picker branch before the `q` quit shortcut: while the filter
      // is open every printable key belongs to it, or a model id containing
      // "q" (qwen…) could never be filtered. Esc steps back, then q quits.
      if (matchesKey(data, "escape")) {
        this.closePicker();
      } else if (matchesKey(data, "enter") || data === "\r") {
        const selected = this.picker.getSelectedItem();
        if (selected) {
          const next = applyModelOverride(this.config, this.pickerRole, selected.value as string);
          if (this.options.save(next)) this.config = next;
          this.closePicker();
        }
      } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        this.picker.handleInput?.(data);
      } else {
        this.pickerInput.handleInput(data);
        this.picker.setFilter(this.pickerInput.getValue());
      }
      this.invalidateAndRender();
      return;
    }

    if (matchesKey(data, "q")) {
      this.options.done();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.options.done();
      return;
    }
    if (matchesKey(data, "space") || data === " " || matchesKey(data, "enter") || data === "\r") {
      const selected = this.selectList.getSelectedItem();
      if (selected) this.applyRow(selected.value);
    } else {
      this.selectList.handleInput?.(data);
    }
    this.invalidateAndRender();
  }

  render(width: number): string[] {
    // Frame the panel like SigmaSessionPicker: full-width borders top and bottom
    // so /pi-sigma reads as an inline page rather than a floating overlay.
    const border = (text: string) => this.theme.fg("border", text);
    const accent = (text: string) => this.theme.bold(this.theme.fg("accent", text));
    const muted = (text: string) => this.theme.fg("muted", text);
    const lines: string[] = [
      border("─".repeat(Math.max(1, width))),
      accent("Pi Sigma Role Settings"),
      muted(`Config: ${this.options.configPath}`),
      "",
    ];
    if (this.picker && this.pickerInput && this.pickerRole) {
      lines.push(accent(`${this.pickerRole} · model`));
      lines.push(`Filter: ${this.pickerInput.render(Math.max(1, width - 8))[0] ?? ""}`);
      lines.push(...this.picker.render(width));
      lines.push("", muted("Type to filter · ↑/↓ move · Enter apply · Esc back"));
    } else {
      lines.push(...this.selectList.render(width));
      lines.push("", muted("↑/↓ move · Space/Enter apply · Esc/q close"));
    }
    lines.push(border("─".repeat(Math.max(1, width))));
    return lines.map((line) => truncateToWidth(line, width));
  }

  private makeMainList(): SelectList {
    const rows: RoleSettingRow[] = ROLES.flatMap((role) => [
      { value: rowValue(role, "model"), role, axis: "model" as const },
      { value: rowValue(role, "thinking"), role, axis: "thinking" as const },
    ]);
    const items: SelectItem[] = rows.map((row) => this.itemForRow(row));
    const list = new SelectList(items, 12, selectTheme(this.theme));
    const selectedIndex = items.findIndex((item) => item.value === this.selectedRow);
    if (selectedIndex >= 0) list.setSelectedIndex(selectedIndex);
    list.onSelectionChange = (item) => {
      this.selectedRow = item.value;
    };
    return list;
  }

  private itemForRow(row: RoleSettingRow): SelectItem {
    const profilePin = this.options.profilePins[row.role];
    const override = this.config.roles[row.role];
    const effectivePin = composeRolePin(profilePin, override).pin;
    const effective = effectivePin ? splitThinkingSuffix(effectivePin) : undefined;
    if (row.axis === "model") {
      const value = override?.model ? `${override.model} (override)` : "(inherit profile pin)";
      return {
        value: row.value,
        label: `${row.role} · model = ${value}`,
        description: `${override?.model ? `override: ${override.model} · ` : ""}effective: ${effective?.base ?? "(pi default)"} · profile: ${profilePin ?? "(none)"}`,
      };
    }
    return {
      value: row.value,
      label: `${row.role} · thinking = ${override?.thinking ?? "(inherit)"}`,
      description: `${override?.thinking ? `override: ${override.thinking} · ` : ""}effective: ${effective?.thinking ?? "model default"} · profile: ${profilePin ?? "(none)"}`,
    };
  }

  private applyRow(value: string): void {
    const [roleValue, axis] = value.split(":") as [SigmaRole, "model" | "thinking"];
    this.selectedRow = value;
    if (axis === "model") {
      this.openPicker(roleValue);
      return;
    }
    const levels: readonly (ThinkingEffort | InheritSetting)[] = ["(inherit)", ...THINKING_EFFORT_LEVELS];
    const current = this.config.roles[roleValue]?.thinking ?? "(inherit)";
    const nextLevel = levels[(levels.indexOf(current) + 1) % levels.length];
    const next = applyThinkingOverride(this.config, roleValue, nextLevel);
    if (this.options.save(next)) this.config = next;
    this.selectList = this.makeMainList();
  }

  private openPicker(role: SigmaRole): void {
    this.pickerRole = role;
    this.pickerInput = new Input();
    this.pickerInput.focused = true;
    const items: SelectItem[] = [
      { value: "(inherit)", label: "(inherit profile pin)", description: this.options.profilePins[role] ?? "(pi default)" },
      ...this.options.candidates.map((model) => ({ value: model, label: model })),
    ];
    this.picker = new SelectList(items, 12, selectTheme(this.theme));
    const current = this.config.roles[role]?.model ?? "(inherit)";
    const selected = items.findIndex((item) => item.value === current);
    if (selected >= 0) this.picker.setSelectedIndex(selected);
  }

  private closePicker(): void {
    this.picker = undefined;
    this.pickerInput = undefined;
    this.pickerRole = undefined;
    this.selectList = this.makeMainList();
  }

  private invalidateAndRender(): void {
    this.invalidate();
    this.options.requestRender();
  }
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

function summaryLine(
  role: SigmaRole,
  profilePin: string | undefined,
  config: RoleConfig,
): string {
  const pin = composeRolePin(profilePin, config.roles[role]).pin;
  const effective = pin ? splitThinkingSuffix(pin) : undefined;
  return `${role} · model: ${effective?.base ?? "(pi default)"} · thinking: ${effective?.thinking ?? "model default"} · profile pin: ${profilePin ?? "(none)"}`;
}

export async function openRoleSettings(ctx: ExtensionCommandContext): Promise<void> {
  const loaded = loadRoleConfig();
  const profilePins = Object.fromEntries(
    ROLES.map((role) => [role, loadRoleProfile(role).model]),
  ) as Record<SigmaRole, string | undefined>;
  const path = roleConfigPath();

  if (!ctx.hasUI || ctx.mode !== "tui") {
    const summary = [
      ...ROLES.map((role) => summaryLine(role, profilePins[role], loaded.config)),
      `Config: ${path}`,
      ...loaded.warnings.map((warning) => `Warning: ${warning.message}`),
    ].join("\n");
    ctx.ui.notify(summary, loaded.warnings.length > 0 ? "warning" : "info");
    return;
  }

  for (const warning of loaded.warnings) ctx.ui.notify(warning.message, "warning");
  const candidates = modelCandidates(ctx);
  await ctx.ui.custom<void>((tui, theme, _kb, done) => new RoleSettingsUi(theme, {
    config: loaded.config,
    candidates,
    profilePins,
    configPath: path,
    save: (config) => {
      try {
        saveRoleConfig(config);
        return true;
      } catch (error) {
        ctx.ui.notify(
          `Pi Sigma role config ${path} could not be saved (${error instanceof Error ? error.message : String(error)}); keeping the previous settings.`,
          "error",
        );
        return false;
      }
    },
    done: () => done(undefined),
    requestRender: () => tui.requestRender(),
  }));
}

export function registerRoleSettingsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("pi-sigma", {
    description: "Configure Pi Sigma role models and thinking effort",
    handler: async (_args, ctx) => openRoleSettings(ctx),
  });
}
