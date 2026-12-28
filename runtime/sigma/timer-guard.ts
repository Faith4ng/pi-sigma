/**
 * P0 hardening: best-effort bystander code must never kill the host process.
 *
 * Supervision timers (stalled-watch ticks, runner startup/wall/idle/heartbeat
 * timers, kill escalation and force-finish callbacks) fire from the event loop
 * outside any promise chain. Before this guard, one exception inside such a
 * callback — e.g. `sendMessage` throwing "This extension ctx is stale after
 * session replacement or reload" from a stale `ExtensionAPI` — surfaced as an
 * `uncaughtException` and took the whole pi process down.
 *
 * The same contract as the subagent extension's comment on the terminal push ("A failed
 * push must never surface as an unhandled rejection"), applied to synchronous
 * timer callbacks: isolate, report, keep going.
 */

/** Run `fn`, catching anything it throws. Never throws itself. */
export function runGuarded(scope: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    reportSuppressed(scope, error);
  }
}

/** Report a suppressed exception to stderr. Never throws itself. */
export function reportSuppressed(scope: string, error: unknown): void {
  try {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error(`[pi-sigma] ${scope} suppressed an exception: ${message}`);
  } catch {
    // Reporting must never become the crash itself.
  }
}
