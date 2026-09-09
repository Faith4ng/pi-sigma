import assert from "node:assert/strict";
import test from "node:test";
import {
  configuredWebProvider,
  createWebResearchProvider,
  parseEgressTrustPolicy,
  providerFallbackNotice,
  providerOrder,
  searchWithFallback,
  WebFetchPolicyError,
  type WebProviderName,
} from "../runtime/child/librarian-tools.ts";

const publicResolver = async () => ["93.184.216.34"];
const policy = parseEgressTrustPolicy({});
const fakeEnv = { TAVILY_API_KEY: "tavily-test-key-not-real" };

function mcp(result: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`, { status: 200 });
}

function providerName(input: string | URL | Request): WebProviderName {
  const host = new URL(typeof input === "string" || input instanceof URL ? input : input.url).hostname;
  if (host === "mcp.exa.ai") return "exa";
  if (host === "api.tavily.com") return "tavily";
  return "duckduckgo";
}

function htmlResult(title = "Result"): string {
  return `<a class="result__a" href="https://example.test/result">${title}</a>`;
}

function makeFetch(
  handler: (provider: WebProviderName, call: number) => Response,
  calls: WebProviderName[] = [],
): typeof fetch {
  const counts = new Map<WebProviderName, number>();
  return (async (input: string | URL | Request) => {
    const provider = providerName(input);
    calls.push(provider);
    const call = (counts.get(provider) ?? 0) + 1;
    counts.set(provider, call);
    return handler(provider, call);
  }) as typeof fetch;
}

const options = (
  fetchImpl: typeof fetch,
  env: Readonly<Record<string, string | undefined>> = fakeEnv,
) => ({ fetchImpl, env, resolveHost: publicResolver, policy });

function adjacentUnique(values: WebProviderName[]): WebProviderName[] {
  return values.filter((value, index) => index === 0 || value !== values[index - 1]);
}

test("Tavily availability gate skips all Tavily requests without TAVILY_API_KEY", async () => {
  const calls: WebProviderName[] = [];
  const fetchImpl = makeFetch((provider, call) => {
    if (provider === "exa") return call === 1 ? mcp({ protocolVersion: "2025-03-26" }) : mcp({ content: [{ text: "No results" }] });
    if (provider === "duckduckgo") return new Response(htmlResult(), { status: 200 });
    throw new Error("Tavily must not be requested");
  }, calls);
  const result = await searchWithFallback("tavily", "query", 3, undefined, options(fetchImpl, {}));
  assert.equal(result.provider, "duckduckgo");
  assert.equal(calls.includes("tavily"), false);
  assert.deepEqual(providerOrder("tavily", {}), ["exa", "duckduckgo"]);
});

test("provider ordering is requested-first then canonical, filtered by availability", async () => {
  for (const [requested, expected] of [
    ["exa", ["exa", "tavily", "duckduckgo"]],
    ["tavily", ["tavily", "exa", "duckduckgo"]],
    ["duckduckgo", ["duckduckgo", "exa", "tavily"]],
  ] as const) {
    const calls: WebProviderName[] = [];
    const fetchImpl = makeFetch((provider, call) => {
      if (provider === "exa") return call === 1 ? mcp({ protocolVersion: "2025-03-26" }) : mcp({ content: [{ text: "No results" }] });
      if (provider === "tavily") return Response.json({ results: [] });
      return new Response("", { status: 200 });
    }, calls);
    const result = await searchWithFallback(requested, "query", 2, undefined, options(fetchImpl));
    assert.equal(result.provider, expected.at(-1));
    assert.deepEqual(adjacentUnique(calls), expected);
  }
});

test("configured provider trims/case-folds and rejects values while listing legal choices", () => {
  assert.equal(configuredWebProvider({}), "exa");
  assert.equal(configuredWebProvider({ PI_SIGMA_WEB_PROVIDER: " TaViLy " }), "tavily");
  assert.throws(
    () => configuredWebProvider({ PI_SIGMA_WEB_PROVIDER: "other" }),
    (error) => error instanceof WebFetchPolicyError
      && ["exa", "tavily", "duckduckgo"].every((name) => error.message.includes(name)),
  );
});

test("Exa auth failure falls through to Tavily and emits provider-neutral notice", async () => {
  const fetchImpl = makeFetch((provider, call) => {
    if (provider === "exa") return call === 1 ? mcp({}) : mcp({ content: [{ text: "401 invalid api key" }], isError: true });
    if (provider === "tavily") return Response.json({ results: [{ url: "https://example.test/tavily", title: "Tavily" }] });
    throw new Error("unexpected DuckDuckGo request");
  });
  const result = await searchWithFallback("exa", "query", 2, undefined, options(fetchImpl));
  assert.equal(result.provider, "tavily");
  const notice = providerFallbackNotice(result.failures[0]!.provider, result.failures[0]!.category, result.provider);
  assert.match(notice, /exa failed \(auth\)/);
  assert.match(notice, /served by tavily/);
  assert.match(notice, /EXA_API_KEY/);
});

test("Exa failure skips unavailable Tavily and falls through to DuckDuckGo", async () => {
  const fetchImpl = makeFetch((provider, call) => {
    if (provider === "exa") return call === 1 ? mcp({}) : mcp({ content: [{ text: "401 unauthorized" }], isError: true });
    if (provider === "duckduckgo") return new Response(htmlResult(), { status: 200 });
    throw new Error("Tavily must be unavailable");
  });
  const result = await searchWithFallback("exa", "query", 2, undefined, options(fetchImpl, {}));
  assert.equal(result.provider, "duckduckgo");
  assert.match(providerFallbackNotice("exa", result.failures[0]!.category, result.provider), /served by duckduckgo/);
});

test("Exa auth plus Tavily rate limit falls through to DuckDuckGo with both notices", async () => {
  const fetchImpl = makeFetch((provider, call) => {
    if (provider === "exa") return call === 1 ? mcp({}) : mcp({ content: [{ text: "401 forbidden" }], isError: true });
    if (provider === "tavily") return new Response("quota exhausted", { status: 429 });
    return new Response(htmlResult(), { status: 200 });
  });
  const result = await searchWithFallback("exa", "query", 2, undefined, options(fetchImpl));
  assert.equal(result.provider, "duckduckgo");
  assert.deepEqual(result.failures.map((failure) => failure.category), ["auth", "rate_limit"]);
  const notices = result.failures.map((failure) => providerFallbackNotice(failure.provider, failure.category, result.provider)).join("\n");
  assert.match(notices, /tavily failed \(rate_limit\)/);
  assert.match(notices, /TAVILY_API_KEY/);
});

test("all providers failing reports every provider and category", async () => {
  const fetchImpl = makeFetch((provider, call) => {
    if (provider === "exa") return call === 1 ? mcp({}) : mcp({ content: [{ text: "401 unauthorized" }], isError: true });
    if (provider === "tavily") return new Response("quota exhausted", { status: 429 });
    return new Response("down", { status: 503 });
  });
  await assert.rejects(searchWithFallback("exa", "query", 2, undefined, options(fetchImpl)), (error: unknown) => {
    const message = String((error as Error).message);
    assert.match(message, /exa \[auth\]/);
    assert.match(message, /tavily \[rate_limit\]/);
    assert.match(message, /duckduckgo \[http\]/);
    return true;
  });
});

test("Tavily parses successful results before failure-keyword classification", async () => {
  const provider = createWebResearchProvider("tavily", options(makeFetch(() => Response.json({
    results: [{
      url: "https://example.test/security",
      title: "401 unauthorized and rate limit guidance",
      content: "Invalid API key text can be documentation; quota and credits are not an error here.",
    }],
  }))));
  const results = await provider.search("security", 1);
  assert.equal(results.length, 1);
  assert.match(results[0]!.title, /401 unauthorized/);
  assert.match(results[0]!.snippet ?? "", /quota and credits/);
});
