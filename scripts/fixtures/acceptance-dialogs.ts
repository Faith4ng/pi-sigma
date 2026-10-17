import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";

/** Test-only real widgets. No tools, provider calls, permissions or side effects. */
export default function dialogs(pi: ExtensionAPI): void {
  const file = process.env.SIGMA_DIALOG_LOG;
  if (!file) throw new Error("SIGMA_DIALOG_LOG is required");
  const log = (event: unknown) => appendFileSync(file, `${JSON.stringify(event)}\n`);
  pi.on("ui_prompt_start", (event) => { log(event); });
  pi.on("ui_prompt_end", (event) => { log(event); });
  pi.on("session_start", async (_event, ctx) => {
    for (const kind of ["confirm", "select", "input", "editor", "custom"] as const) {
      log({ phase: "opening", kind, hasUI: ctx.hasUI });
      const title = `sigma acceptance ${kind}`;
      let result: unknown;
      switch (kind) {
        case "confirm": result = await ctx.ui.confirm(title, "Fixture only. Escape cancels; nothing is authorized."); break;
        case "select": result = await ctx.ui.select(title, ["fixture choice"]); break;
        case "input": result = await ctx.ui.input(title); break;
        case "editor": result = await ctx.ui.editor(title, "fixture text"); break;
        case "custom": result = await ctx.ui.custom((_tui, _theme, _keys, done) => ({
          render: () => ["sigma acceptance custom (Escape cancels)"],
          invalidate: () => {},
          handleInput: (data: string) => { if (matchesKey(data, "escape")) done("cancelled"); },
        })); break;
      }
      log({ phase: "closed", kind, result: result ?? null });
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
    log({ phase: "complete" });
  });
}
