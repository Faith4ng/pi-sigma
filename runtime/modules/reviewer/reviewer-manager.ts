import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { ensureDirectoryWithoutSymlinks } from "../../sigma/path-policy.ts";
import { writeTextAtomically } from "../../sigma/files.ts";
import { ReviewEvidence } from "./reviewer-evidence.ts";
import { runReviewerPane, type ReviewRun } from "./reviewer-pane.ts";
import { judgeDelivery, bind, checkedWork, ensure, sha, type Delivery, type Identity, type ReviewStatus, type ReviewWork, type Tool } from "./reviewer-v2.ts";

type RecordFile = { work: ReviewWork; status: ReviewStatus; raw?: Delivery };
export type Lease = { valid(): boolean; notify(): void };
// Only capacity is shared. The reviewer owns its ledger, lease and delivery.
export interface ReviewQueue {
  runReview(taskId: string, signal: AbortSignal, run: () => Promise<void>): Promise<void>;
}
export type Runtime = {
  context: ExtensionToolContext; manager: ReviewQueue; packageRoot: string;
  allowed(tool: Tool): boolean;
  appendUsage?(record: Pick<AssistantMessage, "provider" | "model" | "usage"> & { kind: "sigma-reviewer" }): void;
  thinking?: ReviewRun["thinking"];
};
function identity(record: RecordFile): Identity {
  return { version: 2, binding: bind(record.work), reviewId: record.work.reviewId, taskId: record.status.taskId };
}

// A dedicated ledger: no ordinary task self-report, terminal label, or
// restored transcript is accepted as a reviewer result. Create via an atomic
// no-replace link so concurrent controllers cannot both start the same id.
export class ReviewerManager {
  private readonly dir: string;
  private readonly directoryId: string;
  private readonly runner: typeof runReviewerPane;
  private readonly live = new Map<string, {
    record: RecordFile; controller: AbortController; evidence: ReviewEvidence; current(): void;
    done?: Promise<void>; observers: Set<() => void>;
  }>();

  constructor(dir: string, runner = runReviewerPane) {
    this.dir = join(dir, "reviewer-v2");
    this.runner = runner;
    ensureDirectoryWithoutSymlinks(this.dir);
    this.directoryId = this.checkDirectory();
  }

  private checkDirectory() {
    const own = lstatSync(this.dir, { bigint: true });
    ensure(own.isDirectory() && !(own.mode & 0o077n) && Number(own.uid) === process.getuid?.()
      && realpathSync.native(this.dir) === this.dir, "private ledger unavailable");
    return `${own.dev}/${own.ino}`;
  }

  private path(id: string) {
    ensure(this.checkDirectory() === this.directoryId, "private ledger replaced");
    return join(this.dir, sha(id) + ".json");
  }

  private load(work: ReviewWork): RecordFile | undefined {
    const path = this.path(work.reviewId);
    const entry = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (!entry) return;
    ensure(entry.isFile() && entry.nlink === 1n && !(entry.mode & 0o077n)
      && Number(entry.uid) === process.getuid?.(), "unsafe review receipt");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    let saved: RecordFile;
    try {
      const opened = fstatSync(fd, { bigint: true });
      ensure(opened.ino === entry.ino && opened.dev === entry.dev && opened.ctimeNs === entry.ctimeNs, "review receipt changed");
      saved = JSON.parse(readFileSync(fd, "utf8"));
      ensure(fstatSync(fd, { bigint: true }).ctimeNs === entry.ctimeNs, "review receipt changed");
    } finally { closeSync(fd); }
    ensure(bind(work) === bind(saved.work) && saved.status.binding === bind(work) && saved.status.reviewId === work.reviewId
      && saved.status.version === 2 && saved.status.taskId, "conflicting reviewId");
    return saved;
  }

  private reserve(record: RecordFile) {
    const path = this.path(record.work.reviewId);
    const stage = path + "." + randomUUID();
    writeFileSync(stage, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true });
    try { linkSync(stage, path); }
    catch (e: any) { if (e.code === "EEXIST") return false; throw e; }
    finally { unlinkSync(stage); }
    return true;
  }

  private persist(record: RecordFile) {
    writeTextAtomically(this.path(record.work.reviewId), JSON.stringify(record));
  }

  // Lookup is synchronous, idempotent and read-only. A restored disk record
  // can answer status questions but cannot restore a dead permission lease.
  lookup(input: unknown): ReviewStatus | undefined {
    const work = checkedWork(input);
    const saved = this.load(work);
    if (!saved) return;
    const task = this.live.get(work.reviewId);
    if (!task) {
      if (["cancelled", "failed"].includes(saved.status.state)) return { ...identity(saved), state: saved.status.state };
      return { ...identity(saved), state: "failed", error: "lease lost" };
    }
    ensure(bind(task.record) === bind(saved), "review record changed");
    const status = saved.status;
    if (status.state === "failed" || status.state === "cancelled") return status;
    try {
      task.current();
      if (status.state === "finished") {
        ensure(saved.raw && status.execution && status.observations);
        const observations = task.evidence.recheck(status.observations);
        status.decision = judgeDelivery(work, observations, saved.raw);
      }
    } catch {
      task.controller.abort();
      return { ...identity(saved), state: "failed", error: "evidence or authorization changed" };
    }
    return status;
  }

  dispatch(input: unknown, lease: Lease, runtime: Runtime): Identity {
    const work = checkedWork(input);
    const existing = this.load(work);
    if (existing) {
      this.live.get(work.reviewId)?.observers.add(lease.notify);
      return identity(existing);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => {
      signal.throwIfAborted();
      const ctx = runtime.context;
      ensure(ctx.isProjectTrusted() && ctx.cwd === work.workspace && ctx.sessionManager.getSessionId() === work.controller
        && ctx.model && `${ctx.model.provider}/${ctx.model.id}` === work.model && runtime.allowed("read")
        && lease.valid(), "review lease expired");
    };
    current();
    const evidence = new ReviewEvidence(work, tool => {
      current();
      ensure(runtime.allowed(tool), "review tool unavailable");
    });
    const ids: Identity = { version: 2, binding: bind(work), reviewId: work.reviewId, taskId: randomUUID() };
    const record: RecordFile = { work, status: { ...ids, state: "queued", requests: 0, tokens: 0 } };
    if (!this.reserve(record)) return identity(this.load(work)!);
    const task = { record, controller, current, evidence, observers: new Set([lease.notify]), done: undefined as Promise<void> | undefined };
    this.live.set(work.reviewId, task);
    const status = record.status;
    const usage = { requests: 0, tokens: 0 };
    const run = async () => {
      current();
      const raw = await this.runner({
        ids, evidence, context: runtime.context, packageRoot: runtime.packageRoot, signal, current, thinking: runtime.thinking,
        ready: execution => {
          current();
          ensure(status.state === "queued" && execution.taskId === ids.taskId && execution.reviewId === ids.reviewId
            && execution.binding === ids.binding && execution.version === ids.version && execution.model === work.model
            && execution.engine === work.engine
            && execution.role === "reviewer" && execution.attempt === 1 && execution.child && execution.child !== work.controller
            && execution.tabId && execution.paneId && Number.isSafeInteger(execution.pid) && execution.pid > 0,
          "reviewer identity mismatch");
          status.execution = structuredClone(execution);
          status.state = "running";
          this.persist(record);
        },
        meter: (tokens, bill) => {
          usage.requests++;
          if (Number.isFinite(tokens) && tokens > 0) usage.tokens += tokens;
          // Only the host provider stream can record spend. A lookup, child
          // message, reconnect or duplicate dispatch must never bill it again.
          const ctx = runtime.context;
          if (!runtime.appendUsage || !bill || !ctx.model) return;
          try {
            const { input, output, cacheRead, cacheWrite, totalTokens, cost } = bill;
            if (tokens !== totalTokens || ![input, output, cacheRead, cacheWrite, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0)
              || !cost || ![cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total].every(n => Number.isFinite(n) && n >= 0)) return;
            runtime.appendUsage({ kind: "sigma-reviewer", provider: ctx.model.provider, model: ctx.model.id,
              usage: { input, output, cacheRead, cacheWrite, totalTokens,
                ...(bill.reasoning !== undefined && Number.isSafeInteger(bill.reasoning) && bill.reasoning >= 0
                  && bill.reasoning <= output && { reasoning: bill.reasoning }),
                cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite,
                  total: cost.total, totalFromProvider: cost.totalFromProvider === true } } });
          } catch { /* An accounting failure cannot decide the review or trigger a second request. */ }
        },
      });
      current();
      ensure(status.execution && status.state === "running", "missing child execution");
      const outputs = evidence.recheck();
      status.observations = [...outputs.values()].map(o => o.ref);
      status.decision = judgeDelivery(work, outputs, raw);
      if (typeof raw !== "string") {
        if ("completion" in raw) status.rejectionCompletion = { original: sha(raw.original), completion: sha(raw.completion) };
        else status.citationRepair = {
          original: sha(raw.original), citations: sha(raw.citations),
          ...(typeof raw.quotes === "string" && { quotes: sha(raw.quotes) }),
        };
      }
      Object.assign(status, usage);
      record.raw = raw;
      status.state = "finished";
      this.persist(record);
    };
    const fail = (err: unknown) => {
      Object.assign(status, usage);
      status.state = signal.aborted ? "cancelled" : "failed";
      // Diagnostics are restricted to known operational failures. No raw
      // provider errors, command lines, filesystem contents or prompts.
      const code = err instanceof Error ? err.message : "";
      status.error = ["nonsequential read", "file not explicitly granted", "directory not explicitly granted",
        "unsafe path spelling", "grep requires a simple literal", "protected or non-text content"].includes(code)
        || /^[a-z][a-z -]{0,70}$/.test(code) && /^(review|child|pane|physical|private|incomplete|changed|unexpected|unverified|missing|invalid)/.test(code)
        ? code : "review transport failed";
      delete status.decision;
      this.persist(record);
    };
    task.done = Promise.resolve().then(() => runtime.manager.runReview(ids.taskId, signal, run))
      .catch(fail).finally(() => {
        for (const notify of task.observers) { try { notify(); } catch { /* Lookup retains the authoritative record. */ } }
        task.observers.clear();
      }).catch(() => controller.abort());
    return ids;
  }

  cancel(input: unknown) {
    const work = checkedWork(input);
    const task = this.live.get(work.reviewId);
    if (task && bind(task.record.work) === bind(work)) task.controller.abort();
  }

  release(input: unknown) {
    const work = checkedWork(input);
    const task = this.live.get(work.reviewId);
    if (!task || bind(task.record.work) !== bind(work)) return;
    task.controller.abort();
    this.live.delete(work.reviewId);
  }

  async shutdown() {
    const tasks = [...this.live.values()];
    for (const task of tasks) task.controller.abort();
    await Promise.allSettled(tasks.map(t => t.done));
    this.live.clear();
  }
}
