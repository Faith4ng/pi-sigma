/**
 * H5 (DESIGN-v2 §9) — the child-side bridge: "a dialog is open in this pane"
 * becomes "this child is waiting for a human", visible to the parent.
 *
 * What it does, and only this: when pi opens its *first* blocking dialog it
 * publishes a `sigma:<kind> …` label into herdr's **pane metadata**, and when
 * the last one closes it retires that label. Nothing else.
 *
 * Two measured decisions are baked in here, and both are load-bearing:
 *
 *  1. **Metadata, not `pane.report_agent`.** The reporter's `message` never
 *     reaches the parent — the delivered `pane.agent_status_changed` payload was
 *     `{agent, agent_status, pane_id, workspace_id}` and the event schema has no
 *     `message` property — while `state_labels` written from inside the pane IS
 *     delivered and IS readable back (`scripts/spike-blocked*.ts`). See
 *     `runtime/modules/subagent/blocked-policy.ts` for the evidence, and
 *     `runtime/sigma/herdr.ts#reportPaneMetadata` for the wire call.
 *  2. **We never flip the herdr lifecycle state.** Releasing a synthetic
 *     `herdr:blocked` produced `done` on 3 of 4 measured edges, and `done` is
 *     terminal for the supervisor — so a released wait can fail a child that is
 *     still working. The lamp therefore stays whatever pi's own reporter says,
 *     and the *waiting* fact travels as metadata; the parent compensates with a
 *     tab mark (`pane-runner.ts`).
 *
 * Contract, pinned by `test/subagent/blocked-policy.test.ts` and `scripts/probe-blocked.ts`:
 *  - it is bystander code: every path is wrapped, and a failure is written to
 *    stderr and forgotten. It must never throw into pi (P0 lesson), never block
 *    the dialog, and never answer one — the parent keeps cancel rights only.
 *  - start/end are paired by a local depth counter, reset at `session_start`,
 *    so an unbalanced pair cannot strand the label.
 *  - a long-open dialog re-publishes (`shouldRefreshLabel`), because the label
 *    carries a TTL and a dead child must stop looking like a live wait.
 *  - **retirement is bounded by the TTL, not by the clear.** Measured on the live
 *    server (herdr 0.8.2 / protocol 20, re-confirmed on herdr 0.9.0 /
 *    protocol 22) by `scripts/probe-blocked.ts`: after the
 *    human answered, the child's retire write went out and was accepted, yet the
 *    parent kept reading the *previous* text — 85s later, with a 300s TTL still
 *    running. Neither an empty value nor `clear_state_labels: true` removed it;
 *    the text only went when its TTL expired (probe (c2), which now observes the
 *    value as `{"blocked":""}`). The retire still sends all three forms
 *    (empty value + `clear_state_labels` + `applies_to_source`, the last two as a
 *    source-scoped removal the schema allows and the server may yet honour), but
 *    nothing may *depend* on them: `DEFAULT_BLOCKED_LABEL_TTL_MS` is what bounds
 *    how long a stale `⏸` can survive, which is why it is 120s, not 300s.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BlockedPromptPairing,
  blockedBridgeEnabled,
  blockedLabelRefreshMs,
  blockedLabelTtlMs,
  shouldRefreshLabel,
} from "../blocked-policy.ts";
import { reportPaneMetadata } from "../../../sigma/herdr.ts";

/** The one `state_labels` key the parent reads. Keep in sync with pane-runner. */
export const BLOCKED_LABEL_KEY = "blocked";

/** The `blocked` state of herdr's label map — the key name is also its state. */
const cleared = (label: string): boolean => label.trim() === "";

export default function registerBlockedBridge(pi: ExtensionAPI): void {
  if (!blockedBridgeEnabled(process.env)) return;

  const paneId = process.env.HERDR_PANE_ID?.trim() ?? "";
  const socketPath = process.env.HERDR_SOCKET_PATH?.trim() ?? "";
  const pairing = new BlockedPromptPairing();
  const ttlMs = blockedLabelTtlMs(process.env);
  const refreshMs = blockedLabelRefreshMs(process.env);
  let published: string | null = null;
  let publishedAt: number | undefined;
  let timer: NodeJS.Timeout | undefined;

  /**
   * One `pane.report_metadata` write. `clear` is the retire form: herdr does not
   * treat an empty value as a removal (measured — see the file header), so the
   * explicit `clear_state_labels` flag goes out with it.
   */
  const send = (labels: Record<string, string>, what: string, clear = false): void => {
    if (!paneId || !socketPath) {
      // Not inside a herdr pane (a plain `pi` run): nothing to publish, nothing
      // to complain about — this extension is loaded by humans too.
      return;
    }
    const retiring = clear || cleared(labels[BLOCKED_LABEL_KEY] ?? "");
    void reportPaneMetadata({
      paneId,
      socketPath,
      stateLabels: labels,
      ...(retiring ? { clearStateLabels: true } : { ttlMs }),
    }).then(
      (ok) => {
        if (!ok) console.error(`[pi-sigma] blocked bridge: ${what} was not accepted by herdr`);
      },
      (error: unknown) => {
        console.error(`[pi-sigma] blocked bridge: ${what} threw: ${String((error as Error)?.message ?? error)}`);
      },
    );
  };

  const stopRenewing = (): void => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
  };

  /**
   * Re-arm the renewal hop. `unref` so a dialog that somehow outlives the
   * process can never be the reason a child pi stays alive, and the callback is
   * fully guarded for the same reason: an exception escaping a timer is an
   * `uncaughtException` in the host (`runtime/sigma/timer-guard.ts`).
   */
  const armRenewal = (): void => {
    stopRenewing();
    const next = setTimeout(() => {
      try {
        if (!pairing.waiting || published === null) {
          timer = undefined;
          return;
        }
        if (shouldRefreshLabel(Date.now(), publishedAt, refreshMs)) {
          publishedAt = Date.now();
          send({ [BLOCKED_LABEL_KEY]: published }, "label refresh");
        }
        armRenewal();
      } catch (error: unknown) {
        console.error(`[pi-sigma] blocked bridge refresh suppressed: ${String((error as Error)?.message ?? error)}`);
        timer = undefined;
      }
    }, refreshMs);
    next.unref?.();
    timer = next;
  };

  const guarded = (fn: () => void): void => {
    try {
      fn();
    } catch (error: unknown) {
      console.error(`[pi-sigma] blocked bridge suppressed an exception: ${String((error as Error)?.message ?? error)}`);
    }
  };

  pi.on("ui_prompt_start", (event) => {
    guarded(() => {
      const label = pairing.enter((event as { kind?: string })?.kind, (event as { title?: string })?.title);
      // Nested / concurrent dialogs are merged: only the outermost announces, and
      // it announces the FIRST question, which is the one the human must answer.
      if (label === null || published !== null) return;
      published = label;
      publishedAt = Date.now();
      send({ [BLOCKED_LABEL_KEY]: label }, "label publish");
      armRenewal();
    });
  });

  pi.on("ui_prompt_end", () => {
    guarded(() => {
      if (!pairing.exit()) return;
      stopRenewing();
      const retiring = published;
      published = null;
      publishedAt = undefined;
      if (retiring === null) return;
      // ⚠ An empty value alone is NOT a clear on this server (measured in
      // `scripts/probe-blocked.ts`: the request is accepted and the previous
      // text keeps coming back for the rest of its TTL), so the retire goes out
      // with `clear_state_labels` as well — see the file header. It is the
      // narrowest removal available: the label map is written only by this pane
      // and only ever carries sigma's own waiting key.
      send({ [BLOCKED_LABEL_KEY]: "" }, "label retire", true);
    });
  });

  pi.on("session_start", () => {
    guarded(() => {
      // A new session is proof nothing is open any more; drop the inherited
      // count, and retire the label if one was still up.
      const wasWaiting = pairing.reset();
      stopRenewing();
      if (published === null && wasWaiting === 0) return;
      published = null;
      publishedAt = undefined;
      send({ [BLOCKED_LABEL_KEY]: "" }, "label retire (session start)", true);
    });
  });
}
