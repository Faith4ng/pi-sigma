import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, tempDir } from "./temp-dir.ts";
import { Herdr, herdrCliAsync } from "../runtime/herdr.ts";

function binary(t: Parameters<Parameters<typeof test>[1]>[0], body: string): string {
  const path = join(tempDir("sigma-async-herdr-"), "herdr-fixture");
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`); chmodSync(path, 0o755);
  const previous = process.env.HERDR_BIN_PATH; process.env.HERDR_BIN_PATH = path;
  t.after(() => { if (previous === undefined) delete process.env.HERDR_BIN_PATH; else process.env.HERDR_BIN_PATH = previous; });
  return path;
}

test("snapshot and screen polling leave the event loop responsive while the CLI is slow", async (t) => {
  binary(t, `setTimeout(() => {
    if(process.argv[2] === 'api') process.stdout.write(JSON.stringify({snapshot:{panes:[{pane_id:'fixture-pane'}]}}));
    else process.stdout.write('中文🙂\\n');
  }, 100);`);
  const herdr = new Herdr({ available: true }); herdr.owned.claimPane("fixture-pane");
  let beats = 0;
  const timer = setInterval(() => beats++, 5);
  try {
    assert.deepEqual(await herdr.snapshotAsync(), { panes: [{ pane_id: "fixture-pane" }] });
    assert.equal(await herdr.isPaneLiveAsync("fixture-pane"), true);
    assert.equal(await herdr.isPaneLiveAsync("absent-pane"), false);
    assert.equal(await herdr.readPaneAsync("fixture-pane"), "中文🙂");
    assert.ok(beats >= 5, `only ${beats} heartbeat(s): repeated reads must not block TUI input`);
  } finally { clearInterval(timer); }
});

test("cancelling an in-flight asynchronous CLI kills the test process and preserves the abort reason", async (t) => {
  const root = tempDir("sigma-cli-cancel-"), marker = join(root, "pid");
  binary(t, `require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid)); setTimeout(()=>{},10000);`);
  const controller = new AbortController(), reason = new Error("fixture cancelled");
  const pending = herdrCliAsync(["api", "snapshot"], { signal: controller.signal });
  const check = assert.rejects(pending, (error) => error === reason);
  const deadline = Date.now() + 2_000;
  while (!existsSync(marker) && Date.now() < deadline) await delay(10);
  assert.equal(existsSync(marker), true, "test CLI actually started");
  const pid = Number(readFileSync(marker, "utf8"));
  controller.abort(reason); await check;
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(5);
  }
  assert.fail("cancelled CLI process survived");
});

test("startup confirmation uses async methods only and cancellation prevents another probe command", async (t) => {
  const herdr = new Herdr({ available: true });
  let runs = 0, entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  t.mock.method(herdr, "runInPane", () => { throw new Error("sync startup call"); });
  t.mock.method(herdr, "waitPaneOutput", () => { throw new Error("sync startup wait"); });
  t.mock.method(herdr, "runInPaneAsync", async () => { runs++; });
  t.mock.method(herdr, "waitPaneOutputAsync", async (_pane, _match, _timeout, signal) => {
    entered(); await delay(10_000, undefined, { signal }); return false;
  });
  const controller = new AbortController();
  const pending = herdr.runInPaneUntil("fixture-pane", "true", { signal: controller.signal });
  const check = assert.rejects(pending, /abort/i);
  await waiting; controller.abort(); await check;
  assert.equal(runs, 1);
});
