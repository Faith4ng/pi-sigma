/**
 * H5 spike, part 3 — the wire contract itself, read off the running server.
 *
 * Part 2 established that `pane.agent_status_changed` carries only
 * `{agent, agent_status, pane_id, workspace_id}` and that `agent get`/`pane get`
 * returned no `state_labels` key. Before concluding anything about where a
 * blocked *reason* can travel, this dumps what herdr's own schema says the
 * report methods accept, plus every place `state_labels` appears in it.
 *
 *   node scripts/spike-blocked-3.ts
 */
import { execFileSync } from "node:child_process";

const herdrBin = process.env.HERDR_BIN_PATH || "herdr";

function raw(argv: string[]): string {
  try {
    return execFileSync(herdrBin, argv, { encoding: "utf8", timeout: 20_000 }).trim();
  } catch (error: any) {
    return `ERROR: ${String(error?.message ?? error).split("\n").slice(0, 3).join(" | ")}`;
  }
}

for (const argv of [["api", "schema", "--json"], ["api", "--help"], ["--help"]]) {
  const text = raw(argv);
  console.log(`\n$ herdr ${argv.join(" ")}  ->  ${text.length} chars`);
  try {
    const parsed = JSON.parse(text);
    console.log(`top-level keys: ${JSON.stringify(Object.keys(parsed))}`);
    console.log(JSON.stringify(parsed).slice(0, 1500));
    const walk = (value: any, path: string): void => {
      if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) walk(item, `${path}[${index}]`);
        return;
      }
      if (value && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          if (/report|metadata|state_label/i.test(key)) console.log(`HIT ${path}.${key}: ${JSON.stringify(item).slice(0, 900)}`);
          walk(item, `${path}.${key}`);
        }
      }
    };
    walk(parsed, "$");
  } catch {
    console.log(text.slice(0, 2000));
  }
}
