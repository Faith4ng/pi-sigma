/**
 * H5 spike fixture — **never** in the production child extension list
 * (`childExtensions()` in `runtime/modules/subagent/pane-runner.ts` does not know about this
 * file; it is only ever loaded by `scripts/spike-blocked.ts` through an
 * explicit `-e`).
 *
 * What it proves, in one run:
 *
 *  1. `session_start` really fires in a pane child (the child is a TUI, which is
 *     what `herdr-agent-state.ts` gates its reporter on);
 *  2. `pi.events.emit("herdr:blocked", …)` inside the child is turned into a
 *     `pane.report_agent` by herdr's own state reporter, so the parent can see
 *     which **wire field** the reporter's `message` lands in — the one fact the
 *     whole H5 read side depends on;
 *  3. `ctx.ui.confirm()` in a child actually blocks the child, and pi's
 *     `ui_prompt_start` / `ui_prompt_end` events fire around it (the source
 *     signal the new `runtime/modules/subagent/child/blocked-bridge.ts` consumes). The answer is
 *     typed by the harness through `herdr agent prompt`, i.e. as a real human
 *     keystroke into the pane.
 *
 * Everything is written to stderr with a `[fixture]` prefix so the harness can
 * tell child-side facts from parent-side observations.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const log = (...parts: unknown[]): void => {
  try {
    console.error(`[fixture] ${parts.join(" ")}`);
  } catch {
    // A fixture that cannot log is still a fixture; never crash the host.
  }
};

export default function registerBlockedFixture(pi: ExtensionAPI): void {
  const mode = process.env.SIGMA_SPIKE_MODE ?? "emit";

  pi.on("session_start", async (_event, ctx) => {
    log(`session_start mode=${mode} pid=${process.pid}`);

    if (mode === "confirm") {
      // (3) a real blocking dialog. Observed from the inside, then answered
      // from the outside by the harness.
      let ok: boolean | undefined;
      try {
        ok = await ctx.ui.confirm("sigma fixture permission", "approve write outside authorized roots?");
      } catch (error: any) {
        log(`confirm threw: ${error?.message ?? error}`);
        return;
      }
      log(`confirm returned ${JSON.stringify(ok)}`);
      return;
    }

    // (2) the reporter chain alone: synthetic blocked on, blocked off.
    // `cycle` runs the on/off pair TWICE so a one-off transition (the `done`
    // landmine) can be told apart from a stable rule.
    const cycles = mode === "cycle" ? 2 : 1;
    const holdMs = Number(process.env.SIGMA_SPIKE_HOLD_MS ?? 15_000);
    for (let index = 0; index < cycles; index += 1) {
      const onAt = index * (holdMs * 2);
      const label = `sigma:permission cycle-${index} fixture needs a human`;
      setTimeout(() => {
        log(`t+${onAt}ms emit herdr:blocked active=true label=${JSON.stringify(label)}`);
        pi.events.emit("herdr:blocked", { active: true, label });
      }, onAt);
      setTimeout(() => {
        log(`t+${onAt + holdMs}ms emit herdr:blocked active=false`);
        pi.events.emit("herdr:blocked", { active: false });
      }, onAt + holdMs);
    }
  });

  // Echo pi's own prompt events so the harness can prove they exist in the
  // child process at all (the bridge is built on them).
  for (const kind of ["ui_prompt_start", "ui_prompt_end"] as const) {
    try {
      (pi as any).on?.(kind, (event: any) => log(`${kind} ${JSON.stringify(event)}`));
    } catch (error: any) {
      log(`${kind} subscription failed: ${error?.message ?? error}`);
    }
  }
}
