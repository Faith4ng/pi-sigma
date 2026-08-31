export const SIGMA_VERSION = 1 as const;
export const MAX_ACTIVE_CHILDREN = 3 as const;
export const MAX_ATTEMPTS = 3 as const;

export const ROLES = ["explorer", "librarian", "fixer"] as const;
export type SigmaRole = (typeof ROLES)[number];

/**
 * The single source of truth for the child tool boundary. The runner uses it
 * to build Pi's native `--tools` allowlist; the child guard uses the same
 * value to reject a tool that somehow appears through another registration
 * path.
 */
export const ROLE_TOOLS: Record<SigmaRole, readonly string[]> = {
  explorer: ["read", "grep", "find", "ls"],
  librarian: ["read", "grep", "find", "ls", "web_search", "web_fetch", "sigma_web_search", "sigma_web_fetch"],
  fixer: ["read", "grep", "find", "ls", "edit", "write"],
};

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
  "idle_timeout",
  "wall_timeout",
  "rpc_rejected",
  "process_error",
  "premature_exit",
  "missing_report",
  "settle_timeout",
] as const;
export type ChildFailureKind = (typeof CHILD_FAILURE_KINDS)[number];

export interface AttemptRecord {
  attemptId: string;
  sessionId: string;
  sessionPath?: string;
  status: Extract<TaskStatus, "starting" | "running" | "retrying" | "completed" | "failed" | "cancelled" | "orphaned">;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  failureKind?: ChildFailureKind;
  retryable?: boolean;
  /** Runtime-only report body; the artifact path lives on TaskRecord. */
  report?: string;
  securityWarnings?: string[];
  exitCode?: number;
}

export interface SystemSnapshot {
  /** UTF-8 byte length of the explicit child prompt envelope. */
  length: number;
  sha256: string;
  sources: string[];
}

/** Static provider registration data passed to a child without touching disk. */
export interface ChildProviderBridge {
  provider: string;
  config: Record<string, unknown>;
}

export interface TaskRecord {
  taskId: string;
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
  /** Security diagnostics emitted by the child guard, preserved by the parent. */
  securityWarnings?: string[];
  error?: string;
  pid?: number;
  attemptNumber: number;
  attempts: AttemptRecord[];
  timeoutSeconds: number;
  /** No-valid-RPC-event deadline. Optional on legacy persisted records. */
  idleTimeoutSeconds?: number;
  model?: string;
  workspaceRoot?: string;
  authorizedPaths: string[];
  /** Canonical read roots captured for this task, including workspace and /tmp. */
  readRoots?: string[];
  /** Canonical write roots captured for fixer tasks. */
  writeRoots?: string[];
  /** Private per-task scratch directory used for fixer writes. */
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
  idleTimeoutSeconds?: number;
  workspaceRoot?: string;
  authorizedPaths?: string[];
  model?: string;
  /** Explicitly allow an otherwise identical unreconciled terminal task. */
  allowDuplicate?: boolean;
}

export interface TaskStatusView {
  taskId: string;
  status: TaskStatus;
  role: SigmaRole;
  title: string;
  currentPhase?: string;
  lastActivityAt?: string;
  attemptNumber: number;
  lastFailureKind?: ChildFailureKind;
  securityWarnings: string[];
  childSessionPath?: string;
  reportPath?: string;
  followUps: number;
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
    phase: string;
    activeForSeconds: number;
  }>;
  queued: Array<{
    taskId: string;
    role: SigmaRole;
    title: string;
  }>;
  unreconciled: Array<{
    taskId: string;
    role: SigmaRole;
    title: string;
    status: Extract<TaskStatus, "completed" | "failed" | "cancelled" | "orphaned">;
    reportPath?: string;
  }>;
}

export interface ProgressUpdate {
  phase: string;
  detail?: string;
  /** Timestamp of the most recent valid child RPC event. */
  activityAt?: string;
  /** High-frequency/heartbeat update; persistence may be throttled. */
  transient?: boolean;
}

export interface ChildRunOptions {
  role: SigmaRole;
  prompt: string;
  name: string;
  cwd: string;
  parentSessionPath: string;
  sessionDir: string;
  sessionId: string;
  model?: string;
  providerBridge?: ChildProviderBridge;
  workspaceRoot?: string;
  scratchRoot?: string;
  childPrompt?: string;
  blockedReadRoots?: string[];
  allowedWriteRoots?: string[];
  allowedReadRoots?: string[];
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  signal: AbortSignal;
  onStarted?: (pid: number | undefined, sessionPath: string | undefined) => void;
  onProgress?: (update: ProgressUpdate) => void;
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
  startedAt: string;
  finishedAt: string;
}

export interface TaskResult {
  task: TaskRecord;
  report: string;
  duplicateSuppressed?: boolean;
}
