/** Real Herdr + Pi TUI acceptance, using a private local-only provider fixture.
 * Only this run's returned workspace/tab identities are ever closed.
 * No daemon restart, user config writes, external API calls or prefix sweeps.
 */
import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import net from "node:net";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Herdr, HerdrSocket, herdrCliAsync, isHerdrNotFoundError } from "../runtime/sigma/herdr.ts";
import { runPaneChild, paneRunCommand, herdrStateIntegration, shellQuote, closeRetainedChildTabsForSessionShutdown } from "../runtime/modules/subagent/pane-runner.ts";
import { ProbeTabs } from "./probe-tabs.ts";
import type { ChildRunOptions } from "../runtime/modules/subagent/types.ts";
import { TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import { StateStore } from "../runtime/modules/subagent/storage.ts";
import { removeTaskScratchRoot } from "../runtime/sigma/path-policy.ts";
import { exerciseRoleAxes } from "./acceptance-role-ui.ts";
import { exerciseSelfReports, SELF_REPORT_BODIES, WITHOUT_DECLARATION } from "./acceptance-self-report.ts";
import { ROLES } from "../runtime/sigma/roles.ts";
import { exerciseFallback } from "./acceptance-fallback.ts";
import { exerciseGuards, type GuardEvidence } from "./acceptance-guards.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  do { if (await check()) return; await sleep(100); } while (Date.now() < deadline);
  throw new Error(`fixture condition did not become true within ${ms}ms`);
}
function lines(file: string): any[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export async function main(): Promise<void> {
  const fixtureBase = join(tmpdir(), "pi-sigma"); mkdirSync(fixtureBase, { recursive: true });
  const root = mkdtempSync(join(fixtureBase, "local-acceptance-"));
  const agentDir = join(root, "agent"); mkdirSync(agentDir);
  const sessions = join(root, "sessions"); mkdirSync(sessions);
  process.env.PI_SIGMA_TMP_ROOT = join(root, "claims");
  process.env.HERDR_BIN_PATH ??= join(homedir(), ".local/bin/herdr");
  process.env.HERDR_SOCKET_PATH ??= join(homedir(), ".config/herdr/herdr.sock");
  const socketPath = process.env.HERDR_SOCKET_PATH;
  const provider = "sigma-local-fixture";
  const model = `${provider}/fixture`;
  const expected = `  \n${"中文🙂 {\"value\":1}\n".repeat(8192)}\n  `;
  const requests: string[] = [];
  let fallbackBrief = "";
  const guardEvidence: GuardEvidence = { sensitive: "", broad: "", narrow: "" };
  // A separate workspace is essential: /tmp/pi-sigma is the task-private
  // scratch namespace, which intentionally refuses another task's reads.
  const guardWorkspace = mkdtempSync(join(tmpdir(), "sigma-guard-workspace-"));
  writeFileSync(join(guardWorkspace, ".env"), "FIXTURE-SECRET-NOT-EXPOSED");
  writeFileSync(join(guardWorkspace, "public-evidence.txt"), "GUARD-PUBLIC-EVIDENCE\n");
  const server = httpServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); assert.ok(["fixture", "fallback-fail", "fallback-pass"].includes(body.model));
      requests.push(String(body.messages.at(-1)?.content));
      const userText = JSON.stringify(body.messages.filter((message: any) => message.role === "user").at(-1)?.content);
      const skipDeclaration = userText?.includes("SIGMA_SELF_REPORT_SKIP");
      const reportRole = skipDeclaration ? undefined : ROLES.find((role) => userText?.includes(`SIGMA_SELF_REPORT_${role}`));
      if (body.model === "fallback-fail" && body.messages.at(-1)?.role === "tool") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "429 fixture quota exceeded" } })); return;
      }
      if (body.model === "fallback-pass") fallbackBrief = userText;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (delta: unknown, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({
        id: "sigma-fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      send({ role: "assistant" });
      if (userText?.includes("SIGMA_GUARD_FIXTURE")) {
        const results = body.messages.filter((message: any) => message.role === "tool");
        const resultFor = (id: string) => results.find((message: any) => message.tool_call_id === id);
        const sensitive = resultFor("guard-sensitive"), broad = resultFor("guard-broad"), narrow = resultFor("guard-narrow");
        const call = !sensitive ? { id: "guard-sensitive", name: "read", args: { path: join(guardWorkspace, ".env") } }
          : !broad ? { id: "guard-broad", name: "grep", args: { path: guardWorkspace, pattern: "GUARD-PUBLIC-EVIDENCE" } }
          : !narrow ? { id: "guard-narrow", name: "grep", args: { path: guardWorkspace, pattern: "GUARD-PUBLIC-EVIDENCE", glob: "public-evidence.txt" } } : undefined;
        if (call) {
          send({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] });
          send({}, "tool_calls");
        } else {
          guardEvidence.sensitive = JSON.stringify(sensitive.content); guardEvidence.broad = JSON.stringify(broad.content); guardEvidence.narrow = JSON.stringify(narrow.content);
          send({ content: "GUARD-DIAGNOSTICS-PRESERVED" }); send({}, "stop");
        }
        res.end("data: [DONE]\n\n"); return;
      }
      if (body.model === "fallback-fail") {
        assert.ok(body.tools?.some((tool: any) => tool.function?.name === "write"));
        send({ tool_calls: [{ index: 0, id: "fallback-write", type: "function", function: { name: "write",
          arguments: JSON.stringify({ path: join(root, "side-effect.txt"), content: "first attempt side effect\n" }) } }] });
        send({}, "tool_calls"); res.end("data: [DONE]\n\n"); return;
      }
      if (reportRole && body.messages.at(-1)?.role !== "tool") {
        assert.ok(body.tools?.some((tool: any) => tool.function?.name === "self_report"));
        send({ tool_calls: [{ index: 0, id: `self-${reportRole}`, type: "function", function: { name: "self_report",
          arguments: JSON.stringify({ delivery: "completed", verification: "not_run" }) } }] });
        send({}, "tool_calls"); res.end("data: [DONE]\n\n"); return;
      }
      if (requests.at(-1)?.includes("SIGMA_ABORT_FIXTURE")) {
        send({ content: "Fixture generation is running; this is not a final report.\n" });
        const deadline = Date.now() + 30_000;
        while (!res.destroyed && Date.now() < deadline) { await sleep(100); send({ content: "." }); }
        if (!res.destroyed) { send({}, "stop"); res.end("data: [DONE]\n\n"); }
        return;
      }
      const output = body.model === "fallback-pass" ? "\nFALLBACK-PRESERVED-SIDE-EFFECT\n"
        : reportRole ? SELF_REPORT_BODIES[reportRole] : skipDeclaration ? WITHOUT_DECLARATION
        : requests.length === 1 ? expected : "\tcontinued report\n\n";
      // Code point boundaries keep the fixture itself from corrupting emoji.
      const points = Array.from(output);
      for (let i = 0; i < points.length && !res.destroyed; i += 1024) {
        send({ content: points.slice(i, i + 1024).join("") });
        await sleep(10);
      }
      send({}, "stop"); res.end("data: [DONE]\n\n");
    } catch (error) { res.destroy(error as Error); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { [provider]: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "fixture-not-a-secret",
    models: ["fixture", "fallback-fail", "fallback-pass"].map((id) => ({ id, input: ["text"], contextWindow: 1048576, maxTokens: 131072, reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
  } } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: "fixture", packages: [], retry: { enabled: false } }));
  writeFileSync(join(agentDir, "auth.json"), "{}");
  const wrapper = join(root, "pi-fixture");
  writeFileSync(wrapper, `#!/bin/sh\nexport PI_CODING_AGENT_DIR=${shellQuote(agentDir)}\nexport PI_SIGMA_TMP_ROOT=${shellQuote(process.env.PI_SIGMA_TMP_ROOT)}\nexec ${shellQuote(join(homedir(), ".local/bin/pi"))} "$@"\n`, { mode: 0o700 });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SIGMA_PI_BIN = wrapper;
  process.env.HERDR_ENV = "1";
  const checks: string[] = [];
  const pass = (name: string) => { checks.push(name); console.log(`PASS ${name}`); };
  let workspaceId: string | undefined;
  let herdr: Herdr | undefined;
  let tabs: ProbeTabs | undefined;
  let client: HerdrSocket | undefined;
  const completedScratchRoots = new Set<string>();
  const connections = new Set<net.Socket>();
  const relay = net.createServer((downstream) => {
    const upstream = net.createConnection(socketPath);
    connections.add(upstream); connections.add(downstream);
    for (const socket of [upstream, downstream]) {
      socket.on("error", () => {});
      socket.on("close", () => { connections.delete(socket); upstream.destroy(); downstream.destroy(); });
    }
    downstream.pipe(upstream).pipe(downstream);
  });
  try {
    const created = await herdrCliAsync(["workspace", "create", "--cwd", root, "--label", `sigma acceptance ${process.pid}`, "--no-focus"]);
    workspaceId = created.workspace.workspace_id;
    process.env.HERDR_WORKSPACE_ID = workspaceId!;
    process.env.HERDR_PANE_ID = created.root_pane.pane_id;
    process.env.HERDR_TAB_ID = created.tab.tab_id;
    herdr = new Herdr({ available: true, socketPath, workspaceId, paneId: created.root_pane.pane_id, tabId: created.tab.tab_id });
    tabs = new ProbeTabs(herdr);
    tabs.record(created.tab.tab_id, created.root_pane.pane_id);
    console.log(`FIXTURE ${root} workspace=${workspaceId}`);

    // A relay cuts only this client's connection, never the daemon or other clients.
    const relayPath = join(root, "relay.sock"); relay.listen(relayPath); await once(relay, "listening");
    client = new HerdrSocket(relayPath);
    await client.connect();
    const eventTab = await herdr.createChildTabAsync({ label: "sigma reconnect fixture", cwd: root });
    tabs.record(eventTab.tab.tab_id, eventTab.pane.pane_id);
    client.watch(eventTab.pane.pane_id, eventTab.tab.tab_id);
    await client.subscribe([{ type: "pane.exited" }]);
    await client.subscribe([{ type: "tab.closed" }]);
    await assert.rejects(client.request("session.snapshot"), (error: any) => error.code === "event_stream_only");
    pass("real subscription updates use a fresh stream; accidental RPC cannot break the subscription");
    const recovered = once(client, "reconnected");
    for (const socket of connections) socket.destroy();
    let recoveryDeadline: NodeJS.Timeout | undefined;
    try { await Promise.race([recovered, new Promise<never>((_resolve, reject) => {
      recoveryDeadline = setTimeout(() => reject(new Error("socket recovery timed out")), 15_000);
    })]); } finally { clearTimeout(recoveryDeadline); }
    // Herdr changes a subscribed connection into an event-only stream. Reads
    // use an independent RPC connection, as the production CLI polling does.
    const readClient = new HerdrSocket(relayPath);
    try { assert.ok(await readClient.request("session.snapshot")); } finally { readClient.close(); }
    const closed = new Promise<void>((resolve) => client!.on("tab_closed", (data) => { if (data.tab_id === eventTab.tab.tab_id) resolve(); }));
    await herdr.closeTabAsync(eventTab.tab.tab_id);
    await Promise.race([closed, sleep(5000).then(() => { throw new Error("restored subscription did not deliver known tab close"); })]);
    pass("real socket reconnect restores subscriptions; independent authoritative reads remain available");

    const parent = join(root, "parent.jsonl"); writeFileSync(parent, "{}\n");
    const options: ChildRunOptions = {
      role: "explorer", taskId: randomUUID(), sessionId: randomUUID(), name: "sigma local acceptance",
      prompt: "Return the local fixture report. Do not use tools.", cwd: root, workspaceRoot: root, scratchRoot: root,
      parentSessionPath: parent, sessionDir: sessions, model, timeoutSeconds: 90, signal: new AbortController().signal,
      onProgress: (update) => { if (!update.transient) console.log(`PHASE ${update.phase}`); },
    };
    const result = await runPaneChild(options);
    assert.equal(result.exitCode, 0, `${result.error}\n${result.stderr}`);
    assert.equal(hash(result.report), hash(expected), "report must preserve all whitespace and Unicode");
    const transcript = lines(result.sessionPath!);
    assert.ok(transcript.length > 2);
    assert.equal(transcript.filter((entry) => entry.type === "message" && entry.message?.role === "user").length, 1);
    const last = transcript.filter((entry) => entry.message?.role === "assistant").at(-1);
    assert.equal(hash(last.message.content.filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n")), hash(expected));
    pass(`real Pi TUI report ${Buffer.byteLength(expected)} bytes round-trips through complete JSONL without trimming`);
    const resumed = await runPaneChild({ ...options, sessionId: options.sessionId, resumeSessionPath: result.sessionPath,
      prompt: "Continue the same session with the next fixture report." });
    assert.equal(resumed.exitCode, 0, `${resumed.error}\n${resumed.stderr}`);
    assert.equal(resumed.sessionPath, result.sessionPath);
    assert.equal(resumed.report, "\tcontinued report\n\n");
    assert.equal(lines(resumed.sessionPath!).filter((entry) => entry.message?.role === "user").length, 2);
    pass("real Pi TUI resume uses the same transcript with exactly one new user message");

    const dialogLog = join(root, "dialogs.jsonl");
    const dialog = await herdr.createChildTabAsync({ label: "sigma widget fixtures", cwd: root, env: { SIGMA_DIALOG_LOG: dialogLog } });
    tabs.record(dialog.tab.tab_id, dialog.pane.pane_id);
    const reporter = herdrStateIntegration(agentDir); assert.ok(reporter);
    const args = ["--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-mcp", "--model", model,
      "--session-dir", sessions, "--session-id", randomUUID(), "-e", reporter,
      "-e", join(import.meta.dirname, "../runtime/child/blocked-bridge.ts"), "-e", join(import.meta.dirname, "fixtures/acceptance-dialogs.ts")];
    assert.ok(await herdr.runInPaneUntil(dialog.pane.pane_id, "true"));
    // A long-running TUI must never be the shell-marker retry command: a retry
    // would type another launch line (and Enter) into its active dialog.
    await herdr.runInPaneAsync(dialog.pane.pane_id, paneRunCommand(args, wrapper));
    for (const kind of ["confirm", "select", "input", "editor", "custom"]) {
      await until(async () => {
        const state = await herdr!.getAsync(dialog.pane.pane_id);
        return String(state?.state_labels?.blocked ?? "").startsWith(`sigma:prompt ${kind} `);
      });
      const start = lines(dialogLog).find((entry) => entry.type === "ui_prompt_start" && entry.kind === kind);
      assert.ok(start, `${kind} must emit a real SDK prompt event`);
      // Only the known fixture dialog receives Escape. No real permission is approved.
      await herdrCliAsync(["agent", "send-keys", dialog.pane.pane_id, "esc"]);
      await until(() => lines(dialogLog).some((entry) => entry.phase === "closed" && entry.kind === kind));
      const answer = lines(dialogLog).find((entry) => entry.phase === "closed" && entry.kind === kind);
      assert.equal(answer.result, kind === "confirm" ? false : kind === "custom" ? "cancelled" : null,
        "fixture must be cancelled, never accidentally accepted by a shell-marker retry");
      pass(`real ${kind} widget emits the child-owned waiting label and closes on fixture Escape`);
    }
    await until(() => lines(dialogLog).some((entry) => entry.phase === "complete"));
    assert.equal(lines(dialogLog).filter((entry) => entry.type === "ui_prompt_start").length, 5);
    assert.equal(lines(dialogLog).filter((entry) => entry.type === "ui_prompt_end").length, 5);
    assert.equal(requests.length, 2, "widgets must not call any model");

    // Actual settings TUI and actual Pi reload/new/resume/fork. The fixture
    // registers the production settings command without starting a parent task
    // supervisor (which would run global orphan sweeps outside this fixture).
    const parentLog = join(root, "parent-ui.jsonl");
    const livePath = join(sessions, "live-large.jsonl"), liveTaskFile = join(root, "live-task.json");
    const liveId = randomUUID();
    writeFileSync(livePath, JSON.stringify({ type: "session", id: liveId }) + "\n"
      + JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }] } }) + "\n"
      + JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "SIGMA-LIVE-LATEST 中文🙂" }] } }) + "\n");
    writeFileSync(liveTaskFile, JSON.stringify({ taskId: liveId, role: "explorer", status: "completed", taskTitle: "local live fixture",
      model, prompt: "SIGMA-LIVE-PARENT-PROMPT", updatedAt: new Date().toISOString(), attemptNumber: 1, reconciled: true,
      childSessionPath: livePath, attempts: [{ attemptId: liveId, sessionId: liveId, sessionPath: livePath }] }));
    const parentPane = await herdr.createChildTabAsync({ label: "sigma parent UI fixture", cwd: root,
      env: { SIGMA_PARENT_LOG: parentLog, SIGMA_PARENT_SESSIONS: sessions, SIGMA_LIVE_TASK_FILE: liveTaskFile } });
    tabs.record(parentPane.tab.tab_id, parentPane.pane.pane_id);
    const parentArgs = ["--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-mcp", "--model", model,
      "--session-dir", sessions, "--session-id", randomUUID(), "-e", reporter,
      "-e", join(import.meta.dirname, "fixtures/acceptance-parent.ts")];
    assert.ok(await herdr.runInPaneUntil(parentPane.pane.pane_id, "true"));
    await herdr.runInPaneAsync(parentPane.pane.pane_id, paneRunCommand(parentArgs, wrapper));
    await until(() => lines(parentLog).some((entry) => entry.phase === "session_start"));
    await until(async () => (await herdr!.getAsync(parentPane.pane.pane_id))?.agent_status === "idle");
    const command = async (text: string) => { await herdr!.promptAsync(parentPane.pane.pane_id, text); };
    const key = async (value: string) => { await herdrCliAsync(["agent", "send-keys", parentPane.pane.pane_id, value]); await sleep(120); };
    const screen = () => herdr!.readPaneAsync(parentPane.pane.pane_id, 40, "visible");
    const inspect = async () => {
      const count = lines(parentLog).filter((entry) => entry.phase === "inspect").length;
      await command("/sigma-fixture-inspect");
      await until(() => lines(parentLog).filter((entry) => entry.phase === "inspect").length > count);
      return lines(parentLog).filter((entry) => entry.phase === "inspect").at(-1);
    };
    await command("/pi-sigma");
    await until(async () => /Pi Sigma/.test(await screen()));
    const configPath = join(agentDir, "pi-sigma.json");
    const globalBefore = existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined;
    await key("down"); await key("down"); await key("enter");
    await until(async () => /provider:/.test(await screen()));
    for (const char of model) await key(char);
    await key("enter");
    await key("esc");
    const original = await inspect();
    assert.equal(original.roles.explorer.model, model);
    assert.equal(existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined, globalBefore, "temporary UI edits must not change global config");
    pass("real role settings UI edits this session's model without writing persistent defaults");
    await exerciseRoleAxes({ command, key, screen, inspect, until, model, configPath, pass });
    await command("/sigma-fixture-live");
    await until(async () => /SIGMA-LIVE-LATEST/.test(await screen()));
    assert.match(await screen(), /limited to the last 2 MiB/);
    await key("p"); await until(async () => /SIGMA-LIVE-PARENT-PROMPT/.test(await screen()));
    await key("p"); await until(async () => /SIGMA-LIVE-LATEST/.test(await screen()));
    await key("esc");
    await until(() => lines(parentLog).some((entry) => entry.phase === "live_closed"));
    assert.equal(requests.length, 2, "live display and settings interactions must not call a model");
    pass("real live TUI asynchronously displays a bounded giant-file tail and handles prompt toggle and close");
    // Flush the in-memory entry via a genuine local-model user/assistant turn.
    await command("Persist this local fixture session. Do not use tools.");
    await until(() => lines(parentLog).some((entry) => entry.phase === "agent_end"));
    const durable = await inspect(); assert.ok(durable.sessionPath && existsSync(durable.sessionPath));
    const starts = lines(parentLog).filter((entry) => entry.phase === "session_start").length;
    await command("/reload");
    await until(() => lines(parentLog).filter((entry) => entry.phase === "session_start").length > starts);
    const reloaded = await inspect();
    assert.equal(reloaded.sessionId, original.sessionId); assert.equal(reloaded.roles.explorer.model, model);
    pass("real Pi reload preserves the session-owned role override");
    await command("/sigma-fixture-new");
    await until(() => lines(parentLog).some((entry) => entry.phase === "new"));
    const fresh = await inspect();
    assert.notEqual(fresh.sessionId, original.sessionId); assert.deepEqual(fresh.roles, {});
    await command(`/sigma-fixture-resume ${durable.sessionPath}`);
    await until(() => lines(parentLog).some((entry) => entry.phase === "resumed"));
    const restored = await inspect();
    assert.equal(restored.sessionId, original.sessionId); assert.equal(restored.roles.explorer.model, model);
    await command("/sigma-fixture-fork");
    await until(() => lines(parentLog).some((entry) => entry.phase === "forked"));
    const forked = await inspect();
    assert.notEqual(forked.sessionId, original.sessionId); assert.deepEqual(forked.roles, {});
    assert.equal(requests.length, 3, "only the explicit local fixture bootstrap may call a model");
    pass("real new/fork sessions do not inherit temporary roles; restoring the original session does");

    // Production TaskManager + production runner + real streaming Pi process.
    // A cancelled attempt must not silently turn into a new sibling/provider call.
    const managerParent = join(root, "manager-parent.jsonl"); writeFileSync(managerParent, "{}\n");
    const managerOptions = { parentSessionPath: managerParent, parentCwd: root, sessionDir: sessions,
      store: new StateStore(join(root, "manager-state")), runChild: runPaneChild };
    const manager = new TaskManager(managerOptions);
    const ownedTaskIds = new Set<string>();
    let cancelledTaskId: string | undefined;
    try {
      const spawned = manager.spawn({ role: "explorer", task: "SIGMA_ABORT_FIXTURE: keep streaming until this local acceptance run cancels you. Do not use tools.",
        workspaceRoot: root, model, timeoutSeconds: 60 }, { allowedReadRoots: [root], allowedWriteRoots: [] });
      cancelledTaskId = spawned.task.taskId;
      ownedTaskIds.add(cancelledTaskId);
      await until(() => requests.length === 4);
      const terminal = manager.awaitTerminal(cancelledTaskId, AbortSignal.timeout(20_000));
      assert.equal(await manager.cancel(cancelledTaskId, "local acceptance cancellation"), true);
      const cancelled = await terminal;
      assert.equal(cancelled?.task.status, "cancelled");
      assert.equal(cancelled?.task.attempts.length, 1);
      assert.equal(cancelled?.task.attempts[0]?.status, "cancelled", "wait for actual runner teardown, not just the cancel marker");
      await sleep(2000);
      assert.equal(requests.length, 4, "cancel must not issue a second provider call");
      assert.equal(manager.get(cancelledTaskId)?.attempts.length, 1, "cancel must not restart the child");
      pass("real streaming child cancellation settles once without a sibling attempt or provider restart");
      await exerciseGuards({ manager, model, root: guardWorkspace, ownTask: (id) => { ownedTaskIds.add(id); }, evidence: () => guardEvidence, pass });
      await exerciseFallback({ manager, provider, root, ownTask: (id) => { ownedTaskIds.add(id); }, fallbackBrief: () => fallbackBrief, pass });
      await exerciseSelfReports({ manager, managerOptions, model, root, ownTask: (id) => { ownedTaskIds.add(id); }, pass });
      assert.equal(requests.length, 18, "guard, fallback and self-report fixtures must not create unexpected provider calls");
    } finally {
      await manager.cancelAll("local acceptance cleanup");
      manager.releaseOwnership();
      for (const taskId of ownedTaskIds) {
        const task = manager.get(taskId), scratch = task?.scratchRoot;
        if (scratch && task.attempts.every((attempt) => attempt.finishedAt)) completedScratchRoots.add(scratch);
      }
    }
    writeFileSync(join(root, "result.json"), JSON.stringify({ checks, bytes: Buffer.byteLength(expected), sha256: hash(expected), requests: requests.length }, null, 2));
  } catch (error) {
    console.error("ACCEPTANCE FAILED", error);
    throw error;
  } finally {
    client?.close();
    for (const socket of connections) socket.destroy();
    if (relay.listening) await new Promise<void>((resolve) => relay.close(() => resolve()));
    await closeRetainedChildTabsForSessionShutdown("quit");
    let surfacesClosed = false;
    try { await tabs?.cleanup(); surfacesClosed = true; }
    finally {
      if (surfacesClosed) for (const scratch of completedScratchRoots) removeTaskScratchRoot(scratch);
      if (surfacesClosed) rmSync(guardWorkspace, { recursive: true, force: true });
      if (workspaceId) {
        // Do not close a workspace if a human added anything during the probe.
        try {
          const remaining = await herdr!.listTabsAsync(workspaceId);
          if (remaining.length === 0) await herdrCliAsync(["workspace", "close", workspaceId]);
          else console.error(`fixture workspace ${workspaceId} retained: unrecorded tabs exist`);
        } catch (error) { if (!isHerdrNotFoundError(error)) console.error("fixture cleanup", error); }
      }
      server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    console.log(`EVIDENCE ${root}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
