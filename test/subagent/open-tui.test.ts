import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parentOpenTui } from "../../runtime/modules/subagent/open-tui.ts";
import { buildPaneChildArgs, buildViewOnlyArgs, childEnv } from "../../runtime/modules/subagent/pane-runner.ts";
import { ROLES, ROLE_TOOLS, type ChildRunOptions } from "../../runtime/modules/subagent/types.ts";
import { tempDir, test } from "../temp-dir.ts";

const runtime = join(import.meta.dirname, "../..", "runtime");
type Command = ReturnType<ExtensionAPI["getCommands"]>[number];

function fixture() {
  const cwd = tempDir("sigma-ui-"), agentDir = join(cwd, "agent"), baseDir = join(agentDir, "界面 #1", "pi-open-tui");
  mkdirSync(baseDir, { recursive: true });
  const path = join(baseDir, "index.ts");
  const manifest = join(baseDir, "package.json");
  writeFileSync(manifest, JSON.stringify({ name: "pi-open-tui", version: "1.0.0", pi: { extensions: ["./index.ts"] } }));
  writeFileSync(path, 'export default function (pi) { pi.registerCommand("open-tui", { handler: async () => {} }); }');
  const command: Command = { name: "open-tui", source: "extension",
    sourceInfo: { path, baseDir, source: baseDir, scope: "user", origin: "package" } };
  return { cwd, agentDir, path, manifest, command };
}

function child(root: string, role: ChildRunOptions["role"]): ChildRunOptions {
  return { role, cwd: root, prompt: "fixture", name: role, parentSessionPath: join(root, "parent.jsonl"),
    sessionDir: root, sessionId: "id", taskId: "task", timeoutSeconds: 30, signal: new AbortController().signal };
}

test("Pi package metadata selects only the active user UI for fresh, resumed and read-only panes", async () => {
  const { cwd, agentDir, path, command } = fixture();
  const settingsManager = SettingsManager.inMemory({ packages: [command.sourceInfo.baseDir!] });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const loaded = extensions.flatMap(ext => [...ext.commands.values()].map(cmd => ({
    name: cmd.name, source: "extension" as const, sourceInfo: cmd.sourceInfo,
  })));
  const openTuiExtension = parentOpenTui({ getCommands: () => loaded });
  assert.equal(openTuiExtension, path);
  const snapshot = join(cwd, "view.jsonl");
  for (const role of ROLES) {
    for (const resumeSessionPath of [undefined, snapshot]) {
      const base = { ...child(cwd, role), resumeSessionPath };
      const opts = { ...base, openTuiExtension };
      const args = buildPaneChildArgs(opts, agentDir, runtime);
      const plain = buildPaneChildArgs(base, agentDir, runtime);
      assert.deepEqual(plain.slice(-2), ["-e", join(runtime, "child", "startup-ready.ts")]);
      assert.deepEqual(args, [...plain.slice(0, -2), "-e", path, ...plain.slice(-2)]);
      assert.equal(args.filter(arg => arg === path).length, 1);
      assert.equal(args[0], "--no-extensions");
      assert.equal(args[args.indexOf("--tools") + 1], ROLE_TOOLS[role].join(","));
      assert.deepEqual(childEnv(opts), childEnv(base));
    }
  }
  const view = buildViewOnlyArgs(snapshot, "view", openTuiExtension);
  assert.deepEqual(view, ["--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
    "--session", snapshot, "--name", "view", "--tools", "read,grep,find,ls", "-e", path]);
  const viewLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    additionalExtensionPaths: [view.at(-1)!], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await viewLoader.reload();
  const reopened = viewLoader.getExtensions();
  assert.deepEqual(reopened.errors, []);
  assert.equal(reopened.extensions.filter(ext => ext.commands.has("open-tui")).length, 1);
});

test("missing, disabled, project, temporary and unrelated extensions cannot opt themselves into a pane", () => {
  const { cwd, agentDir, command, manifest, path } = fixture();
  const resolve = (...commands: Command[]) => parentOpenTui({ getCommands: () => commands });
  assert.equal(parentOpenTui(undefined), undefined);
  assert.equal(parentOpenTui({ getCommands() { throw new Error("retired host"); } }), undefined);
  assert.equal(resolve(), undefined);
  assert.equal(resolve({ ...command, source: "prompt" }), undefined);
  assert.equal(resolve({ ...command, name: "other" }), undefined);
  for (const scope of ["project", "temporary"] as const) {
    assert.equal(resolve({ ...command, sourceInfo: { ...command.sourceInfo, scope } }), undefined);
  }
  assert.equal(resolve({ ...command, sourceInfo: { ...command.sourceInfo, origin: "top-level" } }), undefined);
  assert.equal(resolve({ ...command, sourceInfo: { ...command.sourceInfo, path: join(cwd, "other.ts") } }), undefined);
  const base = child(cwd, "fixer");
  assert.equal(buildPaneChildArgs(base, agentDir, runtime).includes(path), false);
  const previouslyLoaded = resolve(command);
  assert.equal(previouslyLoaded, path);
  renameSync(path, path + ".disabled");
  assert.deepEqual(buildPaneChildArgs({ ...base, openTuiExtension: previouslyLoaded }, agentDir, runtime),
    buildPaneChildArgs(base, agentDir, runtime));
  assert.deepEqual(buildViewOnlyArgs("snapshot", "view", previouslyLoaded), buildViewOnlyArgs("snapshot", "view"));
  writeFileSync(manifest, JSON.stringify({ name: "other", pi: { extensions: ["./index.ts"] } }));
  assert.equal(resolve(command), undefined);
  writeFileSync(manifest, "{");
  assert.equal(resolve(command), undefined);
});
