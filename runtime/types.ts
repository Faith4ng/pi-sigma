import { ROLE_TOOLS_FALLBACK } from "./generated/role-fallbacks.ts";
import type { ChildSelfReport } from "./self-report.ts";

export const SIGMA_VERSION = 1 as const;
export const MAX_ACTIVE_CHILDREN = 3 as const;
export const MAX_ATTEMPTS = 3 as const;
export const MAX_REVIVES = 3 as const;

export const MAX_MODEL_TIERS = 3 as const;
export const MAX_MODEL_FALLBACKS = 2 as const;
/** Symbolic fallback entry: resolved at dispatch to the parent session's provider/id. */
export const PARENT_MODEL_TOKEN = "parent" as const;

export const MODEL_TIER_SOURCES = ["requested", "profile", "fallback", "parent", "none"] as const;
export type ModelTierSource = (typeof MODEL_TIER_SOURCES)[number];

export interface ModelTier {
  model: string;
  source: ModelTierSource;
  /** The declared profile text that produced this tier (the literal "parent" for the symbolic entry). */
  declared: string;
}
/**
 * Resolved model chain for one task. `index` points at the tier the *next*
 * attempt must run on; the attempt loop advances it at runtime (Step 2) on a
 * classified provider failure. `declared` is true iff there is more than one
 * usable tier, i.e. iff a runtime fallback is possible at all.
 */
export interface ModelPlan {
  tiers: ModelTier[];
  index: number;
  declared: boolean;
}

export const PROVIDER_FAILURE_CLASSES = ["quota", "auth", "transport"] as const;
export type ProviderFailureClass = (typeof PROVIDER_FAILURE_CLASSES)[number];
export interface ModelAdvanceRecord {
  at: string;
  from: string;
  to: string;
  class: ProviderFailureClass;
  attemptId: string;
  reason: string;
}

export const ROLES = ["explorer", "librarian", "fixer"] as const;
export type SigmaRole = (typeof ROLES)[number];

/**
 * The fallback child tool boundary, used only when a role profile file is
 * missing. The pane runner uses it to build Pi's native `--tools` allowlist;
 * the child guard uses the same value to reject a tool that somehow appears
 * through another registration path.
 *
 * The hand-maintained source is `runtime/agents/<role>.md`; this table is
 * generated from those files by `scripts/generate-role-fallbacks.ts`
 * (`npm run generate:roles`). The universe of *allowed* tool names is a
 * separate, code-owned whitelist (`KNOWN_CHILD_TOOLS` in `role-profile.ts`),
 * so a Markdown edit can narrow or reshape a role but never widen the boundary.
 */
export const ROLE_TOOLS: Record<SigmaRole, readonly string[]> = ROLE_TOOLS_FALLBACK;

export const TASK_STATUSES = [
  "queued",
  "starting",
  "running",
  "retrying",
  "completed",
  "failed",
  "cancelled",
  "orphaned",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const CHILD_FAILURE_KINDS = [
  "spawn_error",
  "startup_timeout",
  "wall_timeout",
  "rpc_rejected",
  "process_error",
  "premature_exit",
  "missing_report",
  "settle_timeout",
] as const;
/**
 * Failure classification of one child attempt. Legacy persisted ledgers may
 * carry kinds that are no longer produced (e.g. the removed rpc runner's
 * `idle_timeout`); `StateStore.load()` normalizes them so old records load
 * instead of surfacing an impossible classification.
 */
export type ChildFailureKind = (typeof CHILD_FAILURE_KINDS)[number];

export interface AttemptRecord {
  /** Optional child declaration for this attempt, never independent verification. */
  selfReport?: ChildSelfReport;
  attemptId: string;
  sessionId: string;
  sessionPath?: string;
  status: Extract<TaskStatus, "starting" | "running" | "retrying" | "completed" | "failed" | "cancelled" | "orphaned">;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  failureKind?: ChildFailureKind;
  retryable?: boolean;
  /** Runtime-only report body; the persisted artifact path is attempt-local. */
  report?: string;
  reportPath?: string;
  resumed?: boolean;
  resumedFromAttemptId?: string;
  securityWarnings?: string[];
  exitCode?: number;
  /**
   * The model this attempt actually ran on. Today that fact lives only inside
   * the pane argv embedded in the attempt's `error` text (see the design doc,
   * appendix A); recording it makes per-attempt audit possible without regexing
   * argv dumps.
   */
  model?: string;
}

export interface FollowUpRecord {
  followUpId: string;
  sentAt: string;
  message: string;
  attemptId: string;
  requestId?: string;
  /** When the follow-up was observed in child transcript; not confirmation the model processed or understood it. */
  ackedAt?: string;
  warning?: string;
  error?: string;
}

export interface ChildFollowUpResult {
  requestId: string;
  queued: boolean;
  /** When the follow-up was observed in child transcript; not confirmation the model processed or understood it. */
  ackedAt?: string;
  warning?: string;
  error?: string;
}

export type ChildFollowUpSender = (message: string) => Promise<ChildFollowUpResult>;

export interface FollowUpDelivery extends ChildFollowUpResult {
  followUpId: string;
  deliveredToAttempt: string;
}

export type InterruptVia = "status" | "aborted-record" | "unknown";

/** Result of the single ESC injection owned by one live child run. */
export interface ChildInterruptOutcome {
  took: boolean;
  via: InterruptVia;
  before: string;
  after: string;
  abortedRecord: boolean;
  attributedTo: "this-call" | "already-interrupted";
  reason?: string;
}

/** One newly observed aborted assistant record in this run's transcript. */
export interface ChildInterruptObservation {
  at: string;
  attributedTo: "this-call" | "transcript-evidence";
}

export type ChildInterruptSender = () => Promise<ChildInterruptOutcome>;

/** TaskManager facade result; redirect delivery uses the existing follow-up ack. */
export interface InterruptDelivery extends ChildInterruptOutcome {
  taskId: string;
  deliveredToAttempt: string;
  redirect?: FollowUpDelivery;
  guidance: string;
}

export interface RevivedFrom {
  taskId: string;
  attemptId: string;
  reason: string;
}

export interface ReviveHistoryRecord {
  revivedAt: string;
  sourceAttemptId: string;
  sessionId: string;
  sessionPath?: string;
  reason: string;
  message: string;
  kind?: "revive" | "continuation";
}

export interface PendingRevive {
  sourceAttemptId: string;
  sessionId: string;
  sessionPath?: string;
  reason: string;
  message: string;
  revivedAt: string;
  kind?: "revive" | "continuation";
  /** For continuation reuse: extracted Conclusion section of the prior report. */
  previousConclusion?: string;
}

export interface SystemSnapshot {
  /** UTF-8 byte length of the explicit child prompt envelope. */
  length: number;
  sha256: string;
  sources: string[];
}

export interface TaskRecord {
  taskId: string;
  /** Kernel identity paired with pid; an old bare pid never authorizes a kill. */
  pidStartTime?: string;
  parentSessionPath: string;
  parentCwd: string;
  role: SigmaRole;
  taskTitle: string;
  prompt: string;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
  currentPhase?: string;
  /** Last valid RPC event observed from the active child. */
  lastActivityAt?: string;
  /**
   * F1 (DESIGN-v2 §15) — activity degradation, **report only**.
   *
   * Deliberately a marker and *not* a member of `TASK_STATUSES`: adding a
   * status here would move the store schema and every switch on status, for an
   * observation that cancels nothing, kills nothing and closes no tab. Cleared
   * as soon as the child produces another signal, and never outlives the
   * attempt that observed it (see `TaskManager.persist`).
   */
  stalled?: boolean;
  /** When the stall was raised, as an ISO timestamp of the last activity seen.
   * The `no activity for Ns` phase text grows from here. */
  stalledSinceAt?: string;
  /** The no-activity budget (seconds) in force when this stall was raised. */
  stalledThresholdSeconds?: number;
  /** Phase text the stall interrupted; restored when the child comes back. */
  phaseBeforeStall?: string;
  /**
   * H5 (DESIGN-v2 §9) — 「blocked 等待真人」: the child opened a blocking dialog
   * and is waiting for a human. **Reported, never acted on.**
   *
   * Same posture as F1's `stalled`: a marker, not a `TaskStatus`, so nothing
   * here widens the state machine, the failure taxonomy or every switch on
   * status. It is raised from the label the *child* published into herdr's pane
   * metadata (`runtime/child/blocked-bridge.ts`) and cleared when that label
   * disappears. The parent has cancel rights only — no code path here can
   * answer a child's dialog.
   *
   * `blockedSince` is a **number (ms)**, not an ISO string, because it is the
   * identity of one waiting episode for the notification budget
   * (`push-notify.ts`): a second wait must produce a second value or it would
   * be silenced by the first episode's spent budget.
   */
  blockedSince?: number;
  /** `sigma:permission` / `sigma:prompt` — how to route the wait. */
  blockedKind?: string;
  /** The label body: which dialog, and what it is asking for. */
  blockedDetail?: string;
  childSessionId?: string;
  childSessionPath?: string;
  reportPath?: string;
  /** Runtime-only report body; StateStore persists reportPath instead. */
  partialReport?: string;
  /** Runtime-only report body; StateStore persists reportPath instead. */
  finalReport?: string;
  /** Exact prompt envelope sent to the child on its latest attempt. */
  childPrompt?: string;
  /** Hash and provenance of all explicit text sent to the child. */
  systemSnapshot?: SystemSnapshot;
  /** Stable normalized objective hash used to shortlist duplicate candidates. */
  objectiveHash?: string;
  /** Stable permission-aware fingerprint; excludes task-specific scratch paths. */
  duplicateKey?: string;
  /** Records an explicit request to bypass duplicate suppression. */
  duplicateOverride?: boolean;
  /** Whether a terminal report has been returned to the parent model. */
  reconciled?: boolean;
  reconciledAt?: string;
  followUps?: FollowUpRecord[];
  reviveCount?: number;
  revivedFrom?: RevivedFrom;
  reviveHistory?: ReviveHistoryRecord[];
  /** Persisted while a revived attempt is queued; consumed when that attempt starts. */
  pendingRevive?: PendingRevive;
  /** Security diagnostics emitted by the child guard, preserved by the parent. */
  securityWarnings?: string[];
  error?: string;
  pid?: number;
  attemptNumber: number;
  attempts: AttemptRecord[];
  timeoutSeconds: number;
  model?: string;
  /**
   * Dispatch-time model chain (invariants: `docs/MAINTENANCE.md` §1.2). Absent on
   * pre-chain records: "no chain", behaviour exactly as before the feature
   * existed. The manager never synthesizes one.
   */
  modelPlan?: ModelPlan;
  /** Audit trail of runtime tier advances; appended by the attempt loop, never by dispatch. */
  modelAdvances?: ModelAdvanceRecord[];
  workspaceRoot?: string;
  authorizedPaths: string[];
  /** Canonical read roots captured for this task, including workspace and /tmp. */
  readRoots?: string[];
  /** Canonical write roots captured for fixer tasks. */
  writeRoots?: string[];
  /** Private scratch directory; a revive rotates it without changing task permissions. */
  scratchRoot?: string;
  /** Set when the terminal task enters scratch cleanup grace time. */
  scratchExpiresAt?: string;
}

export interface PersistedState {
  version: typeof SIGMA_VERSION;
  /** StateStore strips runtime-only report bodies before serializing this map. */
  tasks: Record<string, TaskRecord>;
}

export interface TaskRequest {
  role: SigmaRole;
  task: string;
  title?: string;
  timeoutSeconds?: number;
  workspaceRoot?: string;
  authorizedPaths?: string[];
  model?: string;
  /**
   * The dispatch-computed model chain for this task (Step 1). The manager
   * stores it verbatim and never synthesizes one: `undefined` means "no chain",
   * which is exactly today's behaviour.
   */
  modelPlan?: ModelPlan;
  /** Explicitly allow an otherwise identical unreconciled terminal task. */
  allowDuplicate?: boolean;
}

export interface ReviveRequest {
  taskId: string;
  message: string;
  timeoutSeconds?: number;
  /**
   * Optional provider/model or model id override for the revived attempt.
   *
   * A task pins its model on the record (`TaskRecord.model`) and every attempt
   * reads it back, so a session killed by a dead provider/model would stay
   * unusable forever without this. When a non-empty value differs from
   * `task.model` the manager replaces and persists it, so **all later attempts,
   * including further revives, start on the new model**. Omitted or blank keeps
   * today's behaviour exactly: the attempt inherits `task.model`.
   */
  model?: string;
}

export interface SpawnResult {
  task: TaskRecord;
  duplicateSuppressed: boolean;
}

export interface CollectItem {
  selfReport?: ChildSelfReport;
  taskId: string;
  status: TaskStatus;
  role: SigmaRole;
  title: string;
  report?: string;
  error?: string;
}

/**
 * The non-blocking shape of the parent-side read (`TaskManager.harvest`).
 * Deliberately has no `timedOut` / `aborted`: nothing is waited for, so neither
 * flag has a truthful value, and rendering one would tell the model a story
 * about a wait that never happened.
 */
export interface HarvestResult {
  items: CollectItem[];
  /** Still-active task ids. Harvest never waits for them and never cancels them. */
  unfinished: string[];
  board: TaskBoard;
}

/** Resume recommendations only; explicit resume still requires permissions, a preserved session and revive budget. */
export interface ReuseConfig {
  /** Recommendation cap per role; 0 hides recommendations without disabling explicit resume. */
  maxSessionsPerRole: number;
  /** Recommendation recency window; older sessions are not barred from explicit resume. */
  windowMinutes: number;
}

/** Built-in resume recommendation geometry. The live value comes from the settings file. */
export const DEFAULT_REUSE_CONFIG: ReuseConfig = {
  maxSessionsPerRole: 2,
  windowMinutes: 120,
};

export interface TaskStatusView {
  selfReport?: ChildSelfReport;
  taskId: string;
  status: TaskStatus;
  role: SigmaRole;
  title: string;
  currentPhase?: string;
  lastActivityAt?: string;
  /** F1: the live child has produced no activity signal for `stalledAfterSeconds`. */
  stalled?: boolean;
  /** Seconds without activity, computed at read time while `stalled` is set. */
  stalledForSeconds?: number;
  /** The budget (seconds) that was exceeded — present only once stalled. */
  stalledAfterSeconds?: number;
  /** H5: the live child is waiting for a human (reported, never acted on). */
  blocked?: boolean;
  /** H5: the routing kind of the wait (`sigma:permission` / `sigma:prompt`). */
  blockedKind?: string;
  /** H5: the label body — what the child is asking the human for. */
  blockedDetail?: string;
  /** Seconds the current wait has been up; present only while `blocked`. */
  blockedForSeconds?: number;
  attemptNumber: number;
  model?: string;
  lastFailureKind?: ChildFailureKind;
  securityWarnings: string[];
  childSessionPath?: string;
  reportPath?: string;
  followUps: number;
  unackedFollowUps: number;
  reviveCount: number;
  revivedFrom?: RevivedFrom;
  /** Resume recommendation, not admission: false does not bar explicit resume; permissions, preserved session and revive budget still apply. */
  reusable?: boolean;
  reconciled: boolean;
  reconciledAt?: string;
  report?: string;
}

export interface TaskBoard {
  active: Array<{
    taskId: string;
    role: SigmaRole;
    title: string;
    status: Extract<TaskStatus, "starting" | "running" | "retrying">;
    /** Carries the `stalled: no activity for Ns` text while the marker is set. */
    phase: string;
    activeForSeconds: number;
    /** F1: observation, not a status. Nothing is cancelled by it. */
    stalled: boolean;
    /** Seconds of silence so far; present only while `stalled` is true. */
    stalledForSeconds?: number;
    /** The budget (seconds) that was exceeded; present only while stalled. */
    stalledAfterSeconds?: number;
    /** H5: an observation about a live child, never a status, never an action. */
    blocked: boolean;
    /** Seconds the wait has been up; present only while `blocked`. */
    blockedForSeconds?: number;
    /** H5: `sigma:permission` / `sigma:prompt`, while `blocked`. */
    blockedKind?: string;
    /** H5: what the child is asking the human for, while `blocked`. */
    blockedDetail?: string;
    followUps: number;
    unackedFollowUps: number;
    reviveCount: number;
  }>;
  queued: Array<{
    taskId: string;
    role: SigmaRole;
    title: string;
    reviveCount: number;
  }>;
  unreconciled: Array<{
    taskId: string;
    role: SigmaRole;
    title: string;
    status: Extract<TaskStatus, "completed" | "failed" | "cancelled" | "orphaned">;
    reportPath?: string;
    followUps: number;
    unackedFollowUps: number;
    reviveCount: number;
    /** Resume recommendation only; pool membership does not gate explicit resume. */
    reusable: boolean;
  }>;
}

export interface ProgressUpdate {
  phase: string;
  detail?: string;
  /** Timestamp of the most recent valid child activity signal. */
  activityAt?: string;
  /** High-frequency update; persistence may be throttled. */
  transient?: boolean;
  /**
   * H5: the runner observed a waiting label on this pane. `since` is the first
   * observation of *this* episode, which is what the notification budget counts.
   */
  blocked?: BlockedSignal;
  /**
   * H5: the label the runner had been reporting is gone — the human answered,
   * or the child died and the label's TTL expired. Mutually exclusive with
   * `blocked`; either way the waiting marker on the record must not survive it.
   */
  blockedCleared?: boolean;
}

/** One waiting label, decoded, as it travels to the manager. */
export interface BlockedSignal {
  /** `sigma:permission` / `sigma:prompt`, from the label prefix. */
  kind?: string;
  /** Label body: already single-line and length-capped by the encoder. */
  detail?: string;
  /** Wall clock (ms) of the first observation of *this* episode. */
  since: number;
}

/**
 * One live waiting episode, as published by its owning `TaskManager`: the
 * authoritative identity `(taskId, blockedSince)` of a wait that is still up.
 * `BlockedWaitNotifier` retains its per-episode ledgers only for these
 * identities, so a spent budget or a frozen rhythm is released the moment the
 * wait ends rather than by evicting the oldest rows.
 */
export interface BlockedEpisodeRef {
  taskId: string;
  blockedSince: number;
}

export interface ChildRunOptions {
  role: SigmaRole;
  prompt: string;
  name: string;
  /** Transcript header `cwd`, i.e. what pi turns into the child's `ctx.cwd`.
   *  Must be the *child's* workspace root, never the parent's cwd: built-in file
   *  tools resolve relative paths against it, so any mismatch splits them from
   *  the pane process cwd (where `run` executes). */
  cwd: string;
  parentSessionPath: string;
  sessionDir: string;
  sessionId: string;
  /** Per-run identity. Herdr agent names must be unique per child *run*, while
   * `sessionId` is deliberately preserved across attempts to continue the
   * transcript (DESIGN-v2 §15 D16). */
  attemptId?: string;
  /**
   * Stable task identity (the Job Board id). Pane tab labels and herdr agent
   * names derive from it, so the tab, the Job Board, `subagent_status` and the
   * pushed reports all show the same prefix. Unlike `attemptId` it does NOT
   * change across revive/automatic-sibling boundaries: one task, one tab
   * identity.
   */
  taskId: string;
  /** Existing transcript to continue (`pi --session <path>`); never `--session-id`. */
  resumeSessionPath?: string;
  /** Transcript path the child is launched with, pre-created by the runner (D21). */
  sessionLaunchPath?: string;
  model?: string;
  workspaceRoot?: string;
  scratchRoot?: string;
  childPrompt?: string;
  /** File path only, never the per-attempt bearer or provider credentials. */
  webSearchGrantPath?: string;
  /**
   * H3 role profile resolved once per attempt by the manager
   * (`role-profile.ts`). The pane runner uses `profile.tools` for `--tools`
   * and forwards the same list to the child guard through
   * `PI_SIGMA_ALLOWED_TOOLS`. Optional: a hand-built `ChildRunOptions` (tests,
   * probes) falls back to the built-in `ROLE_TOOLS` entry for the role.
   */
  profile?: import("./role-profile.ts").RoleProfile;
  blockedReadRoots?: string[];
  allowedWriteRoots?: string[];
  allowedReadRoots?: string[];
  timeoutSeconds: number;
  signal: AbortSignal;
  onStarted?: (pid: number | undefined, sessionPath: string | undefined) => void;
  onProgress?: (update: ProgressUpdate) => void;
  onFollowUpReady?: (sender: ChildFollowUpSender) => void;
  onInterruptReady?: (sender: ChildInterruptSender) => void;
  onInterrupted?: (observation: ChildInterruptObservation) => void;
  onFollowUpAcknowledged?: (requestId: string, ackedAt: string) => void;
  onFollowUpClosed?: () => void;
}

export interface ChildRunResult {
  sessionId: string;
  sessionPath?: string;
  pid?: number;
  report: string;
  stderr: string;
  exitCode: number;
  cancelled: boolean;
  infraFailure: boolean;
  /** Whether starting a fresh sibling may safely retry this failure. */
  retryable: boolean;
  failureKind?: ChildFailureKind;
  promptAccepted?: boolean;
  error?: string;
  securityWarnings?: string[];
  /** Fresh declaration paired with this settled report; absent means unknown,
   * never independent verification or a lifecycle transition. */
  selfReport?: ChildSelfReport;
  startedAt: string;
  finishedAt: string;
}

export interface TaskResult {
  task: TaskRecord;
  report: string;
  duplicateSuppressed?: boolean;
}
