import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { ensureDirectoryWithoutSymlinks } from "../../runtime/sigma/path-policy.ts";
import { test, tempDir } from "../temp-dir.ts";

for (const winner of ["directory", "file", "symlink"] as const) {
  test(`a concurrent mkdir winner is revalidated as ${winner}, never blindly accepted`, (t) => {
    const root = tempDir("sigma-mkdir-race-"), target = join(root, "tasks.d"), outside = join(root, "outside");
    fs.mkdirSync(outside);
    const mkdir = fs.mkdirSync;
    let raced = false;
    t.mock.method(fs, "mkdirSync", ((path: any, options: any) => {
      if (path === target && !raced) {
        raced = true;
        if (winner === "directory") mkdir(path, options);
        else if (winner === "file") fs.writeFileSync(path, "preserved collision");
        else fs.symlinkSync(outside, path);
        throw Object.assign(new Error("another writer created the path"), { code: "EEXIST" });
      }
      return mkdir(path, options);
    }) as typeof fs.mkdirSync);
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    if (winner === "directory") {
      assert.doesNotThrow(() => ensureDirectoryWithoutSymlinks(join(target, "nested")));
      assert.ok(fs.lstatSync(join(target, "nested")).isDirectory());
    } else {
      assert.throws(() => ensureDirectoryWithoutSymlinks(join(target, "nested")), /symlink|safe directory/);
      assert.deepEqual(fs.readdirSync(outside), [], "never write through a competing symlink");
      if (winner === "file") assert.equal(fs.readFileSync(target, "utf8"), "preserved collision");
    }
    assert.equal(raced, true);
  });
}

test("an existing directory beneath a symlinked ancestor is refused", () => {
  const root = tempDir("sigma-existing-ancestor-"), outside = join(root, "outside"), alias = join(root, "alias");
  fs.mkdirSync(join(outside, "existing"), { recursive: true }); fs.symlinkSync(outside, alias);
  assert.throws(() => ensureDirectoryWithoutSymlinks(join(alias, "existing")), /symlink segment/);
});
