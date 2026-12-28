import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parentStoppedFromSession } from "../../runtime/modules/subagent/parent-push-policy.ts";
import { StateStore } from "../../runtime/modules/subagent/storage.ts";
import { tabClaimsDir, type TabClaim } from "../../runtime/sigma/tab-claims.ts";
import { Herdr } from "../../runtime/sigma/herdr.ts";
import { readTranscriptTail } from "../../runtime/sigma/transcript-reader.ts";

/** Observes the real parent extension. No model/provider or lifecycle substitutes. */
export default function native(pi: ExtensionAPI): void {
  const file = process.env.SIGMA_NATIVE_LOG;
  if (!file || !process.env.PI_SIGMA_TMP_ROOT) throw new Error("private native fixture environment is required");
  const log = (phase: string, ctx: ExtensionContext, extra: object = {}) => appendFileSync(file, `${JSON.stringify({
    phase, pid: process.pid, parent: ctx.sessionManager.getSessionFile(), sessionId: ctx.sessionManager.getSessionId(),
    stopped: parentStoppedFromSession(ctx.sessionManager), ...extra,
  })}\n`);
  pi.on("session_start", (_event, ctx) => { log("session_start", ctx); });
  pi.on("agent_settled", (event, ctx) => { log("agent_settled", ctx, { aborted: event.aborted }); });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "subagent") log("subagent_result", ctx, { details: event.details });
  });
  pi.on("message_end", (event, ctx) => {
    const message = event.message as any;
    log("message_end", ctx, { role: message.role, stopReason: message.stopReason, customType: message.customType, taskId: message.details?.taskId });
  });
  pi.registerCommand("sigma-fixture-native-close", { description: "Close only this fixture's already-interrupted child", handler: async (_args, ctx) => {
    const tasks = new StateStore(ctx.cwd).list(ctx.sessionManager.getSessionFile()!);
    assert.equal(tasks.length, 1, "fixture must own exactly one dispatched task");
    const task = tasks[0]; assert.ok(task.childSessionPath);
    assert.ok(readTranscriptTail(task.childSessionPath).some((entry) => entry.message?.role === "assistant" && entry.message.stopReason === "aborted"),
      "a structured native child abort must exist before the fixture can close its pane");
    const claims = readdirSync(tabClaimsDir()).filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(tabClaimsDir(), name), "utf8")) as TabClaim)
      .filter((claim) => claim.pid === process.pid && claim.paneId?.startsWith(`${process.env.HERDR_WORKSPACE_ID}:`));
    assert.equal(claims.length, 1, "never infer cleanup ownership from a display label");
    const claim = claims[0], herdr = new Herdr();
    herdr.adopt(claim.paneId!, claim.tabId);
    await herdr.closeTabAsync(claim.tabId);
    log("closed_interrupted_child", ctx, { taskId: task.taskId, tabId: claim.tabId });
  } });
}
