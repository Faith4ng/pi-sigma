import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { test } from "node:test";
import { EXA_REST_BACKEND } from "../../runtime/modules/subagent/librarian-exa-search.ts";
import { createLibrarianSearchDispatch, EXA_REST_TOOL_NAME, type SearchToolRegistry } from "../../runtime/modules/subagent/librarian-search-dispatch.ts";
import { normalizeLibrarianSearchBackends } from "../../runtime/sigma/search-backends.ts";

const exa = "mcp__exa__web_search_exa";
const docs = "mcp__docs__lookup";
const query = { query: "official Node.js documentation", limit: 2 };

type ToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];
type Tool = ExtensionToolContext["tools"][number];
function info(name: string, required: string[], properties: Record<string, unknown>): ToolInfo {
  return {
    name, description: name, parameters: { type: "object", properties, required }, exposure: "deferred",
    sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" },
  } as ToolInfo;
}
const exaInfo = info(exa, ["query", "objective"], { query: { type: "string" }, objective: { type: "string" }, numResults: { type: "number" } });
const docsInfo = info(docs, ["phrase"], { phrase: { type: "string" }, top_k: { type: "integer" } });

function fixture(
  listed: ToolInfo[],
  run: (name: string, signal?: AbortSignal) => { text: string; error?: boolean; skipped?: boolean } | Promise<{ text: string; error?: boolean; skipped?: boolean }>,
) {
  const calls: Array<{ name: string; args: unknown }> = [];
  const pi: SearchToolRegistry = {
    getAllTools: () => listed,
    getPendingNamespaces: () => [],
  };
  const ctx: Pick<ExtensionToolContext, "tools" | "executeTool"> = {
    get tools() { return listed.filter((tool) => tool.exposure !== "hidden") as unknown as Tool[]; },
    async executeTool(name, args, options) {
      calls.push({ name, args });
      const got = await run(name, options?.signal);
      return {
        toolCall: { id: "fixture", type: "toolCall", name, arguments: {} },
        result: { content: [{ type: "text", text: got.text }], details: {} },
        isError: !!got.error,
        ...(got.skipped ? {} : { durationMs: 10 }),
      };
    },
  };
  return { pi, ctx, calls };
}

const freshSignal = () => new AbortController().signal;

test("calls the approved Pi tool with current required fields, not a fixed Exa protocol", async () => {
  const { pi, ctx, calls } = fixture([exaInfo], () => ({ text: "Node.js API\nhttps://nodejs.org/api/" }));
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }], freshSignal());
  const result = await run(query, freshSignal());
  assert.deepEqual(calls, [{ name: exa, args: {
    query: query.query, numResults: query.limit, objective: `Find web sources relevant to this search query: ${query.query}`,
  } }]);
  assert.deepEqual(result, { ok: true, backend: exa, text: "Node.js API\nhttps://nodejs.org/api/", failures: [] });
});

test("a different provider with explicit field mappings can serve a fallback without child changes", async () => {
  const { pi, ctx, calls } = fixture([exaInfo, docsInfo], (name) => name === exa
    ? { text: "MCP HTTP 429, sensitive-stub-value", error: true }
    : { text: "Source on authentication error handling (401)" });
  const bindings = normalizeLibrarianSearchBackends([exa, { tool: docs, queryParam: "phrase", limitParam: "top_k" }])!;
  const result = await createLibrarianSearchDispatch(pi, ctx, bindings, freshSignal())(query, freshSignal());
  assert.equal(result.ok && result.backend, docs);
  assert.equal(result.failures[0]?.backend, exa);
  assert.equal(result.failures[0]?.code, "rate-limit");
  assert.doesNotMatch(JSON.stringify(result), /sensitive-stub-value/);
  assert.deepEqual(calls[1], { name: docs, args: { phrase: query.query, top_k: 2 } });
});

test("without deferred discovery, missing MCP tools are unavailable and registered ones still work", async () => {
  const { pi, ctx, calls } = fixture([exaInfo], () => ({ text: "ready" }));
  delete pi.getPendingNamespaces;
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: docs }, { tool: exa }], freshSignal());
  const result = await run(query, freshSignal());
  assert.equal(result.ok && result.backend, exa);
  assert.equal(result.failures[0]?.code, "unavailable");
  assert.deepEqual(calls.map(call => call.name), [exa]);
});

test("waits for the configured deferred namespace, not unrelated servers", async () => {
  const listed: ToolInfo[] = [];
  const { pi, ctx, calls } = fixture(listed, () => ({ text: "result" }));
  let ready!: () => void;
  const exaReady = new Promise<void>((resolve) => { ready = () => { listed.push(exaInfo); resolve(); }; });
  pi.getPendingNamespaces = () => [
    { namespace: { name: "mcp__playwright" }, ready: new Promise(() => {}) },
    { namespace: { name: "mcp__exa" }, ready: exaReady },
  ];
  const found = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }], freshSignal())(query, freshSignal());
  assert.deepEqual(calls, []);
  ready();
  assert.equal((await found).ok, true);
});

test("never dispatches an unknown, hidden, non-MCP, or incompatible binding", async () => {
  const hidden = { ...exaInfo, exposure: "hidden" as const };
  const nonMcp = { ...docsInfo, sourceInfo: { ...docsInfo.sourceInfo, path: "/fixture/fake.ts" } };
  const unmatched = info("mcp__catalog__search", ["query", "alsoRequired"], { query: {}, alsoRequired: {} });
  const { pi, ctx, calls } = fixture([hidden, nonMcp, unmatched], () => ({ text: "should not run" }));
  const result = await createLibrarianSearchDispatch(pi, ctx, [
    { tool: exa }, { tool: docs }, { tool: unmatched.name }, { tool: "mcp__missing__search" },
  ], freshSignal())(query, freshSignal());
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures.map(({ code }) => code), ["unavailable", "unavailable", "incompatible", "unavailable"]);
  assert.deepEqual(calls, []);
});

test("the REST binding cannot dispatch a same-named tool from an unrelated extension", async () => {
  const unrelated = info(EXA_REST_TOOL_NAME, ["query"], { query: { type: "string" } });
  const dispatcher = info("subagent", [], {});
  const subagent = { ...dispatcher, sourceInfo: { ...dispatcher.sourceInfo, path: "/fixture/pi-sigma.ts" } };
  const { pi, ctx, calls } = fixture([unrelated, subagent], () => ({ text: "must not execute" }));
  const result = await createLibrarianSearchDispatch(pi, ctx, [EXA_REST_BACKEND], freshSignal())(query, freshSignal());
  assert.equal(result.failures[0]?.code, "unavailable");
  assert.deepEqual(calls, []);
});

test("a tool advertising writes is not queried, even with an exact binding", async () => {
  const writer = { ...exaInfo, annotations: { readOnlyHint: false } };
  const { pi, ctx, calls } = fixture([writer, docsInfo], () => ({ text: "should not run" }));
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }, { tool: docs, queryParam: "phrase" }], freshSignal());
  assert.equal((await run(query, freshSignal())).failures[0]?.code, "policy");
  assert.deepEqual(calls, []);
});

test("a denial in Pi's pre-execution pipeline does not trigger an alternate outbound search", async () => {
  const { pi, ctx, calls } = fixture([exaInfo, docsInfo], () => ({ text: "Validation failed for tool: custom denial", error: true, skipped: true }));
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }, { tool: docs, queryParam: "phrase" }], freshSignal());
  const error = await run(query, freshSignal());
  assert.equal(error.failures[0]?.code, "policy");
  assert.deepEqual(calls.map(({ name }) => name), [exa]);
});

test("child cancellation aborts the MCP operation without falling back", async () => {
  const controller = new AbortController();
  const { pi, ctx, calls } = fixture([exaInfo, docsInfo], (_name, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }, { tool: docs, queryParam: "phrase" }], freshSignal());
  const promise = run(query, controller.signal);
  const stop = new Error("cancelled by test");
  controller.abort(stop);
  await assert.rejects(promise, (error) => error === stop);
  assert.deepEqual(calls.map(({ name }) => name), [exa]);
});

test("after the parent session closes, a stale dispatch cannot query Pi's tools", async () => {
  const controller = new AbortController();
  const { pi, ctx, calls } = fixture([exaInfo], () => ({ text: "unexpected" }));
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }], controller.signal);
  controller.abort();
  const result = await run(query, freshSignal());
  assert.equal(result.ok, false);
  assert.match(result.failures[0]?.message ?? "", /owning Pi session/);
  assert.deepEqual(calls, []);
});

test("a session change cancels an in-flight tool and prevents fallback", async () => {
  const session = new AbortController();
  let observed: AbortSignal | undefined;
  const { pi, ctx, calls } = fixture([exaInfo, docsInfo], (_name, signal) => {
    observed = signal;
    return new Promise(() => {});
  });
  const run = createLibrarianSearchDispatch(pi, ctx, [{ tool: exa }, { tool: docs, queryParam: "phrase" }], session.signal);
  const pending = run(query, freshSignal());
  session.abort();
  assert.equal(observed?.aborted, true);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.failures[0]?.message ?? "", /owning Pi session/);
  assert.deepEqual(calls.map(({ name }) => name), [exa]);
});
