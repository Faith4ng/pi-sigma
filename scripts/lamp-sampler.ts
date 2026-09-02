/**
 * Standalone lamp poller for the verification scripts.
 *
 *   node scripts/lamp-sampler.ts <workspace> <logPath> [skipTabIds,comma,separated]
 *
 * Appends one JSON line per observation of a sigma child tab (`σ` running,
 * `✓` finished-and-retained, `↺` resumed). It runs as its own process on
 * purpose: the pane runner drives herdr through synchronous CLI calls, so an
 * in-process poller starves and reports an empty set — which looks exactly like
 * "the lamp never lit" (measured, D21).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const [workspace, logPath, skip = ""] = process.argv.slice(2);
if (!workspace || !logPath) {
  process.stderr.write("usage: lamp-sampler.ts <workspace> <logPath> [skip]\n");
  process.exit(2);
}
const known = new Set(skip.split(",").filter(Boolean));
const CHILD_LABEL = /^(σ|✓|↺)/;

for (let tick = 0; tick < 3000; tick += 1) {
  try {
    const raw = execFileSync("herdr", ["tab", "list", "--workspace", workspace], { encoding: "utf8" });
    // LAMP_RAW=1 dumps what the poller actually sees, so an empty result can be
    // told apart from "there was nothing to see" (D21 verification needed this).
    if (process.env.LAMP_RAW) appendFileSync(`${logPath}.raw`, `${Date.now()} ${raw}\n`, "utf8");
    for (const tab of (JSON.parse(raw)?.result?.tabs ?? []) as any[]) {
      if (known.has(tab.tab_id) || !CHILD_LABEL.test(String(tab.label ?? ""))) continue;
      if (!tab.agent_status) continue;
      appendFileSync(logPath, `${JSON.stringify({ tab_id: tab.tab_id, label: tab.label, agent_status: tab.agent_status })}\n`, "utf8");
    }
  } catch {
    /* a workspace that is not answering is not our business */
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}
