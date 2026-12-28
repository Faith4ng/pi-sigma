import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync, unlinkSync } from "node:fs";
import { kill } from "node:process";
import { dirname, join } from "node:path";
import { readTextIfExists, writeTextAtomically } from "../../sigma/files.ts";
import { StateStore } from "./storage.ts";
import {
  SIGMA_SCRATCH_TTL_MS,
  canonicalExistingAncestor,
  createTaskScratchRoot,
  isTopLevelTempRoot,
  removeTaskScratchRoot,
  resolveAccessRoot,
  resolveAuthorizedReadRoots,
  resolveAuthorizedRoots,
} from "../../sigma/path-policy.ts";
import { CHILD_CONTEXT_SOURCES, createAttemptId, makeChildPrompt, makeChildSessionName, makeContinuationPrompt, makeRevivePrompt, makeSystemSnapshot } from "./child-prompt.ts";
import { looksLikeProviderQuotaError, classifyProviderFailure, nextModelTier } from "./model-chain.ts";
import { loadRoleProfile } from "../../sigma/role-profile.ts";
import { parseSelfReport } from "./self-report.ts";
import { openLibrarianSearchBridge, type LibrarianSearchDispatch } from "./librarian-search-bridge.ts";
import { findSessionFile, GENERATION_PHASE, newestSessionFile, PANE_LIVENESS_PHASE, runPaneChild, TOOL_PHASE, transcriptToolInFlightMs } from "./pane-runner.ts";
import { toolInFlightEnabled, toolInFlightMaxMs } from "./child/generation-bridge.ts";
import { reportSuppressed, runGuarded } from "../../sigma/timer-guard.ts";
import { FileLease, ownerAlive, processStartTime } from "../../sigma/file-lease.ts";
import type {
  AttemptRecord,
  BlockedEpisodeRef,
  ChildFollowUpResult,
  ChildFollowUpSender,
  ChildInterruptSender,
  ChildInterruptObservation,
  ChildRunOptions,
  ChildRunResult,
  CollectItem,
  FollowUpDelivery,
  FollowUpRecord,
  HarvestResult,
  InterruptDelivery,
  ModelPlan,
  PendingRevive,
  ProgressUpdate,
  ReviveRequest,
  ReuseConfig,
  SigmaRole,
  SpawnResult,
  TaskBoard,
  TaskRecord,
  TaskRequest,
  TaskResult,
  TaskStatusView,
} from "./types.ts";
import { MAX_MODEL_TIERS } from "./types.ts";
import {
  defaultTimeoutSeconds,
  maxActiveChildren,
  maxAttempts,
  maxRevives,
  reuseConfig,
  stalledThresholdMs as configStalledThresholdMs,
  stalledThresholdMsFor as configStalledThresholdMsFor,
} from "../../sigma/config.ts";

/**
 * Compatibility re-export: `extension.ts` and `test/subagent/revive-model.test.ts` import the
 * quota hint from its old home here. The definition moved to `model-chain.ts`,
 * the same file as the failure classifier that reuses it, so the report hint
 * and the advance judgement share one copy forever.
 */
export { looksLikeProviderQuotaError };

/**
 * F1 (DESIGN-v2 §15) — 「stalled（活跃度退化）判定与上报」: report, never kill.
 *
 * Why 180s and not 60s (the number in the original §4 table): a *pane* child
 * only reports progress when herdr's status **level changes**
 * (`child working` → `child idle`), so `task.lastActivityAt` legitimately
 * freezes for the whole length of one model round-trip or one long `run`. The
 * longest quiet period this project is known to produce and still call healthy
 * is roughly `READY_TIMEOUT_MS` (60s of waiting for a prompt) or a single
 * `npm run probe:pane` (~40-60s of one command). 180s sits above all of them
 * with margin, and far below the 1800s default wall clock (the spawn path has
 * no schema maximum) — which is the failure this marker exists to surface
 * early. Override with `supervision.stalledMs`.
 *
 * Fixer gets its own longer budget below: a fixer's legitimate quiet period
 * also covers one long `run` verification and multi-file edit silences, and
 * 3m produced a measured false positive (09e92d3a sat 3m03s quiet and still
 * completed healthy).
 */
export const DEFAULT_STALLED_THRESHOLD_MS = 180_000;

/**
 * F1 role budget for fixer: see the note above the 3m constant. A fixer task
 * must be quiet for 5m before it is reported stalled — still far below the
 * 1800s default wall clock, so the early-warning property survives.
 * Override with `supervision.stalledMsFixer`.
 */
export const DEFAULT_FIXER_STALLED_THRESHOLD_MS = 300_000;

/** Parse a positive-milliseconds env override, falling back on garbage. */
function positiveMs(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** The configured budget, resolved against `env` (exported so the rule itself is testable). */
export function stalledThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  return configStalledThresholdMs();
}

/**
 * The no-activity budget for one role. Fixer defaults to 5m
 * (`supervision.stalledMsFixer`, independent of the global env — a global
 * override must not silently shrink a budget tuned for fixer's longer
 * legitimate silences); every other role keeps the global 3m
 * (`supervision.stalledMs`).
 */
export function stalledThresholdMsFor(role: SigmaRole, env: NodeJS.ProcessEnv = process.env): number {
  return configStalledThresholdMsFor(role);
}

/**
 * Transient signals that refresh activity but never become durable board text.
 * All three are "the child is alive" readings from a channel that cannot describe
 * its own content (footer counters, provider deltas, tool-in-flight ticks); none
 * of them is a statement about the task, so none may replace the Job Board phase
 * — and when one of them clears a stall, the pre-stall phase comes back.
 */
const ACTIVITY_ONLY_PHASES = new Set([PANE_LIVENESS_PHASE, GENERATION_PHASE, TOOL_PHASE]);

/** How often the supervision loop re-reads activity (floored, so a typo in the env cannot spin the event loop). */
export const STALLED_TICK_MS = Math.max(250, positiveMs(process.env.PI_SIGMA_STALLED_TICK_MS, 5_000));

interface SubmitOptions {
  allowedReadRoots?: string[];
  allowedWriteRoots?: string[];
  webSearch?: LibrarianSearchDispatch;
  onUpdate?: (task: TaskRecord, update: ProgressUpdate) => void;
}

interface ReviveOptions {
  webSearch?: LibrarianSearchDispatch;
  onUpdate?: (task: TaskRecord, update: ProgressUpdate) => void;
}

interface TaskManagerOptions {
  parentSessionPath: string;
  parentCwd: string;
  sessionDir: string;
  store: StateStore;
  onChange?: (tasks: readonly TaskRecord[]) => void;
  runChild?: ChildRunner;
  /** Session reuse pool settings (E6); defaults to DEFAULT_REUSE_CONFIG. */
  reuse?: ReuseConfig;
  /**
   * F1: no-activity budget (ms) after which a live child is reported stalled.
   * Defaults to the per-role budget (`stalledThresholdMsFor`: fixer 5m, every
   * other role 3m, each with its own env override). Injectable so the
   * regression test does not have to sleep for three real minutes — when
   * injected it wins for every role.
   */
  stalledThresholdMs?: number;
  /**
   * F1: how often (ms) the supervision tick re-reads activity. Defaults to
   * `STALLED_TICK_MS` (env `PI_SIGMA_STALLED_TICK_MS`), injected in tests so the
   * timer-driven path is covered without waiting five real seconds.
   */
  stalledTickMs?: number;
  /**
   * H5: fired synchronously every time the task list changes, carrying the
   * **authoritative** set of currently-active waiting episodes
   * (`{taskId, blockedSince}`) — the identities a notifier may keep a budget
   * or frozen rhythm for. Report-only: the manager does not know or care what
   * the callback does. Wrapped in `runGuarded`, so a throwing callback can never
   * escape `emitChange` into the update/persist path that produced the change.
   */
  onBlockedEpisodesChanged?: (episodes: readonly BlockedEpisodeRef[]) => void;
  /**
   * F1: fired once per stall episode, after the marker and phase are persisted.
   * Report-only by contract — this stalled callback itself must not cancel,
   * interrupt or close anything. Parent interruption is a separate explicit action.
   */
  onActivityStalled?: (task: TaskRecord, info: { idleSeconds: number; thresholdSeconds: number }) => void;
  /**
   * H5: fired once per **waiting episode**, after the marker is persisted, and
   * again from the supervision tick while the wait is still up (report-only by
   * contract — this waiting path itself must not cancel, interrupt or close
   * anything). Explicit parent interruption is separate and rejects blocked panes. The repeat
   * budget lives in the notifier, not here.
   */
  onBlockedWaiting?: (task: TaskRecord, info: { waitingSeconds: number }) => void;
  /**
   * Report-only notification for one newly observed aborted assistant record.
   * It never steers or changes lifecycle; explicit follow-up remains the parent's job.
   */
  onChildInterrupted?: (task: TaskRecord, info: ChildInterruptObservation) => void;
  /**
   * P1 (stalled liveness gate): best-effort verdict on whether `task`'s child
   * still exists outside this process's bookkeeping — a live pane/tab for the
   * (only) pane backend. `undefined` means "cannot
   * tell" and keeps the pure time+transcript judgment; `false` vetoes the
   * raise, because a confirmed-dead child is terminalized by the runner's own
   * exit detection / wall-clock path and the stalled channel must never
   * report a ghost. The manager stays unaware of herdr/process details.
   */
  isChildAlive?: (task: TaskRecord) => boolean | undefined;
}

type ChildRunner = (options: ChildRunOptions) => Promise<ChildRunResult>;

interface Waiter {
  resolve: (result: TaskResult) => void;
}

interface DuplicateFingerprint {
  objectiveHash: string;
  duplicateKey: string;
}

interface ActiveFollowUpChannel {
  attemptId: string;
  send: ChildFollowUpSender;
}

interface ActiveInterruptChannel {
  attemptId: string;
  interrupt: ChildInterruptSender;
}

interface InterruptEpisode extends ChildInterruptObservation {
  attemptId: string;
  pushed: boolean;
}

/**
 * Owns the bounded task queue for one parent session.
 *
 * The persisted TaskRecord is the source of truth for UI/recovery. The
 * AbortControllers and promises are intentionally process-local runtime state.
 */
export class TaskManager {
  private readonly options: TaskManagerOptions;
  private readonly records = new Map<string, TaskRecord>();
  private readonly queue: string[] = [];
  // Internal, single-attempt tasks share the same slots and FIFO as the
  // ordinary roles. Their separate durable records never enter role revival,
  // follow-up, prompt injection, retry or scratch provisioning.
  private readonly reviews = new Map<string, () => Promise<void>>();
  private readonly active = new Map<string, AbortController>();
  private readonly executions = new Map<string, Promise<void>>();
  private readonly taskOptions = new Map<string, SubmitOptions>();
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly followUpChannels = new Map<string, ActiveFollowUpChannel>();
  /** Run-scoped only: interruption never widens the persisted TaskRecord schema. */
  private readonly interruptChannels = new Map<string, ActiveInterruptChannel>();
  private readonly interruptEpisodes = new Map<string, InterruptEpisode>();
  /** Per-task mutex: one in-flight manager call may own the run's ESC channel. */
  private readonly interruptInFlight = new Set<string>();
  private readonly interruptRedirectPending = new Set<string>();
  private readonly redirectedInterruptCredits = new Map<string, number>();
  private pumping = false;
  /** F1 supervision tick; armed only while a child is live. */
  private stalledTimer: NodeJS.Timeout | undefined;
  private parentLease: FileLease | undefined;

  constructor(options: TaskManagerOptions) {
    this.options = { reuse: reuseConfig(), ...options };
    // Real stores require one supervisor per parent across processes. Test
    // memory stores intentionally have no on-disk ownership surface.
    if (options.store instanceof StateStore) {
      this.parentLease = FileLease.acquire("parent session", options.parentSessionPath);
    }
    try {
    for (const task of options.store.list(options.parentSessionPath)) this.records.set(task.taskId, task);
    this.initializePersistedRecords();
    this.recoverStaleTasks();
    this.cleanupExpiredScratchRoots();
    // A genuine in-process reload rebinds the existing manager instead. This
    // constructor never claims control of a child based only on a saved PID.
    if ([...this.records.values()].some((task) => isChildActive(task.status))) this.watchActivity();
    // A reload/restore can begin with a persisted live wait on the record; give
    // the notifier that authoritative set before its first `notifyWaiting`.
    this.publishBlockedEpisodes();
    void this.pump();
    } catch (error) { this.parentLease?.release(); throw error; }
  }

  /** A new extension generation takes over the existing live manager. */
  rebind(options: Partial<TaskManagerOptions>): void {
    Object.assign(this.options, options);
    if (this.list().some((task) => isChildActive(task.status))) this.watchActivity();
    this.publishBlockedEpisodes();
  }

  releaseOwnership(): void { this.parentLease?.release(); this.parentLease = undefined; }

  list(): TaskRecord[] {
    return [...this.records.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(taskId: string): TaskRecord | undefined {
    return this.records.get(taskId);
  }

  resolveTask(idOrPrefix: string): TaskRecord | undefined {
    const value = idOrPrefix.trim();
    if (!value) return undefined;
    const exact = this.records.get(value);
    if (exact) return exact;
    const matches = [...this.records.values()].filter((task) => task.taskId.startsWith(value));
    if (matches.length > 1) {
      throw new Error(`Pi Sigma task prefix is ambiguous: ${value}`);
    }
    return matches[0];
  }

  status(idOrPrefix: string, includeReport = false): TaskStatusView {
    const task = this.resolveTask(idOrPrefix);
    if (!task) throw new Error(`Pi Sigma task not found: ${idOrPrefix}`);

    const report = includeReport ? this.reportBody(task) : undefined;
    if (includeReport && report !== undefined && isTaskTerminal(task.status)) {
      this.reconcile(task.taskId);
    }
    const followUps = task.followUps ?? [];
    return {
      taskId: task.taskId,
      status: task.status,
      role: task.role,
      title: task.taskTitle,
      currentPhase: task.currentPhase,
      lastActivityAt: task.lastActivityAt,
      stalled: isStalled(task),
      stalledForSeconds: stalledForSeconds(task),
      stalledAfterSeconds: task.stalledThresholdSeconds,
      attemptNumber: task.attemptNumber,
      model: task.model,
      lastFailureKind: task.attempts.at(-1)?.failureKind,
      // Active runs (including retry backoff and queued revive) have no settled declaration.
      selfReport: isTaskTerminal(task.status)
        && task.attempts.at(-1)?.attemptId !== task.revivedFrom?.attemptId
        ? parseSelfReport(task.attempts.at(-1)?.selfReport)
        : undefined,
      securityWarnings: [...(task.securityWarnings ?? [])],
      childSessionPath: task.childSessionPath,
      reportPath: task.reportPath,
      followUps: followUps.length,
      unackedFollowUps: followUps.filter((followUp) => !followUp.ackedAt).length,
      reviveCount: task.reviveCount ?? 0,
      revivedFrom: task.revivedFrom,
      reusable: this.isReusable(task),
      reconciled: task.reconciled === true,
      reconciledAt: task.reconciledAt,
      ...(report !== undefined ? { report } : {}),
    };
  }

  board(now = Date.now()): TaskBoard {
    const tasks = this.list();
    return {
      active: tasks
        .filter((task) => task.status === "starting" || task.status === "running" || task.status === "retrying")
        .map((task) => ({
          taskId: task.taskId,
          role: task.role,
          title: task.taskTitle,
          status: task.status as "starting" | "running" | "retrying",
          // A degraded child reads as `stalled: no activity for Ns` in its phase;
          // the text is recomputed at read time so the silence keeps counting.
          phase: stalledPhase(task, now) ?? task.currentPhase ?? "unknown",
          // Resumed tasks would otherwise show the gap between rounds as runtime.
          activeForSeconds: attemptDurationSeconds(task, now) ?? elapsedSeconds(task.startedAt ?? task.createdAt, now),
          // F1: an observation about a live child, never a status and never an action.
          stalled: isStalled(task),
          stalledForSeconds: stalledForSeconds(task, now),
          stalledAfterSeconds: task.stalledThresholdSeconds,
          // H5: same treatment as the stalled pair above — a marker on the
          // record, projected (not inferred) onto the board, with the duration
          // recomputed from `blockedSince` at read time so the wait keeps
          // counting. `types.ts` keeps `blocked` required and the three detail
          // fields optional exactly the way `stalled`/`stalledForSeconds`/
          // `stalledAfterSeconds` are, so the board never grows a state.
          blocked: isBlocked(task),
          blockedForSeconds: blockedForSeconds(task, now),
          blockedKind: task.blockedKind,
          blockedDetail: task.blockedDetail,
          followUps: task.followUps?.length ?? 0,
          unackedFollowUps: task.followUps?.filter((followUp) => !followUp.ackedAt).length ?? 0,
          reviveCount: task.reviveCount ?? 0,
        })),
      queued: tasks
        .filter((task) => task.status === "queued")
        .map((task) => ({
          taskId: task.taskId,
          role: task.role,
          title: task.taskTitle,
          reviveCount: task.reviveCount ?? 0,
        })),
      unreconciled: tasks
        .filter((task) => isTaskTerminal(task.status) && task.reconciled !== true)
        .map((task) => ({
          taskId: task.taskId,
          role: task.role,
          title: task.taskTitle,
          status: task.status as "completed" | "failed" | "cancelled" | "orphaned",
          reportPath: task.reportPath,
          followUps: task.followUps?.length ?? 0,
          unackedFollowUps: task.followUps?.filter((followUp) => !followUp.ackedAt).length ?? 0,
          reviveCount: task.reviveCount ?? 0,
          reusable: this.isReusable(task),
        })),
    };
  }

  /**
   * F1: re-evaluate the activity of every live child and raise or clear the
   * report-only `stalled` marker. Returns the tasks whose marker **changed**.
   *
   * Nothing in this stalled path kills, interrupts, cancels or closes a tab. A
   * stall is a statement about a signal we stopped receiving, never evidence
   * that the child is gone. `interrupt()` is deliberately a separate explicit
   * parent action; stalls continue to fire after one so a paused child still
   * reminds the parent to provide direction.
   *
   * Public, and taking `now`, because the computation has to be drivable
   * deterministically: the interval tick calls it with the wall clock, the
   * regression tests call it with synthetic timestamps.
   */
  refreshStalled(now = Date.now()): TaskRecord[] {
    const changed: TaskRecord[] = [];
    for (const task of this.list()) {
      if (!isChildActive(task.status)) continue;
      if (this.observeActivity(task, now)) changed.push(task);
    }
    return changed;
  }

  /**
   * H5: hand the runner's waiting observation to the record. Same shape as
   * `refreshStalled`, one difference that matters: a stall is *inferred* from
   * silence, a wait is *reported* by the child, so there is no threshold to
   * evaluate and the only trigger is the update that carried it.
   *
   * Returns true when the episode changed (raised or cleared), which is what
   * makes "notify once per episode" fall out of the data structure instead of a
   * counter. Nothing here cancels, interrupts, closes or shortens a child — the
   * parent's only exit stays `/live` -> `x`, and no code path in sigma answers a
   * child's dialog.
   */
  private observeBlocked(task: TaskRecord, update: ProgressUpdate, now: number): boolean {
    if (update.blocked) {
      const signal = update.blocked;
      if (task.blockedSince !== undefined && task.blockedSince === signal.since && task.blockedDetail === (signal.detail ?? "")) {
        return false;
      }
      task.blockedSince = signal.since;
      task.blockedKind = signal.kind;
      task.blockedDetail = signal.detail;
      task.updatedAt = new Date(now).toISOString();
      this.persist(task);
      this.emitProgress(task, { phase: task.currentPhase ?? "awaiting input" }, this.taskOptions.get(task.taskId) ?? {});
      // The raise itself is the "immediately once" of the notification rhythm —
      // budgeted inside the notifier, so this costs nothing when it is not due.
      this.reportBlocked(task, now);
      return true;
    }
    if (!update.blockedCleared || task.blockedSince === undefined) return false;
    this.clearBlocked(task, now);
    return true;
  }

  /**
   * Re-report every live wait, so a parent that subscribed after the label
   * appeared — or a widget that only ever reads the board — still sees it.
   * Report-only, exactly like `refreshStalled`.
   */
  refreshBlocked(now = Date.now()): TaskRecord[] {
    const waiting: TaskRecord[] = [];
    for (const task of this.list()) {
      if (!isChildActive(task.status)) continue;
      if (task.blockedSince === undefined) continue;
      waiting.push(task);
      this.reportBlocked(task, now);
    }
    return waiting;
  }

  /**
   * One call to the waiting callback, with the one guard the callback contract
   * requires (`timer-guard.ts`): a notice that throws must not travel back into
   * the update path that only meant to record a wait, and must not kill the
   * supervision tick (P0 lesson) or the run.
   */
  private reportBlocked(task: TaskRecord, now: number): void {
    if (task.blockedSince === undefined) return;
    const waitingSeconds = Math.max(0, Math.round((now - task.blockedSince) / 1_000));
    runGuarded("TaskManager blocked waiting notice", () => this.options.onBlockedWaiting?.(task, { waitingSeconds }));
  }

  /** Drop the waiting marker (label retired, attempt over). Persists if it was set. */
  private clearBlocked(task: TaskRecord, now: number): void {
    const wasWaiting = task.blockedSince !== undefined;
    this.clearBlockedMarker(task);
    if (!wasWaiting) return;
    task.updatedAt = new Date(now).toISOString();
    this.persist(task);
  }

  private clearBlockedMarker(task: TaskRecord): void {
    task.blockedSince = undefined;
    task.blockedKind = undefined;
    task.blockedDetail = undefined;
  }

  /**
   * Raise or clear one task's stall marker against `now`. Returns true when the
   * marker changed, which is what makes "report once per episode" fall out of
   * the data structure instead of a separate counter.
   */
  private observeActivity(task: TaskRecord, now: number): boolean {
    const thresholdMs = this.stalledBudgetMs(task.role);
    const idleMs = now - this.activityAnchorMs(task, now, thresholdMs);

    if (idleMs < thresholdMs) {
      if (!task.stalled) return false;
      // The child produced a signal again: the degradation is over, so drop the
      // marker and put back the phase text the stall interrupted.
      this.clearStalled(task, now, { restorePhase: true, emit: true });
      return true;
    }

    if (task.stalled) return false;
    // P1 liveness gate: only raise the marker for a child we cannot prove dead.
    // A child we CAN prove is gone is a ghost in waiting — the runner's own
    // exit detection / wall-clock path terminalizes it, and this channel never
    // reports a stall for something that no longer exists.
    if (this.childProvenDead(task)) return false;
    const idleSeconds = Math.max(0, Math.round(idleMs / 1_000));
    const thresholdSeconds = Math.max(1, Math.round(thresholdMs / 1_000));
    task.stalled = true;
    task.stalledSinceAt = new Date(now - idleMs).toISOString();
    task.stalledThresholdSeconds = thresholdSeconds;
    task.phaseBeforeStall = task.currentPhase;
    task.currentPhase = stalledPhaseText(idleSeconds, thresholdSeconds);
    task.updatedAt = new Date(now).toISOString();
    this.persist(task);
    // The runner's own channel, so the widget status line and the Job Board see
    // the stall without asking for it. (There is no `wait: true` caller any more:
    // dispatch never blocks — docs/MAINTENANCE.md §1.2.)
    this.emitProgress(task, { phase: task.currentPhase }, this.taskOptions.get(task.taskId) ?? {});
    this.options.onActivityStalled?.(task, { idleSeconds, thresholdSeconds });
    return true;
  }

  /**
   * The most recent evidence that this child is alive, floored at the start of
   * the *current* attempt. Same per-round rule as `attemptDurationSeconds`: the
   * idle gap between two rounds belongs to neither of them, so a resumed child
   * is never born already-stalled by the silence of its previous life.
   *
   * The last step is fallback B for a silent, in-flight tool (see
   * `toolInFlightAnchorMs`): the anchor is moved forward to the ceiling instead of
   * the marker being suppressed, so a wedged tool is still reported the moment
   * that ceiling passes.
   */
  private activityAnchorMs(task: TaskRecord, now: number, thresholdMs: number): number {
    const roundStart = parseTime(task.attempts.at(-1)?.startedAt)
      ?? parseTime(task.startedAt)
      ?? parseTime(task.createdAt)
      ?? now;
    let anchor = Math.max(roundStart, parseTime(task.lastActivityAt) ?? 0);
    // Healthy children cost nothing: only a task that already looks silent gets
    // the (cheap, once per tick) look at its own transcript mtime.
    if (now - anchor < thresholdMs) return anchor;
    const transcript = newestTranscriptPath(task, this.options.sessionDir);
    if (transcript !== undefined && transcript.mtimeMs > anchor) anchor = transcript.mtimeMs;
    if (transcript !== undefined && toolInFlightEnabled(process.env)) {
      const postponed = toolInFlightAnchorMs({
        now,
        startedAtMs: transcriptToolInFlightMs(transcript.path),
        maxMs: toolInFlightMaxMs(process.env),
      });
      if (postponed !== undefined && postponed > anchor) anchor = postponed;
    }
    return Number.isFinite(anchor) ? anchor : now;
  }

  /** Clear the marker. `restorePhase` undoes the phase rewrite, `emit` re-reports. */
  private clearStalled(
    task: TaskRecord,
    now: number,
    { restorePhase = false, emit = false }: { restorePhase?: boolean; emit?: boolean } = {},
  ): void {
    const wasStalled = task.stalled === true;
    this.clearStalledMarker(task, restorePhase);
    if (!wasStalled) return;
    task.updatedAt = new Date(now).toISOString();
    this.persist(task);
    if (emit) {
      this.emitProgress(task, { phase: task.currentPhase ?? "child is working" }, this.taskOptions.get(task.taskId) ?? {});
    }
  }

  private clearStalledMarker(task: TaskRecord, restorePhase = false): void {
    task.stalled = false;
    task.stalledSinceAt = undefined;
    task.stalledThresholdSeconds = undefined;
    if (!restorePhase) return;
    if (task.phaseBeforeStall && isStalledPhase(task.currentPhase)) task.currentPhase = task.phaseBeforeStall;
    task.phaseBeforeStall = undefined;
  }

  /**
   * The no-activity budget for one role. An injected `stalledThresholdMs`
   * (tests) wins for every role; otherwise the per-role default applies —
   * fixer gets the longer budget because its legitimate silence includes long
   * `run` commands and multi-file edit gaps.
   */
  private stalledBudgetMs(role: SigmaRole): number {
    return this.options.stalledThresholdMs ?? stalledThresholdMsFor(role);
  }

  /**
   * `true` only when the injected liveness check positively says the child is
   * gone. No callback, `undefined`, or a throwing callback all read as
   * "cannot tell" and keep the time+transcript judgment; the gate's own
   * failure must never escape into the supervision tick.
   */
  private childProvenDead(task: TaskRecord): boolean {
    if (!this.options.isChildAlive) return false;
    try {
      return this.options.isChildAlive(task) === false;
    } catch (error) {
      reportSuppressed("TaskManager child liveness gate", error);
      return false;
    }
  }

  /** Arm the supervision tick while children are live; unref'd, so it never holds the process. */
  private watchActivity(): void {
    if (this.stalledTimer) return;
    const timer = setInterval(() => {
      // Best-effort bystander: a throw here (e.g. a stale-push failure that
      // escaped a callback) used to surface as uncaughtException and kill the
      // whole pi process. Isolate it; the tick's bookkeeping below still runs.
      runGuarded("TaskManager stalled supervision tick", () => this.refreshStalled());
      // H5: the repeat beat of a wait runs off the same tick. `refreshBlocked`
      // changes no record and fires no judgement — it re-reports live waits so
      // the notification budget gets its rhythm and a late subscriber (or a
      // board-only reader) still sees the one the runner reported.
      runGuarded("TaskManager blocked waiting re-report", () => this.refreshBlocked());
      this.stopActivityWatch();
    }, this.options.stalledTickMs ?? STALLED_TICK_MS);
    timer.unref?.();
    this.stalledTimer = timer;
  }

  private stopActivityWatch(): void {
    if (!this.stalledTimer) return;
    for (const task of this.records.values()) {
      if (isChildActive(task.status)) return;
    }
    clearInterval(this.stalledTimer);
    this.stalledTimer = undefined;
  }

  /**
   * Stop the stalled-supervision tick unconditionally, without touching any
   * child task, queue or waiter. This is the lifecycle half of the P0 fix:
   * when the host session shuts down (quit/reload), the callbacks of a timer
   * left behind would keep firing against a stale parent context for as long
   * as this manager object is kept alive by its own interval.
   */
  disposeWatch(): void {
    if (!this.stalledTimer) return;
    clearInterval(this.stalledTimer);
    this.stalledTimer = undefined;
  }

  reconcile(idOrPrefix: string): boolean {
    const task = this.resolveTask(idOrPrefix);
    if (!task || !isTaskTerminal(task.status)) return false;
    if (task.reconciled === true) return true;
    task.reconciled = true;
    task.reconciledAt = new Date().toISOString();
    this.persist(task);
    return true;
  }

  async sendMessage(idOrPrefix: string, message: string): Promise<FollowUpDelivery> {
    const task = this.resolveTask(idOrPrefix);
    if (!task) throw new Error(`Pi Sigma task not found: ${idOrPrefix}`);
    if (task.status !== "running" && task.status !== "retrying") {
      throw new Error(`task ${task.taskId} is ${task.status}; use subagent for a new task, or subagent with resume for failed/cancelled/orphaned work`);
    }
    const normalizedMessage = message.trim();
    if (!normalizedMessage) throw new Error("follow-up message must not be empty");
    if (normalizedMessage.length > 20_000) throw new Error("follow-up message exceeds the 20,000 character limit");

    const channel = this.followUpChannels.get(task.taskId);
    const attempt = task.attempts.at(-1);
    if (!channel || !attempt || channel.attemptId !== attempt.attemptId) {
      throw new Error(`task ${task.taskId} has no active child follow-up channel; its attempt may be starting, retrying, or settling`);
    }

    const followUp: FollowUpRecord = {
      followUpId: randomUUID(),
      sentAt: new Date().toISOString(),
      message: normalizedMessage,
      attemptId: attempt.attemptId,
    };
    task.followUps ??= [];
    task.followUps.push(followUp);
    task.updatedAt = followUp.sentAt;
    this.persist(task);

    let delivery: ChildFollowUpResult;
    try {
      delivery = await channel.send(normalizedMessage);
    } catch (error) {
      delivery = {
        requestId: `pi-sigma-follow-up-error-${randomUUID()}`,
        queued: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    followUp.requestId = delivery.requestId;
    followUp.ackedAt = delivery.ackedAt;
    followUp.warning = delivery.warning;
    followUp.error = delivery.error;
    task.updatedAt = new Date().toISOString();
    this.persist(task);
    return {
      ...delivery,
      followUpId: followUp.followUpId,
      deliveredToAttempt: attempt.attemptId,
    };
  }

  private observeInterrupted(task: TaskRecord, attemptId: string, observation: ChildInterruptObservation): void {
    const latest = task.attempts.at(-1);
    if (!latest || latest.attemptId !== attemptId || !isChildActive(task.status)) return;
    // Replacing the episode is the reset: every distinct aborted record gets at
    // most one push, unlike a process-lifetime counter that would suppress later
    // human ESCs in the same run.
    this.interruptEpisodes.set(task.taskId, { ...observation, attemptId, pushed: false });
    this.maybeReportInterrupted(task);
  }

  private maybeReportInterrupted(task: TaskRecord): void {
    const episode = this.interruptEpisodes.get(task.taskId);
    if (!episode || episode.pushed || this.interruptRedirectPending.has(task.taskId)) return;
    const acknowledgedAfter = task.followUps?.some((followUp) =>
      followUp.attemptId === episode.attemptId
      && followUp.ackedAt !== undefined
      && Date.parse(followUp.ackedAt) >= Date.parse(episode.at)
    ) === true;
    const credits = this.redirectedInterruptCredits.get(task.taskId) ?? 0;
    if (acknowledgedAfter || (episode.attributedTo === "this-call" && credits > 0)) {
      episode.pushed = true;
      if (credits > 0) this.redirectedInterruptCredits.set(task.taskId, credits - 1);
      return;
    }
    episode.pushed = true;
    runGuarded("TaskManager interrupted-child notice", () => this.options.onChildInterrupted?.(task, {
      at: episode.at,
      attributedTo: episode.attributedTo,
    }));
  }

  /**
   * Interrupt one active child turn without cancelling its task. The three
   * gates intentionally mirror sendMessage: task identity, active lifecycle,
   * then exact-attempt channel ownership.
   */
  async interrupt(idOrPrefix: string, redirect?: string): Promise<InterruptDelivery> {
    const task = this.resolveTask(idOrPrefix);
    if (!task) throw new Error(`Pi Sigma task not found: ${idOrPrefix}`);
    if (task.status !== "running" && task.status !== "retrying") {
      throw new Error(`task ${task.taskId} is ${task.status}; only running or retrying work can be interrupted`);
    }

    const normalizedRedirect = redirect?.trim();
    if (redirect !== undefined && !normalizedRedirect) throw new Error("interrupt redirect must not be empty");
    if (normalizedRedirect && normalizedRedirect.length > 20_000) {
      throw new Error("interrupt redirect exceeds the 20,000 character limit");
    }
    const channel = this.interruptChannels.get(task.taskId);
    const attempt = task.attempts.at(-1);
    // One message for three different causes is how a timing problem gets filed
    // as a broken feature: name the cause that actually applies.
    if (!attempt) {
      throw new Error(`task ${task.taskId} has no attempt yet; nothing is running to interrupt`);
    }
    if (!channel) {
      throw new Error(`task ${task.taskId} has not published an interrupt channel yet (the runner publishes it once the child's follow-up channel is ready); retry shortly`);
    }
    if (channel.attemptId !== attempt.attemptId) {
      throw new Error(`task ${task.taskId} is between attempts (channel ${channel.attemptId.slice(0, 8)}, current attempt ${attempt.attemptId.slice(0, 8)}); the next attempt publishes its own`);
    }
    if (this.interruptInFlight.has(task.taskId)) {
      // Reject like the other tool preconditions rather than queueing a second
      // ESC behind the first. Pi interprets two ESCs within 500ms as /tree.
      throw new Error(`task ${task.taskId} already has an interrupt in progress; wait for it to settle before retrying`);
    }

    this.interruptInFlight.add(task.taskId);
    try {
      if (normalizedRedirect) this.interruptRedirectPending.add(task.taskId);
      let outcome: Awaited<ReturnType<ChildInterruptSender>>;
      let delivery: FollowUpDelivery | undefined;
      try {
        outcome = await channel.interrupt();
        if (outcome.took && normalizedRedirect) {
          // Reuse the ordinary steer path so lineage and transcript observation
          // remain one invariant rather than a second ad-hoc delivery protocol.
          // The child may settle after ESC confirmation but before this call;
          // preserve the confirmed outcome and expose redirect failure as delivery.
          try {
            delivery = await this.sendMessage(task.taskId, normalizedRedirect);
          } catch (error) {
            delivery = {
              requestId: `pi-sigma-interrupt-redirect-error-${randomUUID()}`,
              queued: false,
              error: error instanceof Error ? error.message : String(error),
              followUpId: `pi-sigma-follow-up-undelivered-${randomUUID()}`,
              deliveredToAttempt: attempt.attemptId,
            };
          }
          if (delivery.ackedAt) {
            this.redirectedInterruptCredits.set(task.taskId, (this.redirectedInterruptCredits.get(task.taskId) ?? 0) + 1);
          }
        }
      } finally {
        this.interruptRedirectPending.delete(task.taskId);
        this.maybeReportInterrupted(task);
      }

      // Never let a late interrupt completion overwrite a terminal verdict (or
      // a newer attempt's phase). The delivery still returns the confirmed fact.
      const attemptStillActive = isChildActive(task.status)
        && task.attempts.at(-1)?.attemptId === attempt.attemptId;
      if (attemptStillActive) {
        if (outcome.took) {
          task.currentPhase = delivery
            ? `interrupted by parent; redirect ${delivery.ackedAt ? "observed in child transcript" : delivery.queued ? "sent but not yet observed in child transcript" : "not delivered"}`
            : "interrupted by parent; awaiting direction (stopped at prompt; stalled reminder and wall clock remain fallbacks)";
        } else {
          task.currentPhase = `parent interrupt did not take (${outcome.before} -> ${outcome.after}); inspect the child tab before retrying`;
        }
        task.updatedAt = new Date().toISOString();
        this.persist(task);
      }
      return {
        ...outcome,
        taskId: task.taskId,
        deliveredToAttempt: attempt.attemptId,
        ...(delivery ? { redirect: delivery } : {}),
        guidance: outcome.took
          ? !attemptStillActive
            ? "interrupt was confirmed; the task settled before any redirect could be delivered"
            : delivery
              ? `task remains running; the redirect used the existing follow-up channel${delivery.ackedAt ? " and was observed in child transcript" : " but was not yet observed in child transcript"}`
              : "task remains running but is stopped at its prompt with no new direction; stalled reporting and the wall clock are fallbacks"
          : "interrupt was not confirmed; do not retry blindly—inspect the child tab first",
      };
    } finally {
      // Includes sender throws, redirect/persistence failures, and normal return.
      this.interruptInFlight.delete(task.taskId);
    }
  }

  /** The native session directory used by child sessions. */
  getSessionDir(): string {
    return this.options.sessionDir;
  }

  /** E6: resume recommendation only; pool membership does not gate explicit resume. */
  reusable(taskId: string): boolean {
    const task = this.records.get(taskId);
    return task ? this.isReusable(task) : false;
  }

  /**
   * E4: enqueue a child task and return immediately. Auto-starts the queue
   * pump; duplicate guard runs before a record is created. This is the only
   * dispatch entry point: production delivery is push-only, so nothing on the
   * model-facing surface waits here. `{@link awaitTerminal}` stays available
   * for background push; manual revive retains its own waiter and cancellation
   * policy. `{@link harvest}` is the non-blocking pull read.
   */
  spawn(request: TaskRequest, submitOptions: SubmitOptions = {}): SpawnResult {
    const fingerprint = this.fingerprintForRequest(request, submitOptions);
    if (!request.allowDuplicate) {
      const duplicate = this.findUnreconciledDuplicate(fingerprint);
      if (duplicate) return { task: duplicate, duplicateSuppressed: true };
    }

    const task = this.createTask(request, fingerprint);
    task.readRoots = submitOptions.allowedReadRoots ? [...submitOptions.allowedReadRoots] : undefined;
    task.writeRoots = submitOptions.allowedWriteRoots ? [...submitOptions.allowedWriteRoots] : undefined;
    this.records.set(task.taskId, task);
    this.taskOptions.set(task.taskId, submitOptions);
    this.persist(task);
    this.queue.push(task.taskId);
    void this.pump().catch((error) => {
      this.failQueuedTasks(error instanceof Error ? error.message : String(error));
    });
    return { task, duplicateSuppressed: false };
  }

  /**
   * E4: block until one task reaches a terminal state (or the optional
   * timeout / abort elapses, in which case the task keeps running and
   * `undefined` is returned). Multiple waiters may attach to the same task.
   */
  async awaitTerminal(taskId: string, signal: AbortSignal, timeoutSeconds?: number): Promise<TaskResult | undefined> {
    const task = this.records.get(taskId);
    if (!task) throw new Error(`Pi Sigma task not found: ${taskId}`);
    if (isTaskTerminal(task.status)) return this.resultFor(task);

    let timer: NodeJS.Timeout | undefined;
    let abortHandler: (() => void) | undefined;
    const result = new Promise<TaskResult | undefined>((resolveResult) => {
      const waiter: Waiter = { resolve: resolveResult };
      const list = this.waiters.get(taskId) ?? [];
      list.push(waiter);
      this.waiters.set(taskId, list);

      const detach = () => {
        const current = this.waiters.get(taskId);
        if (!current) return;
        const index = current.indexOf(waiter);
        if (index >= 0) current.splice(index, 1);
        if (current.length === 0) this.waiters.delete(taskId);
      };

      if (timeoutSeconds !== undefined && Number.isFinite(timeoutSeconds)) {
        timer = setTimeout(() => {
          detach();
          resolveResult(undefined);
        }, Math.max(1, timeoutSeconds) * 1_000);
        // This deadline settles an awaited operation, unlike the background
        // activity/scratch timers. Keep it referenced until completion or abort
        // clears it, even when the child itself has no local process handle.
      }

      abortHandler = () => {
        clearTimeout(timer);
        detach();
        resolveResult(undefined);
      };
      if (signal.aborted) abortHandler();
      else signal.addEventListener("abort", abortHandler, { once: true });
    });

    const completed = await result;
    if (timer) clearTimeout(timer);
    if (abortHandler) signal.removeEventListener("abort", abortHandler);
    return completed;
  }

  /**
   * Non-blocking harvest: read whatever is terminal *right now* and name what
   * is still running. There is no `await` anywhere in this method, so it is
   * structurally incapable of holding the parent's turn open — which is the
   * whole point (docs/MAINTENANCE.md §1.2).
   *
   * The two properties that make it the safe pull side:
   * 1. **Nothing is waited for**, so `unfinished` means "still running, report
   *    will be pushed", never "the wait expired".
   * 2. **Only what is actually returned is reconciled.** A blocking path that
   *    suppressed the push for every requested id *up front* would let a child
   *    that was still running when the wait ended have its report swallowed
   *    permanently (`pushTerminalResult` treats a suppressed id as already
   *    consumed and stays silent). Callers must suppress exactly
   *    `items[].taskId` — never `unfinished`.
   *
   * Default scope with no `taskIds`: every task that is still running, plus
   * every terminal task the parent has not consumed yet (`reconciled !== true`),
   * so a bare harvest is "hand me everything that is due".
   */
  harvest(taskIds?: readonly string[]): HarvestResult {
    const targets = taskIds && taskIds.length > 0
      ? taskIds.map((id) => this.resolveTask(id)).filter((task): task is TaskRecord => Boolean(task))
      : this.list().filter((task) => !isTaskTerminal(task.status) || task.reconciled !== true);

    const items: CollectItem[] = [];
    const unfinished: string[] = [];
    const seen = new Set<string>();
    for (const task of targets) {
      if (seen.has(task.taskId)) continue;
      seen.add(task.taskId);
      if (!isTaskTerminal(task.status)) {
        unfinished.push(task.taskId);
        continue;
      }
      const outcome = this.resultFor(task);
      this.reconcile(task.taskId);
      items.push({
        taskId: outcome.task.taskId,
        status: outcome.task.status,
        role: outcome.task.role,
        title: outcome.task.taskTitle,
        report: outcome.report || undefined,
        // A revive may fail before constructing its first new attempt.
        selfReport: outcome.task.attempts.at(-1)?.attemptId !== outcome.task.revivedFrom?.attemptId
          ? parseSelfReport(outcome.task.attempts.at(-1)?.selfReport)
          : undefined,
        error: outcome.task.error,
      });
    }
    return { items, unfinished, board: this.board() };
  }

  async revive(
    request: ReviveRequest,
    signal: AbortSignal,
    reviveOptions: ReviveOptions = {},
  ): Promise<TaskResult> {
    return this.startRevive(request, signal, reviveOptions).completion;
  }

  startRevive(
    request: ReviveRequest,
    signal: AbortSignal,
    reviveOptions: ReviveOptions = {},
  ): { task: TaskRecord; completion: Promise<TaskResult> } {
    const task = this.resolveTask(request.taskId);
    if (!task) throw new Error(`Pi Sigma task not found: ${request.taskId}`);
    const isContinuation = task.status === "completed";
    if (!isContinuation && task.status !== "failed" && task.status !== "cancelled" && task.status !== "orphaned") {
      throw new Error(`task ${task.taskId} is ${task.status}; only failed, cancelled, orphaned, or completed tasks can be revived or continued`);
    }
    if (this.active.has(task.taskId) || this.executions.has(task.taskId)) {
      throw new Error(`task ${task.taskId} is still shutting down its previous child process; wait for terminal settlement before reviving`);
    }
    const reviveLimit = maxRevives();
    if ((task.reviveCount ?? 0) >= reviveLimit) {
      throw new Error(`task ${task.taskId} reached the revive limit (${reviveLimit})`);
    }
    const message = request.message.trim();
    if (!message) throw new Error("revive message must not be empty");
    if (message.length > 20_000) throw new Error("revive message exceeds the 20,000 character limit");

    let sourceAttempt: AttemptRecord | undefined;
    let sessionPath: string | undefined;
    for (const candidate of [...task.attempts].reverse()) {
      const candidatePath = [
        candidate.sessionPath,
        candidate.sessionId === task.childSessionId ? task.childSessionPath : undefined,
        findSessionFile(this.options.sessionDir, candidate.sessionId),
      ].find((path): path is string => Boolean(path && existsSync(path)));
      if (candidatePath) {
        sourceAttempt = candidate;
        sessionPath = candidatePath;
        break;
      }
    }
    if (!sourceAttempt || !sessionPath) {
      throw new Error(`task ${task.taskId} has no preserved child session to revive`);
    }
    sourceAttempt.sessionPath = sessionPath;
    const sessionId = sourceAttempt.sessionId;

    const permissionRoots = this.permissionRootsForTask(task);
    const currentFingerprint = makeDuplicateFingerprint(
      task.role,
      task.prompt,
      permissionRoots.workspaceRoot,
      permissionRoots.readRoots,
      permissionRoots.writeRoots,
    );
    if (task.duplicateKey && currentFingerprint.duplicateKey !== task.duplicateKey) {
      throw new Error(`task ${task.taskId} permission envelope no longer matches its original fingerprint; dispatch a new task instead`);
    }

    // P1 (resume model override): every attempt reads its model off the task
    // record, so a session that died on a dead provider/model would be revived
    // onto the same dead model forever. An explicit, non-empty override is
    // written onto the record *here* — after every precondition that can reject
    // the revive, so a rejected revive never mutates the task — and persisted
    // immediately so the switch survives even if queueing fails. Blank or
    // absent means the recorded model stands, exactly as before.
    // The duplicate fingerprint deliberately ignores `model` (see
    // `makeDuplicateFingerprint`), so overriding the model never weakens the
    // duplicate-dispatch guard nor trips the permission-envelope check above.
    const requestedModel = request.model?.trim();
    if (requestedModel && requestedModel !== task.model) {
      task.model = requestedModel;
      // Q3 (2026-09-10): an override re-anchors the chain instead of closing
      // it. The requested model becomes the new tier 1, and the not-yet-spent
      // declared tiers follow (already-spent tiers are never re-offered),
      // deduped by verbatim model string and capped at MAX_MODEL_TIERS — so a
      // revived task can still auto-advance after another provider failure.
      // With no override `plan.index` stays exactly as it was.
      const plan = task.modelPlan;
      const remaining = plan ? plan.tiers.slice(plan.index + 1) : [];
      const tiers = [
        { model: requestedModel, source: "requested" as const, declared: requestedModel },
        ...remaining,
      ]
        .filter((tier, index, all) => all.findIndex((candidate) => candidate.model === tier.model) === index)
        .slice(0, MAX_MODEL_TIERS);
      task.modelPlan = { tiers, index: 0, declared: tiers.length > 1 };
      this.persist(task);
    }

    const priorReport = this.reportBody(task);
    if (priorReport && (!sourceAttempt.reportPath || !existsSync(sourceAttempt.reportPath))) {
      this.writeAttemptReportArtifact(task, sourceAttempt, priorReport);
    }

    const stoppedStatus = task.status;
    const stoppedReasonRaw = isContinuation
      ? "completed"
      : [stoppedStatus, sourceAttempt.failureKind, task.error].filter(Boolean).join(": ");
    const stoppedReason = stoppedReasonRaw.length > 2_000
      ? `${stoppedReasonRaw.slice(0, 1_997)}...`
      : stoppedReasonRaw;
    const revivedAt = new Date().toISOString();
    const nextReviveCount = (task.reviveCount ?? 0) + 1;
    // A resumed pi session keeps the filesystem authorization it received on
    // its first launch. Keep its per-task scratch root stable too: the runner
    // writes a large revive envelope there, and rotating to a sibling
    // `<taskId>-revive-*` directory strands that brief outside the preserved
    // session's roots. This remains one private directory for this task only.
    const revivedScratchRoot = createTaskScratchRoot(task.taskId);
    const pendingRevive: PendingRevive = {
      sourceAttemptId: sourceAttempt.attemptId,
      sessionId,
      sessionPath,
      reason: stoppedReason,
      message,
      revivedAt,
      kind: isContinuation ? "continuation" : "revive",
      previousConclusion: isContinuation && priorReport ? extractConclusion(priorReport) : undefined,
    };
    task.reviveCount = nextReviveCount;
    task.revivedFrom = {
      taskId: task.taskId,
      attemptId: sourceAttempt.attemptId,
      reason: stoppedReason,
    };
    task.reviveHistory ??= [];
    task.reviveHistory.push({
      revivedAt,
      sourceAttemptId: sourceAttempt.attemptId,
      sessionId,
      sessionPath,
      reason: stoppedReason,
      message,
      kind: isContinuation ? "continuation" : "revive",
    });
    task.pendingRevive = pendingRevive;
    task.childSessionId = sessionId;
    task.childSessionPath = sessionPath;
    task.timeoutSeconds = clampTimeout(request.timeoutSeconds ?? task.timeoutSeconds);
    task.status = "queued";
    task.currentPhase = "waiting for a child slot to revive the preserved session";
    task.finishedAt = undefined;
    task.updatedAt = revivedAt;
    task.lastActivityAt = undefined;
    // Round two must not inherit round one's degradation, its phase, or the
    // idle gap between the two rounds (see `activityAnchorMs`).
    this.clearStalledMarker(task);
    // A revived round must also not inherit a stale waiting marker: the old
    // dialog died with the attempt that reported it, and reading it back would
    // claim the revived child is waiting on a human before it has run at all.
    this.clearBlockedMarker(task);
    task.phaseBeforeStall = undefined;
    task.error = undefined;
    task.pid = undefined;
    task.finalReport = undefined;
    task.partialReport = undefined;
    task.reportPath = undefined;
    task.reconciled = false;
    task.reconciledAt = undefined;
    task.scratchRoot = revivedScratchRoot;
    task.scratchExpiresAt = undefined;
    task.readRoots = uniqueRoots([...permissionRoots.readRoots, task.scratchRoot]);
    task.writeRoots = task.role === "fixer"
      ? uniqueRoots([...permissionRoots.writeRoots, task.scratchRoot])
      : undefined;

    this.taskOptions.set(task.taskId, {
      allowedReadRoots: permissionRoots.readRoots,
      allowedWriteRoots: permissionRoots.writeRoots,
      webSearch: reviveOptions.webSearch,
      onUpdate: reviveOptions.onUpdate,
    });
    this.persist(task);
    this.queue.push(task.taskId);

    const result = new Promise<TaskResult>((resolveResult) => {
      const reviveWaiters = this.waiters.get(task.taskId) ?? [];
      reviveWaiters.push({ resolve: resolveResult });
      this.waiters.set(task.taskId, reviveWaiters);
    });
    const abortHandler = () => {
      void this.cancel(task.taskId, "revive cancelled by parent tool");
    };
    if (signal.aborted) abortHandler();
    else signal.addEventListener("abort", abortHandler, { once: true });

    void this.pump().catch((error) => {
      this.failQueuedTasks(error instanceof Error ? error.message : String(error));
    });

    return { task, completion: result.finally(() => signal.removeEventListener("abort", abortHandler)) };
  }

  async cancel(taskId: string, reason = "cancelled by user"): Promise<boolean> {
    const task = this.records.get(taskId);
    if (!task) return false;
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "orphaned") return false;

    const queuedIndex = this.queue.indexOf(taskId);
    if (queuedIndex >= 0) this.queue.splice(queuedIndex, 1);
    this.taskOptions.delete(taskId);
    this.followUpChannels.delete(taskId);
    const controller = this.active.get(taskId);
    task.status = "cancelled";
    task.error = reason;
    task.currentPhase = "cancelled";
    task.finishedAt = new Date().toISOString();
    task.updatedAt = task.finishedAt;
    task.pendingRevive = undefined;
    task.finalReport = cancellationReport(task, reason);
    if (controller) {
      controller.abort();
    } else {
      if (task.pid && task.pidStartTime && ownerAlive({ pid: task.pid, startTime: task.pidStartTime })) terminatePid(task.pid);
      this.scheduleScratchCleanup(task);
    }
    // Stopping execution is unconditional, even if diagnostics cannot be saved.
    runGuarded("cancel report persistence", () => this.writeReportArtifact(task, task.finalReport!));
    runGuarded("cancel state persistence", () => this.persist(task));

    if (!controller) this.resolveWaiter(task, this.resultFor(task));
    this.emitChange();
    void this.pump();
    return true;
  }

  async cancelForSessions(sessionPaths: readonly string[], reason: string): Promise<void> {
    const targets = new Set(sessionPaths.map(normalizeSessionPath));
    const tasks = this.list().filter((task) => {
      if (targets.has(normalizeSessionPath(task.parentSessionPath))) return true;
      if (task.childSessionPath && targets.has(normalizeSessionPath(task.childSessionPath))) return true;
      return task.attempts.some((attempt) => attempt.sessionPath && targets.has(normalizeSessionPath(attempt.sessionPath)));
    });
    await Promise.all(tasks.map((task) => this.cancel(task.taskId, reason)));
    await Promise.all(tasks.map((task) => this.executions.get(task.taskId)));
  }

  async cancelAll(reason: string): Promise<void> {
    await Promise.all(this.list().map((task) => this.cancel(task.taskId, reason)));
  }

  async removeFinishedForSessions(sessionPaths: readonly string[]): Promise<void> {
    const targets = new Set(sessionPaths.map(normalizeSessionPath));
    for (const task of this.list()) {
      const owned = [task.childSessionPath, ...task.attempts.map((attempt) => attempt.sessionPath)].filter(Boolean) as string[];
      if (owned.some((path) => targets.has(normalizeSessionPath(path))) && isTaskTerminal(task.status) && !this.executions.has(task.taskId)) {
        const reportPaths = [task.reportPath, ...task.attempts.map((attempt) => attempt.reportPath)].filter(Boolean) as string[];
        for (const reportPath of reportPaths) {
          try {
            unlinkSync(reportPath);
          } catch {
            // The session may still be recoverable even when a report is gone.
          }
        }
        if (task.scratchRoot) {
          try {
            removeTaskScratchRoot(task.scratchRoot);
          } catch {
            // Scratch cleanup is best effort; the persisted task is still removable.
          }
        }
        this.followUpChannels.delete(task.taskId);
        this.records.delete(task.taskId);
        this.options.store.remove(task.taskId);
      }
    }
    this.emitChange();
  }

  private initializePersistedRecords(): void {
    for (const task of this.records.values()) {
      let changed = false;
      if (!task.followUps) { task.followUps = []; changed = true; }
      if (task.reviveCount === undefined) { task.reviveCount = 0; changed = true; }
      if (!task.reviveHistory) { task.reviveHistory = []; changed = true; }
      if (task.reconciled === undefined) {
        // Before Job Board existed, terminal synchronous calls normally returned
        // their report immediately. Preserve that behavior without flooding the
        // new board; orphaned work is the exception because no report was returned.
        task.reconciled = task.status !== "orphaned" && !isTaskActive(task.status);
        task.reconciledAt = task.reconciled ? task.finishedAt ?? task.updatedAt : undefined;
        changed = true;
      }
      if (changed) this.options.store.upsert(task);
    }
  }

  private fingerprintForRequest(request: TaskRequest, submitOptions: SubmitOptions): DuplicateFingerprint {
    const workspaceRoot = request.workspaceRoot
      ? resolveAccessRoot(request.workspaceRoot, this.options.parentCwd)
      : resolveAccessRoot(this.options.parentCwd, this.options.parentCwd, "current working directory");
    const readRoots = submitOptions.allowedReadRoots
      ?? resolveAuthorizedReadRoots(this.options.parentCwd, workspaceRoot, request.authorizedPaths ?? []);
    const writeRoots = request.role === "fixer"
      ? submitOptions.allowedWriteRoots
        ?? resolveAuthorizedRoots(this.options.parentCwd, workspaceRoot, request.authorizedPaths ?? [])
      : [];
    return makeDuplicateFingerprint(request.role, request.task, workspaceRoot, readRoots, writeRoots);
  }

  private fingerprintForTask(task: TaskRecord): DuplicateFingerprint {
    if (task.objectiveHash && task.duplicateKey) {
      return { objectiveHash: task.objectiveHash, duplicateKey: task.duplicateKey };
    }
    const roots = this.permissionRootsForTask(task);
    return makeDuplicateFingerprint(task.role, task.prompt, roots.workspaceRoot, roots.readRoots, roots.writeRoots);
  }

  private permissionRootsForTask(task: TaskRecord): {
    workspaceRoot: string;
    readRoots: string[];
    writeRoots: string[];
  } {
    const workspaceRoot = task.workspaceRoot
      ? resolveAccessRoot(task.workspaceRoot, task.parentCwd)
      : resolveAccessRoot(task.parentCwd, task.parentCwd, "current working directory");
    const readRoots = withoutScratchRoot(
      task.readRoots ?? resolveAuthorizedReadRoots(task.parentCwd, workspaceRoot, task.authorizedPaths),
      task.scratchRoot,
    );
    const writeRoots = task.role === "fixer"
      ? withoutScratchRoot(
        task.writeRoots ?? resolveAuthorizedRoots(task.parentCwd, workspaceRoot, task.authorizedPaths),
        task.scratchRoot,
      )
      : [];
    return { workspaceRoot, readRoots: stableRoots(readRoots), writeRoots: stableRoots(writeRoots) };
  }

  private findUnreconciledDuplicate(fingerprint: DuplicateFingerprint): TaskRecord | undefined {
    return this.list().find((task) => {
      if (!isTaskTerminal(task.status) || task.reconciled === true) return false;
      const existing = this.fingerprintForTask(task);
      return existing.objectiveHash === fingerprint.objectiveHash && existing.duplicateKey === fingerprint.duplicateKey;
    });
  }

  private reportBody(task: TaskRecord): string | undefined {
    return task.finalReport
      ?? task.partialReport
      ?? (task.reportPath ? readTextIfExists(task.reportPath) : undefined);
  }

  private createTask(request: TaskRequest, fingerprint: DuplicateFingerprint): TaskRecord {
    const now = new Date().toISOString();
    const taskId = randomUUID();
    const taskTitle = normalizeTitle(request.title ?? request.task);
    const timeoutSeconds = clampTimeout(request.timeoutSeconds);
    return {
      taskId,
      parentSessionPath: this.options.parentSessionPath,
      parentCwd: this.options.parentCwd,
      role: request.role,
      taskTitle,
      prompt: request.task,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      currentPhase: "waiting for a child slot",
      attemptNumber: 0,
      attempts: [],
      timeoutSeconds,
      model: request.model,
      // The plan carries the mutable `index` the attempt loop advances in place,
      // so it is stored as a private copy: a caller that ever reused one plan
      // object across two tasks would otherwise share (and corrupt) the chain
      // position. Dispatch builds a fresh plan today; this makes the guarantee
      // structural instead of accidental.
      modelPlan: request.modelPlan ? structuredClone(request.modelPlan) : undefined,
      workspaceRoot: request.workspaceRoot,
      authorizedPaths: request.authorizedPaths ?? [],
      objectiveHash: fingerprint.objectiveHash,
      duplicateKey: fingerprint.duplicateKey,
      duplicateOverride: request.allowDuplicate === true ? true : undefined,
      reconciled: false,
      followUps: [],
      reviveCount: 0,
      reviveHistory: [],
      scratchRoot: createTaskScratchRoot(taskId),
    };
  }

  runReview(taskId: string, signal: AbortSignal, run: () => Promise<void>): Promise<void> {
    if (this.records.has(taskId) || this.reviews.has(taskId) || this.active.has(taskId)) {
      return Promise.reject(new Error("duplicate reviewer task"));
    }
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (!this.reviews.delete(taskId)) return;
        const i = this.queue.indexOf(taskId);
        if (i !== -1) this.queue.splice(i, 1);
        reject(new Error("review cancelled before execution"));
      };
      this.reviews.set(taskId, async () => {
        signal.removeEventListener("abort", cancel);
        try { signal.throwIfAborted(); await run(); resolve(); } catch (err) { reject(err); }
      });
      this.queue.push(taskId);
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.active.size < maxActiveChildren() && this.queue.length > 0) {
        const taskId = this.queue.shift();
        if (!taskId) continue;
        const review = this.reviews.get(taskId);
        if (review) {
          this.reviews.delete(taskId);
          this.active.set(taskId, new AbortController());
          void review().finally(() => { this.active.delete(taskId); void this.pump(); });
          continue;
        }
        const task = this.records.get(taskId);
        if (!task || task.status === "cancelled") continue;
        const controller = new AbortController();
        this.active.set(taskId, controller);
        // F1: activity supervision is only worth having while a child is live.
        this.watchActivity();
        const submitOptions = this.taskOptions.get(taskId) ?? {};
        const pendingRevive = task.pendingRevive ? { ...task.pendingRevive } : undefined;
        const execution = this.runTask(task, controller.signal, submitOptions, pendingRevive)
          .catch((error) => this.markUnexpectedFailure(task, error))
          .finally(() => {
            if (this.active.get(taskId) === controller) this.active.delete(taskId);
            if (this.executions.get(taskId) === execution) this.executions.delete(taskId);
            this.taskOptions.delete(taskId);
            this.stopActivityWatch();
            this.emitChange();
            void this.pump();
          });
        this.executions.set(taskId, execution);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runChildAttempt(options: ChildRunOptions, webSearch?: LibrarianSearchDispatch): Promise<ChildRunResult> {
    const runChild = this.options.runChild ?? runPaneChild;
    if (!webSearch || options.role !== "librarian" || !options.profile?.tools.includes("web_search") || options.signal.aborted) {
      return runChild(options);
    }
    let grant: Awaited<ReturnType<typeof openLibrarianSearchBridge>>;
    try {
      // This root also appears in blockedReadRoots. Only the extension can
      // read the grant; the model or a sibling cannot use a file tool for it.
      grant = await openLibrarianSearchBridge(dirname(this.options.store.dir), webSearch, options.signal);
    } catch {
      // Preserve the child's local research tools if IPC is unavailable.
      // web_search reports the missing capability and never dials on its own.
      return runChild(options);
    }
    try {
      return await runChild({ ...options, webSearchGrantPath: grant.grantPath });
    } finally {
      await grant.close();
    }
  }

  private async runTask(
    task: TaskRecord,
    signal: AbortSignal,
    submitOptions: SubmitOptions,
    pendingRevive?: PendingRevive,
  ): Promise<void> {
    const scratchRoot = task.scratchRoot ?? createTaskScratchRoot(task.taskId);
    task.scratchRoot = scratchRoot;
    const isRevive = Boolean(pendingRevive);
    // Snapshotted for the whole run: the phase strings below are persisted, so a
    // mid-run budget change must not rewrite the denominator on a later attempt.
    const configuredAttempts = maxAttempts();
    const maxRunAttempts = isRevive ? 1 : configuredAttempts;
    let runAttempt = 0;
    let lastTransientPersistAt = 0;

    while (runAttempt < maxRunAttempts && task.status !== "cancelled") {
      runAttempt += 1;
      // H3: resolve the role profile exactly once per attempt, BEFORE any
      // attempt record or spawn — the same object feeds the prompt body and
      // the runner's `--tools`/guard env. A missing file falls back to the
      // built-in tables (one-time stderr note); a corrupt file throws here
      // with the role name and reason, and `markUnexpectedFailure`
      // terminalizes the task without ever spawning a pane. A corrupt
      // profile is a static config error: an automatic sibling retry would
      // reread the same file, so no retry is attempted.
      const profile = loadRoleProfile(task.role);
      // Automatic siblings get only the preceding attempt's recorded facts.
      // First launches and explicit resume keep their existing envelopes.
      const previousAttempt = runAttempt > 1 ? task.attempts.at(-1) : undefined;
      task.attemptNumber += 1;
      const attempt: AttemptRecord = {
        attemptId: createAttemptId(),
        sessionId: pendingRevive?.sessionId ?? randomUUID(),
        status: "starting",
        resumed: isRevive || undefined,
        resumedFromAttemptId: pendingRevive?.sourceAttemptId,
        // The model this attempt will actually run on: today this fact only
        // survives inside the pane argv embedded in `error`; recording it makes
        // per-attempt audit possible (design §9).
        model: task.model,
      };
      this.followUpChannels.delete(task.taskId);
      task.attempts.push(attempt);
      if (pendingRevive) task.pendingRevive = undefined;
      task.childSessionId = attempt.sessionId;
      task.status = "starting";
      // A new attempt starts a clean stall clock: no leftover marker, and no
      // phase from a previous round for a clear to restore.
      this.clearStalledMarker(task);
      // Same rule for the waiting marker: the previous attempt's dialog is over
      // (it died with the attempt, whether the runner saw `blockedCleared` or
      // not), so the new attempt must not be born reading as blocked.
      this.clearBlockedMarker(task);
      task.phaseBeforeStall = undefined;
      task.startedAt ??= new Date().toISOString();
      task.currentPhase = isRevive
        ? `starting revived attempt ${task.attemptNumber}`
        : `starting automatic attempt ${runAttempt}/${configuredAttempts}`;
      task.updatedAt = new Date().toISOString();
      this.persist(task);
      this.emitProgress(task, { phase: task.currentPhase }, submitOptions);

      const fallbackWorkspaceRoot = task.workspaceRoot
        ? resolveAccessRoot(task.workspaceRoot, task.parentCwd)
        : resolveAccessRoot(task.parentCwd, task.parentCwd, "current working directory");
      const configuredReadRoots = submitOptions.allowedReadRoots
        ?? task.readRoots
        ?? resolveAuthorizedReadRoots(task.parentCwd, fallbackWorkspaceRoot, task.authorizedPaths);
      const allowedReadRoots = uniqueRoots([...configuredReadRoots, scratchRoot]);
      const configuredWriteRoots = task.role === "fixer"
        ? submitOptions.allowedWriteRoots
          ?? task.writeRoots
          ?? resolveAuthorizedRoots(task.parentCwd, fallbackWorkspaceRoot, task.authorizedPaths, task.taskId)
        : [];
      const allowedRoots = task.role === "fixer"
        ? uniqueRoots([...configuredWriteRoots, scratchRoot]).filter((root) => !isTopLevelTempRoot(root))
        : [];
      task.readRoots = allowedReadRoots;
      task.writeRoots = task.role === "fixer" ? allowedRoots : undefined;
      const childName = makeChildSessionName(task.role, task.taskTitle, attempt.sessionId);
      task.childPrompt = pendingRevive
        ? pendingRevive.kind === "continuation"
          ? makeContinuationPrompt(
            task.role,
            task.prompt,
            pendingRevive.previousConclusion ?? "",
            pendingRevive.message,
            allowedRoots,
            allowedReadRoots,
            scratchRoot,
            profile,
          )
          : makeRevivePrompt(
            task.role,
            task.prompt,
            pendingRevive.reason,
            pendingRevive.message,
            allowedRoots,
            allowedReadRoots,
            scratchRoot,
            profile,
          )
        : makeChildPrompt(task.role, task.prompt, allowedRoots, allowedReadRoots, scratchRoot, profile, previousAttempt);
      task.systemSnapshot = makeSystemSnapshot(task.childPrompt, [
        ...CHILD_CONTEXT_SOURCES,
        ...(previousAttempt ? ["pi-sigma:retry-handoff"] : []),
        ...(pendingRevive?.kind === "continuation" ? ["pi-sigma:continuation-envelope"] : []),
        ...(pendingRevive && pendingRevive.kind !== "continuation" ? ["pi-sigma:revive-envelope"] : []),
        // No `pi-sigma:provider-bridge` source here: the bridge is captured and
        // threaded but never delivered to a child, and a provenance label that
        // claims otherwise is worse than none (design appendix B). Reported as
        // a dropped tier at dispatch instead.
      ]);
      attempt.status = "running";
      attempt.startedAt = new Date().toISOString();
      task.status = "running";
      task.currentPhase = isRevive ? "revived child is working" : "child is working";
      task.updatedAt = new Date().toISOString();
      this.persist(task);
      this.emitProgress(task, { phase: task.currentPhase }, submitOptions);

      const result = await this.runChildAttempt({
        role: task.role,
        taskId: task.taskId,
        prompt: task.prompt,
        name: childName,
        // The child's *session* cwd, not the parent's. pi resolves the header we
        // pre-write into `SessionManager.cwd` → `ctx.cwd` (`session-manager`
        // `open` prefers `header.cwd` over the process cwd), and every built-in
        // file tool then parses relative paths against it. Passing the parent
        // cwd made a fixer whose workspaceRoot differs read and write one tree
        // while `run` executed in another — measured, not theorized. Keep it
        // pinned to the normalized workspaceRoot below so the header, the pane
        // process cwd and the write roots all name the same tree.
        cwd: fallbackWorkspaceRoot,
        parentSessionPath: task.parentSessionPath,
        sessionDir: pendingRevive?.sessionPath ? dirname(pendingRevive.sessionPath) : this.options.sessionDir,
        sessionId: attempt.sessionId,
        attemptId: attempt.attemptId,
        resumeSessionPath: pendingRevive?.sessionPath,
        model: task.model,
        allowedReadRoots,
        // Normalized, never the raw request string: the runner forwards this to
        // herdr's `--cwd` and to `PI_SIGMA_WORKSPACE_ROOT`, neither of which
        // shares the parent-cwd basis `resolveAccessRoot` just used above.
        workspaceRoot: fallbackWorkspaceRoot,
        scratchRoot,
        childPrompt: task.childPrompt,
        profile,
        blockedReadRoots: [this.options.store.legacyDir, dirname(this.options.store.dir)],
        allowedWriteRoots: allowedRoots,
        timeoutSeconds: task.timeoutSeconds,
        signal,
        onStarted: (pid, sessionPath) => {
          task.pid = pid;
          task.pidStartTime = pid ? processStartTime(pid) : undefined;
          if (sessionPath) {
            task.childSessionPath = sessionPath;
            attempt.sessionPath = sessionPath;
          }
          task.updatedAt = new Date().toISOString();
          this.persist(task);
        },
        onProgress: (update) => {
          // H5: the waiting marker is *not* activity. A child that has been
          // staring at a dialog for ten minutes must not have its stall clock
          // reset by the very signal that says it is stuck — but the marker
          // itself still has to reach the record, which is what `observeBlocked`
          // does before anything else touches the task.
          if (update.blocked || update.blockedCleared) {
            this.observeBlocked(task, update, Date.now());
          }
          const activityOnly = update.transient === true && ACTIVITY_ONLY_PHASES.has(update.phase);
          if (update.activityAt) {
            const observed = Date.parse(update.activityAt);
            const previous = parseTime(task.lastActivityAt);
            // The anchor only ever moves forward, and repeating a stale stamp
            // is not a cure for a silence we are already reporting.
            const fresh = Number.isFinite(observed) && (previous === undefined || observed > previous);
            if (fresh) {
              task.lastActivityAt = update.activityAt;
              // A real signal is the cheapest possible stall cure. Activity-only
              // telemetry restores the durable pre-stall phase; ordinary updates
              // (including existing transient ones) write their phase below.
              if (task.stalled) this.clearStalled(task, Date.now(), { restorePhase: activityOnly });
            }
          }
          // Existing transient updates still own their phase semantics (for
          // example `waiting cleared`). High-frequency footer/generation
          // signals are activity-only, so they cannot turn the Job Board or
          // persisted ledger into a telemetry ticker.
          if (!activityOnly) task.currentPhase = update.detail ? `${update.phase}: ${update.detail}` : update.phase;
          const now = Date.now();
          task.updatedAt = new Date(now).toISOString();
          if (!update.transient || now - lastTransientPersistAt >= 10_000) {
            this.persist(task);
            if (update.transient) lastTransientPersistAt = now;
          } else {
            this.emitChange();
          }
          this.emitProgress(task, update, submitOptions);
        },
        onFollowUpReady: (send) => {
          const latestAttempt = task.attempts.at(-1);
          if (latestAttempt?.attemptId !== attempt.attemptId || task.status !== "running") return;
          this.followUpChannels.set(task.taskId, { attemptId: attempt.attemptId, send });
          task.currentPhase = `${isRevive ? "revived child" : "child"} is working; follow-up channel ready`;
          task.updatedAt = new Date().toISOString();
          this.persist(task);
        },
        onInterruptReady: (interrupt) => {
          const latestAttempt = task.attempts.at(-1);
          if (latestAttempt?.attemptId !== attempt.attemptId || task.status !== "running") return;
          this.interruptChannels.set(task.taskId, { attemptId: attempt.attemptId, interrupt });
        },
        onInterrupted: (observation) => this.observeInterrupted(task, attempt.attemptId, observation),
        onFollowUpAcknowledged: (requestId, ackedAt) => {
          const followUp = task.followUps?.find((record) => record.requestId === requestId);
          if (!followUp) return;
          followUp.ackedAt = ackedAt;
          followUp.warning = undefined;
          followUp.error = undefined;
          task.updatedAt = ackedAt;
          this.persist(task);
        },
        onFollowUpClosed: () => {
          const channel = this.followUpChannels.get(task.taskId);
          if (channel?.attemptId === attempt.attemptId) this.followUpChannels.delete(task.taskId);
        },
      }, submitOptions.webSearch);

      const activeChannel = this.followUpChannels.get(task.taskId);
      if (activeChannel?.attemptId === attempt.attemptId) this.followUpChannels.delete(task.taskId);
      const activeInterrupt = this.interruptChannels.get(task.taskId);
      if (activeInterrupt?.attemptId === attempt.attemptId) this.interruptChannels.delete(task.taskId);
      this.interruptEpisodes.delete(task.taskId);
      this.interruptRedirectPending.delete(task.taskId);
      this.redirectedInterruptCredits.delete(task.taskId);
      attempt.sessionPath = result.sessionPath ?? attempt.sessionPath;
      task.childSessionPath = result.sessionPath ?? task.childSessionPath;
      task.pid = undefined;
      task.pidStartTime = undefined;
      attempt.finishedAt = result.finishedAt;
      attempt.exitCode = result.exitCode;
      attempt.failureKind = result.failureKind;
      attempt.retryable = result.retryable;
      attempt.report = result.report || undefined;
      const selfReport = result.report.trim() ? parseSelfReport(result.selfReport) : undefined;
      if (selfReport) attempt.selfReport = selfReport;
      if (result.report.trim()) this.writeAttemptReportArtifact(task, attempt, result.report);
      if (result.securityWarnings?.length) {
        attempt.securityWarnings = [...result.securityWarnings];
        task.securityWarnings = uniqueStrings([...(task.securityWarnings ?? []), ...result.securityWarnings]);
      }
      // The attempt that observed any wait is over the moment its runner returns
      // (child settled, whatever the verdict). A wait is an observation *by* that
      // live child, so it dies here — otherwise it would linger through a
      // retry backoff (`status: "retrying"` is still `isChildActive`) and
      // re-report the dead dialog on the next supervision tick. Every branch
      // below persists, so the cleared state is durable.
      this.clearBlockedMarker(task);

      if (result.cancelled || signal.aborted || (task.status as string) === "cancelled") {
        attempt.status = "cancelled";
        task.status = "cancelled";
        task.error = result.error ?? task.error ?? "cancelled";
        task.partialReport = result.report || undefined;
        const report = result.report || cancellationReport(task, result.error ?? task.error);
        task.finalReport = report;
        task.pendingRevive = undefined;
        task.finishedAt = result.finishedAt;
        task.currentPhase = "cancelled";
        if (!attempt.reportPath) this.writeAttemptReportArtifact(task, attempt, report);
        this.writeReportArtifact(task, report);
        this.scheduleScratchCleanup(task);
        this.persist(task);
        this.resolveWaiter(task, this.resultFor(task));
        return;
      }

      if (!result.infraFailure && result.report.trim()) {
        attempt.status = "completed";
        task.status = "completed";
        task.error = undefined;
        task.partialReport = undefined;
        task.finalReport = result.report;
        task.pendingRevive = undefined;
        task.finishedAt = result.finishedAt;
        task.currentPhase = "completed";
        this.writeReportArtifact(task, result.report);
        this.scheduleScratchCleanup(task);
        this.persist(task);
        this.resolveWaiter(task, this.resultFor(task));
        return;
      }

      attempt.status = "failed";
      attempt.error = result.error ?? (result.stderr || `child exited with code ${result.exitCode}`);
      task.error = attempt.error;
      task.partialReport = result.report || task.partialReport;

      // Step 2 of the model fallback chain (design §7): judge a provider-side
      // failure BEFORE the legacy `canRetry` branch. A provider that died
      // mid-attempt must not be retried on the same tier — that would be the
      // retry storm §2 refuses — so a qualifying failure advances the chain
      // and loops; everything else falls through to the untouched pre-fallback
      // branches below (C12: no chain → byte-identical behaviour).
      //
      // The nine §7.1 conditions, all of which must hold:
      //  1. the plan declares a chain with a next tier — `nextModelTier`;
      //  2. the attempt produced no report and was not cancelled —
      //     `classifyProviderFailure` refuses a non-empty report, and a
      //     cancelled attempt returned from the cancellation branch above;
      //  3. `failureKind` is in the whitelist and 4. the classifier hit —
      //     both live inside `classifyProviderFailure` (design §8);
      //  5. not a revive/continuation — `!isRevive`;
      //  6. still inside the attempt budget — `runAttempt < maxRunAttempts`;
      //  7. the next tier's model was never tried by this task (defense in
      //     depth: plan construction already dedups, C3);
      //  8. `limits.modelFallbacks` is deliberately NOT re-read here:
      //     dispatch already capped `plan.tiers` against the env, so the plan
      //     length is the authoritative depth at runtime;
      //  9. not aborted — `!signal.aborted`.
      const verdict = classifyProviderFailure(result);
      const nextTier = verdict ? nextModelTier(task.modelPlan) : undefined;
      const nextTierAlreadyTried = nextTier !== undefined
        && task.attempts.some((previous) => previous.model === nextTier.model);
      if (
        verdict
        && nextTier
        && !nextTierAlreadyTried
        && !isRevive
        && runAttempt < maxRunAttempts
        && !signal.aborted
      ) {
        const plan = task.modelPlan!;
        plan.index += 1;
        task.modelAdvances = [
          ...(task.modelAdvances ?? []),
          {
            at: new Date().toISOString(),
            from: task.model ?? "",
            to: nextTier.model,
            class: verdict.class,
            attemptId: attempt.attemptId,
            reason: `${verdict.class} failure: ${verdict.evidence}`,
          },
        ];
        task.model = nextTier.model;
        task.currentPhase = `provider ${verdict.class} failure; advancing to model tier ${plan.index + 1}/${plan.tiers.length} (${nextTier.model})`;
        task.updatedAt = new Date().toISOString();
        // C7: the advance is persisted BEFORE any spawn or continue, and
        // `plan.index` / `modelAdvances` travel in the same write — a crash
        // after this point resumes from tier N+1 instead of re-advancing.
        this.persist(task);
        this.emitProgress(task, { phase: task.currentPhase }, submitOptions);
        await delay(retryDelay(runAttempt), signal);
        // New sibling: the loop starts a fresh attempt on the new model (new
        // sessionId, same taskId, no transcript resume — the revived session
        // is the only path that resumes, D16).
        continue;
      }

      const canRetry = !isRevive
        && result.infraFailure
        && result.retryable
        && runAttempt < maxRunAttempts
        && !signal.aborted;
      if (canRetry) {
        task.status = "retrying";
        task.currentPhase = `retryable ${result.failureKind ?? "infrastructure"} failure; starting a new sibling (${runAttempt + 1}/${configuredAttempts})`;
        task.updatedAt = new Date().toISOString();
        this.persist(task);
        this.emitProgress(task, { phase: task.currentPhase }, submitOptions);
        await delay(retryDelay(runAttempt), signal);
        continue;
      }

      task.status = "failed";
      task.pendingRevive = undefined;
      task.finishedAt = result.finishedAt;
      task.currentPhase = result.failureKind ? `failed: ${result.failureKind}` : "failed";
      task.finalReport = failureReport(task);
      if (!attempt.reportPath) this.writeAttemptReportArtifact(task, attempt, task.finalReport);
      this.writeReportArtifact(task, task.finalReport);
      this.scheduleScratchCleanup(task);
      this.persist(task);
      this.resolveWaiter(task, this.resultFor(task));
      return;
    }

    // Cancellation can arrive during the backoff between automatic attempts,
    // when no child runner exists to produce the usual cancelled result.
    if (task.status === "cancelled" || signal.aborted) {
      task.status = "cancelled";
      task.pendingRevive = undefined;
      task.error ??= "cancelled";
      task.finishedAt ??= new Date().toISOString();
      task.updatedAt = new Date().toISOString();
      task.currentPhase = "cancelled";
      task.finalReport ??= cancellationReport(task, task.error);
      this.writeReportArtifact(task, task.finalReport);
      this.scheduleScratchCleanup(task);
      this.persist(task);
      this.resolveWaiter(task, this.resultFor(task));
    }
  }

  private markUnexpectedFailure(task: TaskRecord, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (task.status === "cancelled") {
      task.error ??= message;
      task.updatedAt = new Date().toISOString();
      runGuarded("cancelled task failure persistence", () => this.persist(task));
      this.resolveWaiter(task, this.resultFor(task));
      return;
    }
    this.followUpChannels.delete(task.taskId);
    task.pendingRevive = undefined;
    task.status = "failed";
    task.error = message;
    task.finishedAt = new Date().toISOString();
    task.currentPhase = "manager failure";
    task.finalReport = failureReport(task);
    runGuarded("failed task report persistence", () => this.writeReportArtifact(task, task.finalReport!));
    this.scheduleScratchCleanup(task);
    runGuarded("failed task state persistence", () => this.persist(task));
    this.resolveWaiter(task, this.resultFor(task));
  }

  private recoverStaleTasks(): void {
    for (const task of this.records.values()) {
      if (task.status === "queued") this.queue.push(task.taskId);
      else if (task.status === "starting" || task.status === "running" || task.status === "retrying") {
        // Live in-process runs survive reload via host-runtime, never here.
        // A new host must not pretend to own a previous process's controllers
        // or automatically re-execute its unknown side effects.
        this.followUpChannels.delete(task.taskId);
        task.pendingRevive = undefined;
        task.status = "orphaned";
        task.error = "Pi Sigma was restarted before this task reached a terminal state";
        task.currentPhase = "orphaned";
        task.finishedAt = new Date().toISOString();
        task.updatedAt = task.finishedAt;
        task.reconciled = false;
        task.reconciledAt = undefined;
        task.finalReport = failureReport(task);
        this.writeReportArtifact(task, task.finalReport);
        // The old child may still be using this directory. Only a later
        // explicit, owned run can establish that it is safe to reclaim it.
        task.scratchExpiresAt = undefined;
        this.persist(task);
      }
    }
  }

  private persist(task: TaskRecord): void {
    // A stall describes a *live* child. It must never outlive the attempt that
    // observed it, so settling a task also settles its marker.
    if (task.stalled && !isChildActive(task.status)) this.clearStalledMarker(task);
    // Same invariant for the waiting marker, and for the same reason: a wait is
    // an observation by a live child. Cancelled / completed / failed / orphaned
    // records keep the residue no longer (the `revive` path would otherwise
    // revive a task that reads as blocked before it does any work).
    if (task.blockedSince !== undefined && !isChildActive(task.status)) this.clearBlockedMarker(task);
    this.options.store.upsert(task);
    this.emitChange();
  }

  private emitChange(): void {
    // H5 lifecycle: publish the authoritative active wait set on every change
    // (persist/terminal/cancel/removal all funnel through here), so the
    // notifier's per-episode budget and frozen rhythm are released the moment a
    // wait ends instead of by a FIFO cap. Published *before* `onChange` so a
    // throwing UI hook can never leave the notifier's set stale.
    this.publishBlockedEpisodes();
    runGuarded("task change notification", () => this.options.onChange?.(this.list()));
  }

  /**
   * Hand the notifier the authoritative set of live waits. Guarded: a throwing
   * bystander must never travel back into the path that only meant to record a
   * change. Called from `emitChange` and once at construction, so a manager
   * created over persisted records (reload/restore) initializes the notifier's
   * active set before any notify can be judged against it.
   */
  private publishBlockedEpisodes(): void {
    const active: BlockedEpisodeRef[] = [];
    for (const task of this.records.values()) {
      if (isBlocked(task) && task.blockedSince !== undefined) active.push({ taskId: task.taskId, blockedSince: task.blockedSince });
    }
    runGuarded("TaskManager blocked episodes sync", () => this.options.onBlockedEpisodesChanged?.(active));
  }

  private emitProgress(task: TaskRecord, update: ProgressUpdate, submitOptions: SubmitOptions): void {
    runGuarded("task progress notification", () => submitOptions.onUpdate?.(task, update));
  }

  private resultFor(task: TaskRecord): TaskResult {
    const report = this.reportBody(task) ?? failureReport(task);
    return { task, report };
  }

  private resolveWaiter(task: TaskRecord, result: TaskResult): void {
    if (isTaskTerminal(task.status)) {
      this.active.delete(task.taskId);
      this.taskOptions.delete(task.taskId);
      this.followUpChannels.delete(task.taskId);
    }
    const waiters = this.waiters.get(task.taskId);
    if (!waiters || waiters.length === 0) return;
    this.waiters.delete(task.taskId);
    for (const waiter of waiters) waiter.resolve(result);
  }

  /**
   * E6: whether to recommend a terminal task for resume: within the recency
   * window, below the per-role recommendation cap, and below MAX_REVIVES.
   * A zero cap hides recommendations. Neither the cap nor the window gates
   * explicit resume; permissions, a preserved session and revive budget still apply.
   */
  private isReusable(task: TaskRecord): boolean {
    if (!isTaskTerminal(task.status)) return false;
    if ((task.reviveCount ?? 0) >= maxRevives()) return false;
    const finishedAt = Date.parse(task.finishedAt ?? task.updatedAt);
    if (!Number.isFinite(finishedAt)) return false;
    const windowMs = this.options.reuse.windowMinutes * 60_000;
    if (Date.now() - finishedAt > windowMs) return false;
    const roleSiblings = this.list()
      .filter((candidate) => candidate.role === task.role && isTaskTerminal(candidate.status))
      .sort((a, b) => Date.parse(b.finishedAt ?? b.updatedAt) - Date.parse(a.finishedAt ?? a.updatedAt));
    const rank = roleSiblings.indexOf(task);
    return rank >= 0 && rank < this.options.reuse.maxSessionsPerRole;
  }

  private writeReportArtifact(task: TaskRecord, report: string): void {
    const reportPath = join(this.options.store.dir, "reports", `${task.taskId}.md`);
    writeTextAtomically(reportPath, report);
    task.reportPath = reportPath;
  }

  private writeAttemptReportArtifact(task: TaskRecord, attempt: AttemptRecord, report: string): void {
    const reportPath = join(this.options.store.dir, "reports", task.taskId, `${attempt.attemptId}.md`);
    writeTextAtomically(reportPath, report);
    attempt.reportPath = reportPath;
  }

  private failQueuedTasks(message: string): void {
    for (const taskId of this.queue.splice(0)) {
      if (this.reviews.has(taskId)) { this.queue.push(taskId); continue; }
      const task = this.records.get(taskId);
      if (!task) continue;
      this.taskOptions.delete(taskId);
      this.followUpChannels.delete(taskId);
      task.pendingRevive = undefined;
      task.status = "failed";
      task.error = message;
      task.finishedAt = new Date().toISOString();
      task.currentPhase = "manager failure";
      task.finalReport = failureReport(task);
      this.writeReportArtifact(task, task.finalReport);
      this.scheduleScratchCleanup(task);
      this.persist(task);
      this.resolveWaiter(task, this.resultFor(task));
    }
  }

  private scheduleScratchCleanup(task: TaskRecord): void {
    if (!task.scratchRoot || task.scratchExpiresAt) return;
    const expiresAt = Date.now() + SIGMA_SCRATCH_TTL_MS;
    const scheduledExpiry = new Date(expiresAt).toISOString();
    const scheduledScratchRoot = task.scratchRoot;
    task.scratchExpiresAt = scheduledExpiry;
    const timer = setTimeout(() => {
      const current = this.records.get(task.taskId);
      if (
        !current
        || isTaskActive(current.status) || current.status === "orphaned"
        || current.scratchExpiresAt !== scheduledExpiry
        || current.scratchRoot !== scheduledScratchRoot
      ) return;
      try {
        removeTaskScratchRoot(scheduledScratchRoot);
      } catch {
        // A later manager startup can retry cleanup from the persisted record.
      }
    }, SIGMA_SCRATCH_TTL_MS);
    timer.unref();
  }

  private cleanupExpiredScratchRoots(): void {
    const now = Date.now();
    for (const task of this.records.values()) {
      if (!task.scratchRoot || !task.scratchExpiresAt || isTaskActive(task.status) || task.status === "orphaned") continue;
      if (Date.parse(task.scratchExpiresAt) <= now) removeTaskScratchRoot(task.scratchRoot);
    }
  }
}

function makeDuplicateFingerprint(
  role: SigmaRole,
  task: string,
  workspaceRoot: string,
  readRoots: readonly string[],
  writeRoots: readonly string[],
): DuplicateFingerprint {
  const normalizedTask = normalizeObjectiveTask(task);
  const canonicalWorkspace = canonicalExistingAncestor(workspaceRoot);
  const objectiveHash = hashValue({ role, workspaceRoot: canonicalWorkspace, task: normalizedTask });
  const duplicateKey = hashValue({
    role,
    workspaceRoot: canonicalWorkspace,
    task: normalizedTask,
    readRoots: stableRoots(readRoots),
    writeRoots: stableRoots(writeRoots),
  });
  return { objectiveHash, duplicateKey };
}

function normalizeObjectiveTask(task: string): string {
  return task
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

function hashValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function stableRoots(roots: readonly string[]): string[] {
  return [...new Set(roots.map((root) => canonicalExistingAncestor(root)))].sort();
}

function withoutScratchRoot(roots: readonly string[], scratchRoot: string | undefined): string[] {
  if (!scratchRoot) return [...roots];
  const scratch = canonicalExistingAncestor(scratchRoot);
  return roots.filter((root) => canonicalExistingAncestor(root) !== scratch);
}

/**
 * Wall time of the *latest attempt*, not of the task's whole life.
 *
 * Measured on a live resumed turn: a continuation that took ~30s was pushed as
 * `completed (51m01s)`, because `task.startedAt` is assigned once with `??=`
 * and is never reset by revive — so the idle gap between two rounds got billed
 * to the second one. Any "how long did this take" surface must go through here
 * (the result push and the Job Board's activeForSeconds both did).
 */
export function attemptDurationSeconds(
  task: Pick<TaskRecord, "startedAt" | "finishedAt" | "attempts">,
  now?: number,
): number | undefined {
  const attempt = task.attempts?.[task.attempts.length - 1];
  const startedAt = attempt?.startedAt ?? task.startedAt;
  if (!startedAt) return undefined;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return undefined;
  const endedAt = attempt?.finishedAt ?? task.finishedAt;
  const end = endedAt ? Date.parse(endedAt) : (now ?? Date.now());
  if (!Number.isFinite(end)) return undefined;
  return Math.max(0, Math.round((end - start) / 1000));
}

function elapsedSeconds(startedAt: string, now: number): number {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now - started) / 1_000));
}

type StalledView = Pick<TaskRecord, "status" | "stalled" | "stalledSinceAt" | "stalledThresholdSeconds">;

/**
 * A child process exists for these statuses. `queued` deliberately does not
 * qualify: a task waiting for a slot is starved by the queue, not stalled by
 * its child, and flagging it would blame the wrong thing.
 */
function isChildActive(status: TaskRecord["status"]): boolean {
  return status === "starting" || status === "running" || status === "retrying";
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * Newest mtime among every plausible transcript for the current attempt. The
 * attempt path wins conceptually over task.childSessionPath, which may still be
 * a previous round's ghost after resume/retry; header lookup and then the newest
 * same-session file are fallbacks for a path pi created after `onStarted`.
 *
 * This rescue cannot help a thinking-only model turn because pi appends the
 * complete JSONL message only after that turn settles. Pane-footer liveness in
 * `pane-runner.ts` is therefore required alongside it.
 */
export function transcriptActivityMs(task: TaskRecord, sessionDir?: string): number | undefined {
  return newestTranscriptPath(task, sessionDir)?.mtimeMs;
}

/**
 * Every plausible transcript for the current attempt, in the order the record
 * trusts them (see `transcriptActivityMs`), resolved to path + mtime.
 */
export function newestTranscriptPath(
  task: TaskRecord,
  sessionDir?: string,
): { path: string; mtimeMs: number } | undefined {
  const attempt = task.attempts.at(-1);
  const candidates = [
    attempt?.sessionPath,
    sessionDir && attempt?.sessionId ? findSessionFile(sessionDir, attempt.sessionId) : undefined,
    task.childSessionPath,
    sessionDir && attempt?.sessionId ? newestSessionFile(sessionDir, attempt.sessionId) : undefined,
  ];
  let newest: { path: string; mtimeMs: number } | undefined;
  for (const path of new Set(candidates)) {
    if (!path) continue;
    try {
      const mtimeMs = statSync(path).mtimeMs;
      if (newest === undefined || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
    } catch {
      // Missing/unreadable candidates are no evidence; inspect every fallback.
    }
  }
  return newest;
}

/**
 * Fallback B: "the child's transcript still ends in an unanswered tool call", read
 * as an activity anchor. This is the parent-side safety net for the *primary*
 * evidence, which is the child's own tool heartbeat in
 * `runtime/modules/subagent/child/generation-bridge.ts`; it exists for the case where that channel
 * is switched off (`PI_SIGMA_TOOL_INFLIGHT=0`), unavailable, or lost with a pane
 * that died before its TTL did.
 *
 * It is deliberately weaker than the heartbeat and labelled as such: an
 * unanswered tool call is a *state*, not motion — pi wrote that message some time
 * ago and nothing about re-reading it proves the tool is progressing. So the
 * postponement is finite: the evidence carries the child to
 * `toolStartedAt + maxMs` and no further, which is the same
 * `PI_SIGMA_TOOL_INFLIGHT_MAX_MS` ceiling the child publishes under and the same
 * `PI_SIGMA_TOOL_INFLIGHT=0` kill switch turns both off. Past the ceiling this
 * returns `undefined` and the marker raises against the real (stale) anchor, so
 * `stalledSinceAt` and the reported idle stay honest.
 */
export function toolInFlightAnchorMs(input: {
  now: number;
  startedAtMs: number | undefined;
  maxMs: number;
}): number | undefined {
  const startedAt = input.startedAtMs;
  if (startedAt === undefined || !Number.isFinite(startedAt) || !Number.isFinite(input.maxMs)) return undefined;
  const ceiling = startedAt + input.maxMs;
  if (input.now >= ceiling) return undefined;
  return ceiling;
}

/** F1: is a *live* child currently degraded? Never reads as true for a settled task. */
export function isStalled(task: StalledView): boolean {
  return task.stalled === true && isChildActive(task.status);
}

/** How long the silence has run so far, while `stalled` is set. */
export function stalledForSeconds(task: StalledView, now = Date.now()): number | undefined {
  if (!isStalled(task)) return undefined;
  const anchor = parseTime(task.stalledSinceAt);
  if (anchor === undefined) return undefined;
  return Math.max(0, Math.round((now - anchor) / 1_000));
}

/** H5 view of the waiting marker — see `isStalled` for the same per-attempt rule. */
type BlockedView = Pick<TaskRecord, "status" | "blockedSince">;

/**
 * F1's sibling: is a *live* child currently waiting for a human? Like a stall
 * this is an observation, not a status — a settled task can never read as
 * blocked, because the wait it reported died with it.
 */
export function isBlocked(task: BlockedView): boolean {
  return typeof task.blockedSince === "number" && Number.isFinite(task.blockedSince) && isChildActive(task.status);
}

/** How long the current wait has been up, computed at read time. */
export function blockedForSeconds(task: BlockedView, now = Date.now()): number | undefined {
  if (!isBlocked(task) || task.blockedSince === undefined) return undefined;
  return Math.max(0, Math.round((now - task.blockedSince) / 1_000));
}

/** `stalled: no activity for Ns`, recomputed at read time so the number keeps growing. */
export function stalledPhase(task: StalledView, now = Date.now()): string | undefined {
  const seconds = stalledForSeconds(task, now);
  if (seconds === undefined) return undefined;
  return stalledPhaseText(seconds, task.stalledThresholdSeconds);
}

function stalledPhaseText(idleSeconds: number, thresholdSeconds?: number): string {
  return `stalled: no activity for ${idleSeconds}s${thresholdSeconds ? ` (idle threshold ${thresholdSeconds}s; reported, not killed)` : ""}`;
}

function isStalledPhase(phase: string | undefined): boolean {
  return typeof phase === "string" && phase.startsWith("stalled:");
}

function normalizeTitle(title: string): string {
  const compact = title.replace(/\s+/g, " ").trim();
  return compact.length > 160 ? `${compact.slice(0, 157).trimEnd()}...` : compact || "untitled task";
}

function uniqueRoots(roots: readonly string[]): string[] {
  return [...new Set(roots.filter((root) => root.trim().length > 0))];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function isTaskActive(status: TaskRecord["status"]): boolean {
  return status === "queued" || status === "starting" || status === "running" || status === "retrying";
}

function isTaskTerminal(status: TaskRecord["status"]): status is "completed" | "failed" | "cancelled" | "orphaned" {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "orphaned";
}

function clampTimeout(value: number | undefined): number {
  if (!Number.isFinite(value)) return defaultTimeoutSeconds();
  return Math.max(1, Math.min(24 * 60 * 60, Math.floor(value as number)));
}

function retryDelay(attemptNumber: number): number {
  return [250, 750][Math.max(0, Math.min(1, attemptNumber - 1))] ?? 750;
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolveDelay) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      resolveDelay();
    };
    const timer = setTimeout(finish, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      finish();
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Longest prior-report excerpt an E6 continuation envelope carries. */
const CONTINUATION_EXCERPT_LIMIT = 600;

/** Normalize excerpt lines to single-space-separated text, or undefined when empty. */
function normalizeExcerpt(lines: readonly string[]): string | undefined {
  const text = lines.map((line) => line.trim()).filter(Boolean).join(" ").trim();
  return text || undefined;
}

/** Apply the continuation envelope's shared length budget to a normalized excerpt. */
function clipExcerpt(text: string): string {
  return text.length > CONTINUATION_EXCERPT_LIMIT
    ? `${text.slice(0, CONTINUATION_EXCERPT_LIMIT - 3)}...`
    : text;
}

/**
 * Summarise the prior report for an E6 continuation envelope. The Conclusion
 * section wins when the child wrote one; otherwise the envelope carries a
 * length-limited excerpt of the report body, because reports no longer follow a
 * fixed five-section layout. A report with no usable body stays undefined so
 * the envelope says the report is unavailable instead of inventing a conclusion.
 */
function extractConclusion(report: string): string | undefined {
  const lines = report.split(/\r?\n/);
  let capturing = false;
  const collected: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,3}\s*(?:\d+\.\s*)?Conclusion\s*$/i.test(trimmed)) {
      capturing = true;
      continue;
    }
    if (capturing && /^#{1,3}\s/.test(trimmed)) break;
    if (capturing && trimmed) collected.push(trimmed);
  }
  // Fallback: the report's own body text, with Markdown headings treated as
  // structure rather than substance. Headingless prose, lists, and code blocks
  // pass through the same whitespace normalization and length budget as a
  // Conclusion section, so a report without the old fixed layout still yields
  // an excerpt; a report that is all headings stays undefined.
  const text = normalizeExcerpt(collected)
    ?? normalizeExcerpt(lines.filter((line) => !/^#{1,6}\s/.test(line.trim())));
  return text ? clipExcerpt(text) : undefined;
}

/** `tier i/n` label of one model string inside a plan, for the Model chain report section. */
function tierLabel(plan: ModelPlan, model: string): string {
  const index = plan.tiers.findIndex((tier) => tier.model === model);
  return index >= 0 ? `tier ${index + 1}/${plan.tiers.length}` : "tier ?";
}

/** The most recent error text a settled task carries, for the heuristic above. */
function latestErrorText(task: TaskRecord): string {
  return [task.error, ...[...task.attempts].reverse().map((attempt) => attempt.error)]
    .filter((value): value is string => Boolean(value))
    .join("\n");
}

function failureReport(task: TaskRecord): string {
  // C12: every annotation below is gated on the task actually carrying a
  // declared chain (more than one tier). A no-fallback role — no plan, or a
  // single-tier plan — keeps today's report byte for byte.
  const plan = task.modelPlan;
  const chained = plan !== undefined && plan.tiers.length > 1;
  const attempts = task.attempts.map((attempt, index) => {
    const error = attempt.error ?? "unknown child failure";
    const classification = attempt.failureKind
      ? `${attempt.failureKind}; retryable=${attempt.retryable === true ? "yes" : "no"}`
      : `unclassified; retryable=${attempt.retryable === true ? "yes" : "no"}`;
    const lineage = attempt.resumed ? `; revived from ${attempt.resumedFromAttemptId ?? "unknown attempt"}` : "";
    const model = chained ? `; model=${attempt.model ?? "unrecorded"}` : "";
    return `${index + 1}. attempt \`${attempt.attemptId}\` / session \`${attempt.sessionId}\` [${classification}${lineage}${model}]: ${error}`;
  });
  const unackedFollowUps = (task.followUps ?? []).filter((followUp) => !followUp.ackedAt);
  const hasPreservedSession = [task.childSessionPath, ...task.attempts.map((attempt) => attempt.sessionPath)]
    .some((path) => Boolean(path && existsSync(path)));
  return [
    "# Pi Sigma task report",
    "",
    "## Conclusion",
    "",
    `Task \`${task.taskId}\` failed after ${task.attempts.length} attempt(s), including ${task.reviveCount ?? 0} revive attempt(s).`,
    "",
    "## Evidence / sources",
    "",
    ...(attempts.length > 0 ? attempts.map((line) => `- ${line}`) : ["- No child attempt record was produced."]),
    ...(unackedFollowUps.length > 0
      ? unackedFollowUps.map((followUp) => `- Parent follow-up \`${followUp.followUpId}\` for attempt \`${followUp.attemptId}\` not yet observed in child transcript: ${followUp.warning ?? followUp.error ?? followUp.message}`)
      : ["- All recorded parent follow-ups were observed in child transcript, or no follow-up was sent. Record visibility does not confirm the model processed it."]),
    "",
    "## Findings or implementation details",
    "",
    `Role: ${task.role}`,
    `Task: ${task.taskTitle}`,
    `Wall timeout: ${task.timeoutSeconds}s (the only timeout backstop)`,
    `Follow-ups: ${task.followUps?.length ?? 0} total; ${unackedFollowUps.length} not yet observed in child transcript`,
    task.lastActivityAt ? `Last activity: ${task.lastActivityAt}` : "Last activity: none recorded",
    ...(chained && plan
      ? [
        "",
        "## Model chain",
        "",
        ...plan.tiers.map((tier, tierIndex) =>
          `- tier ${tierIndex + 1}/${plan.tiers.length}: ${tier.model} (source ${tier.source}; declared ${tier.declared})`),
        `- index: ${plan.index}${plan.index < plan.tiers.length ? ` (tier ${plan.index + 1}/${plan.tiers.length})` : " (exhausted)"}`,
        ...(task.modelAdvances ?? []).map((advance) =>
          `- advance ${advance.class}: ${tierLabel(plan, advance.from)} ${advance.from} → ${tierLabel(plan, advance.to)} ${advance.to} (attempt \`${advance.attemptId}\`): ${advance.reason}`),
      ]
      : []),
    "",
    "## Uncertainty and risks",
    "",
    "The child did not return a complete report. A timeout or post-accept failure is terminal; automatic siblings are bounded, and a revived attempt is never multiplied by automatic retry.",
    "",
    "## Next steps",
    "",
    "Inspect the preserved attempt metadata and child sessions with subagent_status, /tasks, or /live before continuing.",
    hasPreservedSession && (task.reviveCount ?? 0) < maxRevives()
      ? "If the failure or cancellation cause is now understood, use subagent with resume to continue the preserved child session without changing role or permissions."
      : (task.reviveCount ?? 0) >= maxRevives()
        ? `The task has reached its revive limit (${maxRevives()}); dispatch materially revised work as a new task.`
        : "No preserved child session is available; dispatch materially revised work as a new task.",
    "Re-dispatch rules: an identical unreconciled re-dispatch will be suppressed by the duplicate guard. Adjust the task scope, evidence, role, or permissions before retrying; use allowDuplicate only when an external failure has been fixed and a clean rerun is intentional.",
    ...(looksLikeProviderQuotaError(latestErrorText(task))
      ? ["The failure looks like a provider or quota rejection, not a task defect: pass `model` (provider/model or model id) together with subagent + resume to move the preserved session onto a working model, then retry."]
      : []),
    "",
  ].join("\n");
}

function cancellationReport(task: TaskRecord, reason?: string): string {
  const unackedFollowUps = (task.followUps ?? []).filter((followUp) => !followUp.ackedAt);
  const preservedSessionPath = [task.childSessionPath, ...task.attempts.map((attempt) => attempt.sessionPath)]
    .find((path): path is string => Boolean(path && existsSync(path)));
  return [
    "# Pi Sigma task report",
    "",
    "## Conclusion",
    "",
    `Task \`${task.taskId}\` was cancelled${reason ? `: ${reason}` : "."}`,
    "",
    "## Evidence / sources",
    "",
    `- Role: ${task.role}`,
    `- Task: ${task.taskTitle}`,
    `- Attempts started: ${task.attempts.length}`,
    preservedSessionPath ? `- Preserved child session: ${preservedSessionPath}` : "- No persisted child session artifact is currently available.",
    `- Follow-ups: ${task.followUps?.length ?? 0} total; ${unackedFollowUps.length} not yet observed in child transcript`,
    ...unackedFollowUps.map((followUp) => `- Follow-up \`${followUp.followUpId}\` for attempt \`${followUp.attemptId}\` not yet observed in child transcript: ${followUp.warning ?? followUp.error ?? followUp.message}`),
    "",
    "## Findings or implementation details",
    "",
    "The child transcript, prior attempt reports, and partial output remain available for inspection.",
    "",
    "## Uncertainty and risks",
    "",
    "A follow-up not yet observed in child transcript may not have arrived before cancellation. Record visibility does not confirm the model processed it.",
    "",
    "## Next steps",
    "",
    preservedSessionPath && (task.reviveCount ?? 0) < maxRevives()
      ? "Use subagent with resume only when there is a concrete reason the preserved child session can now continue."
      : (task.reviveCount ?? 0) >= maxRevives()
        ? `The task has reached its revive limit (${maxRevives()}); dispatch materially revised work as a new task.`
        : "No preserved child session is available; dispatch materially revised work as a new task.",
    "",
  ].join("\n");
}

function terminatePid(pid: number): void {
  try {
    if (process.platform !== "win32") kill(-pid, "SIGTERM");
    else kill(pid, "SIGTERM");
  } catch {
    try {
      kill(pid, "SIGTERM");
    } catch {
      // The process may have exited already.
    }
  }
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function normalizeSessionPath(path: string): string {
  return canonicalExistingAncestor(path);
}
