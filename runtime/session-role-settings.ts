/**
 * Parent-session **temporary** role overrides.
 *
 * The persistent defaults live in `<agentDir>/pi-sigma.json` (`settings.roles`)
 * and are edited by the panel's global commit. A temporary value is a different
 * thing: it belongs to *one parent session*, applies to every **new** task that
 * session dispatches from then on, survives a `/reload` and a resume of the same
 * session, and disappears with the session — a new session and a fork do **not**
 * inherit it. It is deliberately not a global file write and not a copy of the
 * settings document.
 *
 * Storage is pi's own session entry channel: one custom entry per write,
 * `pi.appendEntry(SESSION_ROLE_CUSTOM_TYPE, { version, ownerSessionId, roles })`.
 * Consequences that shaped this module:
 *
 *  - `getEntries()` returns entries from every branch (including entries before
 *    a compaction) as a shallow copy, in append order, so "the latest matching
 *    record" is a reverse scan — never an on-disk read of the session JSONL.
 *  - `appendEntry` is synchronous and may throw on a filesystem error *after*
 *    updating the in-memory entry list, so a failed write is reported as
 *    "confirmed persistence failed", never as "nothing happened".
 *  - Before the session's first user/assistant message the entry only exists in
 *    memory and is flushed with that first message; a brand-new session with no
 *    message has no recoverable session file at all. The write helper reports
 *    `durable: false` and the UI says so honestly instead of writing the JSONL
 *    or injecting a user message.
 *  - A fork copies the entries but mints a new session id, so every record
 *    carries `ownerSessionId` and a record whose owner is not the current
 *    session id is ignored.
 *
 * The record schema is intentionally minimal and closed:
 *
 *   { version: 1, ownerSessionId: string, roles: RoleOverrides }
 *
 * The latest record owned by the current session is authoritative. A record
 * that carries our `customType` but cannot be attributed to a session (its
 * `data` is not an object, or it has no string `ownerSessionId`) is treated as
 * a corrupt record for the current session and closes the read: a malformed
 * newer record must never let an older value resurrect. A well-formed record
 * owned by a *different* session (a fork's copied entry) is simply skipped.
 * Only the role snapshot is stored, and only for the session that wrote it.
 * There is no cache and no lifecycle registration: a dispatch or an open panel
 * reads immediately.
 */
import { normalizeRoleOverrides, type RoleOverrides } from "./settings.ts";

/** `customType` of the pi session entry that carries a temporary role snapshot. */
export const SESSION_ROLE_CUSTOM_TYPE = "pi-sigma-session-role-settings";

/** Schema version written into the entry data; only this version is understood. */
export const SESSION_ROLE_VERSION = 1 as const;

/** The entry `data` shape. Deliberately tiny: a version, an owner, a role snapshot. */
export interface SessionRoleSnapshot {
  version: typeof SESSION_ROLE_VERSION;
  ownerSessionId: string;
  roles: RoleOverrides;
}

/**
 * The two `sessionManager` methods this module needs, declared structurally so
 * the module does not depend on the packaged type. pi's `ReadonlySessionManager`
 * satisfies this shape directly.
 */
export interface SessionEntriesSource {
  getSessionId(): string;
  getEntries(): readonly unknown[];
}

/**
 * `pi`'s entry writer, reduced to the one method used here. `ExtensionAPI`
 * satisfies it. Kept separate from the read source so tests can stub either.
 */
export interface AppendEntryTarget {
  appendEntry<T>(customType: string, data?: T): void;
}

/**
 * The file path alone does not prove persistence: pi can allocate it before
 * the first message. The writer also checks the session-wide message entries.
 */
export interface SessionRoleWriteSource extends SessionEntriesSource {
  getSessionFile?(): string | null | undefined;
}

export interface SessionRoleWriteOutcome {
  /** `false` means the write threw; treat persistence as unconfirmed. */
  ok: boolean;
  /** Successful append in a file-backed session with a user/assistant message. */
  durable: boolean;
  /** Present only on failure: the underlying error message, unwrapped. */
  error?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A pi session entry that carries our custom type. Foreign entries are ignored. */
function isSessionRoleEntry(value: unknown): value is { type: "custom"; customType: string; data?: unknown } {
  return isPlainObject(value)
    && value.type === "custom"
    && value.customType === SESSION_ROLE_CUSTOM_TYPE;
}

/**
 * The temporary role overrides in force for the manager's current session.
 *
 * The latest record whose `ownerSessionId` matches the current session id wins.
 * A matching but malformed record returns `{}` (closed, no fallback to an older
 * record); an empty `roles` snapshot returns `{}` too and never falls back.
 * Any manager failure degrades to `{}` — a read problem must never write global
 * settings as a substitute, and must never abort a dispatch.
 */
export function readSessionRoleOverrides(manager: SessionEntriesSource): RoleOverrides {
  let sessionId: string;
  let entries: readonly unknown[];
  try {
    sessionId = manager.getSessionId();
    entries = manager.getEntries();
  } catch {
    return {};
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) return {};
  if (!Array.isArray(entries)) return {};

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isSessionRoleEntry(entry)) continue;
    const data = entry.data;
    // Our customType with unattributable data: this is the newest record of
    // our family, so it is authoritative-and-corrupt. Close instead of
    // continuing to an older record that could resurrect a cleared value.
    if (!isPlainObject(data)) return {};
    const owner = data.ownerSessionId;
    if (typeof owner !== "string" || owner.length === 0) return {};
    // A fork copies entries under a new id; another session's record is not
    // ours and must not be inherited, but it also must not poison our read.
    if (owner !== sessionId) continue;
    if (data.version !== SESSION_ROLE_VERSION) return {};
    return normalizeRoleOverrides(data.roles);
  }
  return {};
}

/**
 * Append one temporary role snapshot for the manager's current session.
 *
 * The caller passes `pi` (or a minimal writer) so the command closure can call
 * `pi.appendEntry`; this module never touches a session file directly. The
 * roles are normalized to the minimal valid snapshot before writing, so the
 * entry carries only real overrides. A thrown `appendEntry` is *not* claimed to
 * have had no effect: pi may have updated its in-memory entry list before the
 * filesystem error, so the outcome reports only that persistence is unconfirmed.
 */
export function writeSessionRoleOverrides(
  pi: AppendEntryTarget,
  manager: SessionRoleWriteSource,
  roles: RoleOverrides,
): SessionRoleWriteOutcome {
  let sessionId: string;
  try {
    sessionId = manager.getSessionId();
  } catch (error) {
    return { ok: false, durable: false, error: `the current session id could not be read (${errorMessage(error)})` };
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return { ok: false, durable: false, error: "the current session has no id to attach the settings to" };
  }

  let durable: boolean;
  try {
    const hasMessage = manager.getEntries().some((entry) =>
      isPlainObject(entry) && entry.type === "message" && isPlainObject(entry.message)
      && (entry.message.role === "user" || entry.message.role === "assistant"));
    durable = hasMessage && !!manager.getSessionFile?.();
  } catch (error) {
    return { ok: false, durable: false, error: `the session entries could not be read (${errorMessage(error)})` };
  }

  const snapshot: SessionRoleSnapshot = {
    version: SESSION_ROLE_VERSION,
    ownerSessionId: sessionId,
    roles: normalizeRoleOverrides(roles),
  };
  try {
    pi.appendEntry(SESSION_ROLE_CUSTOM_TYPE, snapshot);
  } catch (error) {
    return { ok: false, durable: false, error: errorMessage(error) };
  }
  return { ok: true, durable };
}
