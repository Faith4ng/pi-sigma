/**
 * Automatic answer policy for the child-path authorization dialog.
 *
 * The one dialog this module governs is the main-session
 * `Authorize Pi Sigma child path?` confirm that `authorizeChildPaths` raises
 * when a spawn's `authorizedPaths` names a location outside a child's automatic
 * roots. It exists so an unattended parent turn cannot stall forever on that
 * single prompt, without touching any other UI question (ordinary `ctx.ui.*`
 * calls and the blocked-waiting notices keep their human-only behaviour).
 *
 * Why the logic lives here rather than inline in the subagent extension:
 *
 *  - pi's own `timeout` dialog option auto-dismisses with a countdown but folds
 *    a timeout into `confirm() === false`, indistinguishable from a manual "No".
 *    Turning every `false` into an accept would therefore approve after an
 *    explicit rejection, which is exactly the failure this feature must avoid.
 *  - The documented control route is an `AbortSignal`: the dialog closes when
 *    the signal aborts, and this module owns the `AbortController` + timer, so
 *    it alone knows whether a `false` was a timeout or a human.
 *
 * The hard rule is **only a real timeout may ever turn into an accept**, and a
 * cancellation must never be read as consent. At the moment the `confirm`
 * promise settles the verdict is computed in this priority order:
 *
 *  1. caller aborted (its `signal` is aborted, or our abort listener fired) →
 *     **denied**, even if a manual `Yes` raced in and even if the timer also
 *     fired with `timeoutAction: "accept"`; a cancelled turn must not approve;
 *  2. manual `Yes` → granted (a settled human answer is not flipped by a
 *     timeout that arrives at the same instant);
 *  3. a timer that fired → the configured `timeoutAction` decides;
 *  4. manual `No` / ESC → denied.
 *
 * The timer is cleared the instant the promise settles, so a late timeout can
 * never flip a settled answer. When the feature is off (the shipped default) no
 * timer and no signal are installed, so the call is byte-for-byte the previous
 * human-only dialog.
 *
 * Settings are snapshotted by the caller (`authorizationPolicy()`) before this
 * function is entered, so a save mid-dialog cannot change the verdict the
 * pending dialog is about to produce.
 */
import type { AuthorizationPolicy } from "./config.ts";

/** How the dialog actually reached its answer. */
export type PathAuthorizationVia = "manual" | "timeout" | "aborted" | "error";

export interface PathAuthorizationOutcome {
  granted: boolean;
  via: PathAuthorizationVia;
}

export interface PathAuthorizationConfirmOptions {
  signal?: AbortSignal;
}

export type PathAuthorizationConfirm = (
  title: string,
  message: string,
  options?: PathAuthorizationConfirmOptions,
) => Promise<boolean>;

export interface PathAuthorizationRequest {
  title: string;
  message: string;
  confirm: PathAuthorizationConfirm;
  /** Snapshot taken before the dialog appeared; never re-read here. */
  policy: AuthorizationPolicy;
  /** The caller's cancellation (e.g. `ctx.signal`); aborting it always denies. */
  signal?: AbortSignal;
  /** Visible channel for the automatic-accept notice. */
  notify?: (message: string, level: "info" | "warning") => void;
  /** Human-readable subject for the notices (the resolved path). */
  subject?: string;
  /** Injectable timers so tests need not wait out a real timeout. */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

/** Whole seconds when the duration is a round number, one decimal otherwise. */
export function formatTimeoutSeconds(ms: number): string {
  if (ms % 1_000 === 0) return String(ms / 1_000);
  return String(Math.round(ms / 100) / 10);
}

/**
 * Append the timeout contract to the dialog body so the human (and the
 * transcript) can see the seconds and the exact action before answering.
 */
export function authorizationPromptMessage(base: string, policy: AuthorizationPolicy): string {
  if (!policy.enabled) return base;
  const action = policy.timeoutAction === "accept" ? "approved automatically" : "denied automatically";
  return `${base}\nNo answer within ${formatTimeoutSeconds(policy.timeoutMs)}s: this request will be ${action}.`;
}

/**
 * Run one authorization dialog under the captured policy.
 *
 * Never throws for a UI failure: a dialog that rejects is treated as a refusal,
 * with the failure surfaced through `notify` when available. The timer is
 * cleared and the external abort listener removed on every exit path.
 */
export async function authorizePathDialog(input: PathAuthorizationRequest): Promise<PathAuthorizationOutcome> {
  const { policy } = input;
  const confirm = input.confirm;
  const schedule = input.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = input.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  // Feature off: reproduce the previous call exactly — no signal, no timer.
  if (!policy.enabled) {
    try {
      const granted = await confirm(input.title, input.message);
      return { granted, via: "manual" };
    } catch (error) {
      reportDialogError(input, error);
      return { granted: false, via: "error" };
    }
  }

  // An already-aborted caller must not raise a dialog that would be dismissed
  // immediately (and must not be read as a timeout).
  if (input.signal?.aborted) return { granted: false, via: "aborted" };

  const controller = new AbortController();
  let timedOut = false;
  let externalAborted = false;
  const onExternalAbort = (): void => {
    externalAborted = true;
    controller.abort();
  };
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });
  // Close the add-listener/subscribe race: an abort that lands between the
  // pre-check above and the subscribe does not dispatch, so re-read it here.
  if (input.signal?.aborted) {
    externalAborted = true;
    controller.abort();
  }

  // The clock starts here, when the dialog is about to be presented — not when
  // the spawn was requested.
  const timer = schedule(() => {
    timedOut = true;
    controller.abort();
  }, policy.timeoutMs);

  let timerCleared = false;
  const clearTimer = (): void => {
    if (timerCleared) return;
    timerCleared = true;
    try {
      cancel(timer);
    } catch {
      // A broken cancel must not turn the never-throws contract into a reject.
    }
  };

  try {
    const granted = await confirm(input.title, input.message, { signal: controller.signal });
    // Retire the timer the instant the dialog settles: a later timeout can no
    // longer flip the answer we are about to compute.
    clearTimer();
    // Cancellation wins over everything, including a co-arriving manual Yes and
    // a timeout that would otherwise accept. Re-read `signal.aborted` because a
    // synchronous abort may not have dispatched to our listener.
    if (externalAborted || input.signal?.aborted) return { granted: false, via: "aborted" };
    // A real "Yes" is the human's answer; a same-instant timeout does not flip it.
    if (granted) return { granted: true, via: "manual" };
    if (timedOut) {
      if (policy.timeoutAction === "accept") {
        const seconds = formatTimeoutSeconds(policy.timeoutMs);
        safeNotify(
          input,
          `Auto-approved a Pi Sigma child path after ${seconds}s without an answer: ${input.subject ?? input.title}`,
        );
        return { granted: true, via: "timeout" };
      }
      return { granted: false, via: "timeout" };
    }
    return { granted: false, via: "manual" };
  } catch (error) {
    reportDialogError(input, error);
    return { granted: false, via: "error" };
  } finally {
    clearTimer();
    try {
      input.signal?.removeEventListener("abort", onExternalAbort);
    } catch {
      // Teardown of a foreign signal object must not reject the dialog.
    }
  }
}

/**
 * Deliver a user-facing notice without letting a throwing UI callback reject
 * `authorizePathDialog`. `ctx.ui.notify` is fire-and-forget in pi, but it is an
 * injected boundary: a host that throws here (or a stale ctx) must not break the
 * "a dialog failure is a refusal, never a rejection" contract.
 */
function safeNotify(input: PathAuthorizationRequest, message: string): void {
  try {
    input.notify?.(message, "warning");
  } catch {
    // A notice is best-effort; the verdict must not depend on it.
  }
}

function reportDialogError(input: PathAuthorizationRequest, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  safeNotify(input, `Pi Sigma path authorization dialog failed; refusing the request: ${detail}`);
}
