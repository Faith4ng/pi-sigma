import type { ExtensionCommandContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { basename } from "node:path";
import { findTaskById, isActiveTask, orderWaitingTasksFirst, resolveLiveJump } from "./live-policy.ts";
import { focusChildTab, openSessionTab } from "./pane-runner.ts";
import { LiveTranscriptReader, liveTaskSessionPath, liveTranscriptKey, type LiveTranscriptSnapshot } from "./live-transcript.ts";
import type { TaskManager } from "./task-manager.ts";
import { MAX_REVIVES, type TaskRecord, type TaskStatus } from "./types.ts";

const REFRESH_MS = 500;
const MAX_TRANSCRIPT_MESSAGES = 240;
const MAX_MESSAGE_CHARS = 6_000;
const MAX_TOOL_RESULT_CHARS = 2_000;
export const MAX_LIVE_DISPLAY_LINES = 4_000;

export interface ModelIdentity {
  provider: string;
  model: string;
}

/**
 * Split the provider/model value captured when subagent is submitted.
 * Model ids may contain slashes, so only the first slash is structural.
 */
export function splitModelReference(reference?: string): ModelIdentity {
  const value = reference?.trim();
  if (!value) return { provider: "unknown", model: "unknown" };

  const separator = value.indexOf("/");
  if (separator > 0) {
    return {
      provider: value.slice(0, separator),
      model: value.slice(separator + 1) || "unknown",
    };
  }
  return { provider: "unknown", model: value };
}

/**
 * Format task execution time. A queued task has not started yet; an active
 * task is measured up to `now`, while a terminal task freezes at finishedAt.
 */
export function formatElapsed(startedAt?: string, finishedAt?: string, now = Date.now()): string {
  if (!startedAt) return "queued";
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "unknown";

  const totalSeconds = Math.max(0, Math.floor((end - start) / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
  return `${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
}

export interface LiveViewerResult {
  kind: "closed";
}

/**
 * Convert the append-only Pi session JSONL into a compact, human-readable
 * transcript. The parser deliberately tolerates a partially-written final
 * line: the child may be writing the file while this view is refreshing.
 */
export function parseTranscriptLines(content: string, maxMessages = MAX_TRANSCRIPT_MESSAGES): string[] {
  const messages: string[][] = [];
  const records = content.split(/\r?\n/);
  for (let index = records.length - 1; index >= 0 && messages.length < Math.max(1, maxMessages); index--) {
    const rawLine = records[index];
    if (!rawLine.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      // Ignore a partial JSONL line. It will be parsed on the next refresh.
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    if (entry.type === "message" && entry.message) {
      const rendered = renderMessage(entry.message);
      if (rendered.length > 0) messages.push(rendered);
    } else if (entry.type === "compaction" && typeof entry.summary === "string") {
      messages.push(prefixBlock("system", `[compaction] ${entry.summary}`));
    } else if (entry.type === "branch_summary" && typeof entry.summary === "string") {
      messages.push(prefixBlock("system", `[branch summary] ${entry.summary}`));
    }
  }

  const lines = messages.reverse().flat();
  return lines.length <= MAX_LIVE_DISPLAY_LINES ? lines : [
    "system Live view omitted older rendered lines; open the child tab for full history.",
    ...lines.slice(-MAX_LIVE_DISPLAY_LINES),
  ];
}

/** Read a live transcript without ever mutating the child session. */
export async function readTranscript(path: string | undefined, maxMessages = MAX_TRANSCRIPT_MESSAGES): Promise<string[]> {
  return snapshotLines(await new LiveTranscriptReader("").readPath(path), maxMessages);
}

/** Resolve the most recent attempt's native session file for live viewing. */
export const taskSessionPath = liveTaskSessionPath;

function snapshotLines(snapshot: LiveTranscriptSnapshot, maxMessages = MAX_TRANSCRIPT_MESSAGES): string[] {
  const lines = parseTranscriptLines(snapshot.text, maxMessages);
  if (snapshot.truncated) lines.unshift("system Live view is limited to the last 2 MiB; open the child tab for full history.");
  return lines;
}

export function findTask(tasks: readonly TaskRecord[], idOrPrefix: string): TaskRecord | undefined {
  return findTaskById(tasks, idOrPrefix);
}

/**
 * A safe live child-session view. It reads the child JSONL directly and shows
 * manager status while the RPC process is still running. It intentionally does
 * not call ctx.switchSession(): switching the parent session during a running
 * subagent turn would abort that turn and race the child RPC process.
 */
export class SigmaLiveViewer implements Component, Focusable {
  private readonly manager: TaskManager;
  private readonly sessionDir: string;
  private readonly theme: any;
  private readonly keybindings: KeybindingsManager;
  private readonly tui: { requestRender: () => void };
  private readonly done: (result: LiveViewerResult) => void;
  private readonly directTask: boolean;
  /** Pane backend: the list doubles as a tab switcher. */
  private readonly onJumpToTab: ((task: TaskRecord) => Promise<{ ok: boolean; label?: string; reason?: string }>) | undefined;
  private readonly chooser: boolean;
  private jumpError: string | undefined;
  private selectedTaskId: string | undefined;
  private mode: "tasks" | "transcript";
  private detailPane: "transcript" | "prompt" = "transcript";
  private tasks: TaskRecord[] = [];
  private transcript: string[] = [];
  private transcriptPath: string | undefined;
  private readonly transcriptReader: Pick<LiveTranscriptReader, "read">;
  private transcriptSnapshot: LiveTranscriptSnapshot | undefined;
  private transcriptKey = "";
  private transcriptLoading = false;
  private pendingTranscriptTask: TaskRecord | undefined;
  private selectedIndex = 0;
  private scrollOffset = 0;
  private autoScroll = true;
  private stopArmed = false;
  private closed = false;
  private refreshTimer: NodeJS.Timeout | undefined;
  private lastViewport = 14;
  private lastContentLines: string[] = [];
  private _focused = false;

  constructor(options: {
    manager: TaskManager;
    theme: any;
    keybindings: KeybindingsManager;
    tui: { requestRender: () => void };
    done: (result: LiveViewerResult) => void;
    taskId?: string;
    onJumpToTab?: (task: TaskRecord) => Promise<{ ok: boolean; label?: string; reason?: string }>;
    chooser?: boolean;
    transcriptReader?: Pick<LiveTranscriptReader, "read">;
  }) {
    this.manager = options.manager;
    this.sessionDir = options.manager.getSessionDir();
    this.transcriptReader = options.transcriptReader ?? new LiveTranscriptReader(this.sessionDir);
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.tui = options.tui;
    this.done = options.done;
    this.tasks = sortedTasks(options.manager.list());

    const requested = options.taskId ? findTask(this.tasks, options.taskId) : undefined;
    this.directTask = Boolean(options.taskId);
    this.onJumpToTab = options.onJumpToTab;
    this.chooser = options.chooser === true && options.onJumpToTab !== undefined;
    this.selectedTaskId = requested?.taskId;
    this.mode = requested ? "transcript" : "tasks";

    this.refreshTimer = setInterval(() => this.refresh(), REFRESH_MS);
    this.refreshTimer.unref();
    this.refresh();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
  }

  dispose(): void {
    this.closed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  invalidate(): void {
    // All state is rebuilt on render/refresh; there is no cached TUI markup.
  }

  handleInput(data: string): void {
    if (this.closed) return;

    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      if (this.mode === "transcript" && !this.directTask) {
        this.mode = "tasks";
        this.stopArmed = false;
        this.tui.requestRender();
      } else {
        this.close();
      }
      return;
    }

    if (this.mode === "tasks") {
      if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "up")) this.moveTask(-1);
      else if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "down")) this.moveTask(1);
      else if (this.chooser && /^[1-9]$/.test(data)) {
        // Number keys are the fast path: the list order is on screen already.
        const index = Number(data) - 1;
        if (index < this.tasks.length) {
          this.selectedIndex = index;
          this.jumpSelected();
        }
      } else if (this.chooser && matchesKey(data, "t")) this.openSelectedTask();
      else if (
        this.keybindings.matches(data, "tui.select.confirm")
        || matchesKey(data, "enter")
      ) {
        if (this.chooser) this.jumpSelected();
        else this.openSelectedTask();
      }
      else if (this.keybindings.matches(data, "tui.select.cancel")) this.close();
      else if (matchesKey(data, "r")) this.refresh();
      return;
    }

    const task = this.currentTask();
    if (matchesKey(data, "left")) {
      if (!this.directTask) {
        this.mode = "tasks";
        this.stopArmed = false;
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, "x")) {
      if (task && isActive(task.status)) {
        if (this.stopArmed) {
          this.stopArmed = false;
          void this.manager.cancel(task.taskId, "cancelled from /live").then(() => this.refresh());
        } else {
          this.stopArmed = true;
          this.tui.requestRender();
        }
      }
      return;
    }
    if (matchesKey(data, "r")) {
      this.refresh();
      return;
    }
    if (matchesKey(data, "p")) {
      this.detailPane = this.detailPane === "transcript" ? "prompt" : "transcript";
      this.scrollOffset = 0;
      this.autoScroll = this.detailPane === "transcript";
      this.tui.requestRender();
      return;
    }

    const maxScroll = Math.max(0, this.lastContentLines.length - this.lastViewport);
    if (matchesKey(data, "up")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.autoScroll = false;
    } else if (matchesKey(data, "down")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "pageUp")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - this.lastViewport);
      this.autoScroll = false;
    } else if (matchesKey(data, "pageDown")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + this.lastViewport);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "home")) {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (matchesKey(data, "end")) {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    }
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (width < 8) return [];
    const innerWidth = Math.max(1, width - 4);
    const border = (text: string) => this.theme.fg("border", text);
    const pad = (text: string): string => {
      const clipped = truncateToWidth(text, innerWidth, "…");
      return `${clipped}${" ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)))}`;
    };
    const row = (text: string) => `${border("│")} ${pad(text)} ${border("│")}`;
    const top = border(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
    const bottom = border(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
    const separator = row(this.theme.fg("dim", "─".repeat(innerWidth)));
    const section = (title: string) => row(this.theme.fg("accent", `━━ ${title} ━━`));

    const lines = [top];
    if (this.mode === "tasks") {
      const unreconciledCount = this.tasks.filter(isUnreconciled).length;
      lines.push(row(this.theme.fg("accent", "Pi Sigma Live Agents")));
      lines.push(row(this.theme.fg("muted", this.chooser
        ? "Enter or 1-9: jump to that child's tab · t: read it here"
        : "Select a child to inspect its live native transcript")));
      if (this.jumpError) {
        lines.push(row(this.theme.fg("warning", `last jump failed: ${this.jumpError}`)));
      }
      if (unreconciledCount > 0) {
        lines.push(row(this.theme.fg("warning", `${unreconciledCount} terminal report(s) await reconciliation via subagent_status`)));
      }
      lines.push(separator);
      if (this.tasks.length === 0) {
        lines.push(row(this.theme.fg("muted", "No Pi Sigma tasks for this parent session")));
      } else {
        const maxVisible = 14;
        const start = Math.max(0, Math.min(this.selectedIndex - 6, this.tasks.length - maxVisible));
        const end = Math.min(this.tasks.length, start + maxVisible);
        for (let index = start; index < end; index += 1) {
          lines.push(row(this.renderTask(this.tasks[index], index === this.selectedIndex)));
        }
        if (start > 0 || end < this.tasks.length) {
          lines.push(row(this.theme.fg("muted", `(${this.selectedIndex + 1}/${this.tasks.length})`)));
        }
      }
      lines.push(separator);
      lines.push(row(this.theme.fg("muted", this.chooser
        ? "\u2191/\u2193 select · Enter/1-9 jump to tab · t transcript · r refresh · Esc close"
        : "\u2191/\u2193 select · Enter open · r refresh · Esc close")));
    } else {
      const task = this.currentTask();
      lines.push(row(this.theme.fg("accent", `Pi Sigma Live · ${task ? `${task.role}: ${task.taskTitle}` : "task unavailable"}`)));
      lines.push(row(this.theme.fg("muted", task ? this.taskMeta(task) : "The task record is no longer available")));
      if (task) lines.push(row(this.theme.fg("muted", this.taskModelMeta(task))));
      if (task?.securityWarnings?.length) {
        lines.push(section("SECURITY WARNINGS"));
        for (const warning of task.securityWarnings) {
          for (const line of wrapText(warning, innerWidth - 2)) lines.push(row(this.theme.fg("warning", `⚠ ${line}`)));
        }
      }
      if (this.detailPane === "transcript") {
        lines.push(section("PARENT → CHILD PROMPT"));
        const preview = task ? promptPreview(task, innerWidth) : ["Task record is unavailable."];
        for (const line of preview) lines.push(row(this.theme.fg("success", `↪ ${line}`)));
        lines.push(row(this.theme.fg("muted", "Full prompt: press p · live output below")));
        lines.push(section("CHILD LIVE TRANSCRIPT"));
      } else {
        lines.push(section("FULL PROMPT SENT TO CHILD"));
      }

      this.lastContentLines = this.detailPane === "prompt"
        ? this.renderPromptContent(task, innerWidth)
        : this.renderTranscriptContent(task, innerWidth);
      this.lastViewport = this.detailPane === "prompt" ? 14 : 9;
      const maxScroll = Math.max(0, this.lastContentLines.length - this.lastViewport);
      if (this.autoScroll) this.scrollOffset = maxScroll;
      this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
      const start = this.scrollOffset;
      for (let index = 0; index < this.lastViewport; index += 1) {
        const contentLine = this.lastContentLines[start + index] ?? "";
        lines.push(row(this.detailPane === "prompt" ? this.stylePromptLine(contentLine) : this.styleTranscriptLine(contentLine)));
      }

      lines.push(separator);
      const active = task && isActive(task.status);
      const stopHint = active ? (this.stopArmed ? "x again to STOP" : "x stop") : "";
      const position = this.lastContentLines.length > this.lastViewport
        ? `${Math.round(((start + this.lastViewport) / this.lastContentLines.length) * 100)}%`
        : "100%";
      const hint = [
        `${this.lastContentLines.length} lines · ${position}`,
        stopHint,
        this.detailPane === "prompt" ? "p transcript" : "p full prompt",
        "↑↓ scroll · PgUp/PgDn · End follow",
        this.directTask ? "Esc close" : "←/Esc back",
      ].filter(Boolean).join(" · ");
      lines.push(row(this.theme.fg("muted", hint)));
    }
    lines.push(bottom);
    return lines.map((line) => truncateToWidth(line, width));
  }

  private refresh(): void {
    if (this.closed) return;
    this.tasks = sortedTasks(this.manager.list());
    if (this.mode === "transcript") {
      const task = this.currentTask();
      if (task) this.reloadTranscript(task);
    } else {
      this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, this.tasks.length - 1)));
      if (this.selectedTaskId) {
        const index = this.tasks.findIndex((task) => task.taskId === this.selectedTaskId);
        if (index >= 0) this.selectedIndex = index;
      }
    }
    this.tui.requestRender();
  }

  private reloadTranscript(task: TaskRecord): void {
    this.selectedTaskId = task.taskId;
    const key = liveTranscriptKey(task);
    if (key !== this.transcriptKey) {
      this.transcriptKey = key;
      this.transcriptPath = undefined;
      this.transcriptSnapshot = undefined;
      this.transcript = [];
    }
    this.pendingTranscriptTask = task;
    if (this.transcriptLoading) return;
    this.pendingTranscriptTask = undefined;
    this.transcriptLoading = true;
    void this.transcriptReader.read(task).then((snapshot) => {
      if (this.closed || this.mode !== "transcript" || this.selectedTaskId !== task.taskId || key !== this.transcriptKey
        || key !== liveTranscriptKey(this.currentTask() ?? task)) return;
      this.transcriptPath = snapshot.path;
      if (snapshot !== this.transcriptSnapshot) {
        this.transcriptSnapshot = snapshot;
        this.transcript = snapshotLines(snapshot);
      }
      this.tui.requestRender();
    }).catch(() => {
      if (!this.closed && key === this.transcriptKey) this.transcript = ["system Native session temporarily unavailable; retrying."];
    }).finally(() => {
      this.transcriptLoading = false;
      const pending = this.pendingTranscriptTask;
      this.pendingTranscriptTask = undefined;
      if (!this.closed && this.mode === "transcript" && pending?.taskId === this.selectedTaskId) this.reloadTranscript(pending);
    });
  }

  private currentTask(): TaskRecord | undefined {
    return this.tasks.find((task) => task.taskId === this.selectedTaskId);
  }

  private moveTask(delta: number): void {
    if (this.tasks.length === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + this.tasks.length) % this.tasks.length;
    this.selectedTaskId = this.tasks[this.selectedIndex]?.taskId;
    this.tui.requestRender();
  }

  /** Hand the user over to the child's own tab; stay put when that fails. */
  private jumpSelected(): void {
    const task = this.tasks[this.selectedIndex];
    if (!task || !this.onJumpToTab) return;
    void this.onJumpToTab(task).then((result) => {
      if (result.ok) {
        this.close();
        return;
      }
      this.jumpError = result.reason ?? "cannot focus that tab";
      this.tui.requestRender();
    });
  }

  private openSelectedTask(): void {
    const task = this.tasks[this.selectedIndex];
    if (!task) return;
    this.selectedTaskId = task.taskId;
    this.mode = "transcript";
    this.detailPane = "transcript";
    this.scrollOffset = 0;
    this.autoScroll = true;
    this.stopArmed = false;
    this.reloadTranscript(task);
    this.tui.requestRender();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.done({ kind: "closed" });
  }

  private renderTask(task: TaskRecord, selected: boolean): string {
    const icon = statusIcon(task.status);
    const model = splitModelReference(task.model);
    // Step 2: current tier position, only for tasks with a declared chain
    // (`index` points at the tier the next attempt runs on). No-chain tasks
    // keep today's row text.
    const tier = task.modelPlan && task.modelPlan.tiers.length > 1
      ? ` · tier ${Math.min(task.modelPlan.index + 1, task.modelPlan.tiers.length)}/${task.modelPlan.tiers.length}`
      : "";
    const followUps = task.followUps?.length ?? 0;
    const unacked = task.followUps?.filter((followUp) => !followUp.ackedAt).length ?? 0;
    const revive = task.reviveCount ? ` · REVIVED ${task.reviveCount}/${MAX_REVIVES}` : "";
    // Pool membership only recommends resume; authorization and revive limits still apply.
    const reusable = this.manager.reusable(task.taskId) ? " · RESUME RECOMMENDED" : "";
    const messages = followUps ? ` · FOLLOW-UPS ${followUps}${unacked ? ` (${unacked} not observed in transcript)` : ""}` : "";
    const suffix = `${task.status}${isUnreconciled(task) ? " · UNRECONCILED" : ""}${revive}${reusable}${messages} · ${task.role} · ${model.provider}/${model.model}${tier} · ${formatElapsed(task.startedAt, task.finishedAt)} · attempt ${task.attemptNumber} · ${task.taskId.slice(0, 8)}`;
    const text = `${icon} ${task.taskTitle}  ${suffix}`;
    return selected ? this.theme.fg("accent", `› ${text}`) : `  ${text}`;
  }

  private taskMeta(task: TaskRecord): string {
    const session = this.transcriptPath;
    const path = session ? basename(session) : "session file pending";
    const phase = task.currentPhase ?? "unknown phase";
    const followUps = task.followUps?.length ?? 0;
    const unacked = task.followUps?.filter((followUp) => !followUp.ackedAt).length ?? 0;
    const activity = [
      task.reviveCount ? `revived ${task.reviveCount}/${MAX_REVIVES}` : "",
      followUps ? `${followUps} follow-up(s)${unacked ? `, ${unacked} unacked` : ""}` : "",
    ].filter(Boolean).join(" · ");
    return `${statusIcon(task.status)} ${task.status}${isUnreconciled(task) ? " · UNRECONCILED" : ""}${activity ? ` · ${activity}` : ""} · ${phase} · elapsed ${formatElapsed(task.startedAt, task.finishedAt)} · ${path}`;
  }

  private taskModelMeta(task: TaskRecord): string {
    const model = splitModelReference(task.model);
    return `Provider: ${model.provider} · Model: ${model.model}`;
  }

  private renderPromptContent(task: TaskRecord | undefined, width: number): string[] {
    if (!task) return ["prompt Task record disappeared; press Esc to return."];

    const request = task.prompt.trim() || "(empty task prompt)";
    const effective = task.childPrompt?.trim();
    const lines = [
      "request MAIN AGENT REQUEST",
      ...wrapText(request, width - 9).map((line) => `request ${line}`),
      "",
      effective ? "envelope EFFECTIVE PROMPT SENT TO CHILD" : "envelope PROMPT RECORD (effective envelope unavailable)",
      ...wrapText(effective || request, width - 9).map((line) => `envelope ${line}`),
    ];
    if (task.followUps?.length) {
      lines.push("", "request PARENT FOLLOW-UPS");
      for (const followUp of task.followUps) {
        const delivery = followUp.ackedAt ? `acked ${followUp.ackedAt}` : followUp.error ?? followUp.warning ?? "unacked";
        lines.push(`request ${followUp.sentAt} · attempt ${followUp.attemptId.slice(0, 8)} · ${delivery}`);
        lines.push(...wrapText(followUp.message, width - 9).map((line) => `request ${line}`));
      }
    }
    return lines;
  }

  private renderTranscriptContent(task: TaskRecord | undefined, width: number): string[] {
    if (!task) return ["Task record disappeared; press Esc to return."];
    const path = this.transcriptPath;
    if (!path) {
      return [
        "Child process is starting; native session file is not visible yet.",
        `Current phase: ${task.currentPhase ?? "unknown"}`,
        "This view will refresh automatically.",
      ];
    }
    if (this.transcript.length === 0) {
      return [
        "Native session file is open; waiting for the first persisted message.",
        `Session: ${path}`,
        `Current phase: ${task.currentPhase ?? "unknown"}`,
      ];
    }
    return this.transcript;
  }

  private styleTranscriptLine(line: string): string {
    const separator = line.indexOf(" ");
    const kind = separator > 0 ? line.slice(0, separator) : line;
    const body = separator > 0 ? line.slice(separator + 1) : "";
    if (kind === "child") return this.theme.fg("accent", `◆ CHILD  ${body}`);
    if (kind === "tool") return this.theme.fg("muted", `↳ TOOL   ${body}`);
    if (kind === "tool-result") return this.theme.fg("muted", `← RESULT ${body}`);
    if (kind === "system") return this.theme.fg("dim", `• SYSTEM ${body}`);
    if (kind === "user") return this.theme.fg("success", `▶ PARENT ${body}`);
    return line;
  }

  private stylePromptLine(line: string): string {
    if (line.startsWith("request MAIN AGENT REQUEST")) return this.theme.fg("success", `▶ ${line}`);
    if (line.startsWith("request ")) return this.theme.fg("success", `  ${line}`);
    if (line.startsWith("envelope EFFECTIVE PROMPT")) return this.theme.fg("accent", `◆ ${line}`);
    if (line.startsWith("envelope PROMPT RECORD")) return this.theme.fg("muted", `• ${line}`);
    if (line.startsWith("envelope ")) return this.theme.fg("accent", `  ${line}`);
    return line;
  }
}

export async function openLiveViewer(
  ctx: ExtensionCommandContext,
  manager: TaskManager,
  taskId?: string,
): Promise<void> {
  const tasks = sortedTasks(manager.list());
  if (tasks.length === 0) {
    ctx.ui.notify("No Pi Sigma tasks for this parent session", "info");
    return;
  }
  if (taskId && !findTask(tasks, taskId)) {
    ctx.ui.notify(`Pi Sigma task not found: ${taskId}`, "warning");
    return;
  }
  // The child *is* a real pi TUI in its own herdr tab, so the best viewer is
  // that tab. When several children are alive the choice stays with the user —
  // the list below doubles as a tab switcher instead of guessing.
  const jumpToTab = async (target: TaskRecord): Promise<{ ok: boolean; label?: string; reason?: string }> => {
    const focused = await focusChildTab(target);
    if (focused.ok) {
      ctx.ui.notify(
        `Focused ${focused.label}. It is a real pi session \u2014 type in it to steer, Esc to interrupt its turn. `
          + "Use the herdr prefix to come back here.",
        "info",
      );
      return focused;
    }
    // The live tab was reclaimed, but the transcript is durable: bring the real
    // TUI back as a view-only tab rather than falling back to plain text.
    const archived = await taskSessionPath(target, manager.getSessionDir()) ?? target.childSessionPath;
    if (!archived) return { ok: false, reason: focused.reason ?? "no transcript on disk" };
    const reopened = await openSessionTab(target, archived);
    if (reopened.ok) {
      ctx.ui.notify(
        `Reopened ${reopened.label} from its transcript (view-only: read/grep/find/ls). `
          + (reopened.reopened ? "It was already open." : "The live tab had already been reclaimed."),
        "info",
      );
      return reopened;
    }
    return { ok: false, reason: reopened.reason ?? "cannot reopen the tab" };
  };

  // `alive` is not decoration: the branch below reports *why* there is no
  // single target (several children vs none). Dropping it made `/live` throw
  // `alive is not defined` for every case except exactly one active child —
  // which is also why it passed unnoticed: the 1-child path returns early.
  const { target: solo, alive } = resolveLiveJump(tasks, taskId);
  if (solo) {
    const jumped = await jumpToTab(solo);
    if (jumped.ok) return;
    ctx.ui.notify(`Cannot reach that child's tab (${jumped.reason}); showing the transcript here.`, "info");
  } else {
    ctx.ui.notify(
      alive.length > 1
        ? `${alive.length} Pi Sigma children are running \u2014 pick which one to jump to.`
        : "No child is running \u2014 pick one to reopen its tab.",
      "info",
    );
  }

  if (!ctx.hasUI || ctx.mode !== "tui") {
    const selected = taskId ? findTask(tasks, taskId) : tasks[0];
    ctx.ui.notify(selected ? await formatLiveTask(selected, manager.getSessionDir()) : "No task selected", "info");
    return;
  }

  await ctx.ui.custom<LiveViewerResult>((tui, theme, keybindings, done) => new SigmaLiveViewer({
    manager,
    theme,
    keybindings,
    tui,
    done,
    taskId,
    onJumpToTab: jumpToTab,
    chooser: true,
  }), {
    overlay: true,
    overlayOptions: { width: "96%", maxHeight: "85%" },
  });
}

function renderMessage(message: any): string[] {
  const role = String(message.role ?? "message");
  if (role === "user") return prefixBlock("user", contentText(message.content, MAX_MESSAGE_CHARS));
  if (role === "assistant") {
    const blocks: string[] = [];
    for (const part of Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }]) {
      if (part?.type === "text" && String(part.text ?? "").trim()) {
        blocks.push(...prefixBlock("child", String(part.text), MAX_MESSAGE_CHARS));
      } else if (part?.type === "toolCall") {
        const args = safeJson(part.arguments);
        blocks.push(`tool ${String(part.name ?? "unknown")}${args ? ` ${args}` : ""}`);
      }
    }
    return blocks;
  }
  if (role === "toolResult") {
    const name = String(message.toolName ?? "unknown");
    const text = contentText(message.content, MAX_TOOL_RESULT_CHARS);
    return prefixBlock("tool-result", `${name}: ${text || (message.isError ? "error" : "ok")}`, MAX_TOOL_RESULT_CHARS);
  }
  if (role === "bashExecution") {
    return prefixBlock("tool", `${String(message.command ?? "bash")} → ${String(message.output ?? "")}`, MAX_TOOL_RESULT_CHARS);
  }
  if (role === "custom") {
    return prefixBlock("system", `${String(message.customType ?? "custom")}: ${contentText(message.content, MAX_MESSAGE_CHARS)}`);
  }
  return [];
}

function contentText(content: unknown, maxChars: number): string {
  if (typeof content === "string") return clampText(content, maxChars);
  if (!Array.isArray(content)) return "";
  return clampText(content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => String(part.text ?? ""))
    .join("\n"), maxChars);
}

function prefixBlock(prefix: string, text: string, maxChars = MAX_MESSAGE_CHARS): string[] {
  const value = clampText(text, maxChars).trimEnd();
  if (!value) return [];
  return value.split(/\r?\n/).map((line) => `${prefix} ${line}`);
}

function clampText(value: string, maxChars: number): string {
  const normalized = value.replace(/\r/g, "");
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars)} …[truncated]`;
}

function safeJson(value: unknown): string {
  if (value === undefined) return "";
  try {
    return clampText(JSON.stringify(value), 700);
  } catch {
    return "[unserializable arguments]";
  }
}

function sortedTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
  const rank: Record<TaskStatus, number> = {
    running: 0,
    starting: 1,
    retrying: 2,
    queued: 3,
    orphaned: 4,
    failed: 5,
    cancelled: 6,
    completed: 7,
  };
  const ordered = tasks.slice().sort((a, b) => (rank[a.status] - rank[b.status]) || b.updatedAt.localeCompare(a.updatedAt));
  // 3.3: stable partition only — `orderWaitingTasksFirst` puts `⏸` children in
  // front without touching the rank/recency order inside either group, so the
  // no-waiting case (and its default selection) is byte-for-byte the old list.
  return orderWaitingTasksFirst(ordered);
}

function isActive(status: TaskStatus): boolean {
  return isActiveTask(status);}

function isUnreconciled(task: TaskRecord): boolean {
  return !isActive(task.status) && task.reconciled !== true;
}

function statusIcon(status: TaskStatus): string {
  switch (status) {
    case "running": return "●";
    case "starting": return "◌";
    case "queued": return "…";
    case "retrying": return "↻";
    case "completed": return "✓";
    case "failed": return "!";
    case "cancelled": return "×";
    case "orphaned": return "?";
  }
}

async function formatLiveTask(task: TaskRecord, sessionDir: string): Promise<string> {
  const path = await taskSessionPath(task, sessionDir);
  const model = splitModelReference(task.model);
  return [
    `${statusIcon(task.status)} ${task.role} · ${task.taskTitle}`,
    `Provider: ${model.provider}`,
    `Model: ${model.model}`,
    `Elapsed: ${formatElapsed(task.startedAt, task.finishedAt)}`,
    `Reconciled: ${task.reconciled === true ? "yes" : "no"}`,
    task.scratchRoot ? `Scratch: ${task.scratchRoot}` : "Scratch: pending",
    task.securityWarnings?.length ? `Security warnings: ${task.securityWarnings.join(" | ")}` : "",
    `Prompt: ${task.prompt}`,
    `Phase: ${task.currentPhase ?? "unknown"}`,
    path ? `Session: ${path}` : "Session: pending",
    "Use /live in TUI mode to open the live viewer.",
  ].join("\n");
}

function promptPreview(task: TaskRecord, width: number): string[] {
  const prompt = task.prompt.trim() || "(empty task prompt)";
  const preview = wrapText(prompt, Math.max(12, width - 4)).slice(0, 2);
  if (preview.length === 0) return ["(empty task prompt)"];
  return preview;
}

function wrapText(value: string, width: number): string[] {
  const maxWidth = Math.max(1, Math.floor(width));
  const output: string[] = [];
  for (const sourceLine of value.replace(/\r/g, "").split("\n")) {
    if (!sourceLine) {
      output.push("");
      continue;
    }
    let current = "";
    for (const character of Array.from(sourceLine)) {
      if (current && visibleWidth(`${current}${character}`) > maxWidth) {
        output.push(current);
        current = character;
      } else {
        current += character;
      }
    }
    output.push(current);
  }
  return output;
}
