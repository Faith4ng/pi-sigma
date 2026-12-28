import assert from "node:assert/strict";
import test from "node:test";
import { EXA_REST_BACKEND, createExaRestSearch } from "../../runtime/modules/subagent/librarian-exa-search.ts";

const fakeKey = "test-exa-key-not-real";
const endpoint = "https://api.exa.ai/search";

const freshSignal = () => new AbortController().signal;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function withKeepAlive<T>(work: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {}, 1000);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

test("uses the fixed Exa Search REST endpoint and a minimal lite request", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({
    results: [{
      title: "Node.js docs",
      url: "https://nodejs.org/api/",
      highlights: ["Official documentation", "Process API"],
    }],
  }));
  const dispatch = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => `  ${fakeKey}  `,
    timeoutMs: 1000,
    // Unknown options must never redirect or customize the request.
    endpoint: "https://example.test/override",
    headers: { authorization: "Bearer override" },
  } as Parameters<typeof createExaRestSearch>[0]);

  const result = await dispatch({
    query: "  pi sigma search  ",
    limit: 3,
    objective: "  verify official docs  ",
  }, freshSignal());

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, endpoint);
  const init = calls[0]!.init;
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  const headers = new Headers(init.headers);
  assert.equal(headers.get("x-api-key"), fakeKey);
  assert.equal(headers.get("content-type"), "application/json");
  assert.deepEqual([...headers.keys()].sort(), ["content-type", "x-api-key"]);
  assert.deepEqual(JSON.parse(String(init.body)), {
    type: "lite",
    query: "pi sigma search",
    numResults: 3,
    objective: "verify official docs",
    contents: { highlights: true },
  });
  assert.deepEqual(result, {
    ok: true,
    backend: EXA_REST_BACKEND,
    text: "Title: Node.js docs\nURL: https://nodejs.org/api/\nHighlights:\n- Official documentation\n- Process API",
    failures: [],
  });
});

test("defaults numResults to 5 and omits a blank objective", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  const dispatch = createExaRestSearch({ fetch: fetchImpl, readApiKey: () => fakeKey });
  const result = await dispatch({ query: "node docs", objective: "   " }, freshSignal());
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.code, "no-results");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    type: "lite",
    query: "node docs",
    numResults: 5,
    contents: { highlights: true },
  });
});

test("missing or unreadable API keys return actionable auth failures without network", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  let reads = 0;
  const missing = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => {
      reads += 1;
      return "   ";
    },
  });
  assert.equal(reads, 0, "the key is not read when the dispatch is created");
  const missingResult = await missing({ query: "node docs" }, freshSignal());
  assert.equal(reads, 1, "the key is read at execution time");
  assert.equal(calls.length, 0);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.failures[0]?.code, "auth");
  assert.match(missingResult.failures[0]?.message ?? "", /EXA_API_KEY/);
  assert.match(missingResult.failures[0]?.message ?? "", /set|environment/i);

  const throwing = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => {
      throw new Error(`credential reader failed ${fakeKey}`);
    },
  });
  const throwingResult = await throwing({ query: "node docs" }, freshSignal());
  assert.equal(calls.length, 0);
  assert.equal(throwingResult.ok, false);
  assert.equal(throwingResult.failures[0]?.code, "auth");
  assert.equal(JSON.stringify(throwingResult).includes(fakeKey), false);
});

test("maps HTTP auth, quota, and service errors without exposing bodies, keys, or retries", async () => {
  const cases: Array<[number, string]> = [
    [401, "auth"],
    [403, "auth"],
    [402, "rate-limit"],
    [429, "rate-limit"],
    [500, "backend-error"],
  ];
  for (const [status, code] of cases) {
    const body = `SENSITIVE_UPSTREAM_BODY ${fakeKey} authorization failed`;
    const { fetchImpl, calls } = fakeFetch(() => new Response(body, {
      status,
      headers: { "content-type": "text/plain" },
    }));
    const result = await createExaRestSearch({ fetch: fetchImpl, readApiKey: () => fakeKey })(
      { query: "node docs" },
      freshSignal(),
    );
    assert.equal(calls.length, 1, "no automatic retry");
    assert.equal(result.ok, false);
    assert.equal(result.failures[0]?.code, code);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("SENSITIVE_UPSTREAM_BODY"), false);
    assert.equal(serialized.includes(fakeKey), false);
  }
});

test("network exceptions and invalid response bodies map to safe backend errors", async () => {
  const network = fakeFetch(() => {
    throw new Error(`SENSITIVE_NETWORK_ERROR ${fakeKey}`);
  });
  const networkResult = await createExaRestSearch({
    fetch: network.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs" }, freshSignal());
  assert.equal(network.calls.length, 1);
  assert.equal(networkResult.ok, false);
  assert.equal(networkResult.failures[0]?.code, "backend-error");
  assert.equal(JSON.stringify(networkResult).includes("SENSITIVE_NETWORK_ERROR"), false);
  assert.equal(JSON.stringify(networkResult).includes(fakeKey), false);

  const invalid = fakeFetch(() => new Response(`not json ${fakeKey}`, { status: 200 }));
  const invalidResult = await createExaRestSearch({
    fetch: invalid.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs" }, freshSignal());
  assert.equal(invalid.calls.length, 1);
  assert.equal(invalidResult.ok, false);
  assert.equal(invalidResult.failures[0]?.code, "backend-error");
  assert.equal(JSON.stringify(invalidResult).includes(fakeKey), false);

  const missingResults = fakeFetch(() => jsonResponse({ data: [] }));
  const shapeResult = await createExaRestSearch({
    fetch: missingResults.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs" }, freshSignal());
  assert.equal(shapeResult.ok, false);
  assert.equal(shapeResult.failures[0]?.code, "backend-error");
});

test("rejects invalid request fields without reading a key or calling fetch", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  let reads = 0;
  const dispatch = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => {
      reads += 1;
      return fakeKey;
    },
  });
  const invalid = [
    { query: "" },
    { query: "   " },
    { query: "x".repeat(2001) },
    { query: "node docs", limit: 0 },
    { query: "node docs", limit: 11 },
    { query: "node docs", limit: 1.5 },
    { query: "node docs", objective: "x".repeat(8001) },
    { query: "node docs", url: "https://example.test/" },
  ];
  for (const request of invalid) {
    const result = await dispatch(request as Parameters<typeof dispatch>[0], freshSignal());
    assert.equal(result.ok, false);
    assert.equal(result.failures[0]?.code, "invalid-request");
  }
  assert.equal(calls.length, 0);
  assert.equal(reads, 0);
});

test("empty and unusable result sets return no-results", async () => {
  const empty = fakeFetch(() => jsonResponse({ results: [] }));
  const emptyResult = await createExaRestSearch({
    fetch: empty.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs" }, freshSignal());
  assert.equal(emptyResult.ok, false);
  assert.equal(emptyResult.failures[0]?.code, "no-results");

  const unusable = fakeFetch(() => jsonResponse({
    results: [
      { title: "Bad scheme", url: "javascript:alert(1)", highlights: ["SECRET_BAD_SCHEME"] },
      { title: "Credentials", url: "https://user:pass@example.com/", highlights: ["SECRET_CREDENTIALS"] },
      { title: "Missing URL", highlights: ["SECRET_NO_URL"] },
    ],
  }));
  const unusableResult = await createExaRestSearch({
    fetch: unusable.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs" }, freshSignal());
  assert.equal(unusableResult.ok, false);
  assert.equal(unusableResult.failures[0]?.code, "no-results");
  const serialized = JSON.stringify(unusableResult);
  for (const marker of ["SECRET_BAD_SCHEME", "SECRET_CREDENTIALS", "SECRET_NO_URL", "user:pass"]) {
    assert.equal(serialized.includes(marker), false);
  }
});

test("selects only title, safe URL, and bounded highlights with cleaned controls and redacted keys", async () => {
  const encodedKey = encodeURIComponent(fakeKey);
  const payload = {
    results: [
      {
        title: `Unsafe ${fakeKey}`,
        url: "https://user:pass@example.com/private",
        highlights: ["CREDENTIAL_TITLE_LEAK"],
      },
      {
        title: `Safe ${fakeKey}\u0000\u001b[31m title`,
        url: `https://example.com/page?api_key=${encodedKey}`,
        highlights: [
          `Useful ${fakeKey}\u0000\u001b[31mhighlight`,
          "keep second",
          ...Array.from({ length: 8 }, (_, index) => `extra-${index}`),
        ],
        author: "SECRET_AUTHOR",
        publishedDate: "SECRET_DATE",
        summary: "SECRET_SUMMARY",
        text: "SECRET_TEXT",
        image: "SECRET_IMAGE",
        favicon: "SECRET_FAVICON",
        id: "SECRET_ID",
      },
      {
        title: "Empty credentials",
        url: "https://@example.com/",
        highlights: ["SECRET_EMPTY_CREDENTIALS"],
      },
    ],
    requestId: "SECRET_REQUEST_ID",
    costDollars: { total: 999 },
  };
  const { fetchImpl } = fakeFetch(() => jsonResponse(payload));
  const result = await createExaRestSearch({ fetch: fetchImpl, readApiKey: () => fakeKey })(
    { query: "node docs", limit: 5 },
    freshSignal(),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.backend, EXA_REST_BACKEND);
  assert.ok(result.text.includes("https://example.com/page"));
  assert.ok(result.text.includes("Useful"));
  assert.ok(result.text.includes("keep second"));
  assert.equal(result.text.includes(fakeKey), false);
  assert.equal(result.text.includes(encodedKey), false);
  assert.equal(result.text.includes("\u0000"), false);
  assert.equal(result.text.includes("\u001b"), false);
  for (const marker of [
    "CREDENTIAL_TITLE_LEAK", "SECRET_EMPTY_CREDENTIALS", "user:pass", "@example.com/",
    "SECRET_AUTHOR", "SECRET_DATE", "SECRET_SUMMARY", "SECRET_TEXT", "SECRET_IMAGE",
    "SECRET_FAVICON", "SECRET_ID", "SECRET_REQUEST_ID", "costDollars", "extra-3", "extra-4",
    "extra-5", "extra-6", "extra-7",
  ]) {
    assert.equal(result.text.includes(marker), false, marker);
  }
});

test("rejects decompressed response bodies over 512 KiB and bounds final text to 12k characters", async () => {
  const oversizedBody = `{"results":[{"title":"t","url":"https://example.com/","highlights":["${"x".repeat(512 * 1024)}"]}]}`;
  const oversized = fakeFetch(() => new Response(oversizedBody, { status: 200 }));
  const oversizedResult = await createExaRestSearch({
    fetch: oversized.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs" }, freshSignal());
  assert.equal(oversizedResult.ok, false);
  assert.equal(oversizedResult.failures[0]?.code, "backend-error");
  assert.equal(JSON.stringify(oversizedResult).includes("x".repeat(64)), false);

  const many = {
    results: Array.from({ length: 10 }, (_, index) => ({
      title: `Title ${index} ${"t".repeat(1000)}`,
      url: `https://example.com/${index}`,
      highlights: Array.from({ length: 8 }, (_, highlight) => `H${index}-${highlight} ${"h".repeat(1500)}`),
    })),
  };
  const bounded = fakeFetch(() => jsonResponse(many));
  const boundedResult = await createExaRestSearch({
    fetch: bounded.fetchImpl,
    readApiKey: () => fakeKey,
  })({ query: "node docs", limit: 10 }, freshSignal());
  assert.equal(boundedResult.ok, true);
  if (!boundedResult.ok) return;
  assert.ok(boundedResult.text.length <= 12_000);
  assert.ok(boundedResult.text.includes("https://example.com/0"));
  assert.equal(boundedResult.text.includes("H0-5"), false);
  assert.equal(boundedResult.text.includes("https://example.com/9"), false);
});

test("forwards caller abort, rejects promptly, and cancels a late response", async () => {
  let observed: AbortSignal | undefined;
  let resolveFetch!: (response: Response) => void;
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  let cancels = 0;
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    observed = init?.signal ?? undefined;
    notifyStarted();
    return new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
  }) as typeof fetch;
  const dispatch = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => fakeKey,
    timeoutMs: 5000,
  });
  const controller = new AbortController();
  const reason = new Error("caller cancelled fixture");
  const pending = dispatch({ query: "node docs" }, controller.signal);
  await started;
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(observed?.aborted, true);
  const late = new Response(new ReadableStream<Uint8Array>({
    cancel() {
      cancels += 1;
    },
  }));
  resolveFetch(late);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancels, 1);
});

test("caller abort during body reading rejects and cancels the body", async () => {
  let cancels = 0;
  const fetchImpl = (async () => new Response(new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<never>(() => {});
    },
    cancel() {
      cancels += 1;
    },
  }))) as typeof fetch;
  const dispatch = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => fakeKey,
    timeoutMs: 5000,
  });
  const controller = new AbortController();
  const reason = new Error("caller stopped body");
  const pending = dispatch({ query: "node docs" }, controller.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(cancels, 1);
});

test("a pre-aborted caller cannot read a key or start fetch", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  let reads = 0;
  const dispatch = createExaRestSearch({
    fetch: fetchImpl,
    readApiKey: () => {
      reads += 1;
      return fakeKey;
    },
  });
  const controller = new AbortController();
  const reason = new Error("already cancelled");
  controller.abort(reason);
  await assert.rejects(dispatch({ query: "node docs" }, controller.signal), (error) => error === reason);
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
});

test("aborting before the queued request starts cannot dial Exa", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ results: [] }));
  const dispatch = createExaRestSearch({ fetch: fetchImpl, readApiKey: () => fakeKey });
  const controller = new AbortController();
  const pending = dispatch({ query: "node docs" }, controller.signal);
  const reason = new Error("cancelled before dial");
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.deepEqual(calls, []);
});

test("timeout covers both a hung connection and a hung response body", async () => {
  let observed: AbortSignal | undefined;
  const hungConnection = ((_input: string | URL | Request, init?: RequestInit) => {
    observed = init?.signal ?? undefined;
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  const connectionResult = await withKeepAlive(() => createExaRestSearch({
    fetch: hungConnection,
    readApiKey: () => fakeKey,
    timeoutMs: 25,
  })({ query: "node docs" }, freshSignal()));
  assert.equal(connectionResult.ok, false);
  assert.equal(connectionResult.failures[0]?.code, "timeout");
  assert.equal(observed?.aborted, true);

  let cancels = 0;
  const hungBody = (async () => new Response(new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<never>(() => {});
    },
    cancel() {
      cancels += 1;
    },
  }))) as typeof fetch;
  const bodyResult = await withKeepAlive(() => createExaRestSearch({
    fetch: hungBody,
    readApiKey: () => fakeKey,
    timeoutMs: 25,
  })({ query: "node docs" }, freshSignal()));
  assert.equal(bodyResult.ok, false);
  assert.equal(bodyResult.failures[0]?.code, "timeout");
  assert.equal(cancels, 1);
});
