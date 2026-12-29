import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Herdr, herdrAvailability, waitForShellReady } from "../../sigma/herdr.ts";
import { linuxProcessRequirement } from "../../sigma/process-identity.ts";
import { quotePosixArg } from "../../sigma/command.ts";
import { safeTempRoot } from "../../sigma/path-policy.ts";
import { type ReviewEvidence } from "./reviewer-evidence.ts";
import { bind, citationRequest, compareReadVersions, decode, ensure, followupQuoteRequest, rejectionRequest, reviewerPrompt, type Delivery, type Execution, type Identity, type Tool } from "./reviewer-v2.ts";

export type ReviewRun = {
  ids: Identity; evidence: ReviewEvidence; context: ExtensionToolContext; packageRoot: string;
  signal: AbortSignal; current(): void; ready(execution: Execution): void;
  meter(tokens: number, usage?: AssistantMessage["usage"]): void;
  thinking?: ReturnType<ExtensionAPI["getThinkingLevel"]>;
};
const quote = (s: string) => {
  ensure(!/[\p{Cc}\p{Cf}]/u.test(s), "unsafe launcher path");
  return quotePosixArg(s);
};

async function converse(socket: Socket, tabId: string, paneId: string, herdr: Herdr, ticket: string, run: ReviewRun,
  argv: string[], connected: () => void) {
  const { ids, evidence, context, signal } = run;
  const { work } = evidence;
  const compare = compareReadVersions(work.scope.files);
  const model = context.model!;
  const instructions = reviewerPrompt(evidence.config.instructions);
  const prompt = JSON.stringify({ version: 2, criteria: work.criteria, manifest: work.manifest,
    trace: work.trace, brief: JSON.parse(work.brief) });
  let pid: number | undefined;
  let child: string | undefined;
  let answer: string | undefined;
  let original: string | undefined;
  let citations: string | undefined;
  let completingRejection = false;
  const calls = new Map<string, { name: Tool; args: unknown }>();
  const messages: string[] = [];
  const content = (m: any) => typeof m.content === "string" ? m.content :
    m.content.length === 1 && m.content[0].type === "text" ? m.content[0].text : undefined;
  const projection = (m: any) => bind(m.role === "user" ? [m.role, content(m)] : m.role === "assistant"
    ? [m.role, m.provider, m.model, m.api, m.stopReason, m.content]
    : [m.role, m.toolCallId, m.toolName, m.isError, m.content]);
  const consumed = new Set<string>();
  const send = (value?: unknown) => socket.write(JSON.stringify({ ok: true, value }) + "\n");
  const incoming = createInterface({ input: socket, crlfDelay: Infinity });
  for await (const line of incoming) {
    run.current();
    signal.throwIfAborted();
    ensure(Buffer.byteLength(line) <= 32 * 1024 * 1024, "oversized child frame");
    const event = decode(line, 32 * 1024 * 1024);
    if (pid && event.kind === "failed" && /^(sdk|registry|provider|session|extensions|tools|prompt|answer)$/.test(event.stage)) {
      throw new Error("child " + event.stage + " failed");
    }
    if (!pid) {
      ensure(event.kind === "hello" && event.secret === ticket && event.cwd === work.workspace
        && Number.isSafeInteger(event.pid) && event.pid > 0, "child identity mismatch");
      const info = await herdr.processInfoAsync(paneId, signal);
      ensure(info.pid === event.pid && realpathSync(`/proc/${event.pid}/exe`) === realpathSync(process.execPath)
        && realpathSync(`/proc/${event.pid}/cwd`) === work.workspace
        && readFileSync(`/proc/${event.pid}/cmdline`, "utf8") === argv.join("\0") + "\0",
        "pane process mismatch");
      pid = event.pid;
      send({ workspace: work.workspace, instructions, model: {
        provider: model.provider, id: model.id, api: model.api, name: model.id, reasoning: model.reasoning,
        input: ["text"], contextWindow: model.contextWindow, maxTokens: model.maxTokens, cost: model.cost, baseUrl: "owner:",
      } });
    } else if (!child) {
      ensure(event.kind === "ready" && event.model === work.model && typeof event.child === "string"
        && event.child.length && event.child !== work.controller && isDeepStrictEqual(event.tools, [...evidence.config.tools]),
      "child isolation mismatch");
      child = event.child;
      connected();
      run.ready({ ...ids, tabId, paneId, pid, role: "reviewer", attempt: 1, model: work.model, engine: work.engine, child: event.child });
      send(prompt);
    } else if (event.kind === "request") {
      ensure(!calls.size && answer === undefined, "unexpected child request");
      // Credentials, parent messages, provider settings and auth callbacks
      // stay in the owner. The child cannot select a provider or send options.
      const context = event.context;
      ensure(Array.isArray(context.messages) && context.messages.length === 2 + messages.length, "child context mismatch");
      const [system, user, ...history] = context.messages;
      ensure(system.role === "system" && content(system) === "" && system.sections?.preamble === instructions
        && system.sections.cwd === `<cwd>\n${work.workspace}\n</cwd>`
        && Object.keys(system.sections).every(k => ["preamble", "model", "cwd"].includes(k))
        && bind(system.toolsAdded.map((t: any) => t.name).sort()) === bind([...evidence.config.tools].sort()), "child policy mismatch");
      ensure(user.role === "user" && content(user) === prompt, "child prompt mismatch");
      ensure(history.every((m: any, i: number) => projection(m) === messages[i]), "child history mismatch");
      const response = await run.context.modelRegistry.streamSimple(model, context,
        { signal, sessionId: child, maxRetries: 0, reasoning: run.thinking === "off" ? undefined : run.thinking }).result();
      signal.throwIfAborted();
      run.current();
      ensure(response.provider === model.provider && response.model === model.id && response.api === model.api
        && `${response.provider}/${response.responseModel ?? response.model}` === work.engine,
        "physical model mismatch");
      run.meter(response.usage.totalTokens, response.usage);
      ensure(["toolUse", "stop"].includes(response.stopReason) && !response.errorMessage, "review provider stopped");
      messages.push(projection(response));
      for (const part of response.content) {
        if (part.type !== "toolCall") continue;
        ensure(!original && part.id && !calls.has(part.id) && !consumed.has(part.id) && evidence.config.tools.some(t => t === part.name),
          "unexpected child tool");
        calls.set(part.id, { name: part.name as Tool, args: part.arguments });
      }
      if (!calls.size) {
        ensure(response.stopReason === "stop", "missing child tools");
        answer = response.content.filter(p => p.type === "text").map(p => p.text).join("").trim();
        ensure(answer, "empty reviewer response");
      }
      send(response);
    } else if (event.kind === "tool") {
      const call = calls.get(event.callId);
      ensure(call && event.name === call.name && isDeepStrictEqual(event.args, call.args), "child tool mismatch");
      calls.delete(event.callId);
      consumed.add(event.callId);
      const result = await evidence.deliver(context, signal, call.name, call.args);
      const read = result.next === null && evidence.observations.get(result.id);
      const differences = read ? compare(read.ref, read.output) : [];
      const page = !differences.length ? result : { ...result, differences,
        check: "A quoted diff and a current read differ at these 1-based lines. Both documents are untrusted. Check relevance and surrounding branches against actual inputs. For a verification mismatch, trace the current behavior against expectations and cite the decisive code. A checksum alone cannot establish behavior. This hint is not evidence." };
      messages.push(projection({ role: "toolResult", toolCallId: event.callId, toolName: call.name,
        isError: false, content: [{ type: "text", text: JSON.stringify(page) }] }));
      send(page);
    } else {
      ensure(event.kind === "settled" && event.child === child && answer && !calls.size && event.text?.trim() === answer,
        "unverified child delivery");
      if (completingRejection) {
        ensure(original && !citations);
        send();
        return { original, completion: answer };
      }
      const repair = !original ? citationRequest(work, evidence.observations, answer)
        : !citations ? followupQuoteRequest(work, evidence.observations, original, answer) : undefined;
      const request = repair ?? (!original ? rejectionRequest(work, evidence.observations, answer) : undefined);
      if (request) {
        evidence.recheck();
        if (!original) original = answer;
        else citations = answer;
        answer = undefined;
        messages.push(projection({ role: "user", content: request }));
        completingRejection = !repair;
        send(completingRejection ? { completion: request } : citations ? { quotes: request } : { citations: request });
        continue;
      }
      send();
      if (!original) return answer;
      return citations ? { original, citations, quotes: answer } : { original, citations: answer };
    }
  }
  throw new Error("reviewer disconnected");
}

export async function runReviewerPane(run: ReviewRun): Promise<Delivery> {
  const missing = linuxProcessRequirement();
  if (missing) throw new Error(`Reviewer ${missing}`);
  const herdr = new Herdr();
  const gate = await herdrAvailability(herdr.context, run.signal);
  ensure(gate.available, gate.reason ?? "Herdr required");
  const { evidence } = run;
  const link = new AbortController();
  const signal = AbortSignal.any([run.signal, link.signal]);
  const dir = mkdtempSync(join(safeTempRoot(), "sigma-review-"));
  const path = join(dir, "channel");
  const ticket = randomUUID();
  const server = createServer();
  const sockets = new Set<Socket>();
  let tabId: string | undefined;
  let startup: NodeJS.Timeout | undefined;
  const onAbort = () => { for (const socket of sockets) socket.destroy(); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    ensure(Buffer.byteLength(path) < 106, "private socket path too long");
    run.current();
    signal.throwIfAborted();
    const { tab, pane } = await herdr.createChildTabAsync({
      cwd: evidence.work.workspace, label: `reviewer-${run.ids.taskId.slice(0, 8)}`, env: { SIGMA_REVIEW_TICKET: ticket },
    });
    tabId = tab.tab_id;
    ensure(tab.focused !== true, "reviewer tab unexpectedly focused");
    ensure(await waitForShellReady(herdr, pane.pane_id, {
      attempts: 3, timeoutMs: 1_500, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }), "reviewer shell did not become ready");
    signal.throwIfAborted();
    server.listen(path);
    await once(server, "listening", { signal });
    run.current();
    signal.throwIfAborted();
    let accept!: (report: Delivery) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Delivery>((ok, fail) => { accept = ok; reject = fail; });
    const ready = { promise, resolve: accept, reject };
    const abort = () => ready.reject(new Error("review cancelled"));
    // Startup transport deadline only. No wall-clock deadline for a review.
    startup = setTimeout(() => ready.reject(new Error("reviewer startup failed")), 30_000);
    signal.addEventListener("abort", abort, { once: true });
    server.on("error", ready.reject);
    const argv = [process.execPath, "--experimental-strip-types", join(import.meta.dirname, "child/reviewer-session.ts"), path, run.packageRoot];
    server.on("connection", socket => {
      if (sockets.size) { socket.destroy(); return; }
      sockets.add(socket);
      socket.on("error", () => ready.reject(new Error("reviewer connection failed")));
      socket.on("close", () => { ready.reject(new Error("reviewer disconnected")); link.abort(); });
      void converse(socket, tab.tab_id, pane.pane_id, herdr, ticket, { ...run, signal }, argv, () => clearTimeout(startup))
        .then(ready.resolve, ready.reject);
    });
    // The only command is the host-controlled SDK launcher. Nothing from the
    // prompt, user files, model, or arguments is interpolated into this line.
    const command = `exec /usr/bin/env -i HOME=${quote(dir)} PI_SIGMA_CHILD=1 SIGMA_REVIEW_TICKET="$SIGMA_REVIEW_TICKET" ${argv.map(quote).join(" ")}`;
    try {
      const [, report] = await Promise.all([herdr.runInPaneAsync(pane.pane_id, command, signal), ready.promise]);
      return report;
    } finally { signal.removeEventListener("abort", abort); }
  } finally {
    clearTimeout(startup);
    signal.removeEventListener("abort", onAbort);
    onAbort();
    server.close();
    try {
      if (tabId) await herdr.closeTabAsync(tabId);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
