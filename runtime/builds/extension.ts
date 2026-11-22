import { watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "../settings.ts";
import { buildRoot, listBuilds, ownedJob, readBuildStatus, type BuildJob, type BuildOwner, type BuildStatus } from "./store.ts";
import { launchBuild, openBuildView, requestBuildCancel } from "./terminal.ts";

const Parameters = Type.Object({
  action: Type.Union([Type.Literal("start"), Type.Literal("status")]),
  id: Type.Optional(Type.String({ description: "Full build ID for status" })),
  cwd: Type.Optional(Type.String({ description: "Absolute authorized project directory for start" })),
  argv: Type.Optional(Type.Array(Type.String({ maxLength: 8192 }), { minItems: 1, maxItems: 64, description: "Build executable and its arguments; no inline shell command" })),
  label: Type.Optional(Type.String({ maxLength: 70 })),
  keepTab: Type.Optional(Type.Boolean({ description: "Keep the finished Herdr tab if the user asked to retain it" })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  continueAfter: Type.Optional(Type.Boolean({ description: "Only when the same user task needs an already authorized next step using the build result" })),
}, { additionalProperties: false });

export function buildOwner(ctx: ExtensionContext): BuildOwner | undefined {
  const file = ctx.sessionManager.getSessionFile();
  const sessionId = ctx.sessionManager.getSessionId();
  return file && sessionId ? { sessionId, sessionFile: resolve(file) } : undefined;
}

function sameOwner(a: BuildOwner | undefined, b: BuildOwner): boolean {
  return a?.sessionId === b.sessionId && a.sessionFile === b.sessionFile;
}

export function formatBuild(status: BuildStatus): string {
  const result = status.result;
  return [
    `Build ${status.id} · ${status.state} · ${status.title}`,
    result ? `Exit: ${result.exitCode ?? "not recorded"}${result.signal ? ` · ${result.signal}` : ""}` : undefined,
    result?.startedAt ? `Duration: ${Math.max(0, (result.finishedAt - result.startedAt) / 1000).toFixed(1)}s` : undefined,
    `Log${result && !result.logSaved ? " (not confirmed saved)" : ""}: ${status.logPath}`,
    result?.note ?? status.note,
  ].filter(Boolean).join("\n");
}

interface ActiveSession {
  owner: BuildOwner;
  ctx: ExtensionContext;
  generation: number;
  eligible: boolean;
}

/** Only presentation and delivery run in Pi; quitting never signals a build. */
export function registerBuildTasks(pi: ExtensionAPI, runtime = { root: buildRoot, launch: launchBuild }) {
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
      const content = ready.map(({ status }) => formatBuild(status)).join("\n\n")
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
      if (active !== session || generation !== session.generation) return;
      try {
        if (session.ctx.hasUI) session.ctx.ui.notify(formatBuild(status), status.state === "succeeded" ? "info" : "warning");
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
  pi.on("session_shutdown", clearSession);
  pi.on("session_tree", invalidateUserTask);
  pi.on("input", (event) => {
    if (event.source !== "extension") invalidateUserTask();
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user" && active) {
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
    name: "sigma_build", label: "Pi Sigma Build",
    description: "Start an authorized non-interactive local build in a non-focused Herdr tab, or read that build's status by ID. Start returns without waiting for the build. It never runs a child agent.",
    promptSnippet: "Start an authorized visible local build or inspect its saved result without waiting",
    promptGuidelines: [
      "Use sigma_build only for an already authorized local build/compile (including in an approved plan), with a concrete cwd, argv, and task timeout. Do not use sigma_build for installation, privilege escalation, remote work, or ordinary shell commands.",
      "Set sigma_build continueAfter only when the user task has an authorized next step depending on this result. If you need it, end the turn; do not poll sigma_build or retry an ambiguous submission. An acknowledgement is not a build result.",
    ],
    parameters: Parameters,
    async execute(_callId, params, signal, _onUpdate, ctx) {
      try {
        const owner = buildOwner(ctx);
        if (!owner) throw new Error("Pi Sigma Build requires a persisted parent session");
        const root = runtime.root();
        if (params.action === "status") {
          const { dir, job } = ownedJob(root, params.id ?? "", owner);
          const status = readBuildStatus(dir, job);
          return { content: [{ type: "text" as const, text: formatBuild(status) }], details: { status } };
        }
        if (params.action !== "start" || !params.cwd || !params.argv || !params.timeoutSeconds) {
          throw new Error("Start requires cwd, argv, and timeoutSeconds");
        }
        const session = active;
        const generation = session?.generation ?? 0;
        const { dir, job } = await runtime.launch(root, owner, {
          cwd: params.cwd, argv: params.argv, label: params.label, keepTab: params.keepTab, timeoutSeconds: params.timeoutSeconds,
        }, loadSettings().settings.builds.tmuxPath, signal);
        const status = readBuildStatus(dir, job);
        observe(dir, job, session, generation, params.continueAfter === true && !signal?.aborted);
        return {
          content: [{ type: "text" as const, text: `${formatBuild(status)}\n${status.result ? "Result recorded in /tasks." : "Submission is not proof of completion. View or cancel this build in /tasks."}` }],
          details: { status },
          isError: status.state === "not_started",
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Pi Sigma Build: ${String(error instanceof Error ? error.message : error).slice(0, 500)}` }], details: {}, isError: true };
      }
    },
  });

  return {
    list(ctx: ExtensionContext): BuildStatus[] {
      const owner = buildOwner(ctx);
      return owner ? listBuilds(runtime.root(), owner) : [];
    },
    async select(ctx: ExtensionCommandContext, id: string): Promise<void> {
      const owner = buildOwner(ctx);
      if (!owner) return;
      const root = runtime.root();
      try {
        const { dir, job } = ownedJob(root, id, owner);
        const status = readBuildStatus(dir, job);
        const actions = ["Details", "Open Herdr tab"];
        if (status.state === "submitted" || status.state === "running") actions.push("Cancel build");
        const action = await ctx.ui.select(`Build ${status.state} · ${status.title}`, actions);
        if (action === "Details") ctx.ui.notify(formatBuild(status), "info");
        if (action === "Open Herdr tab") await openBuildView(root, id, owner);
        if (action === "Cancel build" && await ctx.ui.confirm("Cancel this build?", `${status.title} · ${id}`)) {
          ctx.ui.notify(requestBuildCancel(root, id, owner) ? "Cancellation requested; /tasks will show the recorded outcome." : "The build no longer accepts cancellation.", "info");
        }
      } catch (error) {
        ctx.ui.notify(`Pi Sigma Build: ${String(error instanceof Error ? error.message : error).slice(0, 500)}`, "warning");
      }
    },
  };
}
