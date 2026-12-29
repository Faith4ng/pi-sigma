/** Native Node verification for a managed Pi install. No shell, SDK copies or symlinks. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { managedPi } from "./managed-pi.ts";

const root = resolve(import.meta.dirname, "..");

// A focused Windows/Linux contract. Full verification still uses scripts/test.sh.
const portable = [
  "gate/extension", "gate/policy", "job/boundary", "job/reload",
  "sigma/config", "sigma/files", "sigma/herdr", "sigma/herdr-async-progress", "sigma/herdr-socket-lifecycle",
  "sigma/path-authorization", "sigma/platform", "sigma/process-identity", "sigma/role-settings",
  "sigma/session-role-sdk", "sigma/session-role-settings",
  "sigma/settings", "sigma/sigma-role-ui", "sigma/tab-claims", "sigma/tasks", "sigma/transcript-reader",
  "subagent/blocked-lifecycle", "subagent/blocked-policy", "subagent/child-pi-gate", "subagent/child-prompt",
  "subagent/dispatch-gate", "subagent/fixer-exec", "subagent/generation-bridge",
  "subagent/librarian-exa-search", "subagent/librarian-loading", "subagent/librarian-provider-chain", "subagent/librarian-search-bridge",
  "subagent/lifecycle-safety", "subagent/live-alias", "subagent/live-transcript", "subagent/live-waiting",
  "subagent/open-tui", "subagent/pane-launch", "subagent/pane-runner", "subagent/picker", "subagent/report-card",
  "subagent/reload-lifecycle", "subagent/result-delivery", "subagent/revive-model", "subagent/self-report", "subagent/stalled",
  "subagent/session-attempts", "subagent/session-index", "subagent/session-pins", "subagent/settling-window", "subagent/startup-ready", "subagent/storage",
  "subagent/task-self-report", "subagent/workspace-cwd",
];

// The native Linux handoff adds filesystem, session, Job and Reviewer fixtures.
// Live Herdr/tmux and model probes are separate and never run from this entry.
const linuxHandoff = [
  ...portable, "session-start-notice", "probe-tabs", "sigma/directory-creation-race",
  "subagent/boundary", "subagent/child-access-guard", "subagent/task-manager.phase3",
  "subagent/low-frequency-herdr", "job/builds", "job/job-view-retention",
  "reviewer/reviewer-manager", "reviewer/reviewer-protocol", "reviewer/reviewer-role",
];

function run(args: string[]): void {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Verification failed (${result.signal ?? result.status})`);
}

function typecheck(): void {
  const compiler = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(compiler)) throw new Error("TypeScript is missing. Install the project devDependencies first.");
  const { packages, view } = managedPi();
  const paths: Record<string, string[]> = {};
  for (const name of ["pi-ai", "pi-tui", "pi-coding-agent"]) {
    const types = name === "pi-ai" && view ? view.replace(/\.js$/, ".d.ts") : join(packages, name, "dist", "index.d.ts");
    if (!existsSync(types)) throw new Error(`Missing Pi SDK declarations at ${types}`);
    paths[`@earendil-works/${name}`] = [types];
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-sigma-tsc-"));
  const config = join(dir, "tsconfig.json");
  try {
    writeFileSync(config, JSON.stringify({
      extends: join(root, "tsconfig.json"),
      compilerOptions: { paths, typeRoots: [join(root, "node_modules", "@types")] },
    }), { flag: "wx", mode: 0o600 });
    run([compiler, "-p", config, "--noEmit"]);
  } finally {
    if (existsSync(config)) unlinkSync(config);
    rmdirSync(dir);
  }
}

function main(tests: string[]): void {
  if (tests.length === 1 && (tests[0] === "--portable" || tests[0] === "--linux-handoff")) {
    const linux = tests[0] === "--linux-handoff";
    if (linux && process.platform !== "linux") throw new Error("--linux-handoff requires Linux. Use --portable on Windows.");
    tests = [...new Set(linux ? linuxHandoff : portable)].map(name => `test/${name}.test.ts`);
  }
  const files = tests.map(name => {
    const path = resolve(root, name);
    const rel = relative(join(root, "test"), path);
    if (isAbsolute(rel) || rel.startsWith(`..${sep}`) || !rel.endsWith(".test.ts") || !existsSync(path)) {
      throw new Error(`Expected a test file under test/, got ${name}`);
    }
    return path;
  });
  run(["scripts/generate-role-fallbacks.ts", "--check"]);
  typecheck();
  if (files.length) {
    run(["--import", "./test/managed-sdk.ts", "--import", "./test/preload.ts",
      "--test", "--test-reporter=spec", "--test-concurrency=1", ...files]);
  }
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
