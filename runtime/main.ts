import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { installAutoName } from "./auto-name.ts";
import { createProviderBridge } from "./child/provider-bridge.ts";
import { installSessionCompatibility, uninstallSessionCompatibility } from "./compatibility.ts";
import {
  automaticReadRoots,
  canonicalExistingAncestor,
  isWithin,
  resolveAccessRoot,
  resolveAuthorizedReadRoots,
  resolveAuthorizedRoots,
  resolveDefaultAccessRoot,
  resolveWorkspaceRoot,
  WorkspacePolicyError,
} from "./path-policy.ts";
import { openSessionPicker } from "./picker.ts";
import { openLiveViewer } from "./live-viewer.ts";
import { StateStore } from "./storage.ts";
import { TaskManager } from "./task-manager.ts";
import { ROLES, type SigmaRole, type TaskRecord } from "./types.ts";
import type { ChildProviderBridge } from "./types.ts";

interface SpawnParams {
  role: SigmaRole;
  workspaceRoot?: string;
  authorizedPaths?: string[];
  model?: string;
}

interface SpawnContext {
  workspaceRoot: string;
  authorizedReadRoots?: string[];
  authorizedWriteRoots?: string[];
  model: string | undefined;
  providerBridge: ChildProviderBridge | undefined;
}

async function resolveSpawnContext(ctx: ExtensionContext, params: SpawnParams): Promise<SpawnContext> {
  const workspaceRoot = params.role === "fixer"
    ? resolveWorkspaceRoot(params.workspaceRoot, ctx.cwd)
    : params.workspaceRoot?.trim()
      ? resolveAccessRoot(params.workspaceRoot, ctx.cwd)
      : resolveDefaultAccessRoot(ctx.cwd);
  const authorizedReadRoots = await authorizeChildPaths(ctx, workspaceRoot, params.authorizedPaths ?? [], params.role === "fixer" ? "read/write" : "read");
  const authorizedWriteRoots = params.role === "fixer"
    ? resolveAuthorizedRoots(ctx.cwd, workspaceRoot, params.authorizedPaths ?? [])
    : undefined;
  const model = params.model ?? (ctx.model ? `${(ctx.model as any).provider}/${(ctx.model as any).id}` : undefined);
  return {
    workspaceRoot,
    authorizedReadRoots,
    authorizedWriteRoots,
    model,
    providerBridge: captureProviderBridge(ctx, model),
  };
}

interface RuntimeEntry {
  key: string;
  manager: TaskManager;
}

export default function registerPiSigma(pi: ExtensionAPI): void {
  // Explicitly prevent the parent toolkit from being registered in a child.
  // Child roles are loaded with --no-extensions and receive only their narrow
  // role extension plus an optional static provider bridge. This guard also
  // protects accidental direct loading.
  if (process.env.PI_SIGMA_CHILD === "1") return;

  installAutoName(pi);

  const runtimes = new Map<string, RuntimeEntry>();

  const getRuntime = (ctx: ExtensionContext | ExtensionCommandContext): RuntimeEntry | undefined => {
    const parent = ctx.sessionManager.getSessionFile();
    if (!parent) return undefined;
    const key = resolve(parent);
    const existing = runtimes.get(key);
    if (existing) return existing;
    const manager = new TaskManager({
      parentSessionPath: key,
      parentCwd: ctx.cwd,
      sessionDir: ctx.sessionManager.getSessionDir(),
      store: new StateStore(ctx.cwd),
    });
    const entry = { key, manager } satisfies RuntimeEntry;
    runtimes.set(key, entry);
    return entry;
  };

  const openPicker = async (ctx: ExtensionCommandContext): Promise<void> => {
    const runtime = getRuntime(ctx);
    if (!runtime) {
      ctx.ui.notify("Pi Sigma sessions require a persisted parent session", "warning");
      return;
    }
    await openSessionPicker(ctx, runtime.manager);
  };

  const compatibilityInstalled = installSessionCompatibility(openPicker);

  pi.registerTool({
    name: "subagent",
    label: "Pi Sigma Subagent",
    description: "Run one explicit Pi Sigma explorer, librarian, or fixer child and return its complete report. Use subagent_message to steer active work and subagent_revive to resume preserved failed/cancelled work.",
    promptSnippet: "Delegate a complete research or implementation task to a bounded Pi Sigma child",
    promptGuidelines: [
      "Choose the role explicitly: explorer for read-only local inspection, librarian for web research, fixer for authorized file changes.",
      "The child returns a complete report. Do not ask for a short summary when delegation is needed.",
      "Pi Sigma permits only one child level and at most three active children; additional tasks wait in a queue.",
      "For fixer, pass an explicit workspaceRoot. A workspace that resolves to the home directory is rejected.",
      "Child local reads are restricted to workspace and /tmp; additional paths require visible authorization.",
      "While a child is running, the user can type /live to inspect its live transcript without switching the parent session.",
      "Pi Sigma stops a child after 120 seconds without valid RPC activity by default; set idleTimeoutSeconds explicitly only when a slower provider is expected.",
      "Never reissue an unchanged task to the same role after a rejection; change its scope, evidence, role, or permissions.",
      "An identical unreconciled terminal task is suppressed by default; set allowDuplicate only for an intentional clean rerun after an external failure is fixed.",
      "Use subagent_status to inspect the Job Board or a task without spawning another child.",
      "Use subagent_message for corrections to an active child instead of cancelling and redispatching it.",
      "Use subagent_revive only for a failed, cancelled, or orphaned task whose preserved child session should continue.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      role: Type.Union(ROLES.map((role) => Type.Literal(role))),
      task: Type.String({ description: "The complete task for the child" }),
      title: Type.Optional(Type.String({ description: "Deterministic display title; otherwise derived from task" })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "Child wall-clock timeout, default 1800 seconds" })),
      idleTimeoutSeconds: Type.Optional(Type.Number({ description: "No-valid-RPC-activity timeout, default 120 seconds and capped by timeoutSeconds" })),
      model: Type.Optional(Type.String({ description: "Optional provider/model or model id override" })),
      workspaceRoot: Type.Optional(Type.String({ description: "Child local-read workspace; required for fixer and otherwise defaults to the parent cwd" })),
      authorizedPaths: Type.Optional(Type.Array(Type.String(), { description: "Additional local read roots, or fixer write roots, requiring visible authorization" })),
      allowDuplicate: Type.Optional(Type.Boolean({ description: "Explicitly bypass duplicate suppression for an intentional clean rerun" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma cannot create a child from an in-memory parent session. Start a persisted session first." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }

      let spawnContext: SpawnContext;
      try {
        spawnContext = await resolveSpawnContext(ctx, params);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma child request rejected: ${message}` }],
          details: { status: "cancelled", reason: message },
        };
      }

      const controller = signal ? undefined : new AbortController();
      try {
        const result = await runtime.manager.submit({
          role: params.role,
          task: params.task,
          title: params.title,
          timeoutSeconds: params.timeoutSeconds,
          idleTimeoutSeconds: params.idleTimeoutSeconds,
          model: spawnContext.model,
          workspaceRoot: spawnContext.workspaceRoot,
          authorizedPaths: params.authorizedPaths ?? [],
          allowDuplicate: params.allowDuplicate,
        }, signal ?? controller!.signal, {
          allowedReadRoots: spawnContext.authorizedReadRoots,
          allowedWriteRoots: spawnContext.authorizedWriteRoots,
          providerBridge: spawnContext.providerBridge,
          onUpdate: (task, update) => {
            const activity = task.lastActivityAt
              ? ` · active ${formatRelativeSeconds(task.lastActivityAt)}`
              : "";
            ctx.ui.setStatus("pi-sigma", `${task.status} · ${task.role} · ${update.phase}${activity} · /live`);
            onUpdate?.({
              content: [{ type: "text", text: `Pi Sigma ${task.role} ${task.status}: ${update.phase}` }],
              details: taskDetails(task),
            });
          },
        });
        runtime.manager.reconcile(result.task.taskId);
        return {
          content: [{ type: "text", text: result.report }],
          details: taskDetails(result.task, { duplicateSuppressed: result.duplicateSuppressed === true }),
        };
      } finally {
        ctx.ui.setStatus("pi-sigma", undefined);
      }
    },
  });

  pi.registerTool({
    name: "subagent_status",
    label: "Pi Sigma Status",
    description: "Inspect one Pi Sigma task or the current Job Board without spawning a child. Set includeReport only to consume and reconcile a terminal report.",
    promptSnippet: "Inspect Pi Sigma task state or collect a specific terminal report without spawning a child",
    promptGuidelines: [
      "Use subagent_status without taskId for the active, queued, and unreconciled Job Board.",
      "Use subagent_status with taskId for metadata only; add includeReport: true only when you intend to consume and reconcile that terminal report.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Exact task id or an unambiguous id prefix; omit for the Job Board" })),
      includeReport: Type.Optional(Type.Boolean({ description: "Return the task report and mark a terminal task reconciled; requires taskId" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma status requires a persisted parent session." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }
      if (!params.taskId) {
        if (params.includeReport) {
          return {
            content: [{ type: "text", text: "Pi Sigma status request rejected: includeReport requires taskId." }],
            details: { status: "failed", reason: "includeReport requires taskId" },
          };
        }
        const board = runtime.manager.board();
        return {
          content: [{ type: "text", text: formatBoard(board) }],
          details: board,
        };
      }
      try {
        const status = runtime.manager.status(params.taskId, params.includeReport === true);
        return {
          content: [{ type: "text", text: formatStatus(status) }],
          details: status,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma status request rejected: ${message}` }],
          details: { status: "failed", reason: message },
        };
      }
    },
  });

  pi.registerTool({
    name: "subagent_spawn",
    label: "Pi Sigma Spawn",
    description: "Dispatch a Pi Sigma child and return immediately with its task id; collect its report later with subagent_collect. Same parameters and guardrails as subagent.",
    promptSnippet: "Spawn a Pi Sigma child without blocking the parent turn",
    promptGuidelines: [
      "Spawn returns immediately; the child runs in the background queue (max 3 concurrent, the rest queued).",
      "Do not immediately wait after spawning independent background tasks; do parent work next, then subagent_collect.",
      "Use subagent_status to inspect progress and subagent_message to steer the child while it runs.",
      "An identical unreconciled task is suppressed and returns the existing task id; read it with subagent_status includeReport or collect it.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      role: Type.Union(ROLES.map((role) => Type.Literal(role))),
      task: Type.String({ description: "The complete task for the child" }),
      title: Type.Optional(Type.String({ description: "Deterministic display title; otherwise derived from task" })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "Child wall-clock timeout, default 1800 seconds" })),
      idleTimeoutSeconds: Type.Optional(Type.Number({ description: "No-valid-RPC-activity timeout, default 120 seconds and capped by timeoutSeconds" })),
      model: Type.Optional(Type.String({ description: "Optional provider/model or model id override" })),
      workspaceRoot: Type.Optional(Type.String({ description: "Child local-read workspace; required for fixer and otherwise defaults to the parent cwd" })),
      authorizedPaths: Type.Optional(Type.Array(Type.String(), { description: "Additional local read roots, or fixer write roots, requiring visible authorization" })),
      allowDuplicate: Type.Optional(Type.Boolean({ description: "Explicitly bypass duplicate suppression for an intentional clean rerun" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma cannot spawn a child from an in-memory parent session. Start a persisted session first." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }
      let spawnContext: SpawnContext;
      try {
        spawnContext = await resolveSpawnContext(ctx, params);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma child request rejected: ${message}` }],
          details: { status: "cancelled", reason: message },
        };
      }
      const spawned = runtime.manager.spawn({
        role: params.role,
        task: params.task,
        title: params.title,
        timeoutSeconds: params.timeoutSeconds,
        idleTimeoutSeconds: params.idleTimeoutSeconds,
        model: spawnContext.model,
        workspaceRoot: spawnContext.workspaceRoot,
        authorizedPaths: params.authorizedPaths ?? [],
        allowDuplicate: params.allowDuplicate,
      }, {
        allowedReadRoots: spawnContext.authorizedReadRoots,
        allowedWriteRoots: spawnContext.authorizedWriteRoots,
        providerBridge: spawnContext.providerBridge,
      });
      const text = spawned.duplicateSuppressed
        ? `Pi Sigma duplicate spawn suppressed: existing ${spawned.task.status} task ${spawned.task.taskId} (${spawned.task.role} · ${spawned.task.taskTitle}) has the same objective and authorization envelope. Use subagent_status with includeReport: true to read its report, or subagent_collect to wait for it.`
        : `Pi Sigma child spawned: ${spawned.task.taskId} · ${spawned.task.role} · ${spawned.task.taskTitle} · status ${spawned.task.status}. Collect later with subagent_collect({ taskIds: ["${spawned.task.taskId}"] }).`;
      return {
        content: [{ type: "text", text }],
        details: taskDetails(spawned.task, { duplicateSuppressed: spawned.duplicateSuppressed }),
      };
    },
  });

  pi.registerTool({
    name: "subagent_collect",
    label: "Pi Sigma Collect",
    description: "Block until the given Pi Sigma tasks (or all currently active tasks) reach terminal states, then return their reports and a board snapshot. Timeout or abort never cancels the children.",
    promptSnippet: "Collect results from previously spawned Pi Sigma children",
    promptGuidelines: [
      "Omit taskIds to wait for all currently active tasks; specify ids to wait only for those.",
      "A collect timeout (default 1800s) returns an intermediate snapshot with the still-running tasks listed; they keep running and can be collected again later.",
      "Terminal reports returned by collect are marked reconciled (E7).",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Exact task ids or unambiguous prefixes; omit to wait for all active tasks" })),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 86_400, description: "Collect wait limit, default 1800 seconds" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma collect requires a persisted parent session." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }
      const controller = signal ? undefined : new AbortController();
      try {
        const targetCount = params.taskIds?.length ?? "all active";
        ctx.ui.setStatus("pi-sigma", `collecting ${targetCount} Pi Sigma task(s) · /live`);
        onUpdate?.({
          content: [{ type: "text", text: `Pi Sigma collect: waiting for ${targetCount} task(s) to reach a terminal state` }],
          details: { taskIds: params.taskIds ?? null },
        });
        const result = await runtime.manager.collect(params.taskIds, signal ?? controller!.signal, {
          timeoutSeconds: params.timeoutSeconds ?? 1800,
        });
        const parts = ["# Pi Sigma collect results", ""];
        if (result.items.length === 0) parts.push("No terminal tasks were collected.", "");
        for (const item of result.items) {
          parts.push(`## ${item.taskId} · ${item.status} · ${item.role} · ${item.title}`, "");
          parts.push(item.report ?? "(no report artifact)", "");
        }
        if (result.unfinished.length > 0) {
          parts.push("## Still running", "");
          const reason = result.timedOut
            ? `collect timed out after ${params.timeoutSeconds ?? 1800}s`
            : "collect was interrupted";
          parts.push(
            `${reason}; task(s) ${result.unfinished.join(", ")} are still active and were NOT cancelled. `
            + "Collect again later or cancel explicitly if needed.",
            "",
          );
        }
        return {
          content: [{ type: "text", text: parts.join("\n") }],
          details: result,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma collect failed: ${message}` }],
          details: { status: "failed", reason: message },
        };
      } finally {
        ctx.ui.setStatus("pi-sigma", undefined);
      }
    },
  });

  pi.registerTool({
    name: "subagent_message",
    label: "Pi Sigma Message",
    description: "Send a correction or additional context to one active Pi Sigma child. This continues the same task and does not create a child.",
    promptSnippet: "Steer an active Pi Sigma child without cancelling or redispatching its task",
    promptGuidelines: [
      "Use only for running or retrying work and identify the task by full id or an unambiguous prefix.",
      "The message supplements the original task; it does not change role, workspace, or authorization roots.",
      "If delivery is rejected because the child is settling, inspect subagent_status before choosing a new task or revive.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Exact task id or an unambiguous id prefix for an active task" }),
      message: Type.String({ minLength: 1, maxLength: 20_000, description: "Correction or additional context for the current task" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma messaging requires a persisted parent session." }],
          details: { queued: false, reason: "parent session is not persisted" },
        };
      }
      try {
        const delivery = await runtime.manager.sendMessage(params.taskId, params.message);
        const acknowledgement = delivery.ackedAt
          ? `acknowledged at ${delivery.ackedAt}`
          : delivery.warning ?? delivery.error ?? "queued without an acknowledgement timestamp";
        return {
          content: [{
            type: "text",
            text: delivery.queued
              ? `Pi Sigma follow-up ${delivery.followUpId} queued for attempt ${delivery.deliveredToAttempt}: ${acknowledgement}`
              : `Pi Sigma follow-up ${delivery.followUpId} was not queued: ${acknowledgement}`,
          }],
          details: delivery,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma follow-up rejected: ${message}` }],
          details: { queued: false, reason: message },
        };
      }
    },
  });

  pi.registerTool({
    name: "subagent_revive",
    label: "Pi Sigma Revive",
    description: "Resume a failed, cancelled, or orphaned Pi Sigma task in its preserved child session, or continue a completed task's session with new requirements (E6 reuse). The task id, role, and permission envelope remain unchanged.",
    promptSnippet: "Revive preserved failed/cancelled work or continue a completed Pi Sigma session",
    promptGuidelines: [
      "Use only after subagent_status shows a failed, cancelled, orphaned, or reusable completed task and there is a concrete reason continuation can succeed.",
      "A revived attempt reuses the exact child session and permissions, creates one cumulative attempt, and never starts an automatic sibling retry; budget is MAX_REVIVES=3 total revives per task.",
      "For completed tasks this is E6 warm continuation: the child sees its previous report conclusion plus your new requirements; the previous scratch root may have been cleaned up.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Exact task id or an unambiguous prefix for failed, cancelled, or orphaned work" }),
      message: Type.String({ minLength: 1, maxLength: 20_000, description: "What changed and how the preserved child should continue" }),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 86_400, description: "Wall-clock timeout for this revived attempt" })),
      idleTimeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 86_400, description: "No-valid-RPC-activity timeout for this revived attempt" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma revive requires a persisted parent session." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }
      const controller = signal ? undefined : new AbortController();
      try {
        const target = runtime.manager.resolveTask(params.taskId);
        const result = await runtime.manager.revive({
          taskId: params.taskId,
          message: params.message,
          timeoutSeconds: params.timeoutSeconds,
          idleTimeoutSeconds: params.idleTimeoutSeconds,
        }, signal ?? controller!.signal, {
          providerBridge: captureProviderBridge(ctx, target?.model),
          onUpdate: (task, update) => {
            ctx.ui.setStatus("pi-sigma", `${task.status} · revived ${task.role} · ${update.phase} · /live`);
            onUpdate?.({
              content: [{ type: "text", text: `Pi Sigma revived ${task.role} ${task.status}: ${update.phase}` }],
              details: taskDetails(task),
            });
          },
        });
        runtime.manager.reconcile(result.task.taskId);
        return {
          content: [{ type: "text", text: result.report }],
          details: taskDetails(result.task, { revived: true }),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma revive rejected: ${message}` }],
          details: { status: "failed", reason: message },
        };
      } finally {
        ctx.ui.setStatus("pi-sigma", undefined);
      }
    },
  });

  pi.registerCommand("session-info", {
    description: "Show the native session information summary",
    handler: async (_args, ctx) => showSessionInfo(ctx),
  });

  pi.registerCommand("live", {
    description: "Open a live viewer for child sessions; use x x to cancel the selected active task",
    handler: async (args, ctx) => {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        ctx.ui.notify("Pi Sigma live viewing requires a persisted parent session", "warning");
        return;
      }
      await openLiveViewer(ctx, runtime.manager, args.trim() || undefined);
    },
  });

  pi.registerCommand("tasks", {
    description: "List Pi Sigma tasks for the current parent session",
    handler: async (_args, ctx) => {
      const runtime = getRuntime(ctx);
      await showTasks(ctx, runtime?.manager);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    getRuntime(ctx);
  });

  pi.on("session_shutdown", (event) => {
    // A session switch emits session_shutdown before the replacement session
    // starts. Keep the process-wide private hook installed across that
    // boundary; otherwise /resume silently falls back to native behavior
    // after the first switch. The host process will discard the hook on quit.
    if (event.reason === "quit" || event.reason === "reload") {
      uninstallSessionCompatibility();
    }
  });

  if (!compatibilityInstalled) {
    // Keep the user-visible status useful on Pi versions whose private
    // interactive API has changed. Native /resume remains the fallback picker.
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.setStatus("pi-sigma", "compatibility hook unavailable; use native /resume");
    });
  }
}

function captureProviderBridge(ctx: ExtensionContext, modelReference: string | undefined) {
  const provider = modelReference?.includes("/")
    ? modelReference.slice(0, modelReference.indexOf("/"))
    : ctx.model?.provider;
  if (!provider) return undefined;

  const registry = ctx.modelRegistry as typeof ctx.modelRegistry & {
    getRegisteredProviderConfig?: (providerName: string) => unknown;
  };
  return createProviderBridge(provider, registry.getRegisteredProviderConfig?.(provider));
}

async function authorizeChildPaths(
  ctx: ExtensionContext,
  workspaceRoot: string,
  requestedPaths: readonly string[],
  accessKind: "read" | "read/write",
): Promise<string[]> {
  // `/tmp` remains an automatic read root for compatibility, but it is no
  // longer an automatic write root. A fixer requesting a path below `/tmp`
  // therefore still needs visible authorization.
  const automaticRoots = accessKind === "read/write" ? [workspaceRoot] : automaticReadRoots(workspaceRoot);
  const home = canonicalExistingAncestor(homedir());
  for (const raw of requestedPaths) {
    const target = canonicalExistingAncestor(resolve(ctx.cwd, raw));
    if (target === home) {
      throw new WorkspacePolicyError(`${accessKind} directly to ~ is forbidden: ${raw}`);
    }
    if (automaticRoots.some((root) => isWithin(root, target))) continue;
    if (!ctx.hasUI) throw new WorkspacePolicyError(`visible authorization is required for child ${accessKind} path: ${raw}`);
    const granted = await ctx.ui.confirm(
      "Authorize Pi Sigma child path?",
      `The child wants ${accessKind} access to:\n${target}\nThis path is outside its automatic ${accessKind === "read/write" ? "write workspace" : "read workspace and /tmp"} roots.`,
    );
    if (!granted) throw new WorkspacePolicyError(`authorization denied for child ${accessKind} path: ${raw}`);
  }
  return resolveAuthorizedReadRoots(ctx.cwd, workspaceRoot, requestedPaths);
}

async function showSessionInfo(ctx: ExtensionCommandContext): Promise<void> {
  const entries = ctx.sessionManager.getEntries();
  const messages = entries.filter((entry) => entry.type === "message");
  const user = messages.filter((entry: any) => entry.message?.role === "user").length;
  const assistant = messages.filter((entry: any) => entry.message?.role === "assistant").length;
  const file = ctx.sessionManager.getSessionFile() ?? "In-memory";
  ctx.ui.notify(`Session ${ctx.sessionManager.getSessionId()} · ${messages.length} messages (${user} user / ${assistant} assistant)\n${file}`, "info");
}

async function showTasks(ctx: ExtensionCommandContext, manager: TaskManager | undefined): Promise<void> {
  if (!manager) {
    ctx.ui.notify("No persisted Pi Sigma parent session", "warning");
    return;
  }
  const tasks = manager.list();
  if (tasks.length === 0) {
    ctx.ui.notify("No Pi Sigma tasks for this session", "info");
    return;
  }
  const selected = await ctx.ui.select("Pi Sigma Tasks", tasks.map((task) => {
    const followUps = task.followUps?.length ?? 0;
    const indicators = [
      isUnreconciled(task) ? "UNRECONCILED" : "",
      task.reviveCount ? `REVIVED ${task.reviveCount}` : "",
      followUps ? `FOLLOW-UPS ${followUps}` : "",
      manager.reusable(task.taskId) ? "REUSABLE" : "",
    ].filter(Boolean).join(" · ");
    return `${task.status}${indicators ? ` · ${indicators}` : ""} · ${task.role} · ${task.taskTitle} · ${task.taskId.slice(0, 8)}`;
  }));
  if (!selected) return;
  const task = tasks.find((candidate) => selected.endsWith(candidate.taskId.slice(0, 8)));
  if (task) ctx.ui.notify(formatTask(task, manager.reusable(task.taskId)), "info");
}

function formatRelativeSeconds(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "?s ago";
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s ago`;
}

function formatTask(task: TaskRecord, reusable = false): string {
  return [
    `${task.status}: ${task.role} · ${task.taskTitle}${reusable ? " · REUSABLE" : ""}`,
    `Task: ${task.taskId}`,
    `Attempts: ${task.attempts.length} total · ${task.reviveCount ?? 0} revive(s)`,
    `Follow-ups: ${task.followUps?.length ?? 0} total · ${task.followUps?.filter((followUp) => !followUp.ackedAt).length ?? 0} unacked`,
    task.revivedFrom ? `Revived from: ${task.revivedFrom.attemptId} · ${task.revivedFrom.reason}` : "",
    `Reconciled: ${task.reconciled === true ? `yes${task.reconciledAt ? ` (${task.reconciledAt})` : ""}` : "no"}`,
    `Phase: ${task.currentPhase ?? "unknown"}`,
    task.lastActivityAt ? `Last RPC activity: ${task.lastActivityAt}` : "",
    task.childSessionPath ? `Session: ${task.childSessionPath}` : "Session: pending",
    task.reportPath ? `Report: ${task.reportPath}` : "Report: pending",
    task.scratchRoot ? `Scratch: ${task.scratchRoot}${task.scratchExpiresAt ? ` (expires ${task.scratchExpiresAt})` : ""}` : "",
    task.securityWarnings?.length ? `Security warnings: ${task.securityWarnings.join(" | ")}` : "",
    task.error ? `Error: ${task.error}` : "",
  ].filter(Boolean).join("\n");
}

function isUnreconciled(task: TaskRecord): boolean {
  return (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "orphaned")
    && task.reconciled !== true;
}

function formatBoard(board: ReturnType<TaskManager["board"]>): string {
  return [
    "# Pi Sigma Job Board",
    "",
    "```json",
    JSON.stringify(board, null, 2),
    "```",
  ].join("\n");
}

function formatStatus(status: ReturnType<TaskManager["status"]>): string {
  const { report, ...metadata } = status;
  return [
    "# Pi Sigma task status",
    "",
    "```json",
    JSON.stringify(metadata, null, 2),
    "```",
    ...(report !== undefined ? ["", "## Report", "", report] : []),
  ].join("\n");
}

function taskDetails(task: TaskRecord, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: task.taskId,
    status: task.status,
    role: task.role,
    title: task.taskTitle,
    attemptNumber: task.attemptNumber,
    attempts: task.attempts,
    model: task.model,
    prompt: task.prompt,
    childPrompt: task.childPrompt,
    readRoots: task.readRoots,
    writeRoots: task.writeRoots,
    scratchRoot: task.scratchRoot,
    scratchExpiresAt: task.scratchExpiresAt,
    systemSnapshot: task.systemSnapshot,
    objectiveHash: task.objectiveHash,
    duplicateKey: task.duplicateKey,
    duplicateOverride: task.duplicateOverride,
    followUps: task.followUps,
    reviveCount: task.reviveCount,
    revivedFrom: task.revivedFrom,
    reviveHistory: task.reviveHistory,
    pendingRevive: task.pendingRevive,
    reconciled: task.reconciled,
    reconciledAt: task.reconciledAt,
    securityWarnings: task.securityWarnings,
    childSessionPath: task.childSessionPath,
    reportPath: task.reportPath,
    error: task.error,
    ...extra,
  };
}
