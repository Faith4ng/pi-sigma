/**
 * User settings for Pi Sigma, stored in `<agentDir>/pi-sigma.json`.
 *
 * This file is the single user-facing configuration surface. It supersedes the
 * environment variables and bare module constants the runtime used to carry,
 * and it deliberately follows the `open-tui.json` shape next door: one
 * `version`ed document, a `DEFAULT_SETTINGS` object, a tolerant
 * `loadSettings()` that clamps every field back to its default instead of
 * failing, and an atomic `saveSettings()`.
 *
 * Backward compatibility: the document is a superset of the previous
 * `{ version: 1, roles }` role-override file. Loaders read `version` and `roles`
 * and ignore unknown top-level keys, so an old reader keeps working against the
 * expanded file. `roleDefaultsVersion` independently records the one-time
 * import of retired Markdown model pins into `roles`.
 *
 * The defaults here are the single source of truth: every numeric literal is a
 * product default, written out with a pointer to the constant it was chosen
 * from so an intentional divergence stays visible instead of silent.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  THINKING_EFFORT_LEVELS,
  splitModelRef,
  splitThinkingSuffix,
  type ThinkingEffort,
} from "./model-default.ts";
import { writeTextAtomically } from "./storage.ts";
import { DEFAULT_MCP_SEARCH_BACKEND, normalizeLibrarianSearchBackends, type LibrarianSearchBackend } from "./librarian-search-dispatch.ts";
import { ROLES, type SigmaRole } from "./types.ts";

export interface RoleOverride {
  model?: string;
  thinking?: ThinkingEffort;
}

export type RoleOverrides = Partial<Record<SigmaRole, RoleOverride>>;

export interface LimitSettings {
  /** Concurrent child ceiling. Source: `MAX_ACTIVE_CHILDREN` (types.ts). */
  maxActiveChildren: number;
  /** Automatic attempts per task. Source: `MAX_ATTEMPTS` (types.ts). */
  maxAttempts: number;
  /** Revive budget per task. Source: `MAX_REVIVES` (types.ts). */
  maxRevives: number;
  /** Model fallback tiers, 0 disables the fallback chain. Source: `MAX_MODEL_FALLBACKS`. */
  modelFallbacks: 0 | 1 | 2;
  /** Resume recommendations per role; 0 hides recommendations, not explicit resume. Source: `DEFAULT_REUSE_CONFIG`. */
  reuseSessionsPerRole: number;
  /** Recommendation recency window in minutes, not a resume age limit; permissions, preserved session and revive budget still apply. Source: `DEFAULT_REUSE_CONFIG`. */
  reuseWindowMinutes: number;
  /** Default wall clock for a child, clamped to [1, 86400]. Source: `clampTimeout`. */
  defaultTimeoutSeconds: number;
}

export interface SupervisionSettings {
  /** No-activity budget for explorer/librarian. Source: `DEFAULT_STALLED_THRESHOLD_MS`. */
  stalledMs: number;
  /** No-activity budget for fixer, kept independent of the global value. Source: `DEFAULT_FIXER_STALLED_THRESHOLD_MS`. */
  stalledMsFixer: number;
  /** Grace window between a child's `done` and its settle. Source: `DEFAULT_DONE_GRACE_MS`. */
  doneGraceMs: number;
}

export interface PaneSettings {
  /** Finished subagent and job tab retention; 0 attempts cleanup immediately. */
  finishedPaneTtlMs: number;
}

export interface NotificationSettings {
  /** Master switch for the stalled wake-up push. Source: `stalledPushEnabled`. */
  stalledPush: boolean;
  /** Push budget per stalled episode. Source: `STALLED_PUSH_LIMIT`. */
  stalledPushLimit: number;
  /** Master switch for the interrupted-child push. Source: `interruptPushEnabled`. */
  interruptPush: boolean;
  /** Repeat interval for the "waiting for a human" notice. Source: `DEFAULT_BLOCKED_REPEAT_MS`. */
  blockedRepeatMs: number;
  /** Notice budget per waiting episode; 0 silences it while the board keeps the state. */
  blockedNotifyLimit: number;
}

export interface LibrarianSettings {
  /** Ordered list of explicitly approved parent search backends. */
  searchBackends: LibrarianSearchBackend[];
  /** Trust the transparent proxy's fake-IP ranges for web_fetch only. */
  egressTrust: "" | "proxy";
  /** Extra CIDRs allowed by the web_fetch egress guard, comma separated. */
  trustedEgressCidrs: string;
}

export interface DisplaySettings {
  /** Collapsed report-card preview lines, clamped to [1, 20]. Source: `cardPreviewLineCount`. */
  cardLines: number;
}

/**
 * Automatic handling of the child-path authorization dialog.
 *
 * Deliberately its **own** group rather than a corner of `notifications`: the
 * notification knobs decide whether the parent is *told* about a child, while
 * these decide whether a dialog that would otherwise wait forever is *answered*
 * by configuration. Folding an auto-approval into the notification section
 * would make the panel's "notification" heading read as the place to grant
 * permissions.
 */
export interface AuthorizationSettings {
  /** Master switch; `false` (shipped default) keeps the dialog purely human. */
  enabled: boolean;
  /** No-answer budget in ms, clamped to [1000, 86400000]; 0 is not a disable. */
  timeoutMs: number;
  /** What a real timeout does: `deny` (default) or `accept`. */
  timeoutAction: "accept" | "deny";
}

export type SettingsLanguage = "zh" | "en";

export interface PiSigmaSettings {
  version: 1;
  /**
   * Independent marker for the one-time role-default migration. The document
   * `version` stays 1: this flag only records that the legacy `model:` pins from
   * `runtime/agents/*.md` have been imported into `roles`. A document without it
   * is migrated per axis on load; once it is 1, clearing a role default sticks.
   * Optional so a settings object built before this field still type-checks;
   * every normalized document always carries 1.
   */
  roleDefaultsVersion?: number;
  /** Language of the settings panel itself; defaults to Chinese. */
  language: SettingsLanguage;
  roles: RoleOverrides;
  limits: LimitSettings;
  supervision: SupervisionSettings;
  panes: PaneSettings;
  builds: { tmuxPath: string };
  notifications: NotificationSettings;
  librarian: LibrarianSettings;
  display: DisplaySettings;
  authorization: AuthorizationSettings;
}

export const DEFAULT_SETTINGS: PiSigmaSettings = {
  version: 1,
  // The shipped role defaults are `{}` and the migration marker is already 1:
  // the legacy pins are imported once by `loadSettings`, never used as a merge
  // base, so a user who clears a role default cannot have it resurrected.
  roleDefaultsVersion: 1,
  language: "zh",
  roles: {},
  limits: {
    maxActiveChildren: 3,
    maxAttempts: 3,
    maxRevives: 3,
    modelFallbacks: 2,
    reuseSessionsPerRole: 2,
    reuseWindowMinutes: 120,
    defaultTimeoutSeconds: 1800,
  },
  supervision: {
    stalledMs: 180_000,
    stalledMsFixer: 300_000,
    doneGraceMs: 30_000,
  },
  panes: {
    finishedPaneTtlMs: 5 * 60_000,
  },
  builds: { tmuxPath: "" },
  notifications: {
    stalledPush: true,
    stalledPushLimit: 2,
    interruptPush: true,
    blockedRepeatMs: 300_000,
    blockedNotifyLimit: 6,
  },
  librarian: {
    searchBackends: [{ ...DEFAULT_MCP_SEARCH_BACKEND }],
    egressTrust: "",
    trustedEgressCidrs: "",
  },
  display: {
    cardLines: 1,
  },
  authorization: {
    enabled: false,
    timeoutMs: 30_000,
    timeoutAction: "deny",
  },
};

export interface SettingsWarning {
  role?: SigmaRole;
  message: string;
}

export function settingsPath(): string {
  return join(getAgentDir(), "pi-sigma.json");
}

export function defaultSettings(): PiSigmaSettings {
  return structuredClone(DEFAULT_SETTINGS);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Recursive merge of a parsed document onto the defaults; arrays and scalars replace. */
function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base)) return (override as T) ?? base;
  if (!isPlainObject(override)) return base;
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    const baseValue = (base as Record<string, unknown>)[key];
    const overrideValue = override[key];
    if (isPlainObject(baseValue)) {
      result[key] = deepMerge(baseValue, overrideValue);
    } else if (overrideValue !== undefined) {
      result[key] = overrideValue;
    }
  }
  return result as T;
}

function numberAt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function booleanAt(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function enumAt<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function stringAt(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** Clamp every field back to a legal value; a broken field never fails the load. */
function normalizeRoles(
  parsed: unknown,
  warnings: SettingsWarning[],
  path: string,
): RoleOverrides {
  if (!isPlainObject(parsed)) return {};
  const roles: RoleOverrides = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!(ROLES as readonly string[]).includes(key)) {
      warnings.push({ message: `${path} contains unknown role "${key}"; ignoring that role override.` });
      continue;
    }
    const role = key as SigmaRole;
    if (!isPlainObject(value)) {
      warnings.push({ role, message: `${path} has a non-object override for role "${role}"; ignoring it.` });
      continue;
    }
    const override: RoleOverride = {};
    if (Object.prototype.hasOwnProperty.call(value, "model")) {
      const model = typeof value.model === "string" ? value.model.trim() : value.model;
      const split = typeof model === "string" ? splitThinkingSuffix(model) : undefined;
      if (typeof model !== "string" || !splitModelRef(split?.base) || split?.thinking) {
        warnings.push({
          role,
          message: `${path} model for role "${role}" must be a suffix-free, fully qualified "provider/model" reference; ignoring that model override.`,
        });
      } else {
        override.model = model.trim();
      }
    }
    if (Object.prototype.hasOwnProperty.call(value, "thinking")) {
      const thinking = value.thinking;
      if (typeof thinking !== "string" || !(THINKING_EFFORT_LEVELS as readonly string[]).includes(thinking)) {
        warnings.push({
          role,
          message: `${path} thinking for role "${role}" must be one of ${THINKING_EFFORT_LEVELS.join(", ")}; ignoring that thinking override.`,
        });
      } else {
        override.thinking = thinking as ThinkingEffort;
      }
    }
    if (override.model !== undefined || override.thinking !== undefined) roles[role] = override;
  }
  return roles;
}

/**
 * The single role-override validator, exported for the session layer: a
 * per-session override has the same shape as a persisted default and must be
 * rejected by the same rules, so it reuses `normalizeRoles` instead of growing
 * a second copy.
 */
export function normalizeRoleOverrides(
  parsed: unknown,
  warnings: SettingsWarning[] = [],
  path: string = settingsPath(),
): RoleOverrides {
  return normalizeRoles(parsed, warnings, path);
}

export interface LoadedSettings {
  settings: PiSigmaSettings;
  warnings: SettingsWarning[];
}

/**
 * The legacy `model:` pins exactly as they stood in `runtime/agents/<role>.md`
 * when the role model moved into settings. Split into per-axis values so a
 * migration can import only the axes the user has not chosen. Deliberately
 * fixed here: the shipped files no longer pin a model, and this table is a
 * one-time import, never a daily fallback source.
 */
const LEGACY_ROLE_DEFAULTS: RoleOverrides = {
  explorer: { model: "opencode-go/glm-5.3-flash", thinking: "max" },
  librarian: { model: "opencode-go/glm-5.3-flash", thinking: "max" },
  fixer: { model: "openai-codex/gpt-5.6-sol", thinking: "high" },
};

/** Per-axis merge: a user axis wins, an uncovered axis takes the legacy pin. */
function seedLegacyRoleDefaults(roles: RoleOverrides): RoleOverrides {
  const seeded: RoleOverrides = {};
  for (const role of ROLES) {
    const user = roles[role] ?? {};
    const legacy = LEGACY_ROLE_DEFAULTS[role] ?? {};
    const model = user.model ?? legacy.model;
    const thinking = user.thinking ?? legacy.thinking;
    if (model === undefined && thinking === undefined) continue;
    seeded[role] = {
      ...(model !== undefined ? { model } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    };
  }
  return seeded;
}

/** Only migrated axes and the marker change on disk; all other data stays raw. */
function roleMigrationDocument(
  parsed: Record<string, unknown>,
  roles: RoleOverrides,
): Record<string, unknown> {
  const rawRoles = isPlainObject(parsed.roles) ? parsed.roles : {};
  const migratedRoles = { ...rawRoles };
  for (const role of ROLES) {
    migratedRoles[role] = {
      ...(isPlainObject(rawRoles[role]) ? rawRoles[role] : {}),
      ...roles[role],
    };
  }
  return { ...parsed, roles: migratedRoles, roleDefaultsVersion: 1 };
}

function migrationFailureWarning(filePath: string, error: unknown): SettingsWarning {
  return {
    message:
      `Pi Sigma settings ${filePath} could not be rewritten while migrating role defaults `
      + `(${error instanceof Error ? error.message : String(error)}); the migrated defaults apply for this session, `
      + `but the file was not updated, so the next load will migrate again.`,
  };
}

export function loadSettings(filePath: string = settingsPath()): LoadedSettings {
  if (!existsSync(filePath)) {
    // A brand-new install: seed the shipped role defaults and persist the
    // migration marker, so clearing a default later cannot resurrect it.
    const warnings: SettingsWarning[] = [];
    const settings = defaultSettings();
    settings.roles = seedLegacyRoleDefaults(settings.roles);
    settings.roleDefaultsVersion = 1;
    try {
      writeTextAtomically(filePath, `${JSON.stringify(settings, null, 2)}\n`);
    } catch (error) {
      warnings.push(migrationFailureWarning(filePath, error));
    }
    return { settings, warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    return {
      settings: defaultSettings(),
      warnings: [{
        message: `Pi Sigma settings ${filePath} could not be parsed (${error instanceof Error ? error.message : String(error)}); using defaults.`,
      }],
    };
  }

  if (!isPlainObject(parsed) || parsed.version !== 1) {
    const detail = !isPlainObject(parsed)
      ? "the document is not an object"
      : `version is ${JSON.stringify(parsed.version)}, not 1`;
    return {
      settings: defaultSettings(),
      warnings: [{ message: `Pi Sigma settings ${filePath} ${detail}; using defaults.` }],
    };
  }

  const warnings: SettingsWarning[] = [];
  const clamped = clampSettings(deepMerge(defaultSettings(), parsed), warnings, filePath);
  if (isPlainObject(parsed.librarian) && !Object.hasOwn(parsed.librarian, "searchBackends")
    && (parsed.librarian.webProvider === "tavily" || parsed.librarian.webProvider === "duckduckgo")) {
    // Do not silently redirect a legacy non-Exa choice to a different service.
    clamped.librarian.searchBackends = [];
    warnings.push({ role: "librarian", message: "The old librarian.webProvider setting is retired. Choose an approved backend under librarian.searchBackends in /pi-sigma." });
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "roleDefaultsVersion")) {
    if (parsed.roleDefaultsVersion !== 1) {
      warnings.push({
        message: `Pi Sigma settings ${filePath} has unsupported roleDefaultsVersion ${JSON.stringify(parsed.roleDefaultsVersion)}; role defaults were not migrated and the file was not changed.`,
      });
    }
    return { settings: clamped, warnings };
  }

  // A legal document from before the role-default marker: merge the legacy pins
  // per axis (a valid user value wins), preserve unknown fields, and persist the
  // result with the marker. A write failure keeps the effective settings and
  // reports itself instead of pretending the migration succeeded.
  const seeded: PiSigmaSettings = {
    ...clamped,
    roles: seedLegacyRoleDefaults(clamped.roles),
    roleDefaultsVersion: 1,
  };
  try {
    const document = roleMigrationDocument(parsed, seeded.roles);
    writeTextAtomically(filePath, `${JSON.stringify(document, null, 2)}\n`);
  } catch (error) {
    warnings.push(migrationFailureWarning(filePath, error));
  }
  return { settings: seeded, warnings };
}

/**
 * Clamp every field of an already-merged document back to a legal value, so a
 * broken field never fails a load and the settings UI can never persist an
 * out-of-range edit. `loadSettings` and the editor both funnel through here.
 */
export function clampSettings(
  merged: PiSigmaSettings,
  warnings: SettingsWarning[] = [],
  path: string = settingsPath(),
): PiSigmaSettings {
  const searchBackends = normalizeLibrarianSearchBackends(merged.librarian.searchBackends);
  if (!searchBackends) {
    warnings.push({ role: "librarian", message: `${path} has invalid librarian.searchBackends; search is disabled until the ordered backend bindings are corrected.` });
  }
  return {
    version: 1,
    // Normalized state uses the current schema. This is not proof of a disk
    // migration: loadSettings checks the raw marker and reports write failures.
    roleDefaultsVersion: 1,
    language: enumAt(merged.language, ["zh", "en"] as const, "zh"),
    roles: normalizeRoles(merged.roles, warnings, path),
    limits: {
      maxActiveChildren: numberAt(merged.limits.maxActiveChildren, 3, 1, 32),
      maxAttempts: numberAt(merged.limits.maxAttempts, 3, 1, 10),
      maxRevives: numberAt(merged.limits.maxRevives, 3, 0, 10),
      modelFallbacks: numberAt(merged.limits.modelFallbacks, 2, 0, 2) as 0 | 1 | 2,
      reuseSessionsPerRole: numberAt(merged.limits.reuseSessionsPerRole, 2, 0, 32),
      reuseWindowMinutes: numberAt(merged.limits.reuseWindowMinutes, 120, 0, 10_080),
      defaultTimeoutSeconds: numberAt(merged.limits.defaultTimeoutSeconds, 1800, 1, 24 * 60 * 60),
    },
    supervision: {
      stalledMs: numberAt(merged.supervision.stalledMs, 180_000, 1_000, 24 * 60 * 60 * 1000),
      stalledMsFixer: numberAt(merged.supervision.stalledMsFixer, 300_000, 1_000, 24 * 60 * 60 * 1000),
      doneGraceMs: numberAt(merged.supervision.doneGraceMs, 30_000, 0, 10 * 60_000),
    },
    panes: {
      finishedPaneTtlMs: numberAt(merged.panes.finishedPaneTtlMs, 5 * 60_000, 0, 24 * 60 * 60 * 1000),
    },
    builds: { tmuxPath: stringAt(merged.builds?.tmuxPath, "").trim() },
    notifications: {
      stalledPush: booleanAt(merged.notifications.stalledPush, true),
      stalledPushLimit: numberAt(merged.notifications.stalledPushLimit, 2, 0, 100),
      interruptPush: booleanAt(merged.notifications.interruptPush, true),
      blockedRepeatMs: numberAt(merged.notifications.blockedRepeatMs, 300_000, 0, 24 * 60 * 60 * 1000),
      blockedNotifyLimit: numberAt(merged.notifications.blockedNotifyLimit, 6, 0, 100),
    },
    librarian: {
      searchBackends: searchBackends ?? [],
      egressTrust: enumAt(merged.librarian.egressTrust, ["" as const, "proxy" as const], ""),
      trustedEgressCidrs: stringAt(merged.librarian.trustedEgressCidrs, ""),
    },
    display: {
      cardLines: numberAt(merged.display.cardLines, 1, 1, 20),
    },
    authorization: {
      enabled: booleanAt(merged.authorization.enabled, false),
      // 0 and negatives are clamped up to the minimum rather than folded into
      // "off" — `enabled` is the only off switch, and a timeout must stay a
      // positive duration so a timed dialog can never be unbounded.
      timeoutMs: numberAt(merged.authorization.timeoutMs, 30_000, 1_000, 86_400_000),
      timeoutAction: enumAt(merged.authorization.timeoutAction, ["accept", "deny"] as const, "deny"),
    },
  };
}

export function saveSettings(settings: PiSigmaSettings, filePath: string = settingsPath()): boolean {
  try {
    // The whole document, so the file doubles as the reference for what can be
    // tuned and what each value currently is. A distributed extension should
    // need nothing but this file and the panel that edits it.
    // A save always carries the migration marker: once the user has saved, a
    // role default they cleared must not be re-seeded from the legacy pins.
    const document: PiSigmaSettings = { ...settings, roleDefaultsVersion: 1 };
    writeTextAtomically(filePath, `${JSON.stringify(document, null, 2)}\n`);
    // A save is authoritative: refresh the in-memory copy the runtime reads.
    cachedSettings = document;
    return true;
  } catch {
    return false;
  }
}

let cachedSettings: PiSigmaSettings | undefined;

/**
 * The in-memory settings document the runtime resolves against.
 *
 * Hot paths resolve settings on every call — the report card does so on every
 * repaint — so this must never touch the disk. `saveSettings` refreshes the
 * cache in place, and `invalidateSettingsCache()` exists for a `/reload`-style
 * reset. A hand edit of the file while pi runs is picked up after the next
 * save, reload, or restart.
 */
export function currentSettings(): PiSigmaSettings {
  cachedSettings ??= loadSettings().settings;
  return cachedSettings;
}

export function invalidateSettingsCache(): void {
  cachedSettings = undefined;
}

/** Immutable role-axis writer: an undefined value clears that axis. */
export function withRoleAxis<K extends keyof RoleOverride>(
  settings: PiSigmaSettings,
  role: SigmaRole,
  axis: K,
  value: RoleOverride[K] | undefined,
): PiSigmaSettings {
  const current = { ...(settings.roles[role] ?? {}) };
  if (value === undefined) delete current[axis];
  else current[axis] = value;
  return applyRoleOverride(settings, role, current);
}

/** Immutable role writer; an override with no axes left removes the role entry. */
export function applyRoleOverride(
  settings: PiSigmaSettings,
  role: SigmaRole,
  next: RoleOverride,
): PiSigmaSettings {
  const roles: RoleOverrides = { ...settings.roles };
  if (next.model === undefined && next.thinking === undefined) delete roles[role];
  else roles[role] = next;
  return { ...settings, roles };
}
