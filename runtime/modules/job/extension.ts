import { randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "../../sigma/settings.ts";
import { linuxProcessRequirement } from "../../sigma/process-identity.ts";
import type { TaskSource } from "../../sigma/tasks.ts";
import { reportSuppressed } from "../../sigma/timer-guard.ts";
import { closeFinishedJobViewsForSessionShutdown, rememberJobView } from "./retention.ts";
import { jobKind, listBuilds, ownedJob, readBuildStatus, taskRoot, type BuildJob, type BuildOwner, type BuildStatus, type JobKind } from "./store.ts";
import { openSubscriptions, sameOwner, saveForReload, type JobSubscriptions, type Subscription } from "./subscriptions.ts";
import { launchBuild, openBuildView, requestBuildCancel } from "./terminal.ts";
import { resultObservationDeadline } from "./timing.ts";

const RESULT_MESSAGE = "sigma-build-result";
const RECHECK_MS = 5_000;
const WAKE_CONFIRMATION_MS = 60_000;

const JobParameters = Type.Object({
  action: Type.Union([Type.Literal("start"), Type.Literal("status")], { description: "Submit a new run or inspect an existing run from this session" }),
  id: Type.Optional(Type.String({ description: "Full run ID from the submission receipt or /tasks. Required for status." })),
  cwd: Type.Optional(Type.String({ description: "Absolute authorized working directory. Required for start." })),
  argv: Type.Optional(Type.Array(Type.String({ maxLength: 8192 }), { minItems: 1, maxItems: 64, description: "Executable and arguments (or an interpreter and existing script). No inline shell commands or credentials. Required for start." })),
  label: Type.Optional(Type.String({ maxLength: 70 })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400, description: "Time limit in seconds. Required for start." })),
  continueAfter: Type.Optional(Type.Boolean({ description: "Finished runs wake the originating session by default; set false for display-only" })),
}, { additionalProperties: false });
const BuildParameters = Type.Object({
  ...JobParameters.properties,
  keepTab: Type.Optional(Type.Boolean({ description: "Keep the finished Herdr tab if the user asked to retain it" })),
}, { additionalProperties: false });

export function registerJobs(pi: ExtensionAPI): TaskSource {
  const boards = [
    { kind: "build", board: registerBuildTasks(pi) },
    { kind: "job", board: registerBuildTasks(pi, undefined, "job") },
  ];
  return (ctx, rows) => {
    try {
      for (const { kind, board } of boards) {
        for (const item of board.list(ctx)) {
          rows.set(`${item.state} · ${kind} · ${item.title} · ${item.id.slice(0, 8)}`, () => board.select(ctx, item.id));
        }
      }
    } catch (error) {
      ctx.ui.notify(`Could not load local tasks: ${String(error instanceof Error ? error.message : error)}`, "warning");
    }
  };
}

export function buildOwner(ctx: ExtensionContext): BuildOwner | undefined {
  const file = ctx.sessionManager.getSessionFile();
  const sessionId = ctx.sessionManager.getSessionId();
  return file && sessionId ? { sessionId, sessionFile: resolve(file) } : undefined;
}

export function formatBuild(status: BuildStatus, kind: JobKind = "build"): string {
  const result = status.result;
  const durationSeconds = result?.startedAt !== undefined && Number.isFinite(result.finishedAt) && Number.isFinite(result.startedAt)
    ? Math.max(0, (result.finishedAt - result.startedAt) / 1000)
    : undefined;
  return [
    `${kind === "job" ? "Task" : "Build"} ${status.id} · ${status.state} · ${status.title}`,
    result ? `Exit: ${result.exitCode ?? "not recorded"}${result.signal ? ` · ${result.signal}` : ""}` : undefined,
    durationSeconds !== undefined ? `Duration: ${durationSeconds.toFixed(1)}s` : undefined,
    `Log${result && !result.logSaved ? " (not confirmed saved)" : ""}: ${status.logPath}`,
    result?.note ?? status.note,
    status.viewNote ? `Tab cleanup not confirmed: ${status.viewNote}` : undefined,
  ].filter(Boolean).join("\n");
}

interface ActiveSession {
  ctx: ExtensionContext;
  subscriptions: JobSubscriptions;
}

/** Only presentation and delivery run in Pi; quitting never signals a build. */
interface TaskRuntime {
  root(): string;
  launch: typeof launchBuild;
  /** Injected runners can have a different manifest store. Ownership is checked here regardless. */
  read?: (dir: string) => BuildJob;
}

export function registerBuildTasks(pi: ExtensionAPI, runtime?: TaskRuntime, kind: JobKind = "build") {
  const taskRuntime = runtime ?? { root: () => taskRoot(kind), launch: launchBuild };
  const noun = kind === "job" ? "task" : "build";
  const toolName = kind === "job" ? "sigma_job" : "sigma_build";
  const toolLabel = kind === "job" ? "Pi Sigma Task" : "Pi Sigma Build";
  // The platform is fixed, but /proc visibility can change across a reload.
  // launchBuild checks it on every start. Reading receipts and reattaching
  // result watchers on Linux only require the session's private ledger.
  const unavailable = !runtime && process.platform !== "linux" ? linuxProcessRequirement() : undefined;
  let active: ActiveSession | undefined;
  const observers = new Set<() => void>();
  const unconfirmed = new Map<string, NodeJS.Timeout>();
  let recheck: NodeJS.Timeout | undefined;

  function endDelivery(id: string): boolean {
    const timer = unconfirmed.get(id);
    if (!timer) return false;
    clearTimeout(timer);
    return unconfirmed.delete(id);
  }

  function clearDeliveryTimers(): void {
    clearTimeout(recheck);
    recheck = undefined;
    for (const id of unconfirmed.keys()) endDelivery(id);
  }

  function invalidateUserTask(): void {
    if (!active) return;
    clearDeliveryTimers();
    const { subscriptions } = active;
    subscriptions.generation++;
    subscriptions.eligible = false;
    subscriptions.pending.clear();
    subscriptions.retrying?.clear();
  }

  function clearSession(): void {
    active = undefined;
    clearDeliveryTimers();
    for (const dispose of observers) dispose();
  }

  function deferContinuation(): void {
    // A busy context (e.g. manual compaction) need not emit agent_settled.
    if (recheck) return;
    recheck = setTimeout(() => {
      recheck = undefined;
      deliverContinuation();
    }, RECHECK_MS);
    recheck.unref();
  }

  function warnDelivery(ctx: ExtensionContext, ids: string[], reason: string): void {
    const text = `${toolName}: automatic follow-up ${reason} for ${ids.join(", ")}. Check /tasks before taking further action.`;
    try {
      if (ctx.hasUI) return ctx.ui.notify(text, "warning");
    } catch { /* Fall back to IDs only, never command arguments or log contents. */ }
    reportSuppressed(toolName, text);
  }

  function deliverContinuation(): void {
    const session = active;
    if (!session?.subscriptions.eligible || !session.subscriptions.pending.size) return;
    const { ctx, subscriptions } = session;
    const { pending } = subscriptions;
    try {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return deferContinuation();
    } catch {
      warnDelivery(ctx, [...pending.keys()], "could not check parent readiness");
      return;
    }

    clearTimeout(recheck);
    recheck = undefined;
    const ready = [...pending.values()];
    const deliveryId = randomUUID();
    // Pi's sendMessage returns void. Only a matching custom message_start
    // confirms that Pi took the batch. Never replay an ambiguous submission.
    const timer = setTimeout(() => {
      if (endDelivery(deliveryId)) warnDelivery(ctx, ready.map(s => s.id), "was not confirmed");
    }, WAKE_CONFIRMATION_MS);
    timer.unref();
    unconfirmed.set(deliveryId, timer);
    pending.clear();
    const retrying = subscriptions.retrying;
    subscriptions.retrying = undefined;
    const rejected = () => {
      // Ignore late rejections after confirmation, timeout, abort, /tree or session teardown.
      if (!endDelivery(deliveryId) || active !== session) return;
      const failed: string[] = [];
      for (const status of ready) {
        if (retrying?.has(status.id)) failed.push(status.id);
        else {
          (subscriptions.retrying ??= new Set()).add(status.id);
          pending.set(status.id, status);
        }
      }
      if (pending.size) deferContinuation();
      if (failed.length) warnDelivery(ctx, failed, "failed");
    };
    try {
      const content = ready.map((status) => formatBuild(status, kind)).join("\n\n")
        + "\nDecide what to do next based on the original task and the latest user instructions. Changes or cancellations take precedence."
        + " Stay within the user's authorization. Do not automatically rerun commands or repeat completed work. If unsure, ask the user first.";
      void Promise.resolve(pi.sendMessage({ customType: RESULT_MESSAGE, content, display: true, details: { deliveryId } }, {
        triggerTurn: true, deliverAs: "followUp",
      })).catch(rejected);
    } catch {
      rejected();
    }
  }

  function observe(dir: string, job: BuildJob, session: ActiveSession | undefined, subscription: Subscription): void {
    if (!session || active !== session || !sameOwner(session.subscriptions.owner, job.owner)) return;
    const { subscriptions } = session;
    subscriptions.watching.set(job.id, subscription);
    let watcher: FSWatcher | undefined;
    let timer: NodeJS.Timeout | undefined;
    let backstop: NodeJS.Timeout | undefined;
    let disposed = false;
    const dispose = () => {
      disposed = true;
      watcher?.close();
      clearTimeout(timer);
      clearInterval(backstop);
      observers.delete(dispose);
    };
    const report = (status: BuildStatus) => {
      if (active !== session) return;
      try {
        if (session.ctx.hasUI) session.ctx.ui.notify(formatBuild(status, kind), status.state === "succeeded" ? "info" : "warning");
      } catch {
        reportSuppressed(`${toolName} notification`, `${job.id} · ${status.state}; see /tasks`);
      }
      // Notification is independent of continuation and may itself retire the session.
      if (active !== session || subscription.generation !== subscriptions.generation) return;
      if (!subscriptions.eligible || !subscription.continueAfter) return;
      const { result } = status;
      if (!result || (result.outcome !== "succeeded" && result.outcome !== "failed")) return;
      // A recorded job exit is conclusive even if the output pipe did not drain.
      // Log durability still governs tab cleanup, not the job's exit notice.
      const recordedJobExit = kind === "job" && result.exitCode !== null;
      if (!recordedJobExit && !result.logSaved) return;
      subscriptions.pending.set(job.id, status);
      deliverContinuation();
    };
    const inspect = (final = false) => {
      if (disposed) return;
      const status = readBuildStatus(dir, job);
      if (!status.result && !final) return;
      subscriptions.watching.delete(job.id);
      dispose();
      report(status.result ? status : { ...status, state: "unknown", note: "No result was recorded by the deadline; do not repeat blindly." });
    };
    try {
      watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (!file || file === "result.json") inspect();
      });
      watcher.on("error", () => { watcher?.close(); watcher = undefined; });
    } catch {
      // The result-file backstop also covers unavailable watchers.
    }
    // fs.watch may silently drop the rename. Check only this subscription's
    // result, never the log, /proc or historical jobs, until the original cutoff.
    const resultFile = join(dir, "result.json");
    backstop = setInterval(() => { if (existsSync(resultFile)) inspect(); }, RECHECK_MS);
    backstop.unref();
    timer = setTimeout(() => inspect(true), Math.max(1, resultObservationDeadline(job) - Date.now()));
    timer.unref();
    observers.add(dispose);
    inspect();
  }

  pi.on("session_start", (event, ctx) => {
    clearSession();
    if (unavailable) return;
    const subscriptions = openSubscriptions(kind, buildOwner(ctx), event.reason === "reload");
    if (!subscriptions) return;
    const session = { ctx, subscriptions };
    active = session;
    if (!subscriptions.watching.size && !subscriptions.pending.size) return;

    // Let Pi bind the new session before a result can start a turn. Snapshot
    // only inherited IDs: newly launched tasks already have their own watcher.
    const inherited = [...subscriptions.watching];
    setImmediate(() => {
      if (active !== session) return;
      for (const [id, subscription] of inherited) {
        try {
          const { dir, job } = ownedJob(taskRuntime.root(), id, subscriptions.owner, runtime?.read);
          if (jobKind(job) === kind) {
            // observe installs the watcher before inspecting a possible gap result.
            observe(dir, job, session, subscription);
            continue;
          }
        } catch { /* A missing or mismatched manifest must not block other subscriptions. */ }
        subscriptions.watching.delete(id);
      }
      deliverContinuation();
    });
  });
  pi.on("session_shutdown", async (event) => {
    if (event?.reason === "reload" && active) saveForReload(kind, active.subscriptions);
    clearSession();
    if (kind === "job" && (runtime || !linuxProcessRequirement())) await closeFinishedJobViewsForSessionShutdown(event?.reason);
  });
  pi.on("session_tree", invalidateUserTask);
  pi.on("message_start", (event) => {
    if (event.message.role === "custom" && event.message.customType === RESULT_MESSAGE) {
      const details = event.message.details as { deliveryId?: string } | undefined;
      if (details?.deliveryId) endDelivery(details.deliveryId);
    } else if (event.message.role === "user" && active) {
      // User messages, including queued steer/followUp, activate the current generation without retiring earlier runs.
      active.subscriptions.eligible = true;
    }
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant" && event.message.stopReason === "aborted") invalidateUserTask();
  });
  pi.on("agent_settled", (event) => {
    if (event.aborted) invalidateUserTask();
    else deliverContinuation();
  });

  pi.registerTool({
    name: toolName, label: toolLabel,
    description: unavailable ? `Unavailable here. The tmux task runner ${unavailable}.` : kind === "job"
      ? "Run an authorized long non-interactive local task (e.g. download, extraction, verification, or upload) in a non-focused Herdr tab. Start requires cwd, argv, and timeoutSeconds and returns without waiting. Status takes the full task ID. No child agent is started."
      : "Start an authorized non-interactive local build in a non-focused Herdr tab, or read that build's status by ID. Start returns without waiting for the build. It never runs a child agent.",
    promptSnippet: unavailable ? `Unavailable here. The tmux task runner ${unavailable}.` : kind === "job"
      ? "Run an authorized long local task in a non-focused Herdr tab or inspect its saved status"
      : "Start an authorized visible local build or inspect its saved result without waiting",
    promptGuidelines: unavailable ? [`${toolName} is unavailable on this host and ${unavailable}.`] : kind === "job"
      ? [
        "In a Herdr Pi parent session, use sigma_job for authorized non-interactive local tasks that are long-running or would need a separate terminal for progress or to survive closing the view (e.g. download, extraction, verification, or local upload steps). Do not launch these via the bash tool or by opening Kitty or tmux yourself. Use sigma_build for builds and bash for ordinary short commands. Installation, privilege escalation, interactive work, and remote execution follow their own workflows.",
        "For sigma_job start, pass an absolute cwd, argv for a real program such as pi-download or an existing script, and timeoutSeconds. Do not pass inline shell commands or credentials.",
        "If sigma_job, its dependencies, or a visible Herdr tab are unavailable, explain the limitation and ask before switching launchers. If submission is uncertain, inspect the original task by ID rather than starting it again.",
        "A sigma_job submission receipt is not a result. A finished job wakes this session by default; end the turn and do not poll. Set continueAfter:false only when the result is display-only and needs no follow-up.",
        "Finished sigma_job tabs use the same retention setting as subagent tabs. Saved results remain available in /tasks after the tab closes.",
      ]
      : [
        "Use sigma_build only for an already authorized local build/compile (including in an approved plan), with a concrete cwd, argv, and task timeout. Do not use sigma_build for installation, privilege escalation, remote work, or ordinary shell commands.",
        "A finished sigma_build wakes this session by default; end the turn and do not poll. Set continueAfter:false only when the result is display-only and needs no follow-up. An acknowledgement is not a build result.",
      ],
    parameters: kind === "job" ? JobParameters : BuildParameters,
    async execute(_callId, params, signal, _onUpdate, ctx) {
      try {
        if (unavailable) throw new Error(`The tmux task runner ${unavailable}; nothing was started`);
        const owner = buildOwner(ctx);
        if (!owner) throw new Error(`${toolLabel} requires a persisted parent session`);
        const root = taskRuntime.root();
        if (params.action === "status") {
          const { dir, job } = ownedJob(root, params.id ?? "", owner, runtime?.read);
          const status = readBuildStatus(dir, job);
          return { content: [{ type: "text" as const, text: formatBuild(status, jobKind(job)) }], details: { status } };
        }
        if (params.action !== "start" || !params.cwd || !params.argv || !params.timeoutSeconds) {
          throw new Error("Start requires cwd, argv, and timeoutSeconds");
        }
        const session = active;
        const generation = session?.subscriptions.generation ?? 0;
        const settings = loadSettings().settings;
        const { dir, job } = await taskRuntime.launch(root, owner, {
          cwd: params.cwd, argv: params.argv, label: params.label,
          keepTab: kind === "build" && "keepTab" in params && params.keepTab === true,
          finishedPaneTtlMs: kind === "job" ? settings.panes.finishedPaneTtlMs : undefined,
          timeoutSeconds: params.timeoutSeconds, kind,
        }, settings.builds.tmuxPath, signal);
        const status = readBuildStatus(dir, job);
        // A run is normally started because its result unblocks the current task. Require
        // an explicit false to make it display-only, regardless of job/build.
        observe(dir, job, session, { generation, continueAfter: params.continueAfter !== false && !signal?.aborted });
        let viewWarning = "";
        if (kind === "job") {
          try {
            rememberJobView(dir, job);
          } catch {
            // Parent-side tracking is only for early cleanup on quit. The
            // runner's retention and the already-submitted job are independent.
            viewWarning = "\nCould not track the tab for cleanup on Pi quit; runner retention still applies.";
          }
        }
        return {
          content: [{ type: "text" as const, text: `${formatBuild(status, jobKind(job))}\n${status.result ? "Result recorded in /tasks." : `Submission is not proof of completion. View or cancel this ${noun} in /tasks.`}${viewWarning}` }],
          details: { status },
          isError: status.state === "not_started",
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `${toolLabel}: ${String(error instanceof Error ? error.message : error).slice(0, 500)}` }], details: {}, isError: true };
      }
    },
  });

  return {
    list(ctx: ExtensionContext): BuildStatus[] {
      if (unavailable) return [];
      const owner = buildOwner(ctx);
      return owner ? listBuilds(taskRuntime.root(), owner) : [];
    },
    async select(ctx: ExtensionCommandContext, id: string): Promise<void> {
      if (unavailable) return ctx.ui.notify(`The tmux task runner ${unavailable}`, "warning");
      const owner = buildOwner(ctx);
      if (!owner) return;
      const root = taskRuntime.root();
      try {
        const { dir, job } = ownedJob(root, id, owner, runtime?.read);
        const status = readBuildStatus(dir, job);
        const missing = runtime ? undefined : linuxProcessRequirement();
        if (missing) return ctx.ui.notify(`${formatBuild(status, jobKind(job))}\nThe tmux task runner ${missing}.`, "info");
        const actions = ["Details", "Open Herdr tab"];
        if (status.state === "submitted" || status.state === "running") actions.push(`Cancel ${noun}`);
        const action = await ctx.ui.select(`${noun === "task" ? "Task" : "Build"} ${status.state} · ${status.title}`, actions);
        if (action === "Details") ctx.ui.notify(formatBuild(status, jobKind(job)), "info");
        if (action === "Open Herdr tab") await openBuildView(root, id, owner);
        if (action === `Cancel ${noun}` && await ctx.ui.confirm(`Cancel this ${noun}?`, `${status.title} · ${id}`)) {
          ctx.ui.notify(requestBuildCancel(root, id, owner) ? `Cancellation requested; /tasks will show the recorded outcome.` : `The ${noun} no longer accepts cancellation.`, "info");
        }
      } catch (error) {
        ctx.ui.notify(`${toolLabel}: ${String(error instanceof Error ? error.message : error).slice(0, 500)}`, "warning");
      }
    },
  };
}
