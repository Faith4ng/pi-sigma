import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createProbeRoot, ProbeTabs, userMessagesOf } from "../scripts/probe-tabs.ts";
import { claimTab, readTabClaim, tabClaimsDir } from "../runtime/sigma/tab-claims.ts";
import { test, tempDir } from "./temp-dir.ts";

function isolateClaims(t: Parameters<Parameters<typeof test>[1]>[0]): void {
  const previous = process.env.PI_SIGMA_TMP_ROOT;
  process.env.PI_SIGMA_TMP_ROOT = tempDir("sigma-probe-tabs-");
  t.after(() => { if (previous === undefined) delete process.env.PI_SIGMA_TMP_ROOT; else process.env.PI_SIGMA_TMP_ROOT = previous; });
}

test("standalone Linux probes isolate scratch while preserving shared ownership checks", t => {
  if (process.platform !== "linux") return t.skip("Linux standalone probes");
  const previous = process.env.TMPDIR;
  const parent = tempDir("sigma-probe-parent-");
  isolateClaims(t);
  const claims = tabClaimsDir();
  t.after(() => { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; });
  process.env.TMPDIR = parent;
  const root = createProbeRoot("sigma-resume-");
  assert.equal(dirname(root), parent);
  assert.equal(tmpdir(), root);
  assert.equal(tabClaimsDir(), claims);
});

test("pane probe counts user turns independently of tool output and refuses a broken receipt", () => {
  const path = join(tempDir("sigma-probe-receipt-"), "test.jsonl");
  assert.deepEqual(userMessagesOf(path), { parsed: -1, raw: -1 });
  const lines = ["user", "assistant", "toolResult", "user"].map(role =>
    JSON.stringify({ type: "message", message: { role, content: 'example "role":"user"' } }));
  writeFileSync(path, lines.join("\n") + "\n");
  assert.deepEqual(userMessagesOf(path), { parsed: 2, raw: 2 });
  writeFileSync(path, lines.join("\n") + '\n{"type":"message",');
  assert.throws(() => userMessagesOf(path), SyntaxError);
});

test("probe cleanup ignores every unclaimed or foreign tab, even identical labels", async (t) => {
  isolateClaims(t);
  const closed: string[] = [];
  const herdr: any = {
    listAllTabsAsync: async () => ["owned", "unclaimed", "foreign"].map((tab_id) => ({ tab_id, label: "σ explorer·same" })),
    adopt: () => {}, closeTabAsync: async (id: string) => { closed.push(id); },
  };
  const tabs = new ProbeTabs(herdr);
  claimTab("owned", { paneId: "owned-pane" });
  const foreign = claimTab("foreign", { paneId: "foreign-pane" });
  writeFileSync(join(tabClaimsDir(), "foreign.json"), JSON.stringify({ ...foreign, pid: process.ppid }));
  tabs.record("explicit", "explicit-pane");
  await tabs.cleanup();
  assert.deepEqual(closed.sort(), ["explicit", "owned"]);
  assert.equal(readTabClaim("owned"), undefined);
  assert.equal(readTabClaim("foreign")?.pid, process.ppid);
});

test("probe cleanup still closes recorded ids if listing fails, and reports failures", async (t) => {
  isolateClaims(t);
  const closed: string[] = [];
  const tabs = new ProbeTabs({
    listAllTabsAsync: async () => { throw new Error("offline"); },
    adopt: () => {}, closeTabAsync: async (id: string) => { closed.push(id); },
  } as any);
  tabs.record("explicit", "pane");
  await assert.rejects(tabs.cleanup(), AggregateError);
  assert.deepEqual(closed, ["explicit"]);
});

test("pane probes never infer cleanup ownership from label prefixes or dump the whole environment", () => {
  for (const file of ["probe-pane-runner.ts", "verify-pane-manager.ts", "verify-pane-resume.ts"]) {
    const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), "utf8");
    assert.match(source, /(?:tabs|probeTabs)\.cleanup\(\)/);
    assert.doesNotMatch(source, /herdr\.(?:adopt|quit|closeTab)\(/);
    assert.doesNotMatch(source, /env\s*\|\s*sort/);
  }
});
