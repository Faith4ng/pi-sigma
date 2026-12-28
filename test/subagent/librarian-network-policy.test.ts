import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSafeWebUrl,
  createWebSearchTool,
  isBlockedIp,
  parseEgressTrustPolicy,
  WebFetchPolicyError,
  type EgressTrustPolicy,
  type WebSearchBridgeRequest,
  type WebSearchBridgeResult,
} from "../../runtime/modules/subagent/child/librarian-tools.ts";

const empty = (): EgressTrustPolicy => parseEgressTrustPolicy({});
const GRANT_PATH = "/private/attempts/attempt-1/librarian-search-grant";
const grantEnv = { PI_SIGMA_LIBRARIAN_SEARCH_GRANT: GRANT_PATH };

interface RecordedCall {
  grantPath: string;
  request: WebSearchBridgeRequest;
  signal?: AbortSignal;
}

function makeTool(
  responder: WebSearchBridgeResult | (() => Promise<WebSearchBridgeResult>),
  calls: RecordedCall[] = [],
  env: Readonly<Record<string, string | undefined>> = grantEnv,
) {
  const tool = createWebSearchTool({
    env,
    requestSearch: async (grantPath, request, signal) => {
      calls.push({ grantPath, request, signal });
      return typeof responder === "function" ? responder() : responder;
    },
  });
  return { tool, calls };
}

function executeSearch(tool: unknown, params: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  return (tool as {
    execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<any>;
  }).execute("call-1", params, signal);
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("web_search sends only query, clamped limit, and optional objective through the private grant", async () => {
  const calls: RecordedCall[] = [];
  const { tool } = makeTool({
    ok: true,
    backend: "exa",
    text: "Title: Pi Sigma\nURL: https://results.example/pi-sigma",
    failures: [],
  }, calls);
  const controller = new AbortController();
  const result = await executeSearch(tool, {
    query: "  pi sigma  ",
    limit: 2.9,
    objective: "  verify docs  ",
    url: "https://should-not-forward.example/",
    provider: "tavily",
    grantPath: "/evil/grant",
  }, controller.signal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.grantPath, GRANT_PATH);
  assert.equal(calls[0]!.signal, controller.signal);
  assert.deepEqual(calls[0]!.request, { query: "pi sigma", limit: 2, objective: "verify docs" });
  assert.match(result.content[0].text, /Title: Pi Sigma/);
  assert.deepEqual(result.details, { backend: "exa", failures: [], empty: false });
  const details = JSON.stringify(result.details);
  assert.doesNotMatch(details, /pi sigma/);
  assert.doesNotMatch(details, /search-grant/);
});

test("web_search schema exposes only query, limit, and optional objective", () => {
  const { tool } = makeTool({ ok: true, backend: "exa", text: "ok", failures: [] });
  const schema = (tool as any).parameters;
  assert.deepEqual(Object.keys(schema.properties).sort(), ["limit", "objective", "query"]);
  assert.equal(schema.properties.query.type, "string");
  assert.equal(schema.properties.limit.type, "number");
  assert.equal(schema.properties.objective.type, "string");
  assert.deepEqual([...(schema.required ?? [])], ["query"]);
});

test("web_search clamps limits to 1..10 and omits blank objectives", async () => {
  const calls: RecordedCall[] = [];
  const { tool } = makeTool({ ok: true, backend: "exa", text: "ok", failures: [] }, calls);
  const cases: Array<[number | undefined, number]> = [
    [undefined, 5], [Number.NaN, 5], [Number.POSITIVE_INFINITY, 5],
    [-4, 1], [0, 1], [1.9, 1], [2, 2], [10, 10], [99, 10],
  ];
  for (const [limit, expected] of cases) {
    const params: Record<string, unknown> = { query: "limit check" };
    if (limit !== undefined) params.limit = limit;
    await executeSearch(tool, params);
    assert.equal(calls.at(-1)!.request.limit, expected, String(limit));
  }
  await executeSearch(tool, { query: "objective check", objective: "   " });
  assert.equal(calls.at(-1)!.request.query, "objective check");
  assert.equal(Object.hasOwn(calls.at(-1)!.request, "objective"), false);
});

test("web_search rejects missing or blank queries without calling the bridge", async () => {
  const calls: RecordedCall[] = [];
  const { tool } = makeTool({ ok: true, backend: "exa", text: "unused", failures: [] }, calls);
  for (const params of [{ query: "   " }, { query: 42 }, {}]) {
    await assert.rejects(executeSearch(tool, params), (error: unknown) => {
      const message = String((error as Error).message);
      assert.match(message, /non-empty query/);
      assert.doesNotMatch(message, new RegExp(escapeRegExp(GRANT_PATH)));
      return true;
    });
  }
  assert.equal(calls.length, 0);
});

test("web_search fails closed when the attempt has no private search grant", async () => {
  const calls: RecordedCall[] = [];
  const { tool } = makeTool({ ok: true, backend: "exa", text: "unused", failures: [] }, calls, {});
  await assert.rejects(executeSearch(tool, { query: "secret query" }), (error: unknown) => {
    const message = String((error as Error).message);
    assert.match(message, /no librarian search grant/);
    assert.doesNotMatch(message, /secret query/);
    assert.doesNotMatch(message, /search-grant|PI_SIGMA_LIBRARIAN_SEARCH_GRANT/);
    return true;
  });
  assert.equal(calls.length, 0);
});

test("web_search reports an empty result distinctly from failure", async () => {
  const { tool } = makeTool({ ok: true, backend: "exa", text: " \n\t", failures: [] });
  const result = await executeSearch(tool, { query: "no hits" });
  assert.equal(result.content[0].text, "No web results found.");
  assert.deepEqual(result.details, { backend: "exa", failures: [], empty: true });
});

test("web_search treats an all-no-results failure as an empty result, not a search failure", async () => {
  const { tool } = makeTool({
    ok: false,
    failures: [{ backend: "exa", code: "no-results", message: "Search backend returned no text results." }],
  });
  const result = await executeSearch(tool, { query: "nothing" });
  assert.match(result.content[0].text, /\[Pi Sigma: librarian search returned no results\]/);
  assert.match(result.content[0].text, /exa \[no-results\]/);
  assert.match(result.content[0].text, /No web results found\./);
  assert.equal(result.details.empty, true);
});

test("web_search failures include safe per-backend diagnostics without query, URL, or grant path", async () => {
  const query = "needle-query-42";
  const url = "https://leak.example/path?q=needle-query-42";
  const { tool } = makeTool({
    ok: false,
    failures: [
      { backend: "exa", code: "auth", message: `rejected ${url} for ${query} using ${GRANT_PATH}` },
      { backend: "tavily", code: "rate_limit", message: "quota exhausted" },
    ],
  });
  await assert.rejects(executeSearch(tool, { query }), (error: unknown) => {
    const message = String((error as Error).message);
    assert.match(message, /web_search failed/);
    assert.match(message, /exa \[auth\]/);
    assert.match(message, /tavily \[rate_limit\]/);
    assert.match(message, /quota exhausted/);
    assert.doesNotMatch(message, /No web results found/);
    assert.doesNotMatch(message, new RegExp(escapeRegExp(query)));
    assert.doesNotMatch(message, /leak\.example|https?:\/\//);
    assert.doesNotMatch(message, new RegExp(escapeRegExp(GRANT_PATH)));
    return true;
  });
});

test("web_search shows safe fallback diagnostics alongside results", async () => {
  const query = "fallback needle";
  const { tool } = makeTool({
    ok: true,
    backend: "duckduckgo",
    text: "Final result body",
    failures: [
      { backend: "exa", code: "auth", message: `failed for ${query} at https://secret.example/search?q=${encodeURIComponent(query)} (${GRANT_PATH})` },
      { backend: "tavily", code: "network", message: "temporary upstream failure" },
    ],
  });
  const result = await executeSearch(tool, { query });
  const text = result.content[0].text;
  assert.match(text, /\[Pi Sigma: librarian search fallback; served by duckduckgo\]/);
  assert.match(text, /exa \[auth\]/);
  assert.match(text, /tavily \[network\]/);
  assert.match(text, /temporary upstream failure/);
  assert.match(text, /Final result body/);
  assert.doesNotMatch(text, new RegExp(escapeRegExp(query)));
  assert.doesNotMatch(text, /secret\.example|https?:\/\//);
  assert.doesNotMatch(text, new RegExp(escapeRegExp(GRANT_PATH)));
  const serialized = JSON.stringify(result.details.failures);
  assert.doesNotMatch(serialized, new RegExp(escapeRegExp(query)));
  assert.doesNotMatch(serialized, /secret\.example|https?:\/\//);
  assert.doesNotMatch(serialized, new RegExp(escapeRegExp(GRANT_PATH)));
});

test("web_search propagates the original abort reason instead of treating it as a search failure", async () => {
  const preReason = new Error("pre-aborted");
  const pre = new AbortController(); pre.abort(preReason);
  const preCalls: RecordedCall[] = [];
  const preTool = makeTool({ ok: false, failures: [] }, preCalls).tool;
  await assert.rejects(executeSearch(preTool, { query: "aborted" }, pre.signal), (error) => error === preReason);
  assert.equal(preCalls.length, 0);

  const liveReason = new Error("caller stopped");
  const live = new AbortController();
  const liveCalls: RecordedCall[] = [];
  const liveTool = createWebSearchTool({
    env: grantEnv,
    requestSearch: async (grantPath, request, signal) => {
      liveCalls.push({ grantPath, request, signal });
      return new Promise<WebSearchBridgeResult>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const pending = executeSearch(liveTool, { query: "in flight" }, live.signal);
  live.abort(liveReason);
  await assert.rejects(pending, (error) => error === liveReason);
  assert.equal(liveCalls.length, 1);
});

test("web_search does not accept a late bridge result after the caller aborts", async () => {
  const reason = new Error("late abort");
  const controller = new AbortController();
  let resolveResult!: (value: WebSearchBridgeResult) => void;
  const tool = createWebSearchTool({
    env: grantEnv,
    requestSearch: () => new Promise<WebSearchBridgeResult>((resolve) => { resolveResult = resolve; }),
  });
  const pending = executeSearch(tool, { query: "late" }, controller.signal);
  await Promise.resolve();
  controller.abort(reason);
  resolveResult({ ok: true, backend: "exa", text: "late success", failures: [] });
  await assert.rejects(pending, (error) => error === reason);
});

test("web_search keeps bridge transport exceptions free of query, URL, and grant path", async () => {
  const query = "transport needle";
  const calls: RecordedCall[] = [];
  const tool = createWebSearchTool({
    env: grantEnv,
    requestSearch: async (grantPath, request, signal) => {
      calls.push({ grantPath, request, signal });
      const error = Object.assign(new Error(`ENOENT ${GRANT_PATH} ${query} https://private.example/x`), { code: "ENOENT" });
      throw error;
    },
  });
  await assert.rejects(executeSearch(tool, { query }), (error: unknown) => {
    const message = String((error as Error).message);
    assert.match(message, /librarian search request failed \(ENOENT\)/);
    assert.doesNotMatch(message, new RegExp(escapeRegExp(query)));
    assert.doesNotMatch(message, /private\.example|https?:\/\//);
    assert.doesNotMatch(message, new RegExp(escapeRegExp(GRANT_PATH)));
    return true;
  });
  assert.equal(calls.length, 1);
});

test("default policy blocks private and fake-IP addresses in both families", () => {
  const policy = empty();
  for (const address of [
    "198.18.0.81", "fdfe:dcba:9876::4a", "10.0.0.1", "127.0.0.1",
    "169.254.1.1", "100.64.0.1", "::1", "fe80::1",
    "::ffff:10.0.0.1", "::ffff:198.18.0.81",
  ]) assert.equal(isBlockedIp(address, policy), true, address);
});

test("an explicit IPv4 CIDR trusts only its family and range", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "198.18.0.0/15" });
  assert.equal(isBlockedIp("198.18.0.81", policy), false);
  assert.equal(isBlockedIp("fdfe:dcba:9876::4a", policy), true);
});

test("an explicit IPv6 CIDR trusts only its prefix", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "fdfe:dcba:9876::/48" });
  assert.equal(isBlockedIp("fdfe:dcba:9876::4a", policy), false);
  assert.equal(isBlockedIp("fdfe:dcba:9877::1", policy), true);
});

test("all resolved addresses must be trusted or public", async () => {
  const policy = parseEgressTrustPolicy({
    PI_SIGMA_TRUSTED_EGRESS_CIDRS: "198.18.0.0/15, fdfe:dcba:9876::/48",
  });
  const resolver = async () => ["198.18.0.81", "fdfe:dcba:9876::4a"];
  assert.equal((await assertSafeWebUrl("https://example.test/x", resolver, policy)).hostname, "example.test");
});

test("proxy mode trusts only the two known fake-IP defaults", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_EGRESS_TRUST: " PrOxY " });
  assert.equal(policy.trustProxyRanges, true);
  assert.equal(isBlockedIp("198.18.0.81", policy), false);
  assert.equal(isBlockedIp("fdfe:dcba:9876::4a", policy), false);
  for (const address of ["10.0.0.1", "fd00::1", "127.0.0.1", "::1"]) {
    assert.equal(isBlockedIp(address, policy), true, address);
  }
});

test("invalid CIDRs and trust modes fail closed and identify the value", () => {
  for (const entry of ["198.18.0.0/33", "not-a-cidr"]) {
    assert.throws(
      () => parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: entry }),
      (error) => error instanceof WebFetchPolicyError && error.category === "policy" && error.message.includes(entry),
    );
  }
  assert.throws(
    () => parseEgressTrustPolicy({ PI_SIGMA_EGRESS_TRUST: "anything" }),
    (error) => error instanceof WebFetchPolicyError && error.message.includes("anything") && error.message.includes("proxy"),
  );
});

test("proxy mode never weakens hostname-level blocks", async () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_EGRESS_TRUST: "proxy" });
  for (const hostname of ["localhost", "metadata.google.internal"]) {
    await assert.rejects(assertSafeWebUrl(`https://${hostname}/`, async () => ["198.18.0.81"], policy), WebFetchPolicyError);
  }
});

test("IPv4-mapped IPv6 addresses normalize into the trusted IPv4 family", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "::ffff:198.18.0.81" });
  assert.equal(policy.cidrs[0]?.family, 4);
  assert.equal(policy.cidrs[0]?.prefix, 32);
  assert.equal(isBlockedIp("::ffff:198.18.0.81", policy), false);
});

test("one blocked answer rejects a multi-address DNS response and identifies it", async () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "198.18.0.0/15" });
  await assert.rejects(
    assertSafeWebUrl("https://example.test/", async () => ["198.18.0.81", "10.0.0.1"], policy),
    (error) => error instanceof WebFetchPolicyError && error.message.includes("10.0.0.1"),
  );
});

test("fake-IP failures provide CIDR and proxy remedies without sandbox wording", async () => {
  await assert.rejects(
    assertSafeWebUrl("https://example.test/", async () => ["fdfe:dcba:9876::4a"], empty()),
    (error) => {
      assert.ok(error instanceof WebFetchPolicyError);
      assert.equal(error.category, "policy");
      assert.match(error.message, /fdfe:dcba:9876::\/48/);
      // The remedy must name the configuration surface, not a removed env var.
      assert.match(error.message, /librarian\.trustedEgressCidrs/);
      assert.match(error.message, /librarian\.egressTrust/);
      assert.match(error.message, /\/pi-sigma/);
      assert.doesNotMatch(error.message, /PI_SIGMA_TRUSTED_EGRESS_CIDRS|PI_SIGMA_EGRESS_TRUST=/);
      assert.doesNotMatch(error.message, /sandbox/i);
      return true;
    },
  );
});
