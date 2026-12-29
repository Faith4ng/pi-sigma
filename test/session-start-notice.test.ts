import assert from "node:assert/strict";
import { existsSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "./temp-dir.ts";
import registerPiSigma from "../index.ts";
import { hostState } from "../runtime/sigma/host-runtime.ts";
import { FileLease } from "../runtime/sigma/file-lease.ts";
import { sigmaStateDir } from "../runtime/modules/subagent/storage.ts";

function api() {
  const handlers = new Map<string, Function[]>();
  const pi: any = {
    events: { on() {} },
    on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool() {}, registerCommand() {}, registerMessageRenderer() {},
    appendEntry() {}, getSessionName: () => "fixture", sendMessage() {},
    getActiveTools: () => [], getAllTools: () => [], getThinkingLevel: () => "off",
  };
  return {
    pi,
    async emit(name: string, event: any, ctx?: any) {
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    },
  };
}

test("a parent-session lease conflict at session_start becomes a warning notice", async (t) => {
  const root = tempDir("sigma-start-conflict-"), parent = join(root, "parent.jsonl");
  const previous = new Map(["HERDR_ENV", "HERDR_SOCKET_PATH", "PI_SIGMA_TMP_ROOT"].map((key) => [key, process.env[key]]));
  process.env.HERDR_ENV = "0";
  delete process.env.HERDR_SOCKET_PATH;
  process.env.PI_SIGMA_TMP_ROOT = root;
  const lease = FileLease.acquire("parent session", parent, root);
  const runtimes = hostState(`runtimes:${join(import.meta.dirname, "..", "runtime")}`, () => new Map<string, any>());
  const notices: Array<{ message: string; level?: string }> = [];
  const ctx: any = {
    cwd: root,
    hasUI: true,
    ui: {
      notify(message: string, level?: string) { notices.push({ message, level }); },
      setStatus() {},
    },
    sessionManager: {
      getSessionId: () => "conflict-parent",
      getSessionFile: () => parent,
      getSessionDir: () => join(root, "sessions"),
      getEntries: () => [],
    },
  };
  const extension = api();
  registerPiSigma(extension.pi);
  t.after(() => {
    lease.release();
    const entry = runtimes.get(parent);
    entry?.manager.disposeWatch();
    entry?.manager.releaseOwnership();
    runtimes.delete(parent);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const state = sigmaStateDir(root);
    if (existsSync(state)) rmdirSync(state);
  });

  await assert.doesNotReject(() => extension.emit("session_start", {}, ctx));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.match(notices[0].message, /already in use by another Pi process/);
  assert.match(notices[0].message, new RegExp(`\\(PID ${process.pid}\\)`));
  assert.doesNotMatch(notices[0].message, /at FileLease|\.ts:/);
  assert.equal(runtimes.has(parent), false);

  // Once the other owner releases the session, a later session_start recovers.
  lease.release();
  await extension.emit("session_start", {}, ctx);
  assert.equal(notices.length, 1);
  assert.equal(runtimes.has(parent), true);
});
