/**
 * H5 spike fixture — child-side reporting channels, **not** in the production
 * extension list. Loaded only by `scripts/spike-blocked-4.ts` through `-e`.
 *
 * It sends the two candidate channels from *inside* the pane's own process and
 * logs exactly what it sent and what herdr answered, so the harness can tell
 * which one the parent can read back:
 *
 *   `pane.report_agent`   {state, message}        — what herdr's own reporter
 *                                                  (`herdr-agent-state.ts`)
 *                                                  does; the lamp works, the
 *                                                  question is the text.
 *   `pane.report_metadata`{state_labels}          — the only documented home of
 *                                                  a per-state string in the
 *                                                  wire schema.
 *
 * Everything is guarded: a fixture must never take the host down.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const log = (...parts: unknown[]): void => {
  try {
    console.error(`[fixture] ${parts.join(" ")}`);
  } catch {
    /* logging is never a reason to crash */
  }
};

const AGENT_LABEL = "sigma:permission child-report-agent-message";
const META_LABEL = "sigma:permission child-metadata-label";

async function report(socketPath: string, paneId: string): Promise<void> {
  const { Socket } = await import("node:net");
  const send = (method: string, params: Record<string, unknown>) =>
    new Promise<any>((resolve, reject) => {
      const socket = new Socket();
      let buffer = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`${method}: timeout`));
      }, 8_000);
      socket.connect(socketPath, () => {
        socket.write(`${JSON.stringify({ id: `fx-${method}`, method, params })}\n`);
      });
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const line = buffer.split("\n").find((candidate) => candidate.trim());
        if (!line) return;
        clearTimeout(timer);
        socket.destroy();
        try {
          resolve(JSON.parse(line));
        } catch {
          reject(new Error(`${method}: unparseable reply ${line.slice(0, 200)}`));
        }
      });
      socket.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

  const seq = Number(process.hrtime.bigint() % 1_000_000n);
  log(`pane_id env=${JSON.stringify(process.env.HERDR_PANE_ID)} socket env=${JSON.stringify(Boolean(process.env.HERDR_SOCKET_PATH))}`);
  const agentReply = await send("pane.report_agent", {
    pane_id: paneId,
    source: "herdr:pi",
    agent: "pi",
    state: "blocked",
    message: AGENT_LABEL,
    seq,
  });
  log(`report_agent reply ${JSON.stringify(agentReply).slice(0, 500)}`);
  const metaReply = await send("pane.report_metadata", {
    pane_id: paneId,
    source: "herdr:pi",
    agent: "pi",
    state_labels: { blocked: META_LABEL },
    ttl_ms: 120_000,
    seq: seq + 1,
  });
  log(`report_metadata reply ${JSON.stringify(metaReply).slice(0, 500)}`);
}

export default function registerBlockedReporter(pi: ExtensionAPI): void {
  pi.on("session_start", async () => {
    const socketPath = process.env.HERDR_SOCKET_PATH ?? "";
    const paneId = process.env.HERDR_PANE_ID ?? "";
    if (!socketPath || !paneId) {
      log(`missing env (socket=${Boolean(socketPath)} pane=${Boolean(paneId)}); nothing to report`);
      return;
    }
    try {
      await report(socketPath, paneId);
    } catch (error: any) {
      log(`report threw: ${error?.message ?? error}`);
    }
  });
}
