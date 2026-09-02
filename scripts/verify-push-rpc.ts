/**
 * End-to-end proof of the push delivery loop with the 3-tool surface:
 * a real headless parent pi calls `subagent` (non-blocking), the child runs as
 * a pane agent, and the report must wake the parent on its own.
 *   node scripts/verify-push-rpc.ts
 */
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const root = join("/tmp", `sigma-push-${randomUUID().slice(0, 8)}`);
mkdirSync(join(root, "sessions"), { recursive: true });
const workspace = realpathSync(join(import.meta.dirname, ".."));
const parentPrompt =
  'Call the subagent tool exactly once with role=explorer and task="Reply with exactly PONG and nothing else. Do not use any tools." '
  + "Do NOT set wait. Then end your turn by writing only the word READY.";

const child = spawn(
  process.env.PI_BIN ?? "pi",
  ["--mode", "rpc", "--no-extensions", "-e", join(import.meta.dirname, "..", "runtime", "main.ts"),
   "--session-dir", join(root, "sessions")],
  { cwd: workspace, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
);

const seen = { ack: "", result: "", woken: "", turnEnds: 0 };
let buffer = "";
const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

const onLine = (line: string) => {
  if (!line.trim()) return;
  if (line.includes("Spawned explorer child")) {
    seen.ack = line.slice(0, 220);
    console.log(`[${elapsed()}] ACK   ${seen.ack}`);
  }
  if (line.includes("sigma_result")) {
    seen.result = line.slice(0, 220);
    console.log(`[${elapsed()}] PUSH  ${seen.result}`);
  }
  if (seen.result && /PONG/.test(line) && line.includes('"assistant"')) {
    seen.woken = line.slice(0, 200);
    console.log(`[${elapsed()}] ECHO  ${seen.woken}`);
  }
  try {
    const event = JSON.parse(line);
    if (event.type === "agent_end" || event.type === "agent_end_result") {
      seen.turnEnds += 1;
      console.log(`[${elapsed()}] turn #${seen.turnEnds} ended (${event.type})`);
      if (seen.turnEnds >= 2 && seen.result) finish(0);
    }
  } catch {
    /* partial line */
  }
};

const timer = setTimeout(() => {
  console.log(`[${elapsed()}] TIMEOUT`);
  finish(1);
}, 300_000);

function finish(code: number): void {
  clearTimeout(timer);
  const ok = Boolean(seen.ack) && Boolean(seen.result) && seen.turnEnds >= 2;
  console.log("");
  console.log(`ack delivered to parent turn : ${Boolean(seen.ack)}`);
  console.log(`push message reached session : ${Boolean(seen.result)}`);
  console.log(`parent took a 2nd turn on its own: ${seen.turnEnds >= 2} (turns=${seen.turnEnds})`);
  console.log(`parent echoed the report     : ${Boolean(seen.woken)}`);
  console.log(`\n${ok ? "PASS" : "FAIL"} push delivery with the 3-tool surface`);
  child.kill("SIGKILL");
  setTimeout(() => process.exit(ok ? 0 : 1), 200);
}

child.stdout.on("data", (chunk: Buffer) => {
  buffer += chunk.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) onLine(line);
});
child.stderr.on("data", (chunk: Buffer) => {
  const text = chunk.toString().trim();
  if (text) console.log(`[stderr] ${text.slice(0, 300)}`);
});

child.stdin.write(
  `${JSON.stringify({ id: "1", type: "prompt", message: parentPrompt })}\n`,
);
console.log(`[${elapsed()}] prompt sent; waiting`);
