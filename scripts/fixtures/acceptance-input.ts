import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Passive input observer; never consumes input or substitutes an editor. */
export default function inputObserver(pi: ExtensionAPI): void {
  const path = process.env.SIGMA_INPUT_LOG;
  if (!path || !process.env.PI_SIGMA_TMP_ROOT) throw new Error("private input fixture required");
  const log = (event: object) => appendFileSync(path, `${JSON.stringify({
    ns: process.hrtime.bigint().toString(), pid: process.pid, ...event,
  })}\n`);
  pi.on("session_start", (_event, ctx) => {
    log({ phase: "ready", parent: ctx.sessionManager.getSessionFile() });
    ctx.ui.onTerminalInput((data) => {
      log({ phase: "input", data });
      setImmediate(() => log({ phase: "editor", text: ctx.ui.getEditorText() }));
      return undefined;
    });
  });
  pi.on("agent_settled", (event) => log({ phase: "settled", aborted: event.aborted }));
}
