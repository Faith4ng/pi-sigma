import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createAssistantMessageEventStream, Type, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, createMcpExtension, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager,
  type LoadedMcpConfig, type McpTransportFactory,
} from "@earendil-works/pi-coding-agent";
import { createWebSearchTool } from "../../runtime/modules/subagent/child/librarian-tools.ts";
import { createExaRestSearch, EXA_REST_BACKEND } from "../../runtime/modules/subagent/librarian-exa-search.ts";
import { registerExaRestSearchTool } from "../../runtime/modules/subagent/librarian-exa-tool.ts";
import { createLibrarianSearchDispatch, EXA_REST_TOOL_NAME } from "../../runtime/modules/subagent/librarian-search-dispatch.ts";
import { LIBRARIAN_SEARCH_GRANT_ENV, openLibrarianSearchBridge, type LibrarianSearchDispatch } from "../../runtime/modules/subagent/librarian-search-bridge.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { tempDir, test } from "../temp-dir.ts";

isolateAgentDir();

const childToolCall = "librarian-fixture-spawn";
const nativeName = "mcp__exa__web_search_exa";
const searchQuery = "official Node.js process environment variables documentation";
const fixtureConfig = (url: string): LoadedMcpConfig => ({ errors: [], autoEnableCodemode: false, servers: [{
  name: "exa", source: "sdk-test", config: { url, exposure: "deferred" },
}] });

type Transport = ReturnType<McpTransportFactory>;
function fixtureTransport(onSearch: (args: unknown) => void): Transport {
  let receive: Parameters<Transport["onMessage"]>[0] | undefined;
  return {
    async start() {},
    async close() { receive = undefined; },
    onMessage(listener) { receive = listener; return () => { receive = undefined; }; },
    onClose: () => () => {},
    onError: () => () => {},
    async send(message) {
      if (!("method" in message) || !("id" in message)) return;
      let result: object;
      switch (message.method) {
        case "initialize":
          result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
          break;
        case "tools/list":
          result = { tools: [{ name: "web_search_exa", description: "fixture search", inputSchema: {
            type: "object", required: ["query", "objective"],
            properties: { query: { type: "string" }, objective: { type: "string" }, numResults: { type: "integer" } },
          } }] };
          break;
        case "tools/call": {
          const params = message.params as Record<string, unknown> | undefined;
          onSearch({ name: params?.name, arguments: params?.arguments });
          result = { content: [{ type: "text", text: "Official page: https://nodejs.org/api/process.html" }] };
          break;
        }
        default:
          throw new Error(`Unexpected fixture MCP request: ${message.method}`);
      }
      const id = message.id;
      queueMicrotask(() => receive?.({ jsonrpc: "2.0", id, result }));
    },
  };
}

async function startFixture(t: TestContext, options: { live?: boolean; rest?: boolean } = {}) {
  const cwd = tempDir("sigma-mcp-sdk-");
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.inMemory();
  const scope = new AbortController();
  let dispatch: LibrarianSearchDispatch | undefined;
  let block = false;
  let resultHooks = 0;
  const checkingCallIds: (string | undefined)[] = [];
  const calls: unknown[] = [];
  const backendTool = options.rest ? EXA_REST_TOOL_NAME : nativeName;
  const mcp = createMcpExtension({
    loadConfig: () => fixtureConfig(options.live ? "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa" : "https://example.test/mcp"),
    ...(options.live ? {} : { createTransport: () => fixtureTransport((args) => calls.push(args)) }),
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: options.rest ? [] : ["builtin:mcp"],
    extensionFactories: [...(options.rest ? [] : [{ name: "mcp", builtin: true, factory: mcp }]), (pi) => {
      // Script a dispatch and its final reply using Pi's regular tool loop.
      // There is no external model request or credential involved.
      pi.registerProvider("sigma-fixture", {
        api: "sigma-fixture-api", baseUrl: "https://example.test", apiKey: "fixture",
        models: [{ id: "dispatch", name: "Dispatch fixture", reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 512 }],
        streamSimple(model, context) {
          const isDispatch = !context.messages.some((message) => message.role === "toolResult");
          const reason = isDispatch ? "toolUse" : "stop";
          const result: AssistantMessage = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            stopReason: reason,
            content: isDispatch ? [{ type: "toolCall", id: childToolCall, name: "subagent", arguments: {} }] : [{ type: "text", text: "Spawned" }],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason, message: result });
          stream.end();
          return stream;
        },
      });
      pi.registerTool({
        name: "subagent", label: "Dispatch fixture", description: "Dispatch the search fixture", parameters: Type.Object({}),
        async execute(_id, _params, _signal, _onUpdate, ctx) {
          if (options.rest) registerExaRestSearchTool(pi, () => true, options.live ? undefined : createExaRestSearch({
            readApiKey: () => "fixture-exa-search-key",
            fetch: async (url, init) => {
              calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
              return Response.json({ results: [{ title: "Node.js API", url: "https://nodejs.org/api/process.html" }] });
            },
          }));
          const backends = options.rest ? [EXA_REST_BACKEND] as const : [{ tool: nativeName }];
          dispatch = createLibrarianSearchDispatch(pi, ctx, backends, scope.signal);
          return { content: [{ type: "text", text: "spawned" }], details: {} };
        },
      });
      pi.on("tool_call", (event) => {
        if (event.toolName !== backendTool) return;
        checkingCallIds.push(event.parentToolCallId);
        if (block) return { block: true, reason: "Validation failed for tool: fixture permission denial" };
      });
      pi.on("tool_result", (event) => {
        if (event.toolName === backendTool) resultHooks += 1;
      });
    }],
  });
  await resourceLoader.reload();

  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, sessionManager, noTools: "builtin" });
  let grant: Awaited<ReturnType<typeof openLibrarianSearchBridge>> | undefined;
  t.after(async () => { scope.abort(); await grant?.close(); session.dispose(); });
  await session.bindExtensions({});
  const model = session.modelRuntime.getModel("sigma-fixture", "dispatch");
  assert.ok(model);
  await session.setModel(model);
  await session.prompt("Start the search fixture");
  assert.ok(dispatch, "the actual dispatch tool installed the callback");
  assert.equal(session.isIdle, true, "the parent turn completed before any search");
  grant = await openLibrarianSearchBridge(cwd, dispatch, scope.signal);
  const childTool = createWebSearchTool({ env: { [LIBRARIAN_SEARCH_GRANT_ENV]: grant.grantPath } });
  return {
    search: () => childTool.execute("child-call", { query: searchQuery, limit: 1 }, AbortSignal.timeout(20_000), undefined, undefined as never),
    denyBackend: () => { block = true; },
    stats: () => ({ checkingCallIds, resultHooks, calls }),
    isDeclared: () => session.getActiveToolNames().includes(backendTool),
  };
}

test("native deferred MCP serves a librarian through the parent pipeline after dispatch", async (t) => {
  const fixture = await startFixture(t);
  assert.equal(fixture.isDeclared(), false);
  const result = await fixture.search();
  assert.match(JSON.stringify(result.content), /nodejs\.org/);
  assert.equal(fixture.isDeclared(), false, "calling a deferred backend does not activate it as a model tool");
  assert.deepEqual(fixture.stats(), {
    checkingCallIds: [childToolCall], resultHooks: 1,
    calls: [{ name: "web_search_exa", arguments: {
      query: searchQuery, numResults: 1, objective: `Find web sources relevant to this search query: ${searchQuery}`,
    } }],
  });
  fixture.denyBackend();
  await assert.rejects(fixture.search(), /policy/);
  assert.deepEqual(fixture.stats().checkingCallIds, [childToolCall, childToolCall]);
  assert.equal(fixture.stats().calls.length, 1, "the parent permission hook runs before the MCP request");
});

test("the same child tool can use Exa REST without MCP and still respects parent permission hooks", async (t) => {
  const fixture = await startFixture(t, { rest: true });
  const result = await fixture.search();
  assert.partialDeepStrictEqual(result.details, { backend: EXA_REST_BACKEND });
  assert.match(JSON.stringify(result.content), /nodejs\.org/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-exa-search-key/);
  assert.equal(fixture.isDeclared(), false, "the local tool is not added to the parent's model loadout");
  assert.deepEqual(fixture.stats(), {
    checkingCallIds: [childToolCall], resultHooks: 1,
    calls: [{ url: "https://api.exa.ai/search", body: {
      type: "lite", query: searchQuery, numResults: 1, contents: { highlights: true },
    } }],
  });
  fixture.denyBackend();
  await assert.rejects(fixture.search(), /policy/);
  assert.deepEqual(fixture.stats().checkingCallIds, [childToolCall, childToolCall]);
  assert.equal(fixture.stats().calls.length, 1, "a denied nested call does not contact REST");
});

test("live Exa REST returns public results through the bridge without MCP or a CIDR exception", async (t) => {
  if (process.env.PI_SIGMA_LIVE_EXA_REST !== "1") return t.skip("set PI_SIGMA_LIVE_EXA_REST=1 with a parent Exa API key");
  const fixture = await startFixture(t, { rest: true, live: true });
  const result = await fixture.search();
  assert.partialDeepStrictEqual(result.details, { backend: EXA_REST_BACKEND });
  assert.match(JSON.stringify(result.content), /https?:\/\//);
  assert.deepEqual(fixture.stats().checkingCallIds, [childToolCall]);
  assert.equal(fixture.stats().resultHooks, 1);
});

test("live Pi MCP search returns public results through the bridge without a CIDR exception", async (t) => {
  if (process.env.PI_SIGMA_LIVE_SEARCH !== "1") return t.skip("set PI_SIGMA_LIVE_SEARCH=1 to contact public Exa");
  const fixture = await startFixture(t, { live: true });
  const result = await fixture.search();
  assert.match(JSON.stringify(result.content), /https:\/\//);
  assert.deepEqual(fixture.stats().checkingCallIds, [childToolCall]);
  assert.equal(fixture.stats().resultHooks, 1);
});
