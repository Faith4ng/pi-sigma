// Launched directly by the owned Herdr tab with an empty environment except
// private HOME and a one-use socket. No cli, shell tools or project discovery.
import { createConnection, type Socket } from "node:net";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { ensure } from "../reviewer-v2.ts";

let stage = "connection";
let connection: Socket | undefined;
async function run() {
  const [endpoint, packageRoot] = process.argv.slice(2);
  const secret = process.env.SIGMA_REVIEW_TICKET;
  ensure(secret && endpoint && packageRoot);
  delete process.env.SIGMA_REVIEW_TICKET;
  const socket = createConnection(endpoint);
  connection = socket;
  let done = false;
  socket.on("close", () => { if (!done) process.exit(1); });
  const lines = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let tail = Promise.resolve();
  function send(kind: string, data: object): Promise<any> {
    const answer = tail.then(async () => {
      socket.write(JSON.stringify({ kind, ...data }) + "\n");
      const line = await lines.next();
      ensure(!line.done);
      const packet = JSON.parse(line.value);
      ensure(packet.ok);
      return packet.value;
    });
    tail = answer.then(() => {}, () => {});
    return answer;
  }
  const init = await send("hello", { secret, pid: process.pid, cwd: process.cwd() });
  stage = "sdk";
  const entry = join(packageRoot, "dist/index.js");
  const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(pathToFileURL(entry).href);
  // The managed 1.11.0 release is ESM only. Never resolve modules in the project.
  const ai = join(packageRoot, "../pi-ai/dist/index.js");
  const { Type } = await import(pathToFileURL(createRequire(entry).resolve("typebox")).href);
  const { createProvider, createAssistantMessageEventStream } = await import(pathToFileURL(ai).href);
  ensure(sdk.VERSION === "1.11.0" && sdk.getPackageDir() === packageRoot && init.workspace === process.cwd());
  stage = "registry";
  const manager = sdk.SessionManager.inMemory(init.workspace);
  const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false,
    modelsPath: null, authPath: join(process.env.HOME!, "auth.json") });
  ensure("dispose" in runtime && typeof runtime.dispose === "function", "reviewer runtime cannot be disposed");
  const model = init.model;
  // The parent owns the exact physical model and authentication. Only the
  // child's independent SDK-projected messages cross the private channel.
  function relay(selected: any, context: any) {
    ensure(selected.id === model.id && selected.provider === model.provider && selected.api === model.api);
    const events = createAssistantMessageEventStream();
    void send("request", { context }).then(message => {
      events.push({ type: "start", partial: { ...message, content: [] } });
      events.push({ type: "done", reason: message.stopReason, message });
      events.end();
    }).catch(() => socket.destroy());
    return events;
  }
  stage = "provider";
  runtime.registerNativeProvider(createProvider({
    id: model.provider, auth: { apiKey: { name: "owner", resolve: async () => ({ auth: {} }) } },
    models: [model], api: { stream: relay, streamSimple: relay },
  }));
  const loader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => init.instructions, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  };
  const tools = ["read", "grep", "find", "ls"];
  const descriptions = [
    "Read one exact relative manifest/dependency path. Omit offset on first read. Continue only at the returned byte offset next until null.",
    "Optional literal search in one granted file. Letters, digits, underscore and spaces only. No punctuation. Prefer existing read results.",
    "Find an exact file name in one granted leaf directory.",
    "List one granted leaf directory with all members authorized.",
  ];
  const customTools = tools.map((name, index) => ({
    name, label: name, description: descriptions[index], executionMode: "sequential" as const,
    parameters: Type.Object({ path: Type.String({ description: "Exact granted relative path, no ./ prefix or absolute path" }),
      ...(name === "read" ? { offset: Type.Optional(Type.Integer({ minimum: 0, description: "Omit initially. Use only a previous next value (UTF-8 bytes, not lines)." })) }
      : name === "ls" ? {} : { pattern: Type.String() }) }, { additionalProperties: false }),
    async execute(callId: string, args: unknown) {
      const result = await send("tool", { callId, name, args });
      process.stdout.write(`reviewer · ${name} · ${result.id} · ${result.offset}\n`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: {} };
    },
  }));
  stage = "session";
  const { session, modelFallbackMessage, extensionsResult } = await sdk.createAgentSession({
    modelRuntime: runtime, model, thinkingLevel: "off", cwd: init.workspace, agentDir: process.env.HOME,
    sessionManager: manager, resourceLoader: loader, tools, customTools,
    settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
  });
  try {
    stage = "extensions";
    ensure(!modelFallbackMessage && !extensionsResult.extensions.length && !extensionsResult.errors.length);
    const check = () => {
      const active = session.getActiveToolNames();
      const sources = session.getAllTools();
      ensure(session.model?.provider === model.provider && session.model?.id === model.id && session.model?.api === model.api
        && manager.getCwd() === init.workspace && session.sessionId === manager.getSessionId()
        && active.length === tools.length && sources.length === tools.length && tools.every(name =>
          active.includes(name) && sources.some(t => t.name === name && t.sourceInfo.path === `<sdk:${name}>`)));
    };
    stage = "tools";
    check();
    ensure(!session.messages.length);
    const prompt = await send("ready", { child: session.sessionId, tools, model: `${model.provider}/${model.id}` });
    process.stdout.write("Pi Sigma · reviewer · independent read-only session\n");
    stage = "prompt";
    const submit = async (input: string) => {
      await session.prompt(input, { expandPromptTemplates: false });
      stage = "answer";
      check();
      const last = session.messages.at(-1);
      ensure(last?.role === "assistant" && last.stopReason === "stop" && last.model === model.id && last.provider === model.provider);
      return send("settled", { child: session.sessionId, text: session.getLastAssistantText() });
    };
    const next = await submit(prompt);
    if (next?.completion) {
      ensure(typeof next.completion === "string");
      ensure(!await submit(next.completion));
    } else if (next) {
      ensure(typeof next.citations === "string");
      const remaining = await submit(next.citations);
      if (remaining) {
        ensure(typeof remaining.quotes === "string");
        ensure(!await submit(remaining.quotes));
      }
    }
    done = true;
  } finally {
    session.dispose();
    await runtime.dispose();
    if (done) socket.end();
  }
}
run().catch(() => {
  // No provider errors, evidence, socket paths or credentials on the terminal.
  process.stderr.write("Pi Sigma reviewer stopped before verified delivery.\n");
  if (connection?.writable) connection.end(JSON.stringify({ kind: "failed", stage }) + "\n", () => process.exit(1));
  else process.exit(1);
});
