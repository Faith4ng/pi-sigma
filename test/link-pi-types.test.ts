import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, tempDir } from "./temp-dir.ts";

const exec = promisify(execFile);
test("type linking follows the managed version pointer and upgrades stale links in an isolated repo", async () => {
  const root = tempDir("sigma-managed-pi-link-"), install = join(root, "install");
  mkdirSync(join(root, "scripts"), { recursive: true });
  const script = join(root, "scripts", "link-pi-types.sh");
  copyFileSync(join(import.meta.dirname, "../scripts/link-pi-types.sh"), script);
  for (const version of ["old-fixture", "new-fixture"]) {
    for (const name of ["pi-coding-agent", "pi-ai", "pi-tui"]) mkdirSync(join(install, "releases", version, "node_modules", "@earendil-works", name), { recursive: true });
    writeFileSync(join(install, "current-version"), version + "\n");
    await exec("bash", [script], { env: { ...process.env, PI_MANAGED_INSTALL_ROOT: install } });
    for (const name of ["pi-coding-agent", "pi-ai", "pi-tui"]) {
      assert.equal(readlinkSync(join(root, "node_modules", "@earendil-works", name)), join(install, "releases", version, "node_modules", "@earendil-works", name));
    }
  }
  writeFileSync(join(install, "current-version"), "missing-fixture");
  await assert.rejects(exec("bash", [script], { env: { ...process.env, PI_MANAGED_INSTALL_ROOT: install } }), /no pi install/);
  assert.equal(readlinkSync(join(root, "node_modules", "@earendil-works", "pi-ai")), join(install, "releases", "new-fixture", "node_modules", "@earendil-works", "pi-ai"));
});
