import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir, test } from "./temp-dir.ts";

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

for (const layout of ["missing", "package-link", "legacy-file-links"] as const) {
  test(`link-pi-types matches the extension view safely from ${layout}`, () => {
    const root = tempDir("sigma-pi-link-");
    const install = join(root, "install");
    const packages = join(install, "releases", "1.5.2", "node_modules", "@earendil-works");
    const outer = join(packages, "pi-coding-agent");
    const view = join(outer, "dist/core/extensions/pi-ai-extension-view.js");
    const declaration = view.replace(/\.js$/, ".d.ts");
    const ai = join(packages, "pi-ai");
    const dest = join(root, "node_modules/@earendil-works/pi-ai");
    mkdirSync(dirname(view), { recursive: true });
    mkdirSync(ai, { recursive: true });
    mkdirSync(dirname(dest), { recursive: true });
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(install, "current-version"), "1.5.2\n");
    writeFileSync(join(outer, "package.json"), '{"type":"module"}');
    writeFileSync(view, 'export const Type = { Object: "installed-view" };\n');
    writeFileSync(declaration, 'export declare const Type: { Object: string };\n');
    if (layout === "package-link") symlinkSync(ai, dest);
    if (layout === "legacy-file-links") {
      mkdirSync(dest);
      writeFileSync(join(dest, "package.json"), JSON.stringify({ name: "@earendil-works/pi-ai", private: true }));
      symlinkSync(view, join(dest, "index.js"));
      symlinkSync(declaration, join(dest, "index.d.ts"));
    }
    const originalJs = readFileSync(view, "utf8");
    const originalTypes = readFileSync(declaration, "utf8");
    const script = join(root, "scripts/link-pi-types.sh");
    copyFileSync(fileURLToPath(new URL("../scripts/link-pi-types.sh", import.meta.url)), script);
    for (let run = 0; run < 2; run++) {
      execFileSync("bash", [script], { env: { ...process.env, PI_MANAGED_INSTALL_ROOT: install } });
      assert.equal(readFileSync(view, "utf8"), originalJs, "must not write into pi's installed JS");
      assert.equal(readFileSync(declaration, "utf8"), originalTypes, "must not write into pi's installed types");
      assert.equal(lstatSync(join(dest, "index.js")).isSymbolicLink(), false);
      const result = execFileSync(process.execPath, ["--input-type=module", "-e",
        'import { Type } from "@earendil-works/pi-ai"; console.log(Type.Object);',
      ], { cwd: root, encoding: "utf8" });
      assert.equal(result.trim(), "installed-view");
      assert.ok(readFileSync(join(dest, "index.d.ts"), "utf8").includes(view));
    }
  });
}

test("link-pi-types restores the old package link on rollback and preserves unknown files", async () => {
  const root = tempDir("sigma-pi-link-rollback-");
  const install = join(root, "install");
  const packages = (version: string) => join(install, "releases", version, "node_modules", "@earendil-works");
  const view = join(packages("with-view"), "pi-coding-agent", "dist/core/extensions/pi-ai-extension-view.js");
  const oldPiAi = join(packages("without-view"), "pi-ai");
  const dest = join(root, "node_modules", "@earendil-works", "pi-ai");
  const script = join(root, "scripts", "link-pi-types.sh");
  mkdirSync(dirname(view), { recursive: true });
  mkdirSync(join(packages("without-view"), "pi-coding-agent"), { recursive: true });
  mkdirSync(oldPiAi, { recursive: true });
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(view, "export const fromView = true;\n");
  copyFileSync(fileURLToPath(new URL("../scripts/link-pi-types.sh", import.meta.url)), script);
  const relink = async (version: string) => {
    writeFileSync(join(install, "current-version"), `${version}\n`);
    return exec("bash", [script], { env: { ...process.env, PI_MANAGED_INSTALL_ROOT: install } });
  };

  await relink("with-view");
  assert.ok(lstatSync(dest).isDirectory());
  await relink("without-view");
  assert.equal(readlinkSync(dest), oldPiAi);

  await relink("with-view");
  const extra = join(dest, "extra.txt");
  const manifest = join(dest, "package.json");
  const originalManifest = readFileSync(manifest, "utf8");
  writeFileSync(extra, "keep me");
  await assert.rejects(relink("without-view"), /Refusing to replace an unrecognized pi-ai shim/);
  assert.equal(readFileSync(extra, "utf8"), "keep me");
  assert.equal(readFileSync(manifest, "utf8"), originalManifest);
});
