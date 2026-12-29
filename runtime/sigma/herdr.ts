/**
 * Herdr client layer for pi-sigma v2.
 *
 * Two transports, deliberately separated by call frequency:
 *   - Asynchronous CLI for side-effecting actions (sync helpers are legacy/probe APIs).
 *     Stable across protocol changes; the JSON envelope is single-line.
 *   - NDJSON over a Unix socket or Windows named pipe for frequent reads and events.
 *
 * Every fact encoded here was measured against a live server (protocol 20,
 * herdr 0.8.2) in DESIGN-v2.md §14. Do not "simplify" the guards: each one
 * closes a landmine that was found empirically.
 */
import { execFile, execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { executableOnPath } from "./command.ts";
import net from "node:net";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { classifyClaim, readTabClaim } from "./tab-claims.ts";

/**
 * Socket protocol numbers this client layer has been measured against.
 *   20 — herdr 0.8.2 (the original DESIGN-v2 §14 measurements).
 *   22 — herdr 0.9.0 (re-measured 2026-09-09 via `npm run probe:herdr` and
 *        `npm run probe:pane`; the client/server split changed the *status*
 *        field names, not the method/event names this layer uses).
 *
 * A number outside this set means the wire contract is unverified, so the
 * dispatch gate refuses. Never add a number here without re-running the probe
 * harness against that herdr build — the whole point of the gate is that a
 * silent protocol drift is worse than a loud refusal.
 */
export const SUPPORTED_HERDR_PROTOCOLS = [20, 22] as const;

// ──────────────────────────────────────────────────────────── wire types ────

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface AgentSessionRef {
  agent: string;
  kind: "id" | "path";
  source: string;
  /** Absolute path to the pi session JSONL (kind === "path"). */
  value: string;
}

export interface AgentInfo {
  agent: string;
  name?: string;
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  agent_status: AgentStatus;
  agent_session?: AgentSessionRef;
  cwd?: string;
  foreground_cwd?: string;
  /**
   * Pane-level focus *within its own tab*. Measured: not the UI focus, so it
   * must never be used to decide whether the user is watching.
   */
  focused?: boolean;
  interactive_ready?: boolean;
  revision?: number;
  /** Monotonic herdr counter; the only trustworthy event ordering key. */
  state_change_seq?: number;
  terminal_title?: string;
  /**
   * Arbitrary-key pane metadata, returned verbatim by `agent get`. Sigma's
   * generation heartbeat belongs here (`sigma_gen`), never in `state_labels`.
   */
  tokens?: Record<string, string>;
  /**
   * Display-only per-state text, written by `pane.report_metadata`. H5 reads
   * `state_labels.blocked` as the waiting reason — measured: it is the ONLY
   * text a child can put in front of the parent (`report_agent`'s `message`
   * never arrives), and it is present on `agent get`/`pane get` as well as on
   * `pane.agent_status_changed`.
   *
   * WARNING: this is a herdr-fixed vocabulary, not an arbitrary-key map. Live
   * probes accepted only `blocked`, `working`, `idle`, and `done`; `generating`,
   * `waiting`, `thinking`, and `sigma` were rejected as unknown state labels.
   * Never add a new key here; use `tokens` instead. Writes from separate
   * bridges also replace this map, so non-H5 metadata would corrupt waiting.
   */
  state_labels?: Record<string, string>;
}

export interface PaneInfo {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  agent_status: AgentStatus;
  cwd?: string;
  terminal_title?: string;
  /** See `AgentInfo.state_labels` — H5's waiting label lives here. */
  state_labels?: Record<string, string>;
  scroll?: { offset_from_bottom: number; max_offset_from_bottom: number; viewport_rows: number };
}

export interface TabInfo {
  tab_id: string;
  workspace_id: string;
  label?: string;
  number?: number;
  focused?: boolean;
  pane_count?: number;
  agent_status?: AgentStatus;
}

export interface Snapshot {
  agents?: AgentInfo[];
  panes?: PaneInfo[];
  tabs?: TabInfo[];
  workspaces?: unknown[];
  focused_pane_id?: string;
  focused_tab_id?: string;
  focused_workspace_id?: string;
  protocol?: number;
  version?: string;
  [key: string]: unknown;
}

/** Subscription event names as accepted by `events.subscribe`. */
export type SubscribeEventName =
  | "pane.agent_status_changed"
  | "pane.exited"
  | "pane.created"
  | "pane.closed"
  | "pane.output_matched"
  | "pane.scroll_changed"
  | "tab.created"
  | "tab.closed";

/**
 * Canonical (underscored) event names.
 *
 * Measured: the server's `event` field is NOT consistently dotted —
 * `pane.agent_status_changed` arrives dotted while `pane_exited` /
 * `tab_closed` arrive underscored, even though we subscribed with dotted names.
 * Everything internal compares canonical names only; raw strings never leak out.
 */
export const HERDR_EVENT = {
  agentStatusChanged: "pane_agent_status_changed",
  paneExited: "pane_exited",
  paneCreated: "pane_created",
  paneClosed: "pane_closed",
  tabCreated: "tab_created",
  tabClosed: "tab_closed",
  outputMatched: "pane_output_matched",
} as const;

export function canonicalEventName(raw: string): string {
  return raw.replace(/\./g, "_");
}

export interface Subscription {
  type: SubscribeEventName;
  pane_id?: string | null;
}

export interface HerdrEvent {
  /** Canonical name, see {@link HERDR_EVENT}. */
  event: string;
  /** Exactly what the server sent, kept for diagnostics. */
  rawEvent: string;
  data: Record<string, any>;
}

export interface StatusInfo {
  clientVersion: string | null;
  clientProtocol: number | null;
  serverRunning: boolean;
  serverVersion: string | null;
  serverProtocol: number | null;
  compatible: boolean;
  socket: string | null;
}

export class HerdrError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(message: string, code = "unknown", exitCode = 1) {
    super(message);
    this.name = "HerdrError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/**
 * Did herdr say "that surface does not exist"?
 * For teardown-shaped calls (close, release) a target that is already gone IS
 * the desired end state, so not-found must be treated as success rather than a
 * cleanup failure — the single source of that judgement lives here so the
 * readers (`get`) and the closers can never drift apart.
 */
export function isHerdrNotFoundError(error: unknown): boolean {
  const code = String((error as any)?.code ?? "");
  if (code === "not_found" || code === "tab_not_found" || code === "pane_not_found" || code === "agent_not_found") return true;
  if (code.endsWith("_not_found")) return true;
  return /not found/i.test(String((error as any)?.message ?? ""));
}

// ──────────────────────────────────────────────────────────────── context ────

export interface HerdrContext {
  available: boolean;
  reason?: string;
  socketPath?: string;
  paneId?: string;
  tabId?: string;
  workspaceId?: string;
}

/** Detect whether this process runs inside a herdr-managed pane. */
export function detectContext(env: NodeJS.ProcessEnv = process.env): HerdrContext {
  if (env.HERDR_ENV !== "1") {
    return { available: false, reason: "HERDR_ENV is not 1 (not running inside herdr)" };
  }
  const socketPath = env.HERDR_SOCKET_PATH;
  if (!socketPath?.trim()) {
    return { available: false, reason: "HERDR_SOCKET_PATH is unset" };
  }
  return {
    available: true,
    socketPath,
    paneId: env.HERDR_PANE_ID,
    tabId: env.HERDR_TAB_ID,
    workspaceId: env.HERDR_WORKSPACE_ID,
  };
}

// ───────────────────────────────────────────────────────────────── CLI ───────

function herdrBinary(): string {
  // Resolved per call so tests can stub the CLI; `HERDR_BIN_PATH` is what
  // herdr itself injects into managed panes.
  const binary = process.env.HERDR_BIN_PATH || "herdr";
  if (process.platform !== "win32" || isAbsolute(binary)) return binary;
  const executable = executableOnPath(binary);
  if (!executable) throw new HerdrError("herdr CLI unavailable; check HERDR_BIN_PATH or PATH", "cli_unavailable");
  return executable;
}

function parseJsonLine(stdout: string, args: string[]): any {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed.split("\n").filter((l) => l.startsWith("{"))[0] ?? trimmed);
  } catch (error) {
    throw new HerdrError(
      `unparseable herdr output for "${args.slice(0, 2).join(" ")}": ${trimmed.slice(0, 200)}`,
      "bad_json",
    );
  }
}

/** Decode a herdr CLI invocation's output into its `result` payload. */
function decodeHerdrOutput(argv: string[], exitCode: number, stdout: string, stderr: string): any {
  const payload = parseJsonLine(stderr || stdout, argv);
  const error = payload?.error;
  if (error && exitCode !== 0) {
    throw new HerdrError(
      `${error.message ?? "herdr error"} [${error.code ?? "unknown"}]`,
      String(error.code ?? "unknown"),
      exitCode,
    );
  }
  if (exitCode !== 0) {
    throw new HerdrError(
      `herdr ${argv.join(" ")} failed (exit ${exitCode}): ${(stderr || stdout).slice(0, 200)}`,
      "cli_failed",
      exitCode,
    );
  }
  // Measured: several mutation commands (`pane run`, and by inspection others)
  // succeed with exit 0 and an EMPTY body. Empty success must not be read as an
  // error, otherwise every fire-and-forget call throws.
  if (!payload) return null;
  if (error && !("result" in payload)) {
    throw new HerdrError(`${error.message} [${error.code}]`, String(error.code ?? "unknown"));
  }
  return payload.result ?? payload;
}

/**
 * Run a herdr CLI command synchronously and return the decoded `result`.
 *
 * ⚠ Blocking hazard (measured, DESIGN-v2 §14 修正⑨): a sync call parks the
 * whole event loop, so any `events.subscribe` delivery that happens during it
 * is stuck in the socket buffer until we yield. Never use this for wait-style
 * calls (`prompt --wait`, `agent wait`, `agent start`) — use `herdrCliAsync`.
 */
export function herdrCli(args: string[], opts: { timeoutMs?: number } = {}): any {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    stdout = execFileSync(herdrBinary(), args, {
      windowsHide: true,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: 32 * 1024 * 1024,
      // Without an explicit stdio, node *inherits* the child's stderr, which
      // means every herdr CLI error JSON lands in the human's terminal (D20b).
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error: any) {
    exitCode = typeof error?.status === "number" ? error.status : 1;
    stdout = typeof error?.stdout === "string" ? error.stdout : "";
    stderr = typeof error?.stderr === "string" ? error.stderr : "";
    if (error?.code === "ETIMEDOUT" || /ETIMEDOUT/.test(String(error?.message))) {
      throw new HerdrError(`herdr ${args[0]} ${args[1]} timed out`, "timeout", exitCode);
    }
  }
  return decodeHerdrOutput(args, exitCode, stdout, stderr);
}

/**
 * Run a `herdr` command whose stdout is **plain text, not JSON**.
 *
 * Measured: `pane read` / `agent read` print the terminal buffer directly, so
 * routing them through `herdrCli` would fail JSON decoding.
 */
export function herdrCliText(
  args: string[],
  opts: { timeoutMs?: number; trim?: boolean } = {},
): string {
  let stdout = "";
  try {
    stdout = execFileSync(herdrBinary(), args, {
      windowsHide: true,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 20_000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"], // never let error JSON land in the human's terminal (D20b)
    });
  } catch (error: any) {
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    const payload = stderr.trim() ? parseJsonLine(stderr, args) : null;
    throw new HerdrError(
      payload?.error?.message ?? `herdr ${args.slice(0, 2).join(" ")} failed: ${String(error?.message).slice(0, 160)}`,
      String(payload?.error?.code ?? "cli_failed"),
    );
  }
  return opts.trim === false ? stdout : stdout.replace(/\s+$/, "");
}

/** Async transport. Use this for anything that waits on child progress. */
export async function herdrCliAsync(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<any> {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        herdrBinary(),
        args,
        { windowsHide: true, encoding: "utf8", timeout: opts.timeoutMs ?? 30_000, signal: opts.signal, maxBuffer: 32 * 1024 * 1024 },
        (error, out, err) => (error ? reject(Object.assign(error, { stdout: out, stderr: err })) : resolve({ stdout: out, stderr: err })),
      );
    });
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error: any) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? error;
    exitCode = typeof error?.code === "number" ? error.code : 1;
    stdout = typeof error?.stdout === "string" ? error.stdout : "";
    stderr = typeof error?.stderr === "string" ? error.stderr : "";
    if (error?.killed || /ETIMEDOUT/.test(String(error?.message))) {
      throw new HerdrError(`herdr ${args[0]} ${args[1]} timed out`, "timeout", exitCode);
    }
  }
  return decodeHerdrOutput(args, exitCode, stdout, stderr);
}

/** Plain-text equivalent for repeated screen reads; never execFileSync. */
export async function herdrCliTextAsync(args: string[], opts: { timeoutMs?: number; trim?: boolean; signal?: AbortSignal } = {}): Promise<string> {
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(herdrBinary(), args, {
        windowsHide: true,
        encoding: "utf8", timeout: opts.timeoutMs ?? 20_000, signal: opts.signal, maxBuffer: 32 * 1024 * 1024,
      }, (error, out, err) => error ? reject(Object.assign(error, { stderr: err })) : resolve(out));
    });
    return opts.trim === false ? stdout : stdout.replace(/\s+$/, "");
  } catch (error: any) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? error;
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    const payload = stderr.trim() ? parseJsonLine(stderr, args) : null;
    throw new HerdrError(payload?.error?.message ?? `herdr ${args.slice(0, 2).join(" ")} failed: ${String(error?.message).slice(0, 160)}`,
      String(payload?.error?.code ?? (error?.killed ? "timeout" : "cli_failed")));
  }
}

/** Protocol support is a set membership test, never a bare equality check. */
export function isSupportedProtocol(protocol: number | null): boolean {
  return protocol !== null && (SUPPORTED_HERDR_PROTOCOLS as readonly number[]).includes(protocol);
}

/**
 * `herdr status --json` (herdr ≥ 0.9). Returns null for anything that is not
 * that envelope — notably the CLI's own `{"error":…}` reply when `--json` is
 * not a supported flag (herdr 0.8.x), which must fall through to the text form.
 */
function parseStatusJson(text: string): StatusInfo | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let payload: any;
  try {
    payload = JSON.parse(trimmed.split("\n").filter((line) => line.trim().startsWith("{"))[0] ?? trimmed);
  } catch {
    return null;
  }
  // Some herdr commands wrap the body in `{id, result}`; `status` does not.
  const body = payload?.client || payload?.server ? payload : payload?.result;
  const client = body?.client ?? {};
  const server = body?.server ?? {};
  if (!body?.client && !body?.server) return null;
  const serverProtocol =
    typeof server.protocol === "number"
      ? server.protocol
      : typeof server.private_protocol === "number"
        ? server.private_protocol
        : null;
  const compat = server.compatible ?? server.private_protocol_compatible;
  return {
    clientVersion: typeof client.version === "string" ? client.version : null,
    clientProtocol: typeof client.protocol === "number" ? client.protocol : null,
    serverRunning: server.running === true || server.status === "running",
    serverVersion: typeof server.version === "string" ? server.version : null,
    serverProtocol,
    compatible: compat === true && isSupportedProtocol(serverProtocol),
    socket: typeof server.socket === "string" ? server.socket : null,
  };
}

/**
 * Text form of `herdr status` (any version). Field names are aliased because
 * herdr 0.9.0 renamed the server's socket-protocol line to `private_protocol`
 * (and `compatible` to `private_protocol_compatible`) when the TUI moved into
 * the client; 0.8.x still uses the short names.
 */
function parseStatusText(text: string): StatusInfo {
  const grab = (section: string, ...keys: string[]): string | null => {
    const block = new RegExp(`${section}:\\n([\\s\\S]*?)(?:\\n\\n|$)`).exec(text);
    if (!block) return null;
    for (const key of keys) {
      const hit = new RegExp(`^\\s*${key}:\\s*(.+)$`, "m").exec(block[1]);
      if (hit) return hit[1].trim();
    }
    return null;
  };
  const num = (value: string | null) => (value && /^\d+$/.test(value) ? Number(value) : null);
  const serverProtocol = num(grab("server", "private_protocol", "protocol"));
  return {
    clientVersion: grab("client", "version"),
    clientProtocol: num(grab("client", "protocol")),
    serverRunning: grab("server", "status") === "running",
    serverVersion: grab("server", "version"),
    serverProtocol,
    compatible:
      grab("server", "private_protocol_compatible", "compatible") === "yes" &&
      isSupportedProtocol(serverProtocol),
    socket: grab("server", "socket"),
  };
}

/** Parse either `herdr status --json` or the plain-text report. */
export function parseStatus(text: string): StatusInfo {
  return parseStatusJson(text) ?? parseStatusText(text);
}

function readStatusRaw(args: string[], timeoutMs: number): string {
  try {
    return execFileSync(herdrBinary(), ["status", ...args], {
      windowsHide: true,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"], // D20b
    });
  } catch (error: any) {
    return String(error?.stdout ?? "") + String(error?.stderr ?? "");
  }
}

export function status(timeoutMs = 10_000): StatusInfo {
  // Structured output first: the JSON field names are the stable contract,
  // the human report's are not (they were renamed in 0.9.0).
  const structured = parseStatusJson(readStatusRaw(["--json"], timeoutMs));
  if (structured) return structured;
  // herdr 0.8.x has no `status --json`: fall back to the text report.
  return parseStatusText(readStatusRaw([], timeoutMs));
}

export async function statusAsync(timeoutMs = 10_000, signal?: AbortSignal): Promise<StatusInfo> {
  // Status can carry a usable report on stdout/stderr even with a nonzero exit
  // (not running / old CLI flag). Preserve the sync parser's compatibility.
  const read = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(herdrBinary(), ["status", ...args], { encoding: "utf8", timeout: timeoutMs, signal, windowsHide: true }, (error, out, err) => {
      if (signal?.aborted) reject(signal.reason ?? new Error("Operation aborted"));
      else if (error?.code === "ENOENT" || error?.code === "EACCES") reject(new HerdrError(
        "herdr CLI unavailable; check HERDR_BIN_PATH or PATH", "cli_unavailable"));
      else resolve(out + err);
    });
  });
  const structured = parseStatusJson(await read(["--json"]));
  return structured ?? parseStatusText(await read([]));
}

export interface HerdrAvailability {
  available: boolean;
  reason?: string;
}

/** Admission for new work only. An unavailable CLI must not prevent viewing existing results. */
export async function herdrAvailability(
  context: HerdrContext, signal?: AbortSignal, timeoutMs?: number,
): Promise<HerdrAvailability> {
  signal?.throwIfAborted();
  if (!context.available) return { available: false, reason: context.reason ?? "herdr environment unavailable" };
  if (!context.workspaceId?.trim()) return { available: false, reason: "HERDR_WORKSPACE_ID is unset" };
  let server: StatusInfo;
  try { server = await statusAsync(timeoutMs, signal); }
  catch (error) {
    signal?.throwIfAborted();
    return { available: false, reason: error instanceof HerdrError ? error.message : "herdr status failed" };
  }
  signal?.throwIfAborted();
  if (!server.serverRunning) return { available: false, reason: "herdr server is not running" };
  if (!isSupportedProtocol(server.serverProtocol)) {
    return { available: false, reason: `herdr protocol ${server.serverProtocol} unsupported (supported: ${SUPPORTED_HERDR_PROTOCOLS.join(", ")})` };
  }
  if (!server.compatible) return { available: false, reason: "herdr reports an incompatible client and server" };
  return { available: true };
}

/** Retrying this probe is safe. Launchers must be submitted separately, exactly once. */
export function waitForShellReady(
  herdr: Pick<Herdr, "runInPaneUntil">, paneId: string,
  options: { attempts: number; timeoutMs: number; signal?: AbortSignal },
): Promise<boolean> {
  return herdr.runInPaneUntil(paneId, process.platform === "win32" ? "$null = 0" : "true", options);
}

// ────────────────────────────────────────────────────── owned-surface guard ──

/**
 * Every pane/tab sigma touches must have been created by sigma in this process
 * (or restored from the registry). Refusing `--current`/bare targets is what
 * keeps a bug from closing the user's own pane.
 */
export class OwnedSurfaces {
  private readonly panes = new Set<string>();
  private readonly tabs = new Set<string>();
  /** tab → its panes, so closing a tab reclaims the whole claim set. */
  private readonly tabPanes = new Map<string, Set<string>>();

  link(paneId: string, tabId: string): void {
    const set = this.tabPanes.get(tabId) ?? new Set<string>();
    set.add(paneId);
    this.tabPanes.set(tabId, set);
    this.panes.add(paneId);
    this.tabs.add(tabId);
  }

  claimPane(paneId: string): string {
    this.panes.add(paneId);
    return paneId;
  }

  claimTab(tabId: string): string {
    this.tabs.add(tabId);
    return tabId;
  }

  release(paneId: string, tabId?: string): void {
    if (paneId) this.panes.delete(paneId);
    if (tabId) {
      this.tabs.delete(tabId);
      for (const pane of this.tabPanes.get(tabId) ?? []) this.panes.delete(pane);
      this.tabPanes.delete(tabId);
    }
  }

  releaseTab(tabId: string): void {
    this.release("", tabId);
  }

  ownsPane(paneId: string): boolean {
    return this.panes.has(paneId);
  }

  ownsTab(tabId: string): boolean {
    return this.tabs.has(tabId);
  }

  list(): { panes: string[]; tabs: string[] } {
    return { panes: [...this.panes], tabs: [...this.tabs] };
  }

  private assert(kind: "pane" | "tab", id: string): void {
    const ok = kind === "pane" ? this.ownsPane(id) : this.ownsTab(id);
    if (!ok) {
      throw new HerdrError(
        `refusing to touch ${kind} ${id}: not created by this sigma runtime`,
        "not_owned",
      );
    }
  }

  assertPane(id: string): void {
    this.assert("pane", id);
  }

  assertTab(id: string): void {
    this.assert("tab", id);
  }
}

// ────────────────────────────────────────────────────────── herdr facade ────

export interface ChildTabSpec {
  label: string;
  cwd: string;
  env?: Record<string, string>;
  /** Defaults to the caller's own workspace (from HERDR_WORKSPACE_ID). */
  workspaceId?: string;
}

export class Herdr {
  readonly context: HerdrContext;
  readonly owned = new OwnedSurfaces();

  constructor(context: HerdrContext = detectContext()) {
    this.context = context;
  }

  get available(): boolean {
    return this.context.available;
  }

  private requireAvailable(): void {
    if (!this.available) {
      throw new HerdrError(this.context.reason ?? "herdr unavailable", "unavailable");
    }
  }

  // ── topology ──

  /**
   * Create a full-screen tab for one child. Never steals UI focus.
   *
   * ⚠ `--workspace` is mandatory in practice: measured that a bare
   * `tab create` landed the child tab in a *different* workspace (`wB`) than the
   * calling pane's (`wA`), which would scatter children across sessions.
   */
  createChildTab(spec: ChildTabSpec): { tab: TabInfo; pane: PaneInfo } {
    const { argv, workspaceId } = this.createTabRequest(spec);
    return this.adoptCreatedTab(herdrCli(argv), workspaceId);
  }

  async createChildTabAsync(spec: ChildTabSpec): Promise<{ tab: TabInfo; pane: PaneInfo }> {
    // Do not race/abort a surface-creating command: await its identity so the
    // runner can reclaim it even if cancellation arrived while it was created.
    const { argv, workspaceId } = this.createTabRequest(spec);
    return this.adoptCreatedTab(await herdrCliAsync(argv), workspaceId);
  }

  private createTabRequest(spec: ChildTabSpec): { argv: string[]; workspaceId: string } {
    this.requireAvailable();
    const workspaceId = spec.workspaceId ?? this.context.workspaceId;
    if (!workspaceId?.trim()) throw new HerdrError("no workspace id available for tab create", "no_workspace");
    const envArgs = Object.entries(spec.env ?? {}).flatMap(([key, value]) => [
      "--env",
      `${key}=${value}`,
    ]);
    const argv = [
      "tab",
      "create",
      "--workspace",
      workspaceId,
      "--label",
      spec.label,
      "--cwd",
      spec.cwd,
      "--no-focus",
      ...envArgs,
    ];
    return { argv, workspaceId };
  }

  private adoptCreatedTab(result: any, workspaceId: string): { tab: TabInfo; pane: PaneInfo } {
    const tab = result?.tab as TabInfo;
    const pane = result?.root_pane as PaneInfo;
    // A caller may immediately run a command or clean up the returned tab on
    // cancellation. Never expose an unverified ID to either operation.
    if (typeof tab?.tab_id !== "string" || !tab.tab_id.trim() ||
        typeof pane?.pane_id !== "string" || !pane.pane_id.trim() ||
        tab.workspace_id !== workspaceId || pane.workspace_id !== workspaceId ||
        pane.tab_id !== tab.tab_id || tab.tab_id === this.context.tabId || pane.pane_id === this.context.paneId) {
      throw new HerdrError("tab create returned an invalid child tab/root_pane identity", "bad_result");
    }
    this.owned.link(pane.pane_id, tab.tab_id);
    return { tab, pane };
  }

  renamePane(paneId: string, label: string): void {
    this.requireAvailable();
    this.owned.assertPane(paneId);
    herdrCli(["pane", "rename", paneId, label]);
  }

  async renamePaneAsync(paneId: string, label: string, signal?: AbortSignal): Promise<void> {
    this.requireAvailable(); this.owned.assertPane(paneId);
    await herdrCliAsync(["pane", "rename", paneId, label], { signal });
  }

  renameTab(tabId: string, label: string): void {
    this.requireAvailable();
    this.owned.assertTab(tabId);
    herdrCli(["tab", "rename", tabId, label]);
  }

  /**
   * Cross-process fence for closing a tab. `owned.assertTab()` alone cannot
   * express ownership: any process can claim any tab id it has just listed,
   * which is how the loose "close every sigma/checkmark tab" cleanups in
   * `scripts/` used to take down a running child of another parent — and, when a
   * sigma child ran one of those scripts itself, kill its OWN parent session: the
   * script's herdr client sees the whole workspace, and since `c39669e` every
   * child tab carries a sigma mark. The persisted claim ledger is the only view
   * that survives process boundaries, so `owned-live` by another pid means: not
   * ours. `mine`, `stale`, `expired` and `unclaimed` keep today's behavior, so a
   * parent still reclaims its own tabs and sweeps still clean real leftovers.
   */
  private assertCloseableTab(tabId: string): void {
    assertTabNotForeignOwned(tabId);
  }

  closeTab(tabId: string): void {
    this.requireAvailable();
    this.owned.assertTab(tabId);
    this.assertCloseableTab(tabId);
    closeTabCli(() => herdrCli(["tab", "close", tabId]));
    // Not-found falls through as success on purpose (see isHerdrNotFoundError):
    // the tab is already in the state closing it would produce, so the owned
    // slot must still be released instead of leaking it on a thrown error.
    this.owned.releaseTab(tabId);
  }

  async closeTabAsync(tabId: string, signal?: AbortSignal): Promise<void> {
    this.requireAvailable();
    this.owned.assertTab(tabId);
    this.assertCloseableTab(tabId);
    await closeTabCli(() => herdrCliAsync(["tab", "close", tabId], { signal }));
    this.owned.releaseTab(tabId);
  }

  /** Unlike agent lookup, only an explicit tab_not_found proves the surface is gone. */
  async tabExistsAsync(tabId: string): Promise<boolean> {
    this.requireAvailable();
    try {
      const result = await herdrCliAsync(["tab", "get", tabId], { timeoutMs: 4_000 });
      if (result?.tab?.tab_id !== tabId) throw new HerdrError("Unexpected tab lookup response", "invalid_response");
      return true;
    } catch (error) {
      if ((error as { code?: string })?.code === "tab_not_found") return false;
      throw error;
    }
  }

  focusTab(tabId: string): void {
    this.requireAvailable();
    this.owned.assertTab(tabId);
    herdrCli(["tab", "focus", tabId]);
  }

  async focusTabAsync(tabId: string): Promise<void> {
    this.requireAvailable(); this.owned.assertTab(tabId);
    await herdrCliAsync(["tab", "focus", tabId]);
  }

  // ── agent lifecycle ──

  /** Shared argv builder so the sync and async start paths can never drift. */
  private agentStartArgv(params: {
    name: string;
    paneId: string;
    args: string[];
    kind?: string;
    timeoutMs?: number;
  }): { argv: string[]; timeoutMs: number } {
    const timeoutMs = params.timeoutMs ?? 60_000;
    return {
      argv: [
        "agent",
        "start",
        params.name,
        "--kind",
        params.kind ?? "pi",
        "--pane",
        params.paneId,
        "--timeout",
        String(timeoutMs),
        "--",
        ...params.args,
      ],
      // CLI-side watchdog must outlive herdr's own readiness timeout.
      timeoutMs: timeoutMs + 15_000,
    };
  }

  private static unwrapStart(result: any): { agent: AgentInfo; argv: string[] } {
    const agent = result?.agent as AgentInfo;
    if (!agent?.pane_id) throw new HerdrError("agent start returned no agent record", "bad_result");
    return { agent, argv: (result?.argv as string[]) ?? [] };
  }

  /**
   * Launch an agent in an owned pane and wait for herdr's readiness gate.
   * Returns the agent record plus the exact argv herdr used — logged as the
   * sandbox audit trail, since the session file does not persist the system
   * prompt (measured, DESIGN-v2 §14 修正⑥).
   *
   * ⚠ Blocks the event loop for up to `timeoutMs` (readiness measured at ~3.6s).
   * Only safe before any subscription exists — use `startAgentAsync` otherwise.
   */
  startAgent(params: {
    name: string;
    paneId: string;
    args: string[];
    kind?: string;
    timeoutMs?: number;
  }): { agent: AgentInfo; argv: string[] } {
    this.requireAvailable();
    this.owned.assertPane(params.paneId);
    const { argv, timeoutMs } = this.agentStartArgv(params);
    return Herdr.unwrapStart(herdrCli(argv, { timeoutMs }));
  }

  /** Async variant. REQUIRED once the parent is watching other children. */
  async startAgentAsync(params: {
    name: string;
    paneId: string;
    args: string[];
    kind?: string;
    timeoutMs?: number;
  }): Promise<{ agent: AgentInfo; argv: string[] }> {
    this.requireAvailable();
    this.owned.assertPane(params.paneId);
    const { argv, timeoutMs } = this.agentStartArgv(params);
    return Herdr.unwrapStart(await herdrCliAsync(argv, { timeoutMs }));
  }

  private static promptArgv(
    target: string,
    text: string,
    opts: { wait?: boolean; until?: AgentStatus[]; timeoutMs?: number },
  ): { argv: string[]; timeoutMs: number } {
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const argv = ["agent", "prompt", target, text];
    if (opts.wait) {
      argv.push("--wait");
      for (const statusValue of opts.until ?? []) argv.push("--until", statusValue);
      argv.push("--timeout", String(timeoutMs));
    }
    return { argv, timeoutMs: timeoutMs + 20_000 };
  }

  /**
   * Sync prompt. Only safe for `wait: false` (fire-and-forget, ~100ms).
   * Any `wait: true` call must go through `promptAsync`: blocking the loop for a
   * whole child turn starves the event subscription (measured, 修正⑨).
   */
  prompt(
    target: string,
    text: string,
    opts: { wait?: boolean; until?: AgentStatus[]; timeoutMs?: number } = {},
  ): { agent: AgentInfo } {
    this.requireAvailable();
    const { argv, timeoutMs } = Herdr.promptArgv(target, text, opts);
    const result = herdrCli(argv, { timeoutMs });
    return { agent: result?.agent as AgentInfo };
  }

  /** Async prompt — the only acceptable path for `wait: true`. */
  async promptAsync(
    target: string,
    text: string,
    opts: { wait?: boolean; until?: AgentStatus[]; timeoutMs?: number } = {},
  ): Promise<{ agent: AgentInfo }> {
    this.requireAvailable();
    const { argv, timeoutMs } = Herdr.promptArgv(target, text, opts);
    const result = await herdrCliAsync(argv, { timeoutMs });
    return { agent: result?.agent as AgentInfo };
  }

  /** Turn-level interrupt. The child session and pane stay alive. */
  interrupt(target: string): void {
    this.requireAvailable();
    herdrCli(["agent", "send-keys", target, "esc"]);
  }

  async interruptAsync(target: string, signal?: AbortSignal): Promise<void> {
    this.requireAvailable();
    await herdrCliAsync(["agent", "send-keys", target, "esc"], { signal });
  }

  quit(target: string): void {
    this.requireAvailable();
    try {
      herdrCli(["agent", "prompt", target, "/quit"]);
    } catch {
      // A pane that already lost its agent reports an error; harmless.
    }
  }

  get(target: string): AgentInfo | null {
    this.requireAvailable();
    try {
      const result = herdrCli(["agent", "get", target]);
      return (result?.agent as AgentInfo) ?? null;
    } catch (error: any) {
      if (isHerdrNotFoundError(error)) return null;
      throw error;
    }
  }

  async getAsync(target: string, signal?: AbortSignal): Promise<AgentInfo | null> {
    this.requireAvailable();
    try {
      const result = await herdrCliAsync(["agent", "get", target], { signal });
      return (result?.agent as AgentInfo) ?? null;
    } catch (error: any) {
      if (isHerdrNotFoundError(error)) return null;
      throw error;
    }
  }

  listAgents(): AgentInfo[] {
    this.requireAvailable();
    return herdrCli(["agent", "list"])?.agents ?? [];
  }

  async listAgentsAsync(): Promise<AgentInfo[]> {
    this.requireAvailable();
    return (await herdrCliAsync(["agent", "list"]))?.agents ?? [];
  }

  /** One call for the whole widget: agents + panes + workspaces. */
  snapshot(): Snapshot {
    this.requireAvailable();
    return herdrCli(["api", "snapshot"])?.snapshot ?? {};
  }

  async snapshotAsync(signal?: AbortSignal): Promise<Snapshot> {
    this.requireAvailable();
    return (await herdrCliAsync(["api", "snapshot"], { signal }))?.snapshot ?? {};
  }

  /**
   * Debug evidence only, and **text** (not JSON). Measured: the child pi runs on
   * the alternate screen, so scrolled-off rows are unrecoverable — never
   * extract reports from here; read the session jsonl instead.
   */
  readAgent(target: string, lines = 80, source = "recent-unwrapped"): string {
    this.requireAvailable();
    return herdrCliText(["agent", "read", target, "--source", source, "--lines", String(lines)]);
  }

  async readAgentAsync(target: string, lines = 80, source = "recent-unwrapped"): Promise<string> {
    this.requireAvailable();
    return herdrCliTextAsync(["agent", "read", target, "--source", source, "--lines", String(lines)]);
  }

  /**
   * Authoritative liveness check. Destructive events (`pane_exited`,
   * `agent_status: unknown`) MUST be confirmed through this before declaring a
   * child dead: measured that the server replays a backlog of historical
   * `pane_exited` / `tab_closed` events on subscribe, and those events carry no
   * sequence number, so they are indistinguishable from a real death by
   * inspection.
   */
  isPaneLive(paneId: string): boolean {
    this.requireAvailable();
    const snapshot = this.snapshot();
    return (snapshot.panes ?? []).some((pane) => pane.pane_id === paneId);
  }

  async isPaneLiveAsync(paneId: string, signal?: AbortSignal): Promise<boolean> {
    return ((await this.snapshotAsync(signal)).panes ?? []).some((pane) => pane.pane_id === paneId);
  }

  /** Where the human is actually looking (the only trustworthy focus signal). */
  focusedTabId(): string | null {
    this.requireAvailable();
    return this.snapshot().focused_tab_id ?? null;
  }

  /** Foreground process of a pane — used for cancel telemetry and orphan sweeps. */
  processInfo(paneId: string): { pid?: number; name?: string; argv?: string[] } {
    this.requireAvailable();
    this.owned.assertPane(paneId);
    return this.unwrapProcessInfo(herdrCli(["pane", "process-info", "--pane", paneId]));
  }

  async processInfoAsync(paneId: string, signal?: AbortSignal): Promise<{ pid?: number; name?: string; argv?: string[] }> {
    this.requireAvailable(); this.owned.assertPane(paneId);
    return this.unwrapProcessInfo(await herdrCliAsync(["pane", "process-info", "--pane", paneId], { signal }));
  }

  private unwrapProcessInfo(result: any): { pid?: number; name?: string; argv?: string[] } {
    const info = result?.process_info;
    const foreground = Array.isArray(info?.foreground_processes) ? info.foreground_processes[0] : undefined;
    return {
      // Prefer the group id so a cancel reaches every grandchild of the child.
      pid: typeof info?.foreground_process_group_id === "number" ? info.foreground_process_group_id : foreground?.pid,
      name: foreground?.name,
      argv: foreground?.argv,
    };
  }

  /** Run a plain shell command in an owned pane (setup, worktrees, probes). */
  runInPane(paneId: string, command: string): void {
    this.requireAvailable();
    this.owned.assertPane(paneId);
    herdrCli(["pane", "run", paneId, command]);
  }

  async runInPaneAsync(paneId: string, command: string, signal?: AbortSignal): Promise<void> {
    this.requireAvailable(); this.owned.assertPane(paneId);
    await herdrCliAsync(["pane", "run", paneId, command], { signal });
  }

  async waitPaneOutputAsync(paneId: string, match: string, timeoutMs = 8_000, signal?: AbortSignal): Promise<boolean> {
    this.requireAvailable(); this.owned.assertPane(paneId);
    try {
      await herdrCliAsync(["pane", "wait-output", paneId, "--match", match, "--timeout", String(timeoutMs)], { timeoutMs: timeoutMs + 5_000, signal });
      return true;
    } catch (error: any) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (/timeout|not_found|no_match/i.test(String(error?.message))) return false;
      throw error;
    }
  }

  /** Wait until the pane buffer contains `match`. */
  waitPaneOutput(paneId: string, match: string, timeoutMs = 8_000): boolean {
    this.requireAvailable();
    this.owned.assertPane(paneId);
    try {
      herdrCli(["pane", "wait-output", paneId, "--match", match, "--timeout", String(timeoutMs)], {
        timeoutMs: timeoutMs + 5_000,
      });
      return true;
    } catch (error: any) {
      if (/timeout|not_found|no_match/i.test(String(error?.message))) return false;
      throw error;
    }
  }

  /**
   * Run a command and retry until its completion marker is visible.
   *
   * Two measured hazards:
   *  - (D9) a freshly created tab's shell is not at its prompt yet, so an
   *    immediately typed command is silently dropped;
   *  - the shell *echoes* the typed command, so a naive marker matches the
   *    echo and reports a false positive. The marker is therefore written in
   *    split form (`SIG""MA_DONE0`) — the echo shows the split form, the
   *    command output shows the joined form, and only the joined form matches.
   */
  async runInPaneUntil(paneId: string, command: string, opts: { attempts?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<boolean> {
    const attempts = opts.attempts ?? 5;
    const timeoutMs = opts.timeoutMs ?? 6_000;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Operation aborted");
      const joined = `SIGMA_DONE${attempt}`;
      const probe = process.platform === "win32"
        ? `Write-Output ('SIG' + 'MA_DONE${attempt}')` : `echo SIG""MA_DONE${attempt}`;
      await this.runInPaneAsync(paneId, `${command}; ${probe}`, opts.signal);
      if (await this.waitPaneOutputAsync(paneId, joined, timeoutMs, opts.signal)) return true;
      if (attempt + 1 < attempts) await delay(700, undefined, { signal: opts.signal });
    }
    return false;
  }

  /** Plain-text pane buffer. Evidence only — see `readAgent` warning. */
  readPane(paneId: string, lines = 30, source = "visible"): string {
    this.requireAvailable();
    this.owned.assertPane(paneId);
    return herdrCliText(["pane", "read", paneId, "--source", source, "--lines", String(lines)]);
  }

  async readPaneAsync(paneId: string, lines = 30, source = "visible", signal?: AbortSignal): Promise<string> {
    this.requireAvailable(); this.owned.assertPane(paneId);
    return herdrCliTextAsync(["pane", "read", paneId, "--source", source, "--lines", String(lines)], { signal });
  }

  /** Reclaim a child tab created by an earlier process (registry-driven path). */
  adopt(paneId: string, tabId: string): void {
    this.owned.link(paneId, tabId);
  }

  /** Find a child tab by the exact label the runner gave it (read-only). */
  findTabByLabel(label: string, workspaceId?: string): TabInfo | undefined {
    return this.listTabs(workspaceId).find((tab) => tab.label === label);
  }

  async findTabByLabelAsync(label: string, workspaceId?: string): Promise<TabInfo | undefined> {
    return (await this.listTabsAsync(workspaceId)).find((tab) => tab.label === label);
  }

  async listTabsAsync(workspaceId?: string): Promise<TabInfo[]> {
    this.requireAvailable();
    const target = workspaceId ?? this.context.workspaceId;
    if (!target) return [];
    return (await herdrCliAsync(["tab", "list", "--workspace", target]))?.tabs ?? [];
  }

  async listAllTabsAsync(): Promise<TabInfo[]> {
    this.requireAvailable();
    return (await herdrCliAsync(["tab", "list"]))?.tabs ?? [];
  }

  /** Tabs currently present in a workspace — used by the stale-sweep and board. */
  listTabs(workspaceId?: string): TabInfo[] {
    this.requireAvailable();
    const target = workspaceId ?? this.context.workspaceId;
    if (!target) return [];
    return herdrCli(["tab", "list", "--workspace", target])?.tabs ?? [];
  }

  /**
   * The GLOBAL tab view: `tab list` WITHOUT `--workspace` (measured: the bare
   * listing spans every workspace, while `listTabs()` answers for one only).
   * The stale-claim sweep needs exactly this to decide "the tab really vanished
   * from herdr" — never substitute the workspace-scoped list, or a live tab in
   * another workspace loses its cross-process close fence (D20a). Note that a
   * SUCCESSFUL-BUT-EMPTY answer is possible (restart / workspace adoption not
   * finished), so callers must treat an empty list as unknown, not as "zero
   * tabs exist". Mutation calls (`closeTab`, `renameTab`, …) keep their
   * per-workspace semantics.
   */
  listAllTabs(): TabInfo[] {
    this.requireAvailable();
    return herdrCli(["tab", "list"])?.tabs ?? [];
  }

  /**
   * Report an agent state on a pane *on behalf of* the child (DESIGN-v2 §15 D21).
   *
   * Normally the child's own pi reports this through herdr's managed extension,
   * but the (now removed) `session-lineage` child extension called newSession() during
   * `session_start` to attach the parent link — measured, single-variable: with
   * that env set the pane never reports `working` again. Rather than drop the
   * lineage link, the parent (which owns the lifecycle anyway) reports state
   * directly. Payload mirrors herdr's own reporter exactly.
   */
  async reportAgentState(params: {
    paneId: string;
    state: "working" | "blocked" | "idle";
    message?: string;
    sessionPath?: string;
  }): Promise<void> {
    if (!this.available || !this.context.socketPath) return;
    const socket = new HerdrSocket(this.context.socketPath);
    try {
      await socket.connect();
      await socket.request("pane.report_agent", {
        pane_id: params.paneId,
        source: "herdr:pi",
        agent: "pi",
        state: params.state,
        message: params.message,
        seq: nextReportSeq(),
        ...(params.sessionPath ? { agent_session_path: params.sessionPath } : {}),
      }, 5_000);
    } catch {
      // The lamp is telemetry, never a reason to fail a child run.
    } finally {
      socket.close();
    }
  }

  /**
   * H5: publish **display-only** metadata on a pane — the waiting label a child
   * writes about itself (see `child/blocked-bridge.ts`). Delegates to the
   * module-level `reportPaneMetadata` so a child process, which has no `Herdr`
   * instance, can call the same code.
   */
  reportPaneMetadata(params: Omit<Parameters<typeof reportPaneMetadata>[0], "socketPath"> & { socketPath?: string }): Promise<boolean> {
    return reportPaneMetadata({ ...params, socketPath: params.socketPath ?? this.context.socketPath ?? "" });
  }

  notify(title: string, body?: string, sound: "none" | "done" | "request" = "none"): void {
    this.requireAvailable();
    const args = ["notification", "show", title, "--position", "top-right", "--sound", sound];
    if (body) args.push("--body", body);
    try {
      herdrCli(args);
    } catch {
      // Notifications are best-effort; never fail a task because of one.
    }
  }

  async notifyAsync(title: string, body?: string, sound: "none" | "done" | "request" = "none"): Promise<void> {
    if (!this.available) return;
    const args = ["notification", "show", title, "--position", "top-right", "--sound", sound];
    if (body) args.push("--body", body);
    try { await herdrCliAsync(args); } catch { /* best-effort telemetry */ }
  }
}

/**
 * One `pane.report_metadata` request, fire and forget.
 *
 * H5's fixed `state_labels.blocked` channel is the **only** channel that can
 * carry a blocked *reason* to the parent. Arbitrary sigma telemetry uses
 * `tokens`, whose keys merge independently instead of replacing that map.
 * Measured against the live server (`scripts/spike-blocked*.ts`, herdr 0.8.2 /
 * protocol 20; re-confirmed on herdr 0.9.0 / protocol 22 by
 * `npm run probe:blocked`):
 *  - `pane.report_agent`'s `message` never arrives: the delivered
 *    `pane.agent_status_changed` payload was exactly
 *    `{agent, agent_status, pane_id, workspace_id}`, and the bundled schema for
 *    that event has no `message` property at all;
 *  - `state_labels` written by a *child* process is accepted (`{"type":"ok"}`)
 *    and then shows up both on the parent's events and in `agent get` /
 *    `pane get`, which is what `pane-runner.ts` reads.
 *
 * Deliberately NOT `pane.report_agent`: a child that flips the herdr lifecycle
 * state and releases it produced `done` on 3 of 4 measured edges, and `done` is
 * terminal for the supervisor. Metadata cannot change state, so it cannot kill
 * anything. `source` mirrors the reporter's own id because that is the shape the
 * server accepted in the spike.
 */
export async function reportPaneMetadata(params: {
  paneId: string;
  socketPath?: string;
  source?: string;
  stateLabels?: Record<string, string>;
  clearStateLabels?: boolean;
  /** Arbitrary-key metadata; unlike `state_labels`, new keys are accepted. */
  tokens?: Record<string, string>;
  // Intentionally no `clearTokens` yet. The live CLI proves `--clear-token`
  // works, but not its JSON field name/shape; measure the socket request before
  // encoding it here rather than guessing `clear_tokens`.
  /**
   * `applies_to_source`: the scope a metadata write applies to. Defaults to the
   * write's own `source`, because `clear_state_labels` was measured to be a
   * no-op when unscoped (`npm run probe:blocked`) — a source-scoped removal is
   * the one semantic the wire schema still allows. Harmless when the server
   * ignores it; retirement is guaranteed by `ttl_ms` either way.
   */
  appliesToSource?: string;
  ttlMs?: number;
}): Promise<boolean> {
  const socketPath = params.socketPath ?? process.env.HERDR_SOCKET_PATH ?? "";
  const hasMetadata = params.stateLabels !== undefined || params.clearStateLabels === true || params.tokens !== undefined;
  if (!params.paneId || !socketPath || !hasMetadata) return false;
  const socket = new HerdrSocket(socketPath);
  try {
    await socket.connect();
    await socket.request("pane.report_metadata", {
      pane_id: params.paneId,
      source: params.source ?? "herdr:pi",
      seq: nextReportSeq(),
      ...(params.stateLabels ? { state_labels: params.stateLabels } : {}),
      ...(params.clearStateLabels ? { clear_state_labels: true } : {}),
      ...(params.tokens ? { tokens: params.tokens } : {}),
      applies_to_source: params.appliesToSource ?? params.source ?? "herdr:pi",
      ...(params.ttlMs ? { ttl_ms: params.ttlMs } : {}),
    }, 5_000);
    return true;
  } catch {
    // Pane metadata is telemetry, never a reason to fail a dialog or a turn.
    return false;
  } finally {
    socket.close();
  }
}

// ──────────────────────────────────────────────────────── socket + events ────

interface Pending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  socket?: net.Socket;
}

const MAX_RECONNECT_ATTEMPTS = 8 as const;

/**
 * Windows herdr exposes its API socket as a named pipe whose pipe name is the
 * full filesystem-style socket path (`\\.\pipe\C:\Users\...\herdr.sock`).
 * Node's net module requires the `\\.\pipe\` namespace prefix on Windows;
 * handing it the bare path fails with ENOTSOCK, which silently disabled the
 * child generation heartbeat, blocked labels and subscription wakeups. Keep
 * POSIX paths and already-namespaced pipes untouched so this is idempotent.
 */
export function connectableHerdrSocketPath(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return socketPath;
  if (socketPath.startsWith("\\\\.\\pipe\\") || socketPath.startsWith("\\\\?\\pipe\\")) return socketPath;
  return `\\\\.\\pipe\\${socketPath.replace(/^\\\\\?\\/, "")}`;
}

/**
 * NDJSON client. A subscribed connection is an event-only stream in real
 * Herdr; authoritative reads use separate clients or CLI calls.
 *
 * Measured gotchas encoded here (DESIGN-v2 §14 修正①②⑨⑩):
 *  - the `pane_id` field inside a subscription is **accepted but not enforced**;
 *    on connect the server drains a backlog containing other sessions'
 *    `pane_exited` and previously closed `tab_closed` events. Therefore every
 *    event is filtered in-process against an explicit watch list, and
 *    destructive events must be re-confirmed with `Herdr.isPaneLive()`.
 *  - event names are inconsistent (`pane.agent_status_changed` arrives dotted,
 *    `pane_exited` / `tab_closed` underscored) → canonicalized on entry.
 *  - error replies may carry a **derived** request id
 *    (`sub2` → `sub2:sub:0:probe`), so id matching is by exact-or-prefix;
 *    without this a failed subscription would never resolve and the caller
 *    would hang until its own timeout.
 */
export class HerdrSocket extends EventEmitter {
  private readonly socketPath: string;
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private connectingSocket: net.Socket | null = null;
  private decoder = new StringDecoder("utf8");
  private everConnected = false;
  private buffer = "";
  private seq = 0;
  private nextRequestId = 0;
  private readonly pending = new Map<string, Pending>();
  /** Highest state_change_seq seen per pane; secondary guard where seq exists. */
  private readonly lastSeq = new Map<string, number>();
  /** The only real replay guard: surfaces this client explicitly cares about. */
  private readonly watchedPanes = new Set<string>();
  private readonly watchedTabs = new Set<string>();
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1_000;
  private reconnectAttempts = 0;
  private readonly subscriptions: Subscription[] = [];
  private subscriptionVersion = 0;
  private subscribedVersion = -1;
  private subscribedSocket: net.Socket | null = null;
  private subscriptionReply: any;
  private subscriptionUpdate: Promise<unknown> = Promise.resolve();

  constructor(socketPath: string = process.env.HERDR_SOCKET_PATH ?? "") {
    super();
    this.setMaxListeners(64);
    if (!socketPath) throw new HerdrError("HERDR_SOCKET_PATH is unset", "unavailable");
    this.socketPath = connectableHerdrSocketPath(socketPath);
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new HerdrError("herdr socket is closed", "socket_closed"));
    if (this.connecting) return this.connecting;
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    const work = new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      this.connectingSocket = socket;
      const cleanup = () => {
        socket.removeListener("error", onConnectError);
        socket.removeListener("close", onEarlyClose);
      };
      const onConnectError = (error: Error) => {
        cleanup();
        socket.destroy();
        reject(new HerdrError(`herdr socket connect failed: ${error.message}`, "connect_failed"));
      };
      const onEarlyClose = () => {
        cleanup();
        reject(new HerdrError("herdr socket closed during connect", "socket_closed"));
      };
      socket.once("error", onConnectError);
      socket.once("close", onEarlyClose);
      socket.once("connect", () => {
        cleanup();
        if (this.closed) { socket.destroy(); reject(new HerdrError("herdr socket was closed during connect", "socket_closed")); return; }
        this.socket = socket;
        this.buffer = "";
        this.decoder = new StringDecoder("utf8");
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        socket.on("data", (chunk) => { if (this.socket === socket) this.consume(chunk as Buffer); });
        socket.on("error", (error) => { if (this.socket === socket) this.emit("socket_error", error); });
        socket.on("close", () => this.handleClose(socket));
        const restoreSubscriptions = this.everConnected;
        this.everConnected = true;
        const ready = this.subscriptions.length
          ? this.sendSubscriptions(socket)
          : Promise.resolve();
        void ready.then(() => {
          if (this.closed || this.socket !== socket || socket.destroyed) {
            reject(new HerdrError("herdr socket closed before subscriptions were restored", "socket_closed"));
            return;
          }
          // A TCP connection is not recovery: only reset the retry budget once
          // the subscription acknowledgement proves the event stream is ready.
          this.reconnectAttempts = 0;
          this.reconnectDelayMs = 1_000;
          resolve();
          if (restoreSubscriptions) this.emit("reconnected");
        }, (error) => {
          socket.destroy();
          reject(error);
        });
      });
    });
    const connecting = work.finally(() => {
      if (this.connecting === connecting) { this.connecting = null; this.connectingSocket = null; }
    });
    this.connecting = connecting;
    return connecting;
  }

  private consume(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf("\n");
      if (line) this.ingestLine(line);
    }
  }

  /**
   * Feed one NDJSON line into the decoder. Public seam so the replay/filter
   * semantics (the part that cannot be reproduced on demand against a live
   * server) can be unit-tested deterministically.
   */
  ingestLine(line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit("protocol_error", line.slice(0, 200));
      return;
    }
    this.dispatch(message);
  }

  private dispatch(message: any): void {
    if (typeof message.id === "string") {
      // Error replies can carry a derived id ("key:sub:0:probe"), so match by
      // exact key first, then by `key:` prefix.
      let key = this.pending.has(message.id) ? message.id : null;
      if (!key) {
        for (const candidate of this.pending.keys()) {
          if (message.id.startsWith(`${candidate}:`)) {
            key = candidate;
            break;
          }
        }
      }
      if (key) {
        const pending = this.pending.get(key)!;
        this.pending.delete(key);
        clearTimeout(pending.timer);
        if (message.error) {
          pending.reject(
            new HerdrError(
              `${message.error.message ?? "herdr error"} [${message.error.code ?? "unknown"}]`,
              String(message.error.code ?? "unknown"),
            ),
          );
        } else {
          pending.resolve(message.result ?? message);
        }
        return;
      }
    }

    if (!(message.event && message.data)) return;
    const event: HerdrEvent = {
      event: canonicalEventName(String(message.event)),
      rawEvent: String(message.event),
      data: message.data,
    };

    // Primary guard: anything not on the watch list is backlog replay from
    // another session/tab and must never reach task logic. Events carrying
    // neither a pane nor a tab reference are equally unactionable.
    const paneId: string | undefined = event.data?.pane_id;
    const tabId: string | undefined = event.data?.tab_id;
    const relevant = paneId ? this.watchedPanes.has(paneId) : tabId ? this.watchedTabs.has(tabId) : false;
    if (!relevant) {
      this.emit("ignored_event", event);
      return;
    }

    if (paneId && typeof event.data?.state_change_seq === "number") {
      const seen = this.lastSeq.get(paneId) ?? -1;
      if (event.data.state_change_seq <= seen) {
        this.emit("stale_event", event);
        return;
      }
      this.lastSeq.set(paneId, event.data.state_change_seq);
    }
    this.emit("event", event);
    this.emit(event.event, event.data);
  }

  /**
   * Register interest. Watch *before* the child can produce its first event,
   * and unwatch only after the pane has been confirmed gone.
   */
  watch(paneId: string, tabId?: string): string {
    this.watchedPanes.add(paneId);
    if (tabId) this.watchedTabs.add(tabId);
    return paneId;
  }

  unwatch(paneId: string, tabId?: string): void {
    this.watchedPanes.delete(paneId);
    if (tabId) this.watchedTabs.delete(tabId);
    this.lastSeq.delete(paneId);
  }

  isWatched(paneId: string): boolean {
    return this.watchedPanes.has(paneId);
  }

  /**
   * Track the authoritative seq for a pane so events queued before we started
   * watching are dropped instead of misread as "the child died". Only effective
   * for event families that actually carry `state_change_seq` (measured:
   * `pane_agent_status_changed` does not) — the watch list is the real guard.
   */
  prime(paneId: string, stateChangeSeq: number | undefined): void {
    if (typeof stateChangeSeq === "number") this.lastSeq.set(paneId, stateChangeSeq);
    else this.lastSeq.delete(paneId);
  }

  subscribe(subscriptions: Subscription[]): Promise<any> {
    for (const subscription of subscriptions) {
      if (!this.subscriptions.some((existing) => existing.type === subscription.type && existing.pane_id === subscription.pane_id)) {
        this.subscriptions.push({ ...subscription });
        this.subscriptionVersion++;
      }
    }
    const work = this.subscriptionUpdate.then(async () => {
      await this.connect();
      if (this.subscribedSocket === this.socket && this.subscribedVersion === this.subscriptionVersion) return this.subscriptionReply;
      if (this.subscribedSocket === this.socket) {
        // Real Herdr turns this connection into an event-only stream. Sending
        // a second subscribe (or any RPC) closes it, so update the union on a
        // fresh transport, not by issuing a second command to the stream.
        this.socket!.destroy();
        await this.connect();
      } else {
        await this.sendSubscriptions(this.socket!);
      }
      return this.subscriptionReply;
    });
    this.subscriptionUpdate = work.catch(() => {});
    return work;
  }

  private sendSubscriptions(socket: net.Socket): Promise<any> {
    this.subscribedSocket = socket;
    this.subscribedVersion = this.subscriptionVersion;
    return this.request("events.subscribe", { subscriptions: this.subscriptions.map((subscription) => ({ ...subscription })) })
      .then((reply) => { if (this.socket === socket) this.subscriptionReply = reply; return reply; })
      .catch((error) => { socket.destroy(); throw error; });
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<any> {
    const id = `sigma:${++this.nextRequestId}:${(this.seq = (this.seq + 1) % 1e6)}`;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new HerdrError("herdr socket is closed", "socket_closed"));
        return;
      }
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        this.connect()
          .then(() => this.request(method, params, timeoutMs))
          .then(resolve, reject);
        return;
      }
      if (this.subscribedSocket === socket && method !== "events.subscribe") {
        reject(new HerdrError("herdr subscription connections are event-only; use a separate client for RPC", "event_stream_only"));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HerdrError(`${method} timed out after ${timeoutMs}ms`, "request_timeout"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, socket });
      socket.write(`${payload}\n`, (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new HerdrError(`socket write failed: ${error.message}`, "write_failed"));
        }
      });
    });
  }

  private handleClose(socket: net.Socket): void {
    // A destroyed connection can deliver close after its replacement opened.
    // Its late events cannot reject the replacement's requests or schedule dials.
    for (const [id, pending] of this.pending) {
      if (pending.socket !== socket) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new HerdrError("herdr socket closed", "socket_closed"));
    }
    if (this.socket !== socket) return;
    this.socket = null;
    this.buffer = "";
    this.decoder = new StringDecoder("utf8");
    if (this.closed) return;
    this.emit("disconnected");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    // Exponential backoff with a hard cap: a permanently dead server must not
    // turn into an infinite 2s retry loop. After giving up, callers fall back
    // to CLI polling (`Herdr.snapshot`) — degraded but never silent.
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.emit("reconnect_gave_up", this.reconnectAttempts);
      return;
    }
    this.reconnectAttempts += 1;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || (this.socket && !this.socket.destroyed)) return;
      this.connect().catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HerdrError("herdr socket closed", "socket_closed"));
    }
    this.pending.clear();
    this.socket?.destroy();
    this.connectingSocket?.destroy();
    this.socket = null;
    this.buffer = "";
    this.decoder = new StringDecoder("utf8");
  }
}

// ─────────────────────────────────────────────────────────── naming rules ────

/** herdr agent names: `[a-z][a-z0-9_-]{0,31}`, unique among live agents. */
/** herdr keeps only the newest seq per pane, so ours must never go backwards. */
let reportSeq = Date.now() * 1000;

export function nextReportSeq(): number {
  reportSeq += 1;
  return reportSeq;
}

/**
 * The cross-process half of the tab fence, stated once: a tab whose persisted
 * claim is held by *another live* pid belongs to a different parent session,
 * and closing it would kill that session's child. Used by `Herdr.closeTab` and
 * by `closeTabViaCli`, because `owned.assertTab()` is only an in-memory claim
 * any process can hand itself for any id it has just listed.
 */
function assertTabNotForeignOwned(tabId: string): void {
  const claim = readTabClaim(tabId);
  if (classifyClaim(claim) === "owned-live") {
    throw new HerdrError(
      `refused to close ${tabId}: its claim is held by live pid ${claim?.pid} (another parent owns this surface)`,
      "owned_by_other_parent",
    );
  }
}

/** Run a `tab close` and swallow only the not-found verdict (idempotent close). */
function closeTabCli(run: () => any): Promise<void> | void {
  let result: any;
  try {
    result = run();
  } catch (error) {
    if (!isHerdrNotFoundError(error)) throw error;
    return;
  }
  if (result && typeof result.then === "function") {
    return result.then(undefined, (error: unknown) => {
      if (!isHerdrNotFoundError(error)) throw error;
    });
  }
}

/**
 * Sanctioned way for a *different* process to close a tab it did not create —
 * a verify/probe script reclaiming a tab its own runner owns. The in-memory
 * `owned` fence cannot express that (this process never created the tab), so
 * those scripts reached for `execFileSync("herdr", ["tab", "close", …])` — which
 * also walks straight past the cross-process claim check. This helper keeps the
 * one thing that matters: a claim held live by another pid is not ours to close.
 */
export function closeTabViaCli(tabId: string): void {
  assertTabNotForeignOwned(tabId);
  // Idempotent like Herdr.closeTab: a tab herdr no longer has is already closed.
  closeTabCli(() => herdrCli(["tab", "close", tabId]));
}

export function toAgentName(...parts: string[]): string {
  const flattened = parts
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+/g, "")
    .replace(/-+/g, "-");
  const normalized = /^[a-z]/.test(flattened) ? flattened : `s-${flattened}`;
  return normalized.slice(0, 32).replace(/-+$/g, "");
}

/** Pane/tab label: `σ explorer·fs1a`, `✓ fixer·pl9d`. Display only. */
export function toPaneLabel(role: string, name: string, mark = "σ"): string {
  const base = `${mark} ${role}·${name}`;
  return base.length > 48 ? `${base.slice(0, 45)}…` : base;
}

/**
 * A blocked label that carries a routing kind for DESIGN-v2 §9. Kept on one
 * line and length-capped because it travels through herdr state messages.
 */
export function encodeBlockedLabel(kind: string, summary: string): string {
  const single = summary.replace(/\s*\n\s*/g, " ").trim();
  return `${kind} ${single}`.slice(0, 200);
}

export function decodeBlockedLabel(label: string | undefined | null): {
  kind: string | null;
  text: string;
} {
  if (!label) return { kind: null, text: "" };
  const match = /^(sigma:[a-z]+)\s+([\s\S]*)$/.exec(label.trim());
  return match ? { kind: match[1], text: match[2] } : { kind: null, text: label };
}
