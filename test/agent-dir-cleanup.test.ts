import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, tempDir } from "./temp-dir.ts";

const exec = promisify(execFile);
test("module/preload agent fixtures are removed on process exit, including repeated isolation", async () => {
  const module = new URL("./isolate-agent-dir.ts", import.meta.url).href;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e",
    `import {isolateAgentDir} from ${JSON.stringify(module)}; console.log(JSON.stringify([isolateAgentDir(),isolateAgentDir()]));`]);
  const roots: string[] = JSON.parse(stdout.trim());
  assert.equal(roots.length, 2); assert.notEqual(roots[0], roots[1]);
  for (const root of roots) assert.equal(existsSync(root), false, `test-owned agent directory leaked: ${root}`);
});

test("fixture roots survive awaited after hooks, then are removed after the last writer", async () => {
  const root = tempDir("sigma-fixture-order-"), marker = join(root, "allocated.path");
  const module = new URL("./temp-dir.ts", import.meta.url).href;
  await exec(process.execPath, ["--input-type=module", "-e", `
    import {test,tempDir} from ${JSON.stringify(module)};
    import {writeFileSync,existsSync} from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    import assert from 'node:assert/strict';
    test('fixture teardown order',async(t)=>{
      const path=tempDir('sigma-awaited-fixture-');writeFileSync(${JSON.stringify(marker)},path);
      t.after(async()=>{await delay(10);assert.ok(existsSync(path),'root removed before writer drained');writeFileSync(path+'/late-record','fixture');});
    });`]);
  assert.equal(existsSync(readFileSync(marker, "utf8")), false, "no directory may be recreated by late teardown writes");
});
