import { watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "../../sigma/settings.ts";
import type { TaskSource } from "../../sigma/tasks.ts";
import { closeFinishedJobViewsForSessionShutdown, rememberJobView } from "./retention.ts";
import { jobKind, listBuilds, ownedJob, readBuildStatus, taskRoot, type BuildJob, type BuildOwner, type BuildStatus, type JobKind } from "./store.ts";
import { launchBuild, openBuildView, requestBuildCancel } from "./terminal.ts";

const JobParameters = Type.Object({
  action: Type.Union([Type.Literal("start"), Type.Literal("status")], { description: "Submit a new run or inspect an existing run from this session" }),
  id: Type.Optional(Type.String({ description: "Full run ID from the submission receipt or /tasks. Required for status." })),
  cwd: Type.Optional(Type.String({ description: "Absolute authorized working directory. Required for start." })),
  argv: Type.Optional(Type.Array(Type.String({ maxLength: 8192 }), { minItems: 1, maxItems: 64, description: "Executable and arguments (or an interpreter and existing script). No inline shell commands or credentials. Required for start." })),
  label: Type.Optional(Type.String({ maxLength: 70 })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400, description: "Time limit in seconds. Required for start." })),
  continueAfter: Type.Optional(Type.Boolean({ description: "Finished runs continue the originating task by default; set false for display-only" })),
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

function sameOwner(a: BuildOwner | undefined, b: BuildOwner): boolean {
  return a?.sessionId === b.sessionId && a.sessionFile === b.sessionFile;
}

export function formatBuild(status: BuildStatus, kind: JobKind = "build"): string {
  const result = status.result;
  return [
    `${kind === "job" ? "Task" : "Build"} ${status.id} · ${status.state} · ${status.title}`,
    result ? `Exit: ${result.exitCode ?? "not recorded"}${result.signal ? ` · ${result.signal}` : ""}` : undefined,
    result?.startedAt ? `Duration: ${Math.max(0, (result.finishedAt - result.startedAt) / 1000).toFixed(1)}s` : undefined,
    `Log${result && !result.logSaved ? " (not confirmed saved)" : ""}: ${status.logPath}`,
    result?.note ?? status.note,
    status.viewNote ? `Tab cleanup not confirmed: ${status.viewNote}` : undefined,
  ].filter(Boolean).join("\n");
}

interface ActiveSession {
  owner: BuildOwner;
  ctx: ExtensionContext;
  generation: number;
  eligible: boolean;
}

/** Only presentation and delivery run in Pi; quitting never signals a build. */
export function registerBuildTasks(pi: ExtensionAPI, runtime?: { root: () => string; launch: typeof launchBuild }, kind: JobKind = "build") {
  const taskRuntime = runtime ?? { root: () => taskRoot(kind), launch: launchBuild };
  const noun = kind === "job" ? "task" : "build";
  const toolName = kind === "job" ? "sigma_job" : "sigma_build";
  const toolLabel = kind === "job" ? "Pi Sigma Task" : "Pi Sigma Build";
  let active: ActiveSession | undefined;
  const observers = new Set<() => void>();
  const pending = new Map<string, { session: ActiveSession; generation: number; status: BuildStatus }>();

  function invalidateUserTask(): void {
    if (active) {
      active.generation++;
      active.eligible = false;
    }
    pending.clear();
  }

  function clearSession(): void {
    active = undefined;
    pending.clear();
    for (const dispose of observers) dispose();
  }

  function deliverContinuation(): void {
    const session = active;
    if (!session?.eligible || !pending.size) return;
    try {
      if (!session.ctx.isIdle() || session.ctx.hasPendingMessages()) return;
      const ready = [...pending.values()].filter((item) => item.session === session && item.generation === session.generation);
      pending.clear();
      if (!ready.length) return;
      const content = ready.map(({ status }) => formatBuild(status, kind)).join("\n\n")
        + "\nContinue only the next step already authorized in the original user task. Do not start another build unless authorized.";
      void Promise.resolve(pi.sendMessage({ customType: "sigma-build-result", content, display: true }, {
        triggerTurn: true, deliverAs: "followUp",
      })).catch(() => { /* The result is already available in /tasks. */ });
    } catch {
      // A retired session is never a reason to resend through the new session.
    }
  }

  function observe(dir: string, job: BuildJob, session: ActiveSession | undefined, generation: number, continueAfter: boolean): void {
    if (!session || active !== session || !sameOwner(session.owner, job.owner)) return;
    let watcher: FSWatcher | undefined;
    let timer: NodeJS.Timeout | undefined;
    let disposed = false;
    const dispose = () => {
      disposed = true;
      watcher?.close();
      clearTimeout(timer);
      observers.delete(dispose);
    };
    const report = (status: BuildStatus) => {
      if (active !== session) return;
      try {
        if (session.ctx.hasUI) session.ctx.ui.notify(formatBuild(status, kind), status.state === "succeeded" ? "info" : "warning");
        // Superseding the user task prevents continuation, not notification.
        if (generation !== session.generation) return;
        if (continueAfter && status.result?.logSaved && (status.state === "succeeded" || status.state === "failed")) {
          pending.set(job.id, { session, generation, status });
          deliverContinuation();
        }
      } catch {
        // Session shutdown can invalidate the Pi context, never the artifact.
      }
    };
    const inspect = (final = false) => {
      if (disposed) return;
      const status = readBuildStatus(dir, job);
      if (!status.result && !final) return;
      dispose();
      report(status.result ? status : { ...status, state: "unknown", note: "No result was recorded by the deadline; do not repeat blindly." });
    };
    try {
      watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (!file || file === "result.json") inspect();
      });
      watcher.on("error", () => { watcher?.close(); watcher = undefined; });
    } catch {
      // The bounded deadline read below is still available without a watcher.
    }
    timer = setTimeout(() => inspect(true), Math.max(1, job.deadlineAt + 8_000 - Date.now()));
    timer.unref();
    observers.add(dispose);
    inspect();
  }

  pi.on("session_start", (_event, ctx) => {
    clearSession();
    const owner = buildOwner(ctx);
    if (owner) active = { owner, ctx, generation: 0, eligible: false };
  });
  pi.on("session_shutdown", async (event) => {
    clearSession();
    if (kind === "job") await closeFinishedJobViewsForSessionShutdown(event?.reason);
  });
  pi.on("session_tree", invalidateUserTask);
  pi.on("input", (event) => {
    if (event.source !== "extension") invalidateUserTask();
  });
  pi.on("message_start", (event) => {
    if (event.message.role === "user" && active) {
      invalidateUserTask();
      active.eligible = true;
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
    description: kind === "job"
      ? "Run an authorized long non-interactive local task (e.g. download, extraction, verification, or upload) in a non-focused Herdr tab. Start requires cwd, argv, and timeoutSeconds and returns without waiting. Status takes the full task ID. No child agent is started."
      : "Start an authorized non-interactive local build in a non-focused Herdr tab, or read that build's status by ID. Start returns without waiting for the build. It never runs a child agent.",
    promptSnippet: kind === "job"
      ? "Run an authorized long local task in a non-focused Herdr tab or inspect its saved status"
      : "Start an authorized visible local build or inspect its saved result without waiting",
    promptGuidelines: kind === "job"
      ? [
        "In a Herdr Pi parent session, use sigma_job for authorized non-interactive local tasks that are long-running or would need a separate terminal for progress or to survive closing the view (e.g. download, extraction, verification, or local upload steps). Do not launch these via the bash tool or by opening Kitty or tmux yourself. Use sigma_build for builds and bash for ordinary short commands. Installation, privilege escalation, interactive work, and remote execution follow their own workflows.",
        "For sigma_job start, pass an absolute cwd, argv for a real program such as pi-download or an existing script, and timeoutSeconds. Do not pass inline shell commands or credentials.",
        "If sigma_job, its dependencies, or a visible Herdr tab are unavailable, explain the limitation and ask before switching launchers. If submission is uncertain, inspect the original task by ID rather than starting it again.",
        "A sigma_job submission receipt is not a result. A finished job wakes this same task by default; end the turn and do not poll. Set continueAfter:false only when the result is display-only and needs no follow-up.",
        "Finished sigma_job tabs use the same retention setting as subagent tabs. Saved results remain available in /tasks after the tab closes.",
      ]
      : [
        "Use sigma_build only for an already authorized local build/compile (including in an approved plan), with a concrete cwd, argv, and task timeout. Do not use sigma_build for installation, privilege escalation, remote work, or ordinary shell commands.",
        "A finished sigma_build wakes this same task by default; end the turn and do not poll. Set continueAfter:false only when the result is display-only and needs no follow-up. An acknowledgement is not a build result.",
      ],
    parameters: kind === "job" ? JobParameters : BuildParameters,
    async execute(_callId, params, signal, _onUpdate, ctx) {
      try {
        const owner = buildOwner(ctx);
        if (!owner) throw new Error(`${toolLabel} requires a persisted parent session`);
        const root = taskRuntime.root();
        if (params.action === "status") {
          const { dir, job } = ownedJob(root, params.id ?? "", owner);
          const status = readBuildStatus(dir, job);
          return { content: [{ type: "text" as const, text: formatBuild(status, jobKind(job)) }], details: { status } };
        }
        if (params.action !== "start" || !params.cwd || !params.argv || !params.timeoutSeconds) {
          throw new Error("Start requires cwd, argv, and timeoutSeconds");
        }
        const session = active;
        const generation = session?.generation ?? 0;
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
        observe(dir, job, session, generation, params.continueAfter !== false && !signal?.aborted);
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
      const owner = buildOwner(ctx);
      return owner ? listBuilds(taskRuntime.root(), owner) : [];
    },
    async select(ctx: ExtensionCommandContext, id: string): Promise<void> {
      const owner = buildOwner(ctx);
      if (!owner) return;
      const root = taskRuntime.root();
      try {
        const { dir, job } = ownedJob(root, id, owner);
        const status = readBuildStatus(dir, job);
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
