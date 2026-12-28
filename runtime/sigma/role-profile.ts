/**
 * H3 role profiles: the per-role tool boundary and instruction text, loaded
 * from `runtime/agents/<role>.md` at every attempt (spawn / revive /
 * continuation), with no cache.
 *
 * File format — Markdown with a minimal frontmatter, parsed by hand (~20
 * lines) so the runtime keeps its zero-dependency posture:
 *
 *   ---
 *   tools:
 *     - read
 *     - grep
 *   ---
 *
 *   You are Pi Sigma's <role> role.
 *   …(the body is the role instruction text, delivered verbatim; the shared
 *   discipline clauses are NOT part of any profile — `CHILD_DISCIPLINE` in
 *   `child-prompt.ts` injects them from code after the body, every attempt)
 *
 * A profile declares the role's **tool boundary and wording** and, optionally,
 * its `modelFallbacks:` chain. The role's default model is **no longer** a
 * profile setting: it lives in `settings.roles` (the persisted default, seeded
 * once from the old `model:` pins during migration) and is resolved per axis by
 * `role-override.ts`. A `model:` line is still *parsed* for compatibility so a
 * hand-edited file does not fail outright, but it is retired and never
 * participates in resolution — `loadRoleProfileFrom` records it only so
 * `profileFallbackNotice` can say it is being ignored. `modelFallbacks:` keeps
 * its old meaning and validation.
 *
 * Failure policy (deliberate asymmetry):
 *  - file **missing** → fall back to the generated tables (`ROLE_TOOLS` /
 *    `ROLE_INSTRUCTIONS`, re-exported from `runtime/generated/role-fallbacks.ts`
 *    and produced from these same Markdown files by
 *    `scripts/generate-role-fallbacks.ts`), i.e. today's behaviour, plus a
 *    one-time stderr note in the timer-guard `reportSuppressed` style (report,
 *    never throw, never repeat);
 *  - file **present but broken** (unclosed frontmatter, unknown key, empty
 *    list, unknown tool, empty body) → throw with the role name and the
 *    reason. The caller (TaskManager, at attempt construction) terminalizes
 *    the task with that error; a half-parsed profile must never silently
 *    degrade into "some of the profile".
 *
 * What deliberately does NOT live here: extension loadouts. `childExtensions()`
 * in `runtime/modules/subagent/pane-runner.ts` stays code-controlled — a profile file may shape
 * the soft side of a role (tools + wording), never the hard side (extensions,
 * permission roots).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLE_INSTRUCTIONS_FALLBACK } from "../generated/role-fallbacks.ts";
import { RUNTIME_DIR } from "./host-runtime.ts";
import { splitModelRef } from "./model-default.ts";
import { MAX_MODEL_FALLBACKS, PARENT_MODEL_TOKEN, ROLES, ROLE_TOOLS, type SigmaRole } from "./roles.ts";

/** A resolved role profile: the boundary plus the wording, and where they came from. */
export interface RoleProfile {
  /** Tool allowlist for the role; replaces the built-in `ROLE_TOOLS` entry. */
  tools: readonly string[];
  /** Role instruction body; replaces the built-in `ROLE_INSTRUCTIONS` entry. */
  instructions: string;
  /**
   * Retired compatibility field: the old `model:` frontmatter line, parsed so a
   * hand-edited file is not rejected as an unknown key. **Never consumed** by
   * model resolution (the persisted default in `settings.roles` owns that);
   * `profileFallbackNotice` reports that the line is being ignored.
   */
  model?: string;
  /**
   * Declared provider/model fallback chain for this role (invariants:
   * `docs/MAINTENANCE.md` §1.2): at most `MAX_MODEL_FALLBACKS`
   * entries, each a fully qualified `provider/model[:thinking]` or the symbolic
   * `parent` entry. Absent = no runtime fallback: the pre-fallback behaviour
   * is preserved verbatim.
   */
  modelFallbacks?: readonly string[];
  /** `"file"` = parsed from `runtime/agents/<role>.md`; `"builtin"` = built-in fallback. */
  source: "file" | "builtin";
}

/** The editable profile location stays fixed across module moves. */
export const ROLE_PROFILE_DIR = join(RUNTIME_DIR, "agents");

/**
 * Every tool name a profile may declare — a **code-owned** whitelist.
 *
 * Deliberately NOT derived from `ROLE_TOOLS`: since those fallback tables are
 * generated from `runtime/agents/*.md`, deriving the universe from them would
 * let a Markdown edit add a brand-new tool (say `bash`) to its own allowlist.
 * A profile may subset or reorder these names, never extend them; widening the
 * boundary stays a code change.
 */
export const KNOWN_CHILD_TOOLS: readonly string[] = [
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_fetch",
  "edit",
  "write",
  "run",
  "self_report",
];
const KNOWN_TOOLS: ReadonlySet<string> = new Set(KNOWN_CHILD_TOOLS);

// Separate from both the ordinary role tables and the editable declarations.
export const REVIEWER_TOOLS = Object.freeze(["read", "grep", "find", "ls"] as const);

function assertOrdinaryRole(role: SigmaRole): void {
  if (!(ROLES as readonly string[]).includes(role)) {
    throw new Error(`unknown Pi Sigma role "${String(role)}" (known roles: ${ROLES.join(", ")})`);
  }
}

/** The built-in fallback profile for a role (the pre-H3 behaviour: the same instruction text, minus the discipline clauses the assembly now injects separately). */
export function builtinRoleProfile(role: SigmaRole): RoleProfile {
  assertOrdinaryRole(role);
  return {
    tools: ROLE_TOOLS[role],
    instructions: ROLE_INSTRUCTIONS_FALLBACK[role],
    source: "builtin",
  };
}

/**
 * Parse one profile file's text. Pure, so the corruption cases are unit-testable
 * without touching the deployed files. `origin` names the file in errors.
 */
export function parseRoleProfile(
  role: SigmaRole,
  text: string,
  origin: string,
): { tools: string[]; instructions: string; model?: string; modelFallbacks?: string[] } {
  assertOrdinaryRole(role);
  return parseProfile(role, text, origin);
}

/** Validate both the parsed source and the independent generated fallback. */
export function reviewerProfileData(data: { tools: readonly string[]; instructions: string }, origin: string) {
  if (!data || Reflect.ownKeys(data).length !== 2 || !Object.hasOwn(data, "tools") || !Object.hasOwn(data, "instructions")) {
    throw new Error(`${origin}: reviewer accepts only tools and instructions`);
  }
  const { tools, instructions } = data;
  if (!Array.isArray(tools) || tools.length !== REVIEWER_TOOLS.length || !REVIEWER_TOOLS.every((tool) => tools.includes(tool))) {
    throw new Error(`${origin}: reviewer tools must be exactly ${REVIEWER_TOOLS.join(", ")}`);
  }
  if (typeof instructions !== "string" || !instructions.trim() || /[\u0000-\u0008\u000b-\u001f\u007f\ufffd]/u.test(instructions)) {
    throw new Error(`${origin}: invalid reviewer instruction body`);
  }
  return { tools: Object.freeze([...tools]), instructions };
}

export function parseReviewerProfile(text: string, origin: string) {
  return reviewerProfileData(parseProfile("reviewer", text, origin), origin);
}

function parseProfile(role: SigmaRole | "reviewer", text: string, origin: string) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    throw new Error(
      `${origin}: role profile for "${role}" must open with a "---" frontmatter block (first line is ${JSON.stringify(lines[0] ?? "")})`,
    );
  }
  let close = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      close = index;
      break;
    }
  }
  if (close < 0) {
    throw new Error(`${origin}: frontmatter for role "${role}" is never closed with a second "---" line`);
  }

  // Two keys are supported: `tools` (required) and `modelFallbacks` (optional,
  //   invariants: `docs/MAINTENANCE.md` §1.2). A retired `model:` key is still accepted and
  //   parsed, so a hand-edited file does not fail as an unknown key, but it no
  //   longer feeds model resolution (that is `settings.roles` now).
  //   tools: read, grep            (inline, comma-separated)
  //   tools:                       (block list, one `- name` per line)
  //   modelFallbacks: parent, opencode-go/deepseek-v4-flash
  const tools: string[] = [];
  const modelFallbacks: string[] = [];
  let model: string | undefined;
  let sawTools = false;
  let sawModelFallbacks = false;
  const frontmatter = lines.slice(1, close);
  let index = 0;
  while (index < frontmatter.length) {
    const line = frontmatter[index];
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!match) {
      throw new Error(`${origin}: cannot parse frontmatter line for role "${role}": ${JSON.stringify(line)}`);
    }
    const [, key, value] = match;
    if (role === "reviewer" && key !== "tools") {
      throw new Error(`${origin}: reviewer forbids frontmatter key "${key}"; only tools are allowed`);
    }
    if (key === "model") {
      if (model !== undefined) {
        throw new Error(`${origin}: duplicate "model" key for role "${role}"`);
      }
      const trimmed = value.trim();
      if (!trimmed) {
        throw new Error(`${origin}: retired "model" for role "${role}" is empty; remove the line and configure the default via /pi-sigma`);
      }
      if (!splitModelRef(trimmed)) {
        throw new Error(
          `${origin}: retired "model" for role "${role}" must be a fully qualified "provider/model[:thinking]" reference, got ${JSON.stringify(trimmed)}; move the default to /pi-sigma`,
        );
      }
      // Retired: recorded only so the caller can report it as ignored.
      model = trimmed;
      index += 1;
      continue;
    }
    if (key === "modelFallbacks") {
      if (sawModelFallbacks) {
        throw new Error(`${origin}: duplicate "modelFallbacks" key for role "${role}"`);
      }
      sawModelFallbacks = true;
      if (value.trim()) {
        modelFallbacks.push(...value.split(",").map((item) => item.trim()).filter(Boolean));
        index += 1;
      } else {
        index += 1;
        while (index < frontmatter.length && /^\s*-\s+/.test(frontmatter[index])) {
          modelFallbacks.push(...frontmatter[index].replace(/^\s*-\s+/, "").split(",").map((item) => item.trim()).filter(Boolean));
          index += 1;
        }
      }
      continue;
    }
    if (key !== "tools") {
      throw new Error(`${origin}: unknown frontmatter key "${key}" for role "${role}" (supported keys: tools, modelFallbacks)`);
    }
    if (sawTools) {
      throw new Error(`${origin}: duplicate "tools" key for role "${role}"`);
    }
    sawTools = true;
    const addTools = (line: string) => {
      const names = line.split(",").map((item) => item.trim());
      if (role === "reviewer" && names.includes("")) throw new Error(`${origin}: empty reviewer tool name`);
      tools.push(...names.filter(Boolean));
    };
    if (value.trim()) {
      addTools(value);
      index += 1;
    } else {
      index += 1;
      while (index < frontmatter.length && /^\s*-\s+/.test(frontmatter[index])) {
        addTools(frontmatter[index].replace(/^\s*-\s+/, ""));
        index += 1;
      }
    }
  }
  if (!sawTools) {
    throw new Error(`${origin}: frontmatter for role "${role}" has no "tools" key`);
  }
  if (tools.length === 0) {
    throw new Error(`${origin}: "tools" list for role "${role}" is empty`);
  }
  for (const tool of tools) {
    if (!KNOWN_TOOLS.has(tool)) {
      throw new Error(
        `${origin}: role "${role}" declares unknown tool "${tool}" (known tools: ${[...KNOWN_TOOLS].sort().join(", ")})`,
      );
    }
  }
  if (sawModelFallbacks) {
    if (modelFallbacks.length === 0) {
      throw new Error(`${origin}: "modelFallbacks" list for role "${role}" is empty (omit the key to disable runtime fallback)`);
    }
    if (modelFallbacks.length > MAX_MODEL_FALLBACKS) {
      throw new Error(
        `${origin}: "modelFallbacks" list for role "${role}" has ${modelFallbacks.length} entries; at most ${MAX_MODEL_FALLBACKS} fallback tiers are supported (3 tiers total including the initial model)`,
      );
    }
    for (const entry of modelFallbacks) {
      if (entry !== PARENT_MODEL_TOKEN && !splitModelRef(entry)) {
        throw new Error(
          `${origin}: "modelFallbacks" entry for role "${role}" must be "parent" or a fully qualified "provider/model[:thinking]" reference (for example, "opencode-go/deepseek-v4-flash:high"), got ${JSON.stringify(entry)}`,
        );
      }
      // A retired `model:` line no longer participates in resolution, so it can
      // never collide with a fallback tier.
    }
  }

  const instructions = lines.slice(close + 1).join("\n").trim();
  if (!instructions) {
    throw new Error(`${origin}: role profile for "${role}" has an empty instruction body`);
  }
  // Keep duplicates visible to the reviewer's exact-set check.
  return {
    tools: role === "reviewer" ? tools : [...new Set(tools)],
    instructions,
    ...(model ? { model } : {}),
    ...(sawModelFallbacks ? { modelFallbacks } : {}),
  };
}

/**
 * Fallback notes are one-time per (dir, role): a long parent session spawns
 * many attempts, and the same stderr line on every one of them would be noise,
 * not a hint. Same contract as `timer-guard.reportSuppressed` — report to
 * stderr, never throw, and let a failing report stay silent.
 */
const builtinFallbackNoted = new Set<string>();

function noteBuiltinFallback(dir: string, role: SigmaRole, path: string): void {
  const key = `${dir}:${role}`;
  if (builtinFallbackNoted.has(key)) return;
  builtinFallbackNoted.add(key);
  try {
    process.stderr.write(
      `[pi-sigma] role profile ${path} not found; role "${role}" falls back to the built-in tools and instructions\n`,
    );
  } catch {
    // Reporting must never become the crash itself.
  }
}

/** Load a role's profile from an explicit directory (tests point this at a temp dir). */
export function loadRoleProfileFrom(dir: string, role: SigmaRole): RoleProfile {
  assertOrdinaryRole(role);
  const path = join(dir, `${role}.md`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      noteBuiltinFallback(dir, role, path);
      return builtinRoleProfile(role);
    }
    throw new Error(`role profile ${path} for role "${role}" could not be read: ${error?.message ?? String(error)}`);
  }
  const parsed = parseRoleProfile(role, text, path);
  return {
    tools: parsed.tools,
    instructions: parsed.instructions,
    model: parsed.model,
    modelFallbacks: parsed.modelFallbacks,
    source: "file",
  };
}

/**
 * Load a role's profile from the shipped `runtime/agents/` directory.
 * Called once per attempt by the manager — no cache, by design: a profile edit
 * plus one revive is enough to see the new text, without a reload.
 */
export function loadRoleProfile(role: SigmaRole): RoleProfile {
  return loadRoleProfileFrom(ROLE_PROFILE_DIR, role);
}

/**
 * Report a role profile that could not be read, or one that still carries the
 * retired `model:` line.
 *
 * Two independent degradations reach the parent model through this one channel:
 *
 *  - a missing file is a *configuration loss*: the role's tool allowlist,
 *    instruction body and `modelFallbacks:` chain all silently revert to the
 *    built-in defaults. The model is **not** part of that loss any more — it is
 *    resolved per axis from `settings.roles`, so a missing profile no longer
 *    drops the role's default model;
 *  - a file that still declares `model:` is carrying a retired setting. The
 *    line is parsed for compatibility but never participates in resolution, and
 *    it would otherwise be ignored in silence, so it is reported by name.
 *
 * Returns `undefined` when the shipped profile was read and declares no retired
 * `model:` line, so an ordinary role stays quiet. The `runsOn` parameter keeps
 * its position so the existing call site needs no rewiring.
 */
export function profileFallbackNotice(
  role: SigmaRole,
  profile: RoleProfile,
  runsOn: string | undefined,
  dir: string = ROLE_PROFILE_DIR,
): string | undefined {
  if (profile.source !== "file") {
    const path = join(dir, `${role}.md`);
    return (
      `Pi Sigma could not read the role profile ${path}, so this child did NOT get the role's tool allowlist, `
      + `instructions, or modelFallbacks configuration from it: it uses the built-in tool scope and instructions`
      + ` instead and runs on ${runsOn ?? "pi's own default"}. The role's default model is unaffected: it lives in`
      + ` settings.roles and was not lost with the file. A moved or re-linked runtime install is the usual cause`
      + ` (profiles are always read next to the loaded runtime module). Restore the file and /reload, or pass an`
      + ` explicit tool scope.`
    );
  }
  if (profile.model !== undefined) {
    const path = join(dir, `${role}.md`);
    return (
      `Pi Sigma read a retired "model:" line (${profile.model}) from ${path}, but role models now live in the`
      + ` persisted settings defaults. The line is ignored and does not participate in resolution; the child's`
      + ` model resolves from explicit dispatch, session overrides, settings.roles, then the parent/model default.`
      + ` Move this default to /pi-sigma and remove the "model:" line from ${role}.md.`
    );
  }
  return undefined;
}
