import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runTestProcess } from "../scripts/test-process.ts";
import { test, tempDir } from "./temp-dir.ts";

test("test verification preserves successful and failing exit statuses", async () => {
  assert.equal((await runTestProcess(process.execPath, ["-e", "process.exit(0)"], 1000)).status, 0);
  assert.equal((await runTestProcess(process.execPath, ["-e", "process.exit(7)"], 1000)).status, 7);
});

test("a verifier deadline reclaims the actual test runner grandchild, not just its wrapper", async (t) => {
  if (process.platform === "win32") { t.skip("POSIX process group regression"); return; }
  const root = tempDir("sigma-test-process-"), marker = join(root, "descendant.pid");
  const descendant = join(root, "descendant.cjs"), wrapper = join(root, "wrapper.cjs");
  writeFileSync(descendant, `require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`);
  writeFileSync(wrapper, `require('node:child_process').spawn(process.execPath,[${JSON.stringify(descendant)}],{stdio:'inherit'});setInterval(()=>{},1000);`);
  const result = await runTestProcess(process.execPath, [wrapper], 500);
  assert.equal(result.error?.code, "ETIMEDOUT");
  assert.ok(existsSync(marker), "the fixture grandchild actually started");
  const pid = Number(readFileSync(marker, "utf8"));
  for (let poll = 0; poll < 100; poll++) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (/^\s*Z\s/.test(stat.slice(stat.lastIndexOf(")") + 1))) return;
      process.kill(pid, 0);
    } catch (error: any) { if (error?.code === "ENOENT" || error?.code === "ESRCH") return; throw error; }
    await delay(10);
  }
  assert.fail("verifier timed out but its test runner survived");
});
