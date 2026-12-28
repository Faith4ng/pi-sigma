import { appendFileSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerRoleSettingsCommand } from "../../runtime/sigma/role-settings.ts";
import { readSessionRoleOverrides } from "../../runtime/sigma/session-role-settings.ts";
import { SigmaLiveViewer } from "../../runtime/modules/subagent/live-viewer.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";

/** Uses the real settings command and real SDK session replacements, no mocks. */
export default function parent(pi: ExtensionAPI): void {
  const file = process.env.SIGMA_PARENT_LOG;
  if (!file) throw new Error("SIGMA_PARENT_LOG is required");
  const log = (phase: string, ctx: ExtensionContext, extra: object = {}) => appendFileSync(file, `${JSON.stringify({
    phase, sessionId: ctx.sessionManager.getSessionId(), sessionPath: ctx.sessionManager.getSessionFile(),
    roles: readSessionRoleOverrides(ctx.sessionManager), hasUI: ctx.hasUI, mode: ctx.mode, ...extra,
  })}\n`);
  registerRoleSettingsCommand(pi);
  pi.on("session_start", (_event, ctx) => { log("session_start", ctx); });
  pi.on("agent_end", (_event, ctx) => { log("agent_end", ctx); });
  pi.on("ui_prompt_start", (event, ctx) => { log("ui_prompt_start", ctx, { kind: event.kind }); });
  pi.on("ui_prompt_end", (event, ctx) => { log("ui_prompt_end", ctx, { kind: event.kind }); });
  pi.registerCommand("sigma-fixture-inspect", { description: "Local fixture state receipt", handler: async (_args, ctx) => { log("inspect", ctx); } });
  pi.registerCommand("sigma-fixture-live", { description: "Real live component with a display-only fixture record", handler: async (_args, ctx) => {
    const path = process.env.SIGMA_LIVE_TASK_FILE;
    if (!path) throw new Error("SIGMA_LIVE_TASK_FILE is required");
    // SIMULATED: one terminal manager record. REAL: JSONL, async reader,
    // production component, Pi TUI rendering and actual keyboard dispatch.
    const task = JSON.parse(readFileSync(path, "utf8")) as TaskRecord;
    const manager = { getSessionDir: () => process.env.SIGMA_PARENT_SESSIONS!, list: () => [task], reusable: () => false };
    await ctx.ui.custom((tui, theme, keybindings, done) => new SigmaLiveViewer({ manager: manager as any,
      taskId: task.taskId, tui, theme, keybindings, done }));
    log("live_closed", ctx);
  } });
  pi.registerCommand("sigma-fixture-new", { description: "Local fixture new session", handler: async (_args, ctx) => {
    await ctx.newSession({ withSession: async (next) => { log("new", next); } });
  } });
  pi.registerCommand("sigma-fixture-resume", { description: "Local fixture session restore", handler: async (args, ctx) => {
    if (!process.env.SIGMA_PARENT_SESSIONS || !args.startsWith(`${process.env.SIGMA_PARENT_SESSIONS}/`)) {
      throw new Error("fixture resume must stay within its own session directory");
    }
    await ctx.switchSession(args, { withSession: async (next) => { log("resumed", next); } });
  } });
  pi.registerCommand("sigma-fixture-fork", { description: "Local fixture session fork", handler: async (_args, ctx) => {
    const entry = [...ctx.sessionManager.getEntries()].reverse().find((entry) => entry.type === "message");
    if (!entry) throw new Error("fixture fork requires a persisted message");
    await ctx.fork(entry.id, { position: "at", withSession: async (next) => { log("forked", next); } });
  } });
}
