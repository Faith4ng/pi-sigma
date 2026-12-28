import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

// Modules supply labels and actions, not a shared task state machine.
export type TaskRows = Map<string, () => void | Promise<void>>;
export type TaskSource = (ctx: ExtensionCommandContext, rows: TaskRows) => void;

export function registerTasksCommand(pi: Pick<ExtensionAPI, "registerCommand">, ...sources: TaskSource[]): void {
  pi.registerCommand("tasks", {
    description: "List Pi Sigma child tasks, builds, and long local jobs for the current parent session",
    handler: async (_args, ctx) => {
      if (!ctx.sessionManager.getSessionFile()) {
        ctx.ui.notify("No persisted Pi Sigma parent session", "warning");
        return;
      }
      const rows: TaskRows = new Map();
      for (const append of sources) append(ctx, rows);
      if (!rows.size) {
        ctx.ui.notify("No Pi Sigma tasks for this session", "info");
        return;
      }
      const selected = await ctx.ui.select("Pi Sigma Tasks", [...rows.keys()]);
      if (selected) await rows.get(selected)?.();
    },
  });
}
