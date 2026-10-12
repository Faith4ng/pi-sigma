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
 *   model: opencode-go/deepseek-v4-flash:high
 *   ---
 *
 *   You are Pi Sigma's <role> role.
 *   …(the body is the role instruction text, delivered verbatim; the shared
 *   discipline clauses are NOT part of any profile — `CHILD_DISCIPLINE` in
 *   `child-prompt.ts` injects them from code after the body, every attempt)
 *
 * `model` is optional and declares the role's **default** child model. It is a
 * pin, not a guarantee: `model-default.ts` validates it against the parent
 * registry at every dispatch and falls back to the parent session model when it
 * cannot be honoured. An explicit `model` on the tool call always wins over it.
 * The value must be fully qualified (`provider/id[:thinking]`) because model
 * ids are not unique across providers here. The optional suffix is one of
 * `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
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
 * in `runtime/pane-runner.ts` stays code-controlled — a profile file may shape
 * the soft side of a role (tools + wording), never the hard side (extensions,
 * permission roots).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLE_INSTRUCTIONS } from "./child-prompt.ts";
import { splitModelRef } from "./model-default.ts";
import { MAX_MODEL_FALLBACKS, PARENT_MODEL_TOKEN, ROLES, ROLE_TOOLS, type SigmaRole } from "./types.ts";

/** A resolved role profile: the boundary plus the wording, and where they came from. */
export interface RoleProfile {
  /** Tool allowlist for the role; replaces the built-in `ROLE_TOOLS` entry. */
  tools: readonly string[];
  /** Role instruction body; replaces the built-in `ROLE_INSTRUCTIONS` entry. */
  instructions: string;
  /**
   * Optional default child model (`provider/id[:thinking]`) for this role.
   * Absent on the built-in fallback profile: a missing file must reproduce the pre-H3
   * behaviour exactly, which is "inherit the parent session model".
   */
  model?: string;
  /**
   * Declared provider/model fallback chain for this role (invariants:
   * `TODO.md` §4.2): at most `MAX_MODEL_FALLBACKS`
   * entries, each a fully qualified `provider/model[:thinking]` or the symbolic
   * `parent` entry. Absent = no runtime fallback: the pre-fallback behaviour
   * is preserved verbatim.
   */
  modelFallbacks?: readonly string[];
  /** `"file"` = parsed from `runtime/agents/<role>.md`; `"builtin"` = built-in fallback. */
  source: "file" | "builtin";
}

/** Where the shipped profiles live, next to this module (deployed via the runtime symlink). */
export const ROLE_PROFILE_DIR = join(import.meta.dirname, "agents");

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

/** The built-in fallback profile for a role (the pre-H3 behaviour: the same instruction text, minus the discipline clauses the assembly now injects separately). */
export function builtinRoleProfile(role: SigmaRole): RoleProfile {
  return {
    tools: ROLE_TOOLS[role],
    instructions: ROLE_INSTRUCTIONS[role],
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

  // Three keys are supported: `tools` (required), `model` (optional) and
  //   `modelFallbacks` (optional, invariants: `TODO.md` §4.2).
  //   tools: read, grep            (inline, comma-separated)
  //   tools:                       (block list, one `- name` per line)
  //   model: opencode-go/deepseek-v4-flash:high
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
    if (key === "model") {
      if (model !== undefined) {
        throw new Error(`${origin}: duplicate "model" key for role "${role}"`);
      }
      const trimmed = value.trim();
      if (!trimmed) {
        throw new Error(`${origin}: "model" for role "${role}" is empty (omit the key to inherit the parent session model)`);
      }
      if (!splitModelRef(trimmed)) {
        throw new Error(
          `${origin}: "model" for role "${role}" must be a fully qualified "provider/model[:thinking]" reference (for example, "opencode-go/deepseek-v4-flash:high"), got ${JSON.stringify(trimmed)}`,
        );
      }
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
      throw new Error(`${origin}: unknown frontmatter key "${key}" for role "${role}" (supported keys: tools, model, modelFallbacks)`);
    }
    if (sawTools) {
      throw new Error(`${origin}: duplicate "tools" key for role "${role}"`);
    }
    sawTools = true;
    if (value.trim()) {
      tools.push(...value.split(",").map((item) => item.trim()).filter(Boolean));
      index += 1;
    } else {
      index += 1;
      while (index < frontmatter.length && /^\s*-\s+/.test(frontmatter[index])) {
        tools.push(...frontmatter[index].replace(/^\s*-\s+/, "").split(",").map((item) => item.trim()).filter(Boolean));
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
        `${origin}: "modelFallbacks" list for role "${role}" has ${modelFallbacks.length} entries; at most ${MAX_MODEL_FALLBACKS} fallback tiers are supported (3 tiers total including "model:")`,
      );
    }
    for (const entry of modelFallbacks) {
      if (entry !== PARENT_MODEL_TOKEN && !splitModelRef(entry)) {
        throw new Error(
          `${origin}: "modelFallbacks" entry for role "${role}" must be "parent" or a fully qualified "provider/model[:thinking]" reference (for example, "opencode-go/deepseek-v4-flash:high"), got ${JSON.stringify(entry)}`,
        );
      }
      if (model && entry === model) {
        throw new Error(
          `${origin}: "modelFallbacks" entry ${JSON.stringify(entry)} for role "${role}" is the same as the "model:" pin; a fallback tier equal to tier 1 is meaningless (remove the entry)`,
        );
      }
    }
  }

  const instructions = lines.slice(close + 1).join("\n").trim();
  if (!instructions) {
    throw new Error(`${origin}: role profile for "${role}" has an empty instruction body`);
  }
  return { tools: [...new Set(tools)], instructions, ...(model ? { model } : {}), ...(sawModelFallbacks ? { modelFallbacks } : {}) };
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
  if (!(ROLES as readonly string[]).includes(role)) {
    throw new Error(`unknown Pi Sigma role "${String(role)}" (known roles: ${ROLES.join(", ")})`);
  }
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
 * Report a role profile that could not be read at all.
 *
 * A missing file is a *configuration loss*, not a configuration choice: the
 * role's pinned model, tool allowlist, and instruction body all silently revert
 * to the built-in defaults. `resolveChildModel` cannot report this itself — from
 * its side, an absent pin is indistinguishable from a role that deliberately
 * declares no pin — so the caller must ask here. The one-time stderr note is not
 * enough: in a TUI pane that line is invisible to both the parent model and the
 * user, and the symptom is only "the child ran a bit oddly".
 *
 * Returns `undefined` when the shipped profile was read (with or without a
 * `model:` line), so a role that legitimately declares no pin stays quiet.
 */
export function profileFallbackNotice(
  role: SigmaRole,
  profile: RoleProfile,
  runsOn: string | undefined,
  dir: string = ROLE_PROFILE_DIR,
): string | undefined {
  if (profile.source === "file") return undefined;
  const path = join(dir, `${role}.md`);
  return (
    `Pi Sigma could not read the role profile ${path}, so this child did NOT get the role's pinned model, `
    + `tool allowlist, or instructions from it: it runs on ${runsOn ?? "pi's own default"} and built-in `
    + `defaults instead. A moved or re-linked runtime install is the usual cause (profiles are always read `
    + `next to the loaded runtime module). Restore the file and /reload, or pass \`model\` and an explicit `
    + `tool scope.`
  );
}
