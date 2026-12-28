/** Full production parent extension + real native Escape/reload/child abort.
 * All credentials, models, claims, surfaces and provider responses are fixtures.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Herdr, herdrCliAsync, isHerdrNotFoundError } from "../runtime/sigma/herdr.ts";
import { herdrStateIntegration, paneRunCommand, shellQuote } from "../runtime/modules/subagent/pane-runner.ts";
import { StateStore } from "../runtime/modules/subagent/storage.ts";
import { tabClaimsDir, pidAlive, type TabClaim } from "../runtime/sigma/tab-claims.ts";
import { removeTaskScratchRoot } from "../runtime/sigma/path-policy.ts";
import { RESULT_CUSTOM_TYPE, INTERRUPTED_CUSTOM_TYPE } from "../runtime/modules/subagent/report-card.ts";
import { ProbeTabs } from "./probe-tabs.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = performance.now() + ms;
  do { if (await check()) return; await sleep(100); } while (performance.now() < deadline);
  throw new Error(`native fixture condition timed out after ${ms}ms`);
}
const lines = (path: string): any[] => {
  if (!existsSync(path)) return [];
  const records = readFileSync(path, "utf8").split("\n");
  records.pop(); // A concurrent append may expose an incomplete final JSONL record.
  return records.filter(Boolean).map((line) => JSON.parse(line));
};
const customType = (entry: any): string | undefined => entry.type === "custom_message" ? entry.customType : entry.message?.customType;

export async function main(): Promise<void> {
  const base = join(tmpdir(), "pi-sigma"); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "native-abort-")), agentDir = join(root, "agent"), sessions = join(root, "sessions");
  mkdirSync(agentDir); mkdirSync(sessions);
  process.env.HERDR_BIN_PATH ??= join(homedir(), ".local/bin/herdr");
  process.env.HERDR_SOCKET_PATH ??= join(homedir(), ".config/herdr/herdr.sock");
  process.env.PI_SIGMA_TMP_ROOT = join(root, "claims");
  const provider = "sigma-native-fixture", model = `${provider}/fixture`, log = join(root, "native.jsonl");
  const legs: Array<{ kind: string; closed: boolean }> = [], errors: string[] = [];
  const checks: string[] = [], pass = (name: string) => { checks.push(name); console.log(`PASS ${name}`); };
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); assert.equal(body.model, "fixture");
      const userText = body.messages.filter((message: any) => message.role === "user").map((message: any) => JSON.stringify(message.content)).join("\n");
      const child = userText.includes("SIGMA_NATIVE_CHILD");
      assert.ok(child || userText.includes("SIGMA_NATIVE_PARENT"), "unexpected provider call");
      const continuation = !child && body.messages.some((message: any) => message.role === "tool");
      const leg = { kind: child ? "child" : continuation ? "parent-stream" : "parent-tool", closed: false }; legs.push(leg);
      res.on("close", () => { leg.closed = true; });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: unknown, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({ id: "native-fixture",
        object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      send({ role: "assistant" });
      if (!child && !continuation) {
        assert.ok(body.tools?.some((tool: any) => tool.function?.name === "subagent"), "production subagent tool must be advertised");
        send({ tool_calls: [{ index: 0, id: "native-child-call", type: "function", function: { name: "subagent",
          arguments: JSON.stringify({ role: "explorer", task: "SIGMA_NATIVE_CHILD: stream the local fixture until a native Escape interrupts this test. Do not use tools.",
            model, workspaceRoot: root, timeoutSeconds: 120 }) } }] });
        send({}, "tool_calls"); res.end("data: [DONE]\n\n"); return;
      }
      send({ content: child ? "SIGMA child streaming\n" : "SIGMA parent streaming\n" });
      const deadline = performance.now() + 90_000;
      while (!res.destroyed && performance.now() < deadline) { await sleep(100); if (!res.destroyed) send({ content: "." }); }
      if (!res.destroyed) { send({}, "stop"); res.end("data: [DONE]\n\n"); }
    } catch (error) { errors.push(String(error)); res.destroy(error as Error); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { [provider]: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "fixture-only",
    models: [{ id: "fixture", reasoning: false, contextWindow: 131072, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: "fixture", packages: [] }));
  writeFileSync(join(agentDir, "auth.json"), "{}");
  const wrapper = join(root, "pi-native");
  writeFileSync(wrapper, `#!/bin/sh\nexport PI_CODING_AGENT_DIR=${shellQuote(agentDir)}\nexport PI_SIGMA_TMP_ROOT=${shellQuote(process.env.PI_SIGMA_TMP_ROOT)}\nexport PI_SIGMA_PI_BIN=${shellQuote(wrapper)}\nexec ${shellQuote(join(homedir(), ".local/bin/pi"))} "$@"\n`, { mode: 0o700 });
  let herdr: Herdr | undefined, tabs: ProbeTabs | undefined, workspaceId: string | undefined, parentTab: string | undefined;
  let parentPid: number | undefined, parentPath: string | undefined;
  const store = new StateStore(root);
  const captureChildren = () => {
    if (!parentPid || !existsSync(tabClaimsDir())) return [];
    const claims = readdirSync(tabClaimsDir()).filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(tabClaimsDir(), name), "utf8")) as TabClaim)
      .filter((claim) => claim.pid === parentPid && claim.paneId?.startsWith(`${workspaceId}:`));
    for (const claim of claims) tabs!.record(claim.tabId, claim.paneId!);
    return claims;
  };
  try {
    const created = await herdrCliAsync(["workspace", "create", "--cwd", root, "--label", `sigma native ${process.pid}`, "--no-focus"]);
    workspaceId = created.workspace.workspace_id; parentTab = created.tab.tab_id;
    herdr = new Herdr({ available: true, socketPath: process.env.HERDR_SOCKET_PATH, workspaceId });
    herdr.adopt(created.root_pane.pane_id, parentTab!); tabs = new ProbeTabs(herdr); tabs.record(parentTab!, created.root_pane.pane_id);
    const pane = created.root_pane.pane_id;
    console.log(`FIXTURE ${root} workspace=${workspaceId}`);
    const reporter = herdrStateIntegration(agentDir); assert.ok(reporter);
    const args = ["--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-mcp", "--model", model,
      "--name", "sigma native fixture", "--session-dir", sessions, "--tools", "subagent,subagent_status",
      "-e", reporter, "-e", join(import.meta.dirname, "../runtime/main.ts"), "-e", join(import.meta.dirname, "fixtures/acceptance-native.ts")];
    // Only this new pane receives the log path; the wrapper propagates private config/claims to its actual children.
    const command = `SIGMA_NATIVE_LOG=${shellQuote(log)} ${paneRunCommand(args, wrapper)}`;
    assert.ok(await herdr.runInPaneUntil(pane, "true")); await herdr.runInPaneAsync(pane, command);
    await until(() => lines(log).some((entry) => entry.phase === "session_start"));
    const start = lines(log).find((entry) => entry.phase === "session_start"); parentPid = start.pid; parentPath = start.parent;
    assert.ok(parentPath && parentPid);
    await until(async () => (await herdr!.getAsync(pane))?.agent_status === "idle");
    await herdr.promptAsync(pane, "SIGMA_NATIVE_PARENT: run the local native abort fixture.");
    await until(() => { if (errors.length) throw new Error(errors.join("\n")); return legs.some((leg) => leg.kind === "child") && legs.some((leg) => leg.kind === "parent-stream"); });
    const claims = captureChildren(); assert.equal(claims.length, 1);
    assert.equal(store.list(parentPath).length, 1);
    await herdrCliAsync(["agent", "send-keys", pane, "esc"]);
    await until(() => lines(log).some((entry) => entry.phase === "agent_settled" && entry.aborted && entry.stopped));
    await until(() => legs.find((leg) => leg.kind === "parent-stream")!.closed);
    pass("real native parent Escape persists the stopped policy and cancels its provider stream");
    const childPane = claims[0].paneId!;
    await herdrCliAsync(["agent", "send-keys", childPane, "esc"]);
    await until(() => legs.find((leg) => leg.kind === "child")!.closed);
    await until(() => lines(parentPath!).some((entry) => customType(entry) === INTERRUPTED_CUSTOM_TYPE));
    const beforeReload = store.list(parentPath)[0]; assert.equal(beforeReload.status, "running"); assert.equal(beforeReload.attempts.length, 1);
    const starts = lines(log).filter((entry) => entry.phase === "session_start").length;
    await herdr.promptAsync(pane, "/reload");
    await until(() => lines(log).filter((entry) => entry.phase === "session_start").length > starts);
    const reloaded = lines(log).filter((entry) => entry.phase === "session_start").at(-1);
    assert.equal(reloaded.parent, parentPath); assert.equal(reloaded.stopped, true);
    assert.equal(store.list(parentPath)[0]?.attempts.length, 1);
    assert.equal(legs.length, 3);
    pass("real parent reload retains the stopped policy and the single interrupted child attempt");
    await herdr.promptAsync(pane, "/sigma-fixture-native-close");
    await until(() => lines(log).some((entry) => entry.phase === "closed_interrupted_child"));
    await until(() => store.list(parentPath)[0]?.status === "cancelled");
    await until(() => lines(parentPath!).some((entry) => customType(entry) === RESULT_CUSTOM_TYPE));
    await sleep(2500);
    const record = store.list(parentPath)[0]; assert.equal(record.attempts.length, 1); assert.equal(record.attempts[0].status, "cancelled");
    assert.equal(legs.length, 3, "no unattended parent turn or sibling provider request after native Escape/reload");
    const notices = lines(parentPath!).filter((entry) => customType(entry) === RESULT_CUSTOM_TYPE);
    assert.equal(notices.length, 1, "reload must not duplicate terminal delivery");
    assert.ok(lines(parentPath!).some((entry) => customType(entry) === INTERRUPTED_CUSTOM_TYPE));
    pass("real child native abort and pane close cancel once; terminal delivery after reload never restarts parent or child");
    writeFileSync(join(root, "result.json"), JSON.stringify({ checks, requests: legs.map((leg) => leg.kind), parentPath, taskId: record.taskId }, null, 2));
  } catch (error) { console.error("NATIVE ACCEPTANCE FAILED", error, "provider errors", errors); throw error; }
  finally {
    captureChildren();
    try {
      if (parentTab) await herdr!.closeTabAsync(parentTab);
      if (parentPid) await until(() => !pidAlive(parentPid!), 10_000);
      await tabs?.cleanup();
      if (parentPath) for (const task of store.list(parentPath)) {
        if (task.scratchRoot && task.attempts.every((attempt) => attempt.finishedAt)) removeTaskScratchRoot(task.scratchRoot);
      }
      if (workspaceId) {
        try { if ((await herdr!.listTabsAsync(workspaceId)).length === 0) await herdrCliAsync(["workspace", "close", workspaceId]); }
        catch (error) { if (!isHerdrNotFoundError(error)) throw error; }
      }
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
    console.log(`EVIDENCE ${root}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => { console.error(error); process.exitCode = 1; });
