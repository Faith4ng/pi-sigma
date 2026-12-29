import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  matchesKey,
  truncateToWidth,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, relative, resolve } from "node:path";
import {
  descendantsOf, flattenForest, getCachedSessionForest, invalidateSessionIndex,
  linkSessionRows, loadSessionForest, relatedSessionPaths, searchForest, sessionFileMatches, type SessionForest, type SessionRow,
} from "./session-index.ts";
import { isActiveTask, isRowVisibleInCurrentScope, statusIcon } from "./live-policy.ts";
import { openLiveViewer } from "./live-viewer.ts";
import { hoistPinnedRows, loadSessionPins, saveSessionPins, withPin, withoutPin } from "./session-pins.ts";
import type { TaskManager } from "./task-manager.ts";
import type { TaskRecord } from "./types.ts";
import { attemptLabel, indexSessionAttempts, type SessionAttemptIndex } from "./session-attempts.ts";
import { executableOnPath } from "../../sigma/command.ts";
import { FileLease } from "../../sigma/file-lease.ts";
import { Herdr } from "../../sigma/herdr.ts";
import { canonicalExistingAncestor } from "../../sigma/path-policy.ts";
import { releaseTranscriptOwner } from "./pane-runner.ts";

const execFileAsync = promisify(execFile);
const TASK_REFRESH_MS = 5_000;
const SESSION_RESCAN_MS = 30_000;

function sessionTitle(row: SessionRow): string {
  const label = attemptLabel(row.attempt);
  return label ? `${label} ${row.title}` : row.title;
}

function liveTask(row: SessionRow): TaskRecord | undefined {
  const task = row.managedTask;
  if (!task || !isActiveTask(task.status)) return;
  // The manager can move on to a retry while this picker is still open.
  // Recheck the current attempt, even when displaying an older cached row.
  const latest = task.attempts?.at(-1);
  if (latest && (latest.sessionId !== row.id || !isActiveTask(latest.status))) return;
  return task;
}

export interface SessionPickerResult {
  kind: "select" | "live" | "cancel";
  path?: string;
  taskId?: string;
}

interface SessionPickerOptions {
  cwd: string;
  currentSessionPath?: string;
  loadCached?: () => SessionForest | undefined;
  load: (publishPreview?: (forest: SessionForest) => void) => Promise<SessionForest>;
  verifyRow?: (row: SessionRow) => Promise<boolean>;
  rename: (row: SessionRow, name: string) => Promise<void>;
  renameInput?: (row: SessionRow) => Promise<string | undefined>;
  deleteGroup: (rows: SessionRow[]) => Promise<string[]>;
  done: (result: SessionPickerResult) => void;
  pins?: {
    ids: ReadonlySet<string>;
    toggle: (row: SessionRow, next: boolean) => Promise<void>;
  };
}

interface VisibleRow {
  row: SessionRow;
  depth: number;
  current: boolean;
  foldedChildren?: number;
}

/** A native-looking session picker with explicit collapsible parent/child rows. */
export class SigmaSessionPicker implements Component, Focusable {
  private readonly options: SessionPickerOptions;
  private readonly input = new Input();
  private readonly keybindings: KeybindingsManager;
  private readonly theme: any;
  private readonly requestRender: () => void;
  private forest: SessionForest = { roots: [], rows: [] };
  private visible: VisibleRow[] = [];
  private rowColumns = { current: false, pin: false, fold: false, status: false };
  private selectedIndex = 0;
  private pinned = new Set<string>();
  private currentSession?: SessionRow;
  private readonly collapsed = new Set<string>();
  private readonly manualFolds = new Map<string, boolean>();
  private searchCollapsed = new Set<string>();
  private activeSearchQuery = "";
  private pendingDeleteGroup: SessionRow[] | undefined;
  private scope: "all" | "current" = "current";
  private sortMode: "threaded" | "recent" = "threaded";
  private namedOnly = false;
  private showPath = false;
  private loading = true;
  private preview?: "cached" | "partial";
  private busy = false;
  private refreshing = false;
  private disposed = false;
  private nextDiskScan = 0;
  private mutationVersion = 0;
  private refreshTimer: NodeJS.Timeout | undefined;
  private _focused = false;

  constructor(options: SessionPickerOptions, theme: any, keybindings: KeybindingsManager, tui: { requestRender: () => void }) {
    this.options = options;
    this.theme = theme;
    this.keybindings = keybindings;
    this.requestRender = tui.requestRender;
    this.pinned = new Set(options.pins?.ids);
    this.input.onSubmit = () => void this.selectCurrent().catch(() => this.requestRender());
    this.input.onEscape = () => options.done({ kind: "cancel" });
    const cached = options.loadCached?.();
    if (cached?.rows.length) {
      this.preview = "cached";
      this.replaceForest(cached);
    }
    this.refreshTimer = setInterval(() => void this.refresh(), TASK_REFRESH_MS);
    this.refreshTimer.unref();
    void this.refresh();
  }

  private get pinEnabled(): boolean {
    return Boolean(this.options.pins);
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  invalidate(): void {
    this.input.invalidate();
  }

  handleInput(data: string): void {
    if (this.pendingDeleteGroup) {
      if (this.keybindings.matches(data, "tui.select.confirm")) {
        const group = this.pendingDeleteGroup;
        this.pendingDeleteGroup = undefined;
        void this.executeDeleteGroup(group).catch(() => this.requestRender());
      } else if (this.keybindings.matches(data, "tui.select.cancel")) {
        this.pendingDeleteGroup = undefined;
        this.requestRender();
      }
      return;
    }
    if (this.busy) return;
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.move(-1);
    } else if (this.keybindings.matches(data, "tui.select.down")) {
      this.move(1);
    } else if (this.keybindings.matches(data, "tui.select.confirm")) {
      void this.selectCurrent().catch(() => this.requestRender());
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.options.done({ kind: "cancel" });
    } else if (matchesKey(data, "left")) {
      this.foldCurrent(true);
    } else if (matchesKey(data, "right")) {
      this.foldCurrent(false);
    } else if (matchesKey(data, "space")) {
      this.foldCurrent();
    } else if (matchesKey(data, "tab") || matchesKey(data, "ctrl+i")) {
      // Legacy terminals report Ctrl+I as the 0x09 Tab byte, so "tab" already
      // covers it. A terminal that negotiated the Kitty keyboard protocol or
      // modifyOtherKeys sends a distinct Ctrl+I, which would otherwise fall
      // through into the search field. Bind both spellings.
      this.scope = this.scope === "all" ? "current" : "all";
      this.rebuild();
    } else if (matchesKey(data, "ctrl+s")) {
      this.sortMode = this.sortMode === "threaded" ? "recent" : "threaded";
      this.rebuild();
    } else if (matchesKey(data, "ctrl+n")) {
      this.namedOnly = !this.namedOnly;
      this.rebuild();
    } else if (matchesKey(data, "ctrl+p")) {
      this.showPath = !this.showPath;
      this.rebuild();
    } else if (matchesKey(data, "ctrl+r")) {
      void this.renameCurrent().catch(() => this.requestRender());
    } else if (this.pinEnabled && matchesKey(data, "ctrl+t")) {
      void this.togglePin();
    } else if (matchesKey(data, "ctrl+d")) {
      void this.deleteCurrentGroup();
    } else {
      this.input.handleInput(data);
      this.rebuild();
    }
  }

  render(width: number): string[] {
    const border = (text: string) => this.theme.fg("border", text);
    const accent = (text: string) => this.theme.fg("accent", text);
    const muted = (text: string) => this.theme.fg("muted", text);
    const lines: string[] = [
      border("─".repeat(Math.max(1, width))),
      accent("Pi Sigma Sessions"),
      muted(`Scope: ${this.scope === "all" ? "All sessions" : "Current folder"} · Sort: ${this.sortMode} · ${this.namedOnly ? "Named only" : "All names"}`),
      `Search: ${this.input.render(Math.max(1, width - 8))[0] ?? ""}`,
      "",
    ];

    if (this.loading) lines.push(muted("Loading sessions…"));
    else if (this.visible.length === 0) lines.push(muted(this.preview ? "No matches in preview" : "No matching sessions"));
    else {
      const maxVisible = Math.max(5, width > 100 ? 18 : 12);
      const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.visible.length - maxVisible));
      const end = Math.min(this.visible.length, start + maxVisible);
      for (let index = start; index < end; index += 1) {
        const item = this.visible[index];
        lines.push(this.renderRow(item, index === this.selectedIndex));
      }
      if (start > 0 || end < this.visible.length) {
        lines.push(muted(`  (${this.selectedIndex + 1}/${this.visible.length})`));
      }
    }

    lines.push("", muted(`↑/↓ move · ←/→ fold · Space toggle · ${this.preview ? "" : "Enter resume/live · "}Tab/Ctrl+I scope · type to search`));
    if (this.preview) {
      lines.push(muted(this.preview === "partial"
        ? "Partial index · More sessions loading; search is incomplete · Esc cancel"
        : "Cached preview · Session actions available after refresh · Esc cancel"));
    } else if (this.pendingDeleteGroup) {
      lines.push(this.theme.fg("warning", `Delete ${this.pendingDeleteGroup.length} session${this.pendingDeleteGroup.length === 1 ? "" : "s"} group? Enter confirm · Esc cancel`));
    } else {
      lines.push(muted(`Ctrl+S sort · Ctrl+N named · Ctrl+P path · Ctrl+R rename · ${this.pinEnabled ? "Ctrl+T pin · " : ""}Ctrl+D delete group · Esc cancel`));
    }
    lines.push(border("─".repeat(Math.max(1, width))));
    return lines.map((line) => truncateToWidth(line, width));
  }

  private async refresh(): Promise<void> {
    if (this.disposed || this.busy || this.pendingDeleteGroup) return;
    let ownsScan = false;
    try {
      // Apply task status to the last disk snapshot while the index is unchanged
      // or a rescan is in flight. A local invalidation forces a rescan sooner.
      if (!this.preview && !this.loading && (this.refreshing || Date.now() < this.nextDiskScan)) {
        const updated = this.options.loadCached?.();
        if (updated) {
          this.replaceForest(updated);
          this.requestRender();
          return;
        }
      }
      if (this.refreshing) return;
      this.refreshing = ownsScan = true;
      const mutationVersion = this.mutationVersion;
      const forest = await this.options.load(this.loading ? (partial) => {
        if (this.disposed || mutationVersion !== this.mutationVersion || !partial.rows.length) return;
        this.preview = "partial";
        this.replaceForest(partial);
        this.requestRender();
      } : undefined);
      if (this.disposed || mutationVersion !== this.mutationVersion) return;
      this.replaceForest(forest);
      this.preview = undefined;
      this.nextDiskScan = Date.now() + SESSION_RESCAN_MS;
      this.requestRender();
    } catch {
      if (this.disposed) return;
      this.loading = false;
      this.rebuild();
      this.requestRender();
    } finally {
      if (ownsScan) this.refreshing = false;
    }
  }

  private replaceForest(forest: SessionForest): void {
    // Read selection at publication time; the user may have moved during I/O.
    const selectedPath = this.current()?.resolvedPath;
    this.forest = forest;
    this.loading = false;
    // A partial or cached index can be missing the current branch. Recompute
    // defaults when links change, keeping explicit folds from this picker.
    const currentPath = this.options.currentSessionPath;
    this.currentSession = currentPath ? forest.rows.find((row) => relative(row.path, currentPath) === "") : undefined;
    const openBranch = this.currentSession && relatedSessionPaths(forest, [this.currentSession], "ancestors");
    const paths = new Set<string>();
    this.collapsed.clear();
    for (const row of forest.rows) {
      const path = row.resolvedPath;
      paths.add(path);
      if (row.children.length && (this.manualFolds.get(path) ?? !openBranch?.has(path))) {
        this.collapsed.add(path);
      }
    }
    for (const path of this.manualFolds.keys()) {
      if (!paths.has(path)) this.manualFolds.delete(path);
    }
    for (const path of this.searchCollapsed) {
      if (!paths.has(path)) this.searchCollapsed.delete(path);
    }
    this.rebuild();
    if (selectedPath) {
      const nextIndex = this.visible.findIndex((item) => item.row.resolvedPath === selectedPath);
      if (nextIndex >= 0) this.selectedIndex = nextIndex;
    }
  }

  private rebuild(): void {
    const query = this.input.getValue();
    let rows: SessionRow[];
    let tree: boolean;
    let included: ReadonlySet<string> | undefined;
    if (query.trim()) {
      const normalizedQuery = query.trim().toLowerCase();
      if (normalizedQuery !== this.activeSearchQuery) {
        this.activeSearchQuery = normalizedQuery;
        this.searchCollapsed.clear();
      }
      rows = searchForest(this.forest, query, this.searchCollapsed);
      tree = true;
    } else {
      this.activeSearchQuery = "";
      this.searchCollapsed.clear();
      tree = this.sortMode === "threaded";
      // A new parent has no ledger entries for older threads. Keep their
      // linked workspaces visible without granting access to live task actions.
      const matches = this.scope === "current"
        ? this.forest.rows.filter((row) => isRowVisibleInCurrentScope(row, this.options.cwd))
        : undefined;
      included = matches && relatedSessionPaths(this.forest, matches, tree ? "both" : "descendants");
      rows = tree
        ? flattenForest(this.forest, this.collapsed, included)
        : this.forest.rows.filter((row) => !included || included.has(row.resolvedPath)).sort(sortModified);
    }
    rows = this.namedOnly ? rows.filter((row) => Boolean(row.name || row.managedTask)) : rows;
    const depths = tree ? depthByPath(this.forest) : undefined;
    const hoisted = this.pinned.size > 0 ? hoistPinnedRows(rows, depths, this.pinned) : rows;
    this.visible = hoisted.map((row) => ({
      row,
      depth: depths?.get(row.resolvedPath) ?? 0,
      current: row === this.currentSession,
      foldedChildren: tree && !this.activeSearchQuery && !this.namedOnly && this.collapsed.has(row.resolvedPath)
        ? row.children.filter((child) => !included || included.has(child.resolvedPath)).length
        : undefined,
    }));
    // Base the columns on all matching rows, so scrolling does not shift titles.
    this.rowColumns = {
      current: this.visible.some((item) => item.current),
      pin: this.pinEnabled && rows.some((row) => this.pinned.has(row.id)),
      fold: tree && rows.some((row) => row.children.length > 0),
      status: rows.some((row) => Boolean(row.attempt || row.managedTask)),
    };
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.visible.length - 1));
  }

  private renderRow(item: VisibleRow, selected: boolean): string {
    const row = item.row;
    const current = markerColumn(this.rowColumns.current, item.current ? "*" : undefined);
    const pin = markerColumn(this.rowColumns.pin, this.pinned.has(row.id) ? "★" : undefined);
    const indent = "  ".repeat(item.depth);
    const foldIcon = row.children.length > 0 ? (this.activeCollapseSet().has(row.resolvedPath) ? "▸" : "▾") : undefined;
    const fold = markerColumn(this.rowColumns.fold, foldIcon);
    const state = row.attempt?.status ?? row.managedTask?.status;
    const status = markerColumn(this.rowColumns.status, state ? statusIcon(state) : undefined);
    const primary = `${current}${pin}${indent}${fold}${status}${collapseWhitespace(sessionTitle(row))}`;
    const secondary = this.showPath ? row.path : `${row.cwd || basename(row.path)} · ${formatDate(row.modified)} · ${row.messageCount} msg`;
    const line = selected ? this.theme.fg("accent", `› ${primary}`) : `  ${primary}`;
    const count = item.foldedChildren;
    const summary = count ? `· ${count} ${count === 1 ? "child" : "children"} · ` : "";
    return `${line} ${this.theme.fg("muted", summary + secondary)}`;
  }

  private move(delta: number): void {
    if (this.visible.length === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + this.visible.length) % this.visible.length;
  }

  private current(): SessionRow | undefined {
    return this.visible[this.selectedIndex]?.row;
  }

  private async selectCurrent(): Promise<void> {
    // Preview paths and their descendants have not been revalidated yet.
    if (this.preview || this.busy || this.disposed) return;
    const row = this.current();
    if (!row) return;
    if (this.options.verifyRow) {
      this.busy = true;
      try {
        if (!await this.options.verifyRow(row) || this.disposed) return;
      } finally { this.busy = false; }
    }
    const live = liveTask(row);
    if (live) {
      this.options.done({ kind: "live", taskId: live.taskId });
      return;
    }
    this.options.done({ kind: "select", path: row.path });
  }

  private foldCurrent(fold?: boolean): void {
    const row = this.current();
    if (!row?.children.length) return;
    const path = row.resolvedPath;
    const collapsed = this.activeCollapseSet();
    const next = fold ?? !collapsed.has(path);
    if (!this.activeSearchQuery) this.manualFolds.set(path, next);
    if (next) collapsed.add(path);
    else collapsed.delete(path);
    this.rebuild();
  }

  private activeCollapseSet(): Set<string> {
    return this.activeSearchQuery ? this.searchCollapsed : this.collapsed;
  }

  private async togglePin(): Promise<void> {
    if (this.preview) return;
    const row = this.current();
    if (!row || !this.options.pins) return;
    const previous = new Set(this.pinned);
    const next = !this.pinned.has(row.id);
    this.busy = true;
    try {
      if (this.options.verifyRow && !await this.options.verifyRow(row)) return;
      if (this.disposed) return;
      if (next) this.pinned.add(row.id);
      else this.pinned.delete(row.id);
      this.rebuild();
      const nextIndex = this.visible.findIndex((item) => item.row.resolvedPath === row.resolvedPath);
      if (nextIndex >= 0) this.selectedIndex = nextIndex;
      this.requestRender();
      await this.options.pins.toggle(row, next);
    } catch {
      this.pinned = previous;
      this.rebuild();
      this.requestRender();
    } finally {
      this.busy = false;
    }
  }

  private async renameCurrent(): Promise<void> {
    if (this.preview) return;
    const row = this.current();
    if (!row) return;
    this.busy = true;
    try {
      const next = await this.options.renameInput?.(row);
      if (next?.trim()) {
        if (this.options.verifyRow && !await this.options.verifyRow(row)) return;
        if (this.disposed) return;
        const name = next.trim();
        await this.options.rename(row, name);
        this.mutationVersion += 1;
        row.name = name;
        if (!row.managedTask) row.title = name;
        this.rebuild();
        this.requestRender();
      }
    } finally {
      this.busy = false;
    }
  }

  private async deleteCurrentGroup(): Promise<void> {
    if (this.preview) return;
    const row = this.current();
    if (!row) return;
    if (this.options.currentSessionPath && canonicalExistingAncestor(this.options.currentSessionPath) === canonicalExistingAncestor(row.path)) return;
    const group = descendantsOf(this.forest, row.path);
    if (group.length === 0) return;
    this.pendingDeleteGroup = group;
    this.requestRender();
  }

  private async executeDeleteGroup(group: SessionRow[]): Promise<void> {
    this.busy = true;
    try {
      const deletedPaths = await this.options.deleteGroup(group);
      if (deletedPaths.length > 0) {
        this.mutationVersion += 1;
        this.removeDeletedRows(deletedPaths);
      } else {
        const updated = this.options.loadCached?.();
        if (updated) this.replaceForest(updated);
      }
    } finally {
      this.busy = false;
      this.requestRender();
    }
  }

  private removeDeletedRows(paths: readonly string[]): void {
    const deleted = new Set(paths.map((path) => resolve(path)));
    const rows = this.forest.rows.filter((row) => !deleted.has(resolve(row.path)));
    this.replaceForest(linkSessionRows(rows));
  }
}

export async function openSessionPicker(
  ctx: ExtensionCommandContext,
  taskManager: TaskManager,
  options: { enablePins?: boolean; openTuiExtension?: string; loadHistory?: () => readonly TaskRecord[] } = {},
): Promise<void> {
  // ReadonlySessionManager intentionally omits this convenience method from
  // its public type, although the concrete SessionManager exposes it.
  const sessionManager = ctx.sessionManager as typeof ctx.sessionManager & {
    usesDefaultSessionDir?: () => boolean;
  };
  const currentSessionDir = sessionManager.getSessionDir();
  const sessionDir = sessionManager.usesDefaultSessionDir?.() === false ? currentSessionDir : undefined;
  let history: SessionAttemptIndex | undefined;
  let historyWarning = false;
  const refreshHistory = () => {
    if (!options.loadHistory) return;
    try {
      history = indexSessionAttempts(options.loadHistory());
      historyWarning = false;
    } catch {
      // Keep the native session tree and the current parent's live actions usable.
      history = undefined;
      if (!historyWarning) ctx.ui.notify("Attempt history unavailable. Showing native sessions and current tasks.", "warning");
      historyWarning = true;
    }
  };
  let pins: SessionPickerOptions["pins"];
  if (options.enablePins) {
    const loaded = loadSessionPins();
    for (const warning of loaded.warnings) ctx.ui.notify(warning, "warning");
    const ids = new Set(loaded.pins.map((pin) => pin.id));
    pins = {
      ids,
      toggle: async (row: SessionRow, next: boolean) => {
        const current = loadSessionPins();
        const updated = next
          ? withPin(current.pins, { id: row.id, path: row.path, title: row.title, pinnedAt: new Date().toISOString() })
          : withoutPin(current.pins, row.id);
        try {
          saveSessionPins(updated);
        } catch (error) {
          ctx.ui.notify(`Pi Sigma session pin could not be saved (${error instanceof Error ? error.message : String(error)}); keeping the previous pin list.`, "error");
          throw error;
        }
        ids.clear();
        for (const pin of updated) ids.add(pin.id);
      },
    };
  }
  if (!ctx.hasUI || ctx.mode !== "tui") {
    refreshHistory();
    const forest = await loadSessionForest(taskManager.list(), sessionDir, undefined, history);
    const rows = pins ? hoistPinnedRows(forest.rows, undefined, pins.ids) : forest.rows;
    const label = (row: SessionRow): string => `${pins?.ids.has(row.id) ? "★ " : ""}${sessionTitle(row)}`;
    const choice = await ctx.ui.select("Pi Sigma Sessions", rows.map(label));
    const row = rows.find((candidate) => label(candidate) === choice);
    if (!row) return;
    const live = liveTask(row);
    if (live) {
      await openLiveViewer(ctx, taskManager, live.taskId, options.openTuiExtension);
    } else {
      await ctx.switchSession(row.path);
    }
    return;
  }

  const currentSessionPath = ctx.sessionManager.getSessionFile();
  const result = await ctx.ui.custom<SessionPickerResult>((tui, theme, keybindings, done) => {
    const picker = new SigmaSessionPicker({
      cwd: ctx.cwd,
      currentSessionPath,
      loadCached: () => getCachedSessionForest(taskManager.list(), sessionDir, history),
      load: (publish) => {
        refreshHistory();
        return loadSessionForest(taskManager.list(), sessionDir, publish
          ? { directory: currentSessionDir, currentSessionPath, publish }
          : undefined, history);
      },
      verifyRow: async (row) => {
        if (await sessionFileMatches(row)) return true;
        invalidateSessionIndex([row.path]);
        ctx.ui.notify("This session moved or changed. Refresh the list before retrying.", "warning");
        return false;
      },
      rename: async (row, name) => {
        const manager = SessionManager.open(row.path);
        manager.appendSessionInfo(name);
        invalidateSessionIndex([row.path]);
      },
      renameInput: (row) => ctx.ui.input("Rename session", row.name ?? row.title),
      deleteGroup: async (rows) => {
        const target = rows[0];
        if (!target) return [];
        // The background index is deliberately less frequent. Never use it
        // to enlarge (or silently retarget) a group the user confirmed.
        const forest = await loadSessionForest(taskManager.list(), sessionDir);
        const fresh = descendantsOf(forest, target.path);
        const confirmed = new Map(rows.map((row) => [row.path, row]));
        if (fresh.length !== rows.length || fresh.some((row) => {
          const previous = confirmed.get(row.path);
          return !previous || row.id !== previous.id || row.resolvedPath !== previous.resolvedPath;
        })) {
          ctx.ui.notify("The session group changed. Review it again before deleting.", "warning");
          return [];
        }
        return deleteSessionGroup(ctx, taskManager, fresh);
      },
      done,
      pins,
    }, theme, keybindings, tui);
    return picker;
  });

  if (result?.kind === "live" && result.taskId) {
    await openLiveViewer(ctx, taskManager, result.taskId, options.openTuiExtension);
  } else if (result?.kind === "select" && result.path) {
    await ctx.switchSession(result.path);
  }
}

export async function deleteSessionGroup(ctx: ExtensionCommandContext, taskManager: TaskManager, rows: SessionRow[]): Promise<string[]> {
  const currentPath = ctx.sessionManager.getSessionFile();
  if (currentPath && rows.some((row) => canonicalExistingAncestor(row.path) === canonicalExistingAncestor(currentPath))) {
    ctx.ui.notify("Cannot delete the active session from a session group", "warning");
    return [];
  }
  const paths = rows.map((row) => row.path).filter((path) => existsSync(path));
  if (!paths.length) return [];
  const runTrash = resolveTrashRunner();
  if (!runTrash) {
    ctx.ui.notify("Session deletion requires gio trash or trash on PATH. Sessions and running tasks were left intact.", "warning");
    return [];
  }
  const leases: FileLease[] = [];
  try {
    for (const path of paths.slice().sort()) leases.push(FileLease.acquire("parent session", path));
    const herdr = new Herdr();
    if (!herdr.available) throw new Error("Cannot verify live session owners without herdr; deletion refused");
    const owned = new Set(taskManager.list().flatMap((task) => [task.childSessionPath, ...task.attempts.map((attempt) => attempt.sessionPath)])
      .filter((path): path is string => Boolean(path)).map(canonicalExistingAncestor));
    assertNoForeignSessionWriters(paths, await herdr.listAgentsAsync(), owned);
    await taskManager.cancelForSessions(paths, "parent/session group deleted");
    for (const path of paths) {
      if (owned.has(canonicalExistingAncestor(path))) await releaseTranscriptOwner(herdr, path);
    }
    for (const path of paths.slice().sort()) leases.push(FileLease.acquire("transcript writer", path));
    assertNoForeignSessionWriters(paths, await herdr.listAgentsAsync(), new Set());
    const { deleted, failures } = await moveGroupToTrash(paths.slice().reverse(), runTrash);
    invalidateSessionIndex(deleted);
    await taskManager.removeFinishedForSessions(deleted);
    if (failures.length > 0) ctx.ui.notify(`Some session files could not be deleted:\n${failures.join("\n")}`, "error");
    else ctx.ui.notify(`Deleted session group (${deleted.length} file(s))`, "info");
    return deleted;
  } catch (error) {
    ctx.ui.notify(`Session deletion refused; files preserved: ${String(error)}`, "error");
    return [];
  } finally { for (const lease of leases.reverse()) lease.release(); }
}

export function assertNoForeignSessionWriters(
  paths: readonly string[], agents: readonly { agent_session?: { value?: string } }[], allowed: ReadonlySet<string>,
): void {
  const targets = new Set(paths.map(canonicalExistingAncestor));
  const allowedPaths = new Set(Array.from(allowed, canonicalExistingAncestor));
  for (const agent of agents) {
    const path = agent.agent_session?.value;
    if (!path) continue;
    const actual = canonicalExistingAncestor(path);
    if (targets.has(actual) && !allowedPaths.has(actual)) {
      throw new Error(`Session is still open in another pane: ${path}`);
    }
  }
}

type TrashRunner = (command: string, args: string[]) => Promise<unknown>;
const TRASH_TOOLS = [
  { command: "gio", prefix: ["trash"] },
  { command: "trash", prefix: [] },
];

// Resolve before cancelling any task. Reuse the same absolute paths during
// deletion so Win32 never searches the workspace for a replacement binary.
function resolveTrashRunner(): TrashRunner | undefined {
  const commands = new Map<string, string>();
  for (const { command } of TRASH_TOOLS) {
    const path = executableOnPath(command);
    if (path) commands.set(command, path);
  }
  if (!commands.size) return undefined;
  return async (command, args) => {
    const path = commands.get(command);
    if (path) await execFileAsync(path, args, { windowsHide: true });
  };
}

export async function moveGroupToTrash(
  paths: readonly string[],
  runTrash: TrashRunner | undefined = resolveTrashRunner(),
): Promise<{ deleted: string[]; failures: string[] }> {
  let remaining = paths.filter((path) => existsSync(path));
  for (const candidate of TRASH_TOOLS) {
    if (!runTrash || remaining.length === 0) break;
    try {
      await runTrash(candidate.command, [...candidate.prefix, ...remaining]);
    } catch {
      // Try the next recoverable trash implementation; never unlink originals.
    }
    remaining = remaining.filter((path) => existsSync(path));
  }

  const deleted = paths.filter((path) => !existsSync(path));
  const failures = paths
    .filter((path) => existsSync(path))
    .map((path) => `${path}: recoverable trash unavailable; original file preserved`);
  return { deleted, failures };
}

function depthByPath(forest: SessionForest): Map<string, number> {
  const depths = new Map<string, number>();
  const visit = (row: SessionRow, depth: number) => {
    if (depths.has(row.resolvedPath)) return;
    depths.set(row.resolvedPath, depth);
    for (const child of row.children) visit(child, depth + 1);
  };
  for (const root of forest.roots) visit(root, 0);
  return depths;
}

function sortModified(a: SessionRow, b: SessionRow): number {
  return b.modified.getTime() - a.modified.getTime();
}

function formatDate(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 16);
}

/**
 * Render-time guard for titles that bypass `session-index.ts`'s sanitiser:
 * managed-task titles (`role: taskTitle`) and rename input can still carry
 * newlines, and a row with an embedded newline prints as several lines.
 */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function markerColumn(enabled: boolean, icon?: string): string {
  return enabled ? `${icon ?? " "} ` : "";
}
