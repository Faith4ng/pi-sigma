import { createHash, randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { kill } from "node:process";
import { dirname, join } from "node:path";
import { readTextIfExists, writeTextAtomically, StateStore } from "./storage.ts";
import {
  SIGMA_SCRATCH_TTL_MS,
  canonicalExistingAncestor,
  createTaskScratchRoot,
  isTopLevelTempRoot,
  removeTaskScratchRoot,
  resolveAccessRoot,
  resolveAuthorizedReadRoots,
  resolveAuthorizedRoots,
} from "./path-policy.ts";
import { CHILD_CONTEXT_SOURCES, createAttemptId, makeChildPrompt, makeChildSessionName, makeSystemSnapshot, runPiChild } from "./runner.ts";
import type {
  AttemptRecord,
  ChildProviderBridge,
  ChildRunOptions,
  ChildRunResult,
  ProgressUpdate,
  SigmaRole,
  TaskBoard,
  TaskRecord,
  TaskRequest,
  TaskResult,
  TaskStatusView,
} from "./types.ts";
import { MAX_ACTIVE_CHILDREN, MAX_ATTEMPTS } from "./types.ts";

interface SubmitOptions {
  allowedReadRoots?: string[];
  allowedWriteRoots?: string[];
  providerBridge?: ChildProviderBridge;
  onUpdate?: (task: TaskRecord, update: ProgressUpdate) => void;
}

interface TaskManagerOptions {
  parentSessionPath: string;
  parentCwd: string;
  sessionDir: string;
  store: StateStore;
  onChange?: (tasks: readonly TaskRecord[]) => void;
  runChild?: ChildRunner;
}

type ChildRunner = (options: ChildRunOptions) => Promise<ChildRunResult>;

interface Waiter {
  resolve: (result: TaskResult) => void;
}

interface DuplicateFingerprint {
  objectiveHash: string;
  duplicateKey: string;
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
  private readonly active = new Map<string, AbortController>();
  private readonly taskOptions = new Map<string, SubmitOptions>();
  private readonly waiters = new Map<string, Waiter>();
  private pumping = false;

  constructor(options: TaskManagerOptions) {
    this.options = options;
    for (const task of options.store.list(options.parentSessionPath)) this.records.set(task.taskId, task);
    this.initializePersistedRecords();
    this.recoverStaleTasks();
    this.cleanupExpiredScratchRoots();
    void this.pump();
  }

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
    const followUps = (task as TaskRecord & { followUps?: unknown[] }).followUps?.length ?? 0;
    return {
      taskId: task.taskId,
      status: task.status,
      role: task.role,
      title: task.taskTitle,
      currentPhase: task.currentPhase,
      lastActivityAt: task.lastActivityAt,
      attemptNumber: task.attemptNumber,
      lastFailureKind: task.attempts.at(-1)?.failureKind,
      securityWarnings: [...(task.securityWarnings ?? [])],
      childSessionPath: task.childSessionPath,
      reportPath: task.reportPath,
      followUps,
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
          phase: task.currentPhase ?? "unknown",
          activeForSeconds: elapsedSeconds(task.startedAt ?? task.createdAt, now),
        })),
      queued: tasks
        .filter((task) => task.status === "queued")
        .map((task) => ({ taskId: task.taskId, role: task.role, title: task.taskTitle })),
      unreconciled: tasks
        .filter((task) => isTaskTerminal(task.status) && task.reconciled !== true)
        .map((task) => ({
          taskId: task.taskId,
          role: task.role,
          title: task.taskTitle,
          status: task.status as "completed" | "failed" | "cancelled" | "orphaned",
          reportPath: task.reportPath,
        })),
    };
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

  /** The native session directory used by child RPC sessions. */
  getSessionDir(): string {
    return this.options.sessionDir;
  }

  async submit(request: TaskRequest, signal: AbortSignal, submitOptions: SubmitOptions = {}): Promise<TaskResult> {
    const fingerprint = this.fingerprintForRequest(request, submitOptions);
    if (!request.allowDuplicate) {
      const duplicate = this.findUnreconciledDuplicate(fingerprint);
      if (duplicate) return this.duplicateResult(duplicate);
    }

    const task = this.createTask(request, fingerprint);
    task.readRoots = submitOptions.allowedReadRoots ? [...submitOptions.allowedReadRoots] : undefined;
    task.writeRoots = submitOptions.allowedWriteRoots ? [...submitOptions.allowedWriteRoots] : undefined;
    this.records.set(task.taskId, task);
    this.taskOptions.set(task.taskId, submitOptions);
    this.persist(task);
    this.queue.push(task.taskId);

    const result = new Promise<TaskResult>((resolveResult) => {
      this.waiters.set(task.taskId, { resolve: resolveResult });
    });

    const abortHandler = () => {
      void this.cancel(task.taskId, "cancelled by parent tool");
    };
    if (signal.aborted) abortHandler();
    else signal.addEventListener("abort", abortHandler, { once: true });

    void this.pump().catch((error) => {
      this.failQueuedTasks(error instanceof Error ? error.message : String(error));
    });

    const completed = await result;
    signal.removeEventListener("abort", abortHandler);
    return completed;
  }

  async cancel(taskId: string, reason = "cancelled by user"): Promise<boolean> {
    const task = this.records.get(taskId);
    if (!task) return false;
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") return false;

    const queuedIndex = this.queue.indexOf(taskId);
    if (queuedIndex >= 0) this.queue.splice(queuedIndex, 1);
    this.taskOptions.delete(taskId);
    const controller = this.active.get(taskId);
    task.status = "cancelled";
    task.error = reason;
    task.currentPhase = "cancelled";
    task.finishedAt = new Date().toISOString();
    task.updatedAt = task.finishedAt;
    task.finalReport = cancellationReport(task, reason);
    this.writeReportArtifact(task, task.finalReport);
    this.scheduleScratchCleanup(task);
    if (controller) controller.abort();
    else if (task.pid) terminatePid(task.pid);
    this.persist(task);

    if (!controller) this.resolveWaiter(task, this.resultFor(task));
    this.emitChange();
    void this.pump();
    return true;
  }

  async cancelForSessions(sessionPaths: readonly string[], reason: string): Promise<void> {
    const targets = new Set(sessionPaths.map(normalizeSessionPath));
    const tasks = this.list().filter((task) => {
      if (task.childSessionPath && targets.has(normalizeSessionPath(task.childSessionPath))) return true;
      return task.attempts.some((attempt) => attempt.sessionPath && targets.has(normalizeSessionPath(attempt.sessionPath)));
    });
    await Promise.all(tasks.map((task) => this.cancel(task.taskId, reason)));
  }

  async cancelAll(reason: string): Promise<void> {
    await Promise.all(this.list().map((task) => this.cancel(task.taskId, reason)));
  }

  async removeFinishedForSessions(sessionPaths: readonly string[]): Promise<void> {
    const targets = new Set(sessionPaths.map(normalizeSessionPath));
    for (const task of this.list()) {
      const owned = [task.childSessionPath, ...task.attempts.map((attempt) => attempt.sessionPath)].filter(Boolean) as string[];
      if (owned.some((path) => targets.has(normalizeSessionPath(path))) && !this.active.has(task.taskId)) {
        if (task.reportPath) {
          try {
            unlinkSync(task.reportPath);
          } catch {
            // The session may still be recoverable even when its report is gone.
          }
        }
        if (task.scratchRoot) {
          try {
            removeTaskScratchRoot(task.scratchRoot);
          } catch {
            // Scratch cleanup is best effort; the persisted task is still removable.
          }
        }
        this.records.delete(task.taskId);
        this.options.store.remove(task.taskId);
      }
    }
    this.emitChange();
  }

  private initializePersistedRecords(): void {
    for (const task of this.records.values()) {
      if (task.reconciled !== undefined) continue;
      // Before Job Board existed, terminal synchronous calls normally returned
      // their report immediately. Preserve that behavior without flooding the
      // new board; orphaned work is the exception because no report was returned.
      task.reconciled = task.status !== "orphaned" && !isTaskActive(task.status);
      task.reconciledAt = task.reconciled ? task.finishedAt ?? task.updatedAt : undefined;
      this.options.store.upsert(task);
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
    return makeDuplicateFingerprint(task.role, task.prompt, workspaceRoot, readRoots, writeRoots);
  }

  private findUnreconciledDuplicate(fingerprint: DuplicateFingerprint): TaskRecord | undefined {
    return this.list().find((task) => {
      if (!isTaskTerminal(task.status) || task.reconciled === true) return false;
      const existing = this.fingerprintForTask(task);
      return existing.objectiveHash === fingerprint.objectiveHash && existing.duplicateKey === fingerprint.duplicateKey;
    });
  }

  private duplicateResult(task: TaskRecord): TaskResult {
    const existing = this.resultFor(task);
    return {
      task,
      report: duplicateSuppressedReport(task, existing.report),
      duplicateSuppressed: true,
    };
  }

  private reportBody(task: TaskRecord): string | undefined {
    return task.finalReport
      ?? task.partialReport
      ?? (task.reportPath ? readTextIfExists(task.reportPath)?.trimEnd() : undefined);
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
      idleTimeoutSeconds: clampIdleTimeout(request.idleTimeoutSeconds, timeoutSeconds),
      model: request.model,
      workspaceRoot: request.workspaceRoot,
      authorizedPaths: request.authorizedPaths ?? [],
      objectiveHash: fingerprint.objectiveHash,
      duplicateKey: fingerprint.duplicateKey,
      duplicateOverride: request.allowDuplicate === true ? true : undefined,
      reconciled: false,
      scratchRoot: createTaskScratchRoot(taskId),
    };
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.active.size < MAX_ACTIVE_CHILDREN && this.queue.length > 0) {
        const taskId = this.queue.shift();
        if (!taskId) continue;
        const task = this.records.get(taskId);
        if (!task || task.status === "cancelled") continue;
        const controller = new AbortController();
        this.active.set(taskId, controller);
        const submitOptions = this.taskOptions.get(taskId) ?? {};
        void this.runTask(task, controller.signal, submitOptions)
          .catch((error) => this.markUnexpectedFailure(task, error))
          .finally(() => {
            this.active.delete(taskId);
            this.taskOptions.delete(taskId);
            this.emitChange();
            void this.pump();
          });
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runTask(task: TaskRecord, signal: AbortSignal, submitOptions: SubmitOptions): Promise<void> {
    const scratchRoot = createTaskScratchRoot(task.taskId);
    task.scratchRoot = scratchRoot;
    let lastTransientPersistAt = 0;
    while (task.attemptNumber < MAX_ATTEMPTS && task.status !== "cancelled") {
      task.attemptNumber += 1;
      const attempt: AttemptRecord = {
        attemptId: createAttemptId(),
        sessionId: randomUUID(),
        status: "starting",
      };
      task.attempts.push(attempt);
      task.childSessionId = attempt.sessionId;
      task.status = "starting";
      task.startedAt ??= new Date().toISOString();
      task.currentPhase = `starting attempt ${task.attemptNumber}/${MAX_ATTEMPTS}`;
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
      task.childPrompt = makeChildPrompt(task.role, task.prompt, allowedRoots, allowedReadRoots, scratchRoot);
      task.systemSnapshot = makeSystemSnapshot(task.childPrompt ?? "", [
        ...CHILD_CONTEXT_SOURCES,
        ...(submitOptions.providerBridge ? ["pi-sigma:provider-bridge"] : []),
      ]);
      attempt.status = "running";
      attempt.startedAt = new Date().toISOString();
      task.status = "running";
      task.currentPhase = "child is working";
      task.updatedAt = new Date().toISOString();
      this.persist(task);
      this.emitProgress(task, { phase: task.currentPhase }, submitOptions);

      const result = await (this.options.runChild ?? runPiChild)({
        role: task.role,
        prompt: task.prompt,
        name: childName,
        cwd: task.parentCwd,
        parentSessionPath: task.parentSessionPath,
        sessionDir: this.options.sessionDir,
        sessionId: attempt.sessionId,
        model: task.model,
        providerBridge: submitOptions.providerBridge,
        allowedReadRoots,
        workspaceRoot: task.workspaceRoot,
        scratchRoot,
        childPrompt: task.childPrompt,
        blockedReadRoots: [this.options.store.legacyDir, dirname(this.options.store.dir)],
        allowedWriteRoots: allowedRoots,
        timeoutSeconds: task.timeoutSeconds,
        idleTimeoutSeconds: clampIdleTimeout(task.idleTimeoutSeconds, task.timeoutSeconds),
        signal,
        onStarted: (pid, sessionPath) => {
          task.pid = pid;
          if (sessionPath) {
            task.childSessionPath = sessionPath;
            attempt.sessionPath = sessionPath;
          }
          task.updatedAt = new Date().toISOString();
          this.persist(task);
        },
        onProgress: (update) => {
          task.currentPhase = update.detail ? `${update.phase}: ${update.detail}` : update.phase;
          if (update.activityAt) task.lastActivityAt = update.activityAt;
          const now = Date.now();
          task.updatedAt = new Date(now).toISOString();
          // Token-stream and heartbeat updates keep /live current without
          // synchronously rewriting the complete ledger for every delta.
          if (!update.transient || now - lastTransientPersistAt >= 10_000) {
            this.persist(task);
            if (update.transient) lastTransientPersistAt = now;
          } else {
            this.emitChange();
          }
          this.emitProgress(task, update, submitOptions);
        },
      });

      attempt.sessionPath = result.sessionPath;
      task.childSessionPath = result.sessionPath;
      task.pid = undefined;
      attempt.finishedAt = result.finishedAt;
      attempt.exitCode = result.exitCode;
      attempt.failureKind = result.failureKind;
      attempt.retryable = result.retryable;
      attempt.report = result.report || undefined;
      if (result.securityWarnings?.length) {
        attempt.securityWarnings = [...result.securityWarnings];
        task.securityWarnings = uniqueStrings([...(task.securityWarnings ?? []), ...result.securityWarnings]);
      }
      if (result.cancelled || signal.aborted || (task.status as string) === "cancelled") {
        attempt.status = "cancelled";
        task.status = "cancelled";
        task.error = result.error ?? "cancelled";
        task.partialReport = result.report || undefined;
        task.finalReport = result.report || task.finalReport || cancellationReport(task, result.error);
        task.finishedAt = result.finishedAt;
        task.currentPhase = "cancelled";
        this.writeReportArtifact(task, result.report || cancellationReport(task, result.error));
        this.scheduleScratchCleanup(task);
        this.persist(task);
        this.resolveWaiter(task, this.resultFor(task));
        return;
      }

      if (!result.infraFailure && result.report.trim()) {
        attempt.status = "completed";
        task.status = "completed";
        task.finalReport = result.report;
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
      const canRetry = result.infraFailure
        && result.retryable
        && task.attemptNumber < MAX_ATTEMPTS
        && !signal.aborted;
      if (canRetry) {
        task.status = "retrying";
        task.currentPhase = `retryable ${result.failureKind ?? "infrastructure"} failure; starting a new sibling (${task.attemptNumber + 1}/${MAX_ATTEMPTS})`;
        task.updatedAt = new Date().toISOString();
        this.persist(task);
        this.emitProgress(task, { phase: task.currentPhase }, submitOptions);
        await delay(retryDelay(task.attemptNumber), signal);
        continue;
      }

      // Only explicit user/parent aborts are "cancelled". Timeouts, rejected
      // prompts, exhausted startup retries, and post-accept failures are
      // terminal failures and must not be silently multiplied by retries.
      task.status = "failed";
      task.finishedAt = result.finishedAt;
      task.currentPhase = result.failureKind ? `failed: ${result.failureKind}` : "failed";
      task.finalReport = failureReport(task);
      this.writeReportArtifact(task, task.finalReport);
      this.scheduleScratchCleanup(task);
      this.persist(task);
      this.resolveWaiter(task, this.resultFor(task));
      return;
    }
  }

  private markUnexpectedFailure(task: TaskRecord, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (task.status === "cancelled") {
      task.error ??= message;
      task.updatedAt = new Date().toISOString();
      this.persist(task);
      this.resolveWaiter(task, this.resultFor(task));
      return;
    }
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

  private recoverStaleTasks(): void {
    for (const task of this.records.values()) {
      if (task.status === "queued") this.queue.push(task.taskId);
      else if ((task.status === "starting" || task.status === "running" || task.status === "retrying") && !isPidAlive(task.pid)) {
        task.status = "orphaned";
        task.error = "Pi Sigma was restarted before this task reached a terminal state";
        task.currentPhase = "orphaned";
        task.finishedAt = new Date().toISOString();
        task.updatedAt = task.finishedAt;
        task.reconciled = false;
        task.reconciledAt = undefined;
        task.finalReport = failureReport(task);
        this.writeReportArtifact(task, task.finalReport);
        this.scheduleScratchCleanup(task);
        this.persist(task);
      }
    }
  }

  private persist(task: TaskRecord): void {
    this.options.store.upsert(task);
    this.emitChange();
  }

  private emitChange(): void {
    this.options.onChange?.(this.list());
  }

  private emitProgress(task: TaskRecord, update: ProgressUpdate, submitOptions: SubmitOptions): void {
    submitOptions.onUpdate?.(task, update);
  }

  private resultFor(task: TaskRecord): TaskResult {
    const report = this.reportBody(task) ?? failureReport(task);
    return { task, report };
  }

  private resolveWaiter(task: TaskRecord, result: TaskResult): void {
    const waiter = this.waiters.get(task.taskId);
    if (!waiter) return;
    this.waiters.delete(task.taskId);
    waiter.resolve(result);
  }

  private writeReportArtifact(task: TaskRecord, report: string): void {
    const reportPath = join(this.options.store.dir, "reports", `${task.taskId}.md`);
    writeTextAtomically(reportPath, report.endsWith("\n") ? report : `${report}\n`);
    task.reportPath = reportPath;
  }

  private failQueuedTasks(message: string): void {
    for (const taskId of this.queue.splice(0)) {
      const task = this.records.get(taskId);
      if (!task) continue;
      this.taskOptions.delete(taskId);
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
    task.scratchExpiresAt = new Date(expiresAt).toISOString();
    const timer = setTimeout(() => {
      const current = this.records.get(task.taskId);
      if (!current || isTaskActive(current.status) || current.scratchExpiresAt !== task.scratchExpiresAt) return;
      try {
        removeTaskScratchRoot(current.scratchRoot!);
      } catch {
        // A later manager startup can retry cleanup from the persisted record.
      }
    }, SIGMA_SCRATCH_TTL_MS);
    timer.unref();
  }

  private cleanupExpiredScratchRoots(): void {
    const now = Date.now();
    for (const task of this.records.values()) {
      if (!task.scratchRoot || !task.scratchExpiresAt || isTaskActive(task.status)) continue;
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

function elapsedSeconds(startedAt: string, now: number): number {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now - started) / 1_000));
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
  if (!Number.isFinite(value)) return 30 * 60;
  return Math.max(1, Math.min(24 * 60 * 60, Math.floor(value as number)));
}

function clampIdleTimeout(value: number | undefined, wallTimeoutSeconds: number): number {
  const fallback = Math.min(120, wallTimeoutSeconds);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(wallTimeoutSeconds, Math.floor(value as number)));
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

function failureReport(task: TaskRecord): string {
  const attempts = task.attempts.map((attempt, index) => {
    const error = attempt.error ?? "unknown child failure";
    const classification = attempt.failureKind
      ? `${attempt.failureKind}; retryable=${attempt.retryable === true ? "yes" : "no"}`
      : `unclassified; retryable=${attempt.retryable === true ? "yes" : "no"}`;
    return `${index + 1}. attempt \`${attempt.attemptId}\` / session \`${attempt.sessionId}\` [${classification}]: ${error}`;
  });
  return [
    "# Pi Sigma task report",
    "",
    "## Conclusion",
    "",
    `Task \`${task.taskId}\` failed after ${task.attempts.length} attempt(s).`,
    "",
    "## Evidence / sources",
    "",
    ...(attempts.length > 0 ? attempts.map((line) => `- ${line}`) : ["- No child attempt record was produced."]),
    "",
    "## Findings or implementation details",
    "",
    `Role: ${task.role}`,
    `Task: ${task.taskTitle}`,
    `Wall timeout: ${task.timeoutSeconds}s`,
    `Idle timeout: ${task.idleTimeoutSeconds ?? Math.min(120, task.timeoutSeconds)}s`,
    task.lastActivityAt ? `Last RPC activity: ${task.lastActivityAt}` : "Last RPC activity: none recorded",
    "",
    "## Uncertainty and risks",
    "",
    "The child did not return a complete report. A timeout or post-accept failure is terminal and is not automatically retried because doing so can duplicate cost and work.",
    "",
    "## Next steps",
    "",
    "Inspect the preserved attempt metadata and child sessions with subagent_status, /tasks, or /live before retrying manually.",
    "Re-dispatch rules: an identical unreconciled re-dispatch will be suppressed by the duplicate guard. Adjust the task scope, evidence, role, or permissions before retrying; use allowDuplicate only when an external failure has been fixed and a clean rerun is intentional.",
    "",
  ].join("\n");
}

function duplicateSuppressedReport(task: TaskRecord, report: string): string {
  return [
    report.trimEnd(),
    "",
    "---",
    "",
    "[duplicate-spawn suppressed]",
    `Pi Sigma did not create a new task because unreconciled task \`${task.taskId}\` has the same normalized objective and authorization envelope.`,
    "Read and reconcile this report, adjust the task materially, or set allowDuplicate only when an intentional clean rerun is required.",
    "",
  ].join("\n");
}

function cancellationReport(task: TaskRecord, reason?: string): string {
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
    "",
    "## Findings or implementation details",
    "",
    "Any child transcript and partial output remain available for inspection.",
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
