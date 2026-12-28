/** Real Herdr reclamation fence; no Pi/provider calls or user claims.
 * Only two freshly created workspaces and a private claim store are in scope.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Herdr, herdrCliAsync } from "../runtime/sigma/herdr.ts";
import { sweepDeadChildTabs } from "../runtime/modules/subagent/pane-runner.ts";
import { claimTab, readTabClaim } from "../runtime/sigma/tab-claims.ts";
import { ProbeTabs } from "./probe-tabs.ts";

export async function main(): Promise<void> {
  const base = join(tmpdir(), "pi-sigma"); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "reclaim-acceptance-"));
  process.env.PI_SIGMA_TMP_ROOT = join(root, "claims");
  process.env.HERDR_BIN_PATH ??= join(homedir(), ".local/bin/herdr");
  process.env.HERDR_SOCKET_PATH ??= join(homedir(), ".config/herdr/herdr.sock");
  const workspaces: { id: string; herdr: Herdr; tabs: ProbeTabs }[] = [];
  const checks: string[] = [];
  const pass = (message: string) => { checks.push(message); console.log(`PASS ${message}`); };
  let owner: ChildProcess | undefined;
  let ownerExit: Promise<unknown> | undefined;
  const stopOwner = async () => {
    if (!owner || owner.exitCode !== null) return;
    if (owner.connected) owner.send("exit");
    await ownerExit;
  };
  try {
    for (const name of ["A", "B"]) {
      const created = await herdrCliAsync(["workspace", "create", "--cwd", root, "--label", `sigma reclaim ${name} ${process.pid}`, "--no-focus"]);
      const id = created.workspace.workspace_id;
      const herdr = new Herdr({ available: true, socketPath: process.env.HERDR_SOCKET_PATH, workspaceId: id,
        paneId: created.root_pane.pane_id, tabId: created.tab.tab_id });
      const tabs = new ProbeTabs(herdr); tabs.record(created.tab.tab_id, created.root_pane.pane_id);
      workspaces.push({ id, herdr, tabs });
      writeFileSync(join(root, "created.json"), JSON.stringify(workspaces.map(({ id }) => id)));
    }
    const [a, b] = workspaces;
    const create = async (workspace: typeof a, label: string) => {
      const created = await workspace.herdr.createChildTabAsync({ label, cwd: root });
      workspace.tabs.record(created.tab.tab_id, created.pane.pane_id);
      // Verify a real shell is present; no simulated processInfo verdict.
      assert.equal(await workspace.herdr.runInPaneUntil(created.pane.pane_id, "true"), true);
      return created;
    };
    const live = await create(a, "σ reclaim foreign-live");
    const mine = await create(a, "✓ reclaim mine");
    const unknown = await create(a, "σ reclaim unknown");
    const remote = await create(b, "σ reclaim other-workspace");
    claimTab(mine.tab.tab_id, { paneId: mine.pane.pane_id });
    const claimsUrl = pathToFileURL(join(import.meta.dirname, "../runtime/sigma/tab-claims.ts")).href;
    const code = `import { claimTab } from ${JSON.stringify(claimsUrl)};
      for (const tab of JSON.parse(process.argv[1])) claimTab(tab.tab.tab_id, { paneId: tab.pane.pane_id });
      process.on("message", () => process.exit(0));
      setTimeout(() => process.exit(2), 30000);
      process.send("ready");`;
    owner = spawn(process.execPath, ["--input-type=module", "-e", code, JSON.stringify([live, remote])],
      { env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    ownerExit = once(owner, "exit");
    const ready = await Promise.race([once(owner, "message"), ownerExit.then(() => { throw new Error("claim owner exited before readiness"); })]);
    assert.equal(ready[0], "ready");
    assert.equal(readTabClaim(live.tab.tab_id)?.pid, owner.pid);
    const first = await sweepDeadChildTabs(a.herdr);
    assert.deepEqual(first.closed, []);
    const before = new Set((await a.herdr.listAllTabsAsync()).map((tab) => tab.tab_id));
    for (const tab of [live, mine, unknown, remote]) assert.ok(before.has(tab.tab.tab_id));
    assert.ok(readTabClaim(remote.tab.tab_id));
    pass("real sweep preserves another live owner's tab, its own retention and unknown ownership");
    await stopOwner();
    const second = await sweepDeadChildTabs(a.herdr);
    assert.deepEqual(second.closed, [live.tab.label]);
    assert.equal(readTabClaim(live.tab.tab_id), undefined);
    assert.ok(readTabClaim(remote.tab.tab_id), "a stale claim in another workspace still has a real tab");
    const after = new Set((await a.herdr.listAllTabsAsync()).map((tab) => tab.tab_id));
    assert.equal(after.has(live.tab.tab_id), false);
    for (const tab of [mine, unknown, remote]) assert.ok(after.has(tab.tab.tab_id));
    pass("after its exact owner exits, only the local orphan closes; global presence protects the other workspace's claim");
    const third = await sweepDeadChildTabs(b.herdr);
    assert.deepEqual(third.closed, [remote.tab.label]);
    assert.equal(readTabClaim(remote.tab.tab_id), undefined);
    pass("the orphan in the second workspace is reclaimed only by that workspace's real sweep");
    writeFileSync(join(root, "result.json"), JSON.stringify({ root, checks }, null, 2));
    console.log(`EVIDENCE ${root}`);
  } finally {
    const errors: unknown[] = [];
    try { await stopOwner(); } catch (error) { errors.push(error); }
    for (const workspace of workspaces) {
      try {
        await workspace.tabs.cleanup();
        // An unexpected human-added tab must prevent workspace deletion.
        if ((await workspace.herdr.listTabsAsync()).length === 0) await herdrCliAsync(["workspace", "close", workspace.id]);
      } catch (error) {
        // Herdr removes an empty workspace itself after its last tab closes.
        if ((error as { code?: string }).code !== "workspace_not_found") errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "reclamation fixture cleanup failed");
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
