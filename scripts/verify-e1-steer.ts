import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPiChild } from "../runtime/runner.ts";

process.env.PI_SIGMA_CLI_ENTRY ??= realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());

const root = join("/tmp", `pi-sigma-e1-${crypto.randomUUID()}`);
const workspace = realpathSync(join(import.meta.dirname, ".."));
const sessionDir = join(root, "sessions");
const parentSessionPath = join(root, "parent.jsonl");
const scratchRoot = join("/tmp", "pi-sigma", `e1-${crypto.randomUUID()}`);
mkdirSync(sessionDir, { recursive: true });
mkdirSync(scratchRoot, { recursive: true });
writeFileSync(parentSessionPath, "{}\n", "utf8");

const configuredModel = process.env.PI_SIGMA_TEST_MODEL
  ?? (process.env.PI_PROVIDER && process.env.PI_MODEL
    ? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
    : undefined);
const controller = new AbortController();
let sendFollowUp: ((message: string) => Promise<any>) | undefined;
let readyResolve!: () => void;
let streamingResolve!: () => void;
const ready = new Promise<void>((resolve) => { readyResolve = resolve; });
const streaming = new Promise<void>((resolve) => { streamingResolve = resolve; });
let lastPhase = "";

const resultPromise = runPiChild({
  role: "explorer",
  prompt: [
    "Do not call tools.",
    "Produce a detailed five-section report explaining safe parent-to-child follow-up semantics based only on this task statement.",
    "Include twenty numbered invariants so the response is long enough to steer while output is streaming.",
  ].join(" "),
  name: "verify-e1-steer",
  cwd: workspace,
  parentSessionPath,
  sessionDir,
  sessionId: crypto.randomUUID(),
  taskId: crypto.randomUUID(),
  model: configuredModel,
  allowedReadRoots: [workspace, "/tmp", scratchRoot],
  workspaceRoot: workspace,
  scratchRoot,
  blockedReadRoots: [],
  allowedWriteRoots: [],
  timeoutSeconds: 300,
  idleTimeoutSeconds: 120,
  signal: controller.signal,
  onProgress(update) {
    if (update.phase !== lastPhase) {
      lastPhase = update.phase;
      console.log(`[e1] ${update.phase}`);
    }
    if (update.phase === "model responding") streamingResolve();
  },
  onFollowUpReady(sender) {
    sendFollowUp = sender;
    readyResolve();
  },
});

const startup = await Promise.race([
  ready.then(() => "ready" as const),
  resultPromise.then(() => "finished" as const),
]);
if (startup !== "ready" || !sendFollowUp) {
  const early = await resultPromise;
  console.error("EARLY_CHILD_RESULT", JSON.stringify({
    exitCode: early.exitCode,
    failureKind: early.failureKind,
    promptAccepted: early.promptAccepted,
    error: early.error,
    stderr: early.stderr.slice(-2_000),
    reportLength: early.report.length,
  }, null, 2));
  throw new Error("child closed before its follow-up channel became ready");
}

const outputStarted = await Promise.race([
  streaming.then(() => true),
  resultPromise.then(() => false),
  new Promise<false>((resolve) => setTimeout(() => resolve(false), 120_000)),
]);
if (!outputStarted) {
  controller.abort();
  await resultPromise;
  throw new Error("child did not begin streaming output before the verification deadline");
}

const delivery = await sendFollowUp(
  "Correction while you are outputting: include the exact marker STEER_ACCEPTED and explicitly state that authorization roots do not change.",
);
const result = await resultPromise;
const summary = {
  delivery,
  exitCode: result.exitCode,
  failureKind: result.failureKind,
  promptAccepted: result.promptAccepted,
  reportLength: result.report.length,
  markerPresent: result.report.includes("STEER_ACCEPTED"),
  sessionPath: result.sessionPath,
  artifactsRoot: root,
};
console.log(JSON.stringify(summary, null, 2));
if (!delivery.queued || !delivery.ackedAt) throw new Error("follow-up did not receive a correlated RPC acknowledgement");
if (result.exitCode !== 0 || !result.promptAccepted || !summary.markerPresent) {
  throw new Error("the final child report did not incorporate the streamed follow-up");
}
