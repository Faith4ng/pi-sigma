import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { blockedToolCall } from "./policy.ts";

/** The parent and Fixer load different entries. Neither discovers a second extension. */
export function registerGate(pi: ExtensionAPI, scope: "parent" | "fixer"): void {
  pi.on("tool_call", (event) => {
    const reason = blockedToolCall(event.toolName, event.input, scope === "fixer");
    if (!reason) return;
    return {
      block: true,
      reason: `pi-gate blocked ${reason}. Use a read-only query or ask the user to handle the operation; do not retry via another tool.`,
    };
  });

  pi.registerCommand("pi-gate", {
    description: "Show the scope of Pi Sigma's built-in command guard",
    handler: async (_args, ctx) => {
      const targets = scope === "fixer"
        ? (process.platform === "win32" ? "Fixer run (guarded npm requires Linux)" : "Fixer run (npm script checks required)")
        : "model bash, sigma_build start, sigma_job start";
      ctx.ui.notify(`pi-gate loaded (built into Pi Sigma): ${targets}. Not an OS sandbox.`, "info");
    },
  });
}
