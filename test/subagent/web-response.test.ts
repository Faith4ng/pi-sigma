import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { boundedResponse, requestBudget } from "../../runtime/modules/subagent/child/web-response.ts";
import { fetchSafeUrl, parseEgressTrustPolicy } from "../../runtime/modules/subagent/child/librarian-tools.ts";

const policy = parseEgressTrustPolicy({});
const resolvePublic = async () => ["93.184.216.34"];
const never = () => new Promise<never>(() => {});
const asFetch = (fn: (...args: any[]) => Promise<Response>) => fn as typeof fetch;
function fixture(chunks: Uint8Array[], hang = false, cancelHangs = false) {
  let pulls = 0, cancels = 0;
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else if (hang) return never();
      else controller.close();
    },
    cancel() { cancels++; if (cancelHangs) return never(); },
  }, { highWaterMark: 0 }));
  return { response, pulls: () => pulls, cancels: () => cancels };
}
// Production deadlines are unref'ed; keep only these intentionally hung fixtures alive.
let keepAlive: ReturnType<typeof setInterval>;
test.beforeEach(() => { keepAlive = setInterval(() => {}, 1000); });
test.afterEach(() => clearInterval(keepAlive));

test("streaming truncation bounds retained bytes and stops an unending source", async () => {
  const source = fixture([new Uint8Array(1024 * 1024)], true, true);
  const result = boundedResponse(source.response, requestBudget([], 1000), { maxBytes: 16, truncate: true });
  assert.equal(source.pulls(), 0, "no eagerly buffered final response");
  assert.equal((await result.response.arrayBuffer()).byteLength, 16);
  assert.deepEqual(result.body, { bytes: 16, truncated: true });
  assert.equal(source.pulls(), 1); assert.equal(source.cancels(), 1);
});

test("JSON/SSE over the decompressed byte limit rejects instead of accepting a valid prefix", async () => {
  const bytes = new TextEncoder().encode('{"results":[]}');
  const source = fixture([bytes, new Uint8Array(32)], true);
  const result = boundedResponse(source.response, requestBudget([], 1000), { maxBytes: bytes.length });
  await assert.rejects(result.response.text(), /partial JSON\/SSE was rejected/);
  assert.equal(source.cancels(), 1); assert.equal(result.body.truncated, true);
});

test("exact-limit multibyte responses decode correctly across chunk boundaries", async () => {
  const bytes = new TextEncoder().encode("中文🙂");
  const source = fixture([bytes.slice(0, 1), bytes.slice(1, 7), bytes.slice(7)]);
  const result = boundedResponse(source.response, requestBudget([], 1000), { maxBytes: bytes.length });
  assert.equal(await result.response.text(), "中文🙂");
  assert.deepEqual(result.body, { bytes: bytes.length, truncated: false });
  assert.equal(source.cancels(), 0);
});

test("caller cancellation interrupts a stuck body even if source cancellation never resolves", async () => {
  const controller = new AbortController(), reason = new Error("caller stopped");
  const source = fixture([], true, true);
  const result = boundedResponse(source.response, requestBudget([controller.signal], 1000), {});
  const rejected = assert.rejects(result.response.text(), (error) => error === reason);
  controller.abort(reason); await rejected;
  assert.equal(source.cancels(), 1);
});

for (const stage of ["DNS", "headers", "body"] as const) {
  test(`one request deadline bounds hung ${stage} independent of the caller wall budget`, async () => {
    const source = fixture([], true, true);
    let requests = 0;
    const fetcher = asFetch(async () => { requests++; return stage === "headers" ? never() : source.response; });
    const resolveHost = stage === "DNS" ? never : resolvePublic;
    const started = Date.now();
    await assert.rejects(async () => {
      const fetched = await fetchSafeUrl("https://example.test/", undefined, fetcher, resolveHost, policy, {}, "any-public", { timeoutMs: 30 });
      await fetched.response.text();
    }, (error: any) => error.category === "timeout");
    assert.ok(Date.now() - started < 1000);
    if (stage === "DNS") assert.equal(requests, 0);
    if (stage === "body") assert.equal(source.cancels(), 1);
  });
}

test("a fetch ignoring AbortSignal has its late response cancelled", async () => {
  let deliver!: (response: Response) => void;
  const source = fixture([], true);
  const pending = fetchSafeUrl("https://example.test/", undefined, asFetch(() => new Promise((resolve) => { deliver = resolve; })),
    resolvePublic, policy, {}, "any-public", { timeoutMs: 30 });
  await assert.rejects(pending, (error: any) => error.category === "timeout");
  deliver(source.response); await delay(0);
  assert.equal(source.cancels(), 1);
});

test("DNS resolving after cancellation never triggers a late HTTP request", async () => {
  let deliver!: (value: string[]) => void, requests = 0;
  const controller = new AbortController();
  const pending = fetchSafeUrl("https://example.test/", controller.signal,
    asFetch(async () => { requests++; return new Response("bad"); }), () => new Promise((resolve) => { deliver = resolve; }), policy);
  const check = assert.rejects(pending, /abort/i);
  controller.abort(); await check; deliver(["93.184.216.34"]); await delay(0);
  assert.equal(requests, 0);
});

test("a pre-aborted request cannot start DNS or fetch, including RequestInit.signal", async () => {
  const controller = new AbortController(); controller.abort(); let dns = 0, requests = 0;
  await assert.rejects(fetchSafeUrl("https://example.test/", undefined,
    asFetch(async () => { requests++; return new Response(""); }), async () => { dns++; return ["93.184.216.34"]; },
    policy, { signal: controller.signal }), /abort/i);
  assert.equal(dns, 0); assert.equal(requests, 0);
});

test("a rejected redirect still cancels its body without fetching the blocked target", async () => {
  let cancels = 0, requests = 0;
  await assert.rejects(fetchSafeUrl("https://example.test/", undefined, asFetch(async () => {
    requests++; return new Response(new ReadableStream({ cancel() { cancels++; } }), { status: 302, headers: { location: "http://127.0.0.1/private" } });
  }), resolvePublic, policy), /blocked/);
  assert.equal(cancels, 1); assert.equal(requests, 1);
});

test("an independently cancelled request stops waiting without cancelling another caller", async () => {
  const controller = new AbortController();
  let releaseFirst!: (response: Response) => void;
  const requests: string[] = [];
  const fetcher = asFetch(async (input) => {
    const host = new URL(String(input)).hostname;
    requests.push(host);
    if (host === "first.example.test") return new Promise<Response>((resolve) => { releaseFirst = resolve; });
    return new Response("second fixture");
  });
  const first = fetchSafeUrl("https://first.example.test/", controller.signal, fetcher, resolvePublic, policy);
  const second = fetchSafeUrl("https://second.example.test/", undefined, fetcher, resolvePublic, policy);
  await delay(0);
  const cancelled = assert.rejects(first, /abort/i);
  controller.abort();
  await cancelled;
  const secondFetched = await second;
  assert.equal(await secondFetched.response.text(), "second fixture");
  assert.deepEqual(requests.sort(), ["first.example.test", "second.example.test"]);
  releaseFirst(new Response("late first fixture"));
  await delay(0);
});

test("fetchSafeUrl rejects or truncates oversized bodies according to the requested limit", async () => {
  let requests = 0, cancels = 0;
  const fetcher = asFetch(async () => {
    requests++;
    return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { cancels++; } }));
  });
  const rejected = await fetchSafeUrl("https://example.test/", undefined, fetcher, resolvePublic, policy, {}, "any-public", { maxBytes: 128 });
  await assert.rejects(rejected.response.text(), /partial JSON\/SSE was rejected/);
  assert.equal(cancels, 1); assert.equal(requests, 1);
  const truncated = await fetchSafeUrl("https://example.test/", undefined, fetcher, resolvePublic, policy, {}, "any-public", { maxBytes: 128, truncate: true });
  assert.equal((await truncated.response.arrayBuffer()).byteLength, 128);
  assert.equal(truncated.body.truncated, true);
  assert.equal(requests, 2);
});

test("redirect bodies are cancelled without waiting, and redirects share the original deadline", async () => {
  let cancels = 0, requests = 0;
  const fetcher = asFetch(async () => {
    requests++; await delay(12);
    return new Response(new ReadableStream({ cancel() { cancels++; return never(); } }), { status: 302, headers: { location: "/next" } });
  });
  await assert.rejects(fetchSafeUrl("https://example.test/", undefined, fetcher, resolvePublic, policy, {}, "any-public", { timeoutMs: 35 }),
    (error: any) => error.category === "timeout");
  await delay(30);
  assert.equal(cancels, requests, "including a redirect arriving after timeout");
});

test("fetchSafeUrl rejects oversized payloads and classifies body deadlines as timeout", async () => {
  const oversized = fixture([new Uint8Array(64)], true);
  const large = await fetchSafeUrl("https://example.test/", undefined, asFetch(async () => oversized.response),
    resolvePublic, policy, {}, "any-public", { maxBytes: 16 });
  await assert.rejects(large.response.text(), /exceeded 16 bytes/);
  assert.equal(oversized.cancels(), 1);

  const hung = fixture([], true);
  const timed = await fetchSafeUrl("https://example.test/", undefined, asFetch(async () => hung.response),
    resolvePublic, policy, {}, "any-public", { timeoutMs: 30 });
  await assert.rejects(timed.response.text(), (error: any) => error.category === "timeout");
  assert.equal(hung.cancels(), 1);
});

test("unconsumed successful responses are cancelled at the request deadline", async () => {
  const source = fixture([], true);
  await fetchSafeUrl("https://example.test/", undefined, asFetch(async () => source.response), resolvePublic, policy, {}, "any-public", { timeoutMs: 30 });
  await delay(50); assert.equal(source.cancels(), 1);
});
