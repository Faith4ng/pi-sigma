import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeTextAtomically } from "../../runtime/sigma/files.ts";
import { writeBuildJson } from "../../runtime/modules/job/store.ts";
import { tempDir, test } from "../temp-dir.ts";

test("atomic replacement creates private parents by default and retains UTF-8 bytes", () => {
  const dir = join(tempDir("sigma-files-"), "nested");
  const path = join(dir, "状态.json");
  writeTextAtomically(path, "before");
  writeTextAtomically(path, "after\n长任务✓", { flush: true });
  assert.equal(readFileSync(path, "utf8"), "after\n长任务✓");
  assert.deepEqual(readdirSync(dir), ["状态.json"]);
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o077, 0);
    assert.equal(statSync(path).mode & 0o077, 0);
  }
});

test("job writes never recreate a missing ledger or leak a staged file after rename failure", () => {
  const dir = tempDir("sigma-files-");
  const missing = join(dir, "gone");
  assert.throws(() => writeBuildJson(missing, "job.json", {}), { code: "ENOENT" });
  assert.equal(existsSync(missing), false);
  mkdirSync(join(dir, "result.json"));
  assert.throws(() => writeBuildJson(dir, "result.json", {}));
  assert.deepEqual(readdirSync(dir), ["result.json"]);
  assert.equal(statSync(join(dir, "result.json")).isDirectory(), true);
});
