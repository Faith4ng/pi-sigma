import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSafeWebUrl,
  createWebResearchProvider,
  exaApiKey,
  providerFallbackNotice,
  isBlockedIp,
  parseEgressTrustPolicy,
  WebFetchPolicyError,
  type EgressTrustPolicy,
} from "../runtime/child/librarian-tools.ts";

const empty = (): EgressTrustPolicy => parseEgressTrustPolicy({});
const publicResolver = async () => ["93.184.216.34"];

function mcpResponse(result: unknown, session = false): Response {
  return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`, {
    status: 200,
    headers: session ? { "mcp-session-id": "offline-test-session" } : {},
  });
}

function exaFetch(responses: Response[], captured: Headers[]): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    captured.push(new Headers(init?.headers));
    const response = responses.shift();
    assert.ok(response, "unexpected MCP request");
    return response;
  }) as typeof fetch;
}

test("exaApiKey trims configured values and treats blank values as absent", () => {
  assert.equal(exaApiKey({ EXA_API_KEY: "  test-key-not-real  " }), "test-key-not-real");
  assert.equal(exaApiKey({ EXA_API_KEY: "   " }), "");
  assert.equal(exaApiKey({}), "");
});

test("Exa initialize and tools/call both use the configured authorization header", async () => {
  const captured: Headers[] = [];
  const provider = createWebResearchProvider("exa", {
    env: { EXA_API_KEY: " test-key-not-real " },
    fetchImpl: exaFetch([
      mcpResponse({ protocolVersion: "2025-03-26" }, true),
      mcpResponse({ content: [{ type: "text", text: "Title: Pi Sigma\nURL: https://example.test/pi-sigma" }] }),
    ], captured),
    resolveHost: publicResolver,
    policy: empty(),
  });
  assert.equal((await provider.search("pi-sigma", 2)).length, 1);
  assert.equal(captured.length, 2);
  for (const headers of captured) assert.equal(headers.get("authorization"), "Bearer test-key-not-real");
});

test("Exa initialize and tools/call omit authorization when no key is configured", async () => {
  const captured: Headers[] = [];
  const provider = createWebResearchProvider("exa", {
    env: { EXA_API_KEY: "  " },
    fetchImpl: exaFetch([
      mcpResponse({ protocolVersion: "2025-03-26" }, true),
      mcpResponse({ content: [{ type: "text", text: "Title: Result\nURL: https://example.test/result" }] }),
    ], captured),
    resolveHost: publicResolver,
    policy: empty(),
  });
  await provider.search("result", 1);
  assert.equal(captured.length, 2);
  for (const headers of captured) assert.equal(headers.has("authorization"), false);
});

test("Exa rejects an invalid-key body as auth without exposing the configured key", async () => {
  const fakeKey = "test-key-not-real";
  const provider = createWebResearchProvider("exa", {
    env: { EXA_API_KEY: fakeKey },
    fetchImpl: exaFetch([
      mcpResponse({ protocolVersion: "2025-03-26" }, true),
      mcpResponse({ content: [{ type: "text", text: "web_search_exa error (401): Invalid API key" }], isError: true }),
    ], []),
    resolveHost: publicResolver,
    policy: empty(),
  });
  await assert.rejects(provider.search("result", 1), (error: unknown) => {
    const actual = error as Error & { category?: string };
    assert.equal(actual.category, "auth");
    assert.doesNotMatch(actual.message, new RegExp(fakeKey));
    return true;
  });
});

test("Exa recognizes MCP rateLimited metadata as rate_limit", async () => {
  const provider = createWebResearchProvider("exa", {
    env: {},
    fetchImpl: exaFetch([
      mcpResponse({ protocolVersion: "2025-03-26" }, true),
      mcpResponse({ content: [{ type: "text", text: "No results" }], _meta: { "ai.exa/rateLimited": true } }),
    ], []),
    resolveHost: publicResolver,
    policy: empty(),
  });
  await assert.rejects(provider.search("result", 1), (error: unknown) => {
    assert.equal((error as { category?: string }).category, "rate_limit");
    return true;
  });
});

test("Exa keeps results whose own text mentions 401, unauthorized, or rate limits", async () => {
  const body = [
    "Title: Handling 401 Unauthorized responses",
    "URL: https://example.test/401",
    "Highlights:",
    "Always return 401 unauthorized for missing credentials and apply a rate limit per client.",
    "---",
    "Title: Rate limit and quota design",
    "URL: https://example.test/rate-limit",
    "Highlights:",
    "A quota or credits model must document its rate limit headers.",
  ].join("\n");
  const provider = createWebResearchProvider("exa", {
    env: { EXA_API_KEY: "test-key-not-real" },
    fetchImpl: exaFetch([
      mcpResponse({ protocolVersion: "2025-03-26" }, true),
      mcpResponse({ content: [{ type: "text", text: body }] }),
    ], []),
    resolveHost: publicResolver,
    policy: empty(),
  });
  const results = await provider.search("401 unauthorized rate limit", 2);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.url, "https://example.test/401");
  assert.equal(results[1]?.url, "https://example.test/rate-limit");
});

test("Exa fallback notices identify auth and rate-limit remediation", () => {
  const auth = providerFallbackNotice("exa", "auth", "tavily");
  assert.match(auth, /auth/);
  assert.match(auth, /(?:check|replace).*EXA_API_KEY/i);
  const rate = providerFallbackNotice("exa", "rate_limit", "duckduckgo");
  assert.match(rate, /rate_limit/);
  assert.match(rate, /EXA_API_KEY.*quota/i);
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
