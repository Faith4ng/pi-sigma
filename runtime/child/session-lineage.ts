import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Give a fresh child session a native parent link without forking the
 * parent's conversation history. `--fork` copies every parent entry, which
 * is unsafe while the parent turn is still settling; Pi's public
 * `newSession({ parentSession })` API gives us the metadata we need without
 * importing that context.
 */
export default function registerSessionLineage(pi: ExtensionAPI): void {
  const parentSession = process.env.PI_SIGMA_PARENT_SESSION?.trim();
  if (!parentSession) return;

  let initialized = false;
  pi.on("session_start", (_event, ctx) => {
    if (initialized) return;
    initialized = true;

    const sessionId = ctx.sessionManager.getSessionId();
    ctx.sessionManager.newSession({
      id: sessionId,
      parentSession,
    });

    const name = process.env.PI_SIGMA_CHILD_SESSION_NAME?.trim();
    if (name) ctx.sessionManager.appendSessionInfo(name);
  });
}
