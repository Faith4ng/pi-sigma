import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request as createHttpRequest, type IncomingMessage } from "node:http";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import {
  openLibrarianSearchBridge,
  requestLibrarianSearch,
  type LibrarianSearchOutcome,
  type LibrarianSearchRequest,
} from "../../runtime/modules/subagent/librarian-search-bridge.ts";

const WAIT_MS = 2_000;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(work: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), WAIT_MS);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function grantOf(grantPath: string): { socketPath: string; bearer: string } {
  return JSON.parse(readFileSync(grantPath, "utf8")) as { socketPath: string; bearer: string };
}

function rawSearchRequest(
  socketPath: string,
  bearer: string,
  payload: unknown,
  onResponse?: (response: IncomingMessage) => void,
): ReturnType<typeof createHttpRequest> {
  const body = JSON.stringify(payload);
  const request = createHttpRequest(
    {
      socketPath,
      path: "/search",
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        authorization: `Bearer ${bearer}`,
        connection: "close",
      },
    },
    onResponse,
  );
  request.end(body);
  return request;
}

function rawSearchOutcome(
  socketPath: string,
  bearer: string,
  payload: unknown,
): Promise<LibrarianSearchOutcome> {
  return new Promise<LibrarianSearchOutcome>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const body = JSON.stringify(payload);
    const request = createHttpRequest(
      {
        socketPath,
        path: "/search",
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          authorization: `Bearer ${bearer}`,
          connection: "close",
        },
      },
      (response) => {
        response.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as LibrarianSearchOutcome);
          } catch (error) {
            reject(error);
          }
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

test("bridge exposes a private per-attempt channel and serves two normalized searches", async (t) => {
  const root = tempDir("pi-sigma-search-bridge-");
  chmodSync(root, 0o755);
  const attempts = new AbortController();
  const calls: Array<{ request: LibrarianSearchRequest; signal: AbortSignal }> = [];
  const bridge = await openLibrarianSearchBridge(
    root,
    async (request, signal): Promise<LibrarianSearchOutcome> => {
      calls.push({ request, signal });
      return {
        ok: true,
        backend: "stub",
        text: `hit:${request.query}:${request.limit ?? 0}:${request.objective ?? ""}`,
        failures: [],
      };
    },
    attempts.signal,
  );
  t.after(() => bridge.close());

  const grantPath = bridge.grantPath;
  const channelDir = dirname(grantPath);
  assert.equal(relative(root, channelDir).includes(sep), false, "channel dir is a direct child of root");
  if (process.platform !== "win32") {
    assert.equal(statSync(channelDir).mode & 0o777, 0o700);
    assert.equal(statSync(grantPath).mode & 0o777, 0o600);
    assert.equal(statSync(root).mode & 0o777, 0o755, "the caller's root permissions are untouched");
  }

  const grant = grantOf(grantPath);
  assert.deepEqual(Object.keys(grant).sort(), ["bearer", "socketPath"]);
  assert.equal(isAbsolute(grant.socketPath), true);
  if (process.platform === "win32") {
    assert.match(grant.socketPath, /^\\\\\.\\pipe\\pi-sigma-search-[0-9a-f]{64}$/);
  } else {
    assert.equal(grant.socketPath, join(channelDir, "s"));
    assert.equal(existsSync(grant.socketPath), true);
  }
  assert.ok(grant.bearer.length >= 32, "bearer is a random per-attempt secret");
  assert.equal(grantPath.includes(grant.bearer), false);
  assert.equal(channelDir.includes(grant.bearer), false);

  const first = await requestLibrarianSearch(grantPath, {
    query: "  first query  ",
    limit: 3,
    objective: "  primary sources  ",
  });
  const second = await requestLibrarianSearch(grantPath, { query: "second query" });

  assert.deepEqual(first, {
    ok: true,
    backend: "stub",
    text: "hit:first query:3:primary sources",
    failures: [],
  });
  assert.deepEqual(second, {
    ok: true,
    backend: "stub",
    text: "hit:second query:0:",
    failures: [],
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.request, {
    query: "first query",
    limit: 3,
    objective: "primary sources",
  });
  assert.deepEqual(calls[1]?.request, { query: "second query" });
  assert.equal(calls[0]?.signal.aborted, false);
  assert.equal(JSON.stringify(first).includes(grant.bearer), false);
  assert.equal(JSON.stringify(second).includes(grant.bearer), false);

  await bridge.close();
  assert.equal(existsSync(channelDir), false);
  assert.equal(existsSync(grant.socketPath), false);
  assert.equal(existsSync(root), true);
  if (process.platform !== "win32") assert.equal(statSync(root).mode & 0o777, 0o755);
});

test("bridge rejects extra fields and wrong bearer authorization", async (t) => {
  const root = tempDir("pi-sigma-search-bridge-");
  let calls = 0;
  const bridge = await openLibrarianSearchBridge(
    root,
    async (): Promise<LibrarianSearchOutcome> => {
      calls += 1;
      return { ok: true, backend: "stub", text: "ok", failures: [] };
    },
    new AbortController().signal,
  );
  t.after(() => bridge.close());

  const invalidPayloads: unknown[] = [
    { query: "x", tool: "web_search" },
    { query: "x", url: "https://example.test/result" },
    { query: "x", headers: { authorization: "Bearer nope" } },
    { query: "x", limit: 0 },
    { query: "x", limit: 11 },
    { query: "x", limit: 1.5 },
    { query: "  ", limit: 1 },
    { query: "x", objective: 12 },
    { query: "x".repeat(2_001) },
  ];
  for (const payload of invalidPayloads) {
    const outcome = await requestLibrarianSearch(
      bridge.grantPath,
      payload as unknown as LibrarianSearchRequest,
    );
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failures[0]?.code, "invalid-request");
  }
  assert.equal(calls, 0);

  const grant = grantOf(bridge.grantPath);
  if (process.platform !== "win32") {
    chmodSync(bridge.grantPath, 0o644);
    const exposed = await requestLibrarianSearch(bridge.grantPath, { query: "must not be forwarded" });
    assert.equal(exposed.failures[0]?.code, "incompatible");
    assert.equal(calls, 0);
    chmodSync(bridge.grantPath, 0o600);
  }
  const raw = await rawSearchOutcome(grant.socketPath, grant.bearer, {
    query: "raw",
    tool: "web_search",
  });
  assert.equal(raw.ok, false);
  assert.equal(raw.failures[0]?.code, "invalid-request");
  writeFileSync(bridge.grantPath, JSON.stringify({ ...grant, socketPath: grant.socketPath + "-foreign" }));
  const redirected = await requestLibrarianSearch(bridge.grantPath, { query: "must not be forwarded" });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.failures[0]?.code, "incompatible");
  assert.equal(calls, 0);

  writeFileSync(
    bridge.grantPath,
    JSON.stringify({ socketPath: grant.socketPath, bearer: "wrong-bearer-token" }),
  );
  const auth = await requestLibrarianSearch(bridge.grantPath, { query: "authorized?" });
  assert.equal(auth.ok, false);
  assert.equal(auth.failures[0]?.code, "auth");
  assert.equal(calls, 0);
  const serialized = JSON.stringify(auth);
  assert.equal(serialized.includes(grant.bearer), false);
  assert.equal(serialized.includes("wrong-bearer-token"), false);
});

test("a disconnected client cancels the active dispatcher", async (t) => {
  const root = tempDir("pi-sigma-search-bridge-");
  const started = deferred<void>();
  const canceled = deferred<void>();
  let dispatchSignal: AbortSignal | undefined;
  const bridge = await openLibrarianSearchBridge(
    root,
    (_request, signal): Promise<LibrarianSearchOutcome> => {
      dispatchSignal = signal;
      started.resolve();
      return new Promise<LibrarianSearchOutcome>((_resolve, reject) => {
        const abort = () => {
          canceled.resolve();
          reject(signal.reason ?? new Error("aborted"));
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
    new AbortController().signal,
  );
  t.after(() => bridge.close());

  const grant = grantOf(bridge.grantPath);
  const request = rawSearchRequest(grant.socketPath, grant.bearer, { query: "wait forever" });
  request.on("error", () => {});
  await withTimeout(started.promise, "dispatch start");
  assert.ok(dispatchSignal);
  request.destroy();
  await withTimeout(canceled.promise, "dispatch cancellation");
  assert.equal(dispatchSignal?.aborted, true);
});

test("ending the attempt signal cancels dispatch and removes the channel", async (t) => {
  const root = tempDir("pi-sigma-search-bridge-");
  const attempt = new AbortController();
  const started = deferred<void>();
  const canceled = deferred<void>();
  let dispatchSignal: AbortSignal | undefined;
  const bridge = await openLibrarianSearchBridge(
    root,
    (_request, signal): Promise<LibrarianSearchOutcome> => {
      dispatchSignal = signal;
      started.resolve();
      return new Promise<LibrarianSearchOutcome>((_resolve, reject) => {
        const abort = () => {
          canceled.resolve();
          reject(signal.reason ?? new Error("aborted"));
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
    attempt.signal,
  );
  t.after(() => bridge.close());

  const grantPath = bridge.grantPath;
  const channelDir = dirname(grantPath);
  const grant = grantOf(grantPath);
  const pending = requestLibrarianSearch(grantPath, { query: "wait" });
  await withTimeout(started.promise, "dispatch start");
  attempt.abort();
  await withTimeout(canceled.promise, "dispatch cancellation");
  assert.equal(dispatchSignal?.aborted, true);

  const outcome = await withTimeout(pending, "client settlement");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failures[0]?.code, "unavailable");
  await waitFor(
    () => !existsSync(grantPath) && !existsSync(grant.socketPath) && !existsSync(channelDir),
    "channel cleanup after attempt abort",
  );
  assert.equal(existsSync(root), true);
  await bridge.close();
});

test("close retires the channel and later calls are unavailable", async (t) => {
  const root = tempDir("pi-sigma-search-bridge-");
  let calls = 0;
  const bridge = await openLibrarianSearchBridge(
    root,
    async (): Promise<LibrarianSearchOutcome> => {
      calls += 1;
      return { ok: true, backend: "stub", text: "ok", failures: [] };
    },
    new AbortController().signal,
  );
  t.after(() => bridge.close());

  const grantPath = bridge.grantPath;
  const channelDir = dirname(grantPath);
  const grant = grantOf(grantPath);
  assert.equal((await requestLibrarianSearch(grantPath, { query: "before" })).ok, true);

  await bridge.close();
  await bridge.close();
  assert.equal(existsSync(grantPath), false);
  assert.equal(existsSync(grant.socketPath), false);
  assert.equal(existsSync(channelDir), false);
  assert.equal(existsSync(root), true);

  const after = await requestLibrarianSearch(grantPath, { query: "after" });
  assert.equal(after.ok, false);
  assert.equal(after.failures[0]?.code, "unavailable");
  assert.equal(JSON.stringify(after).includes(grant.bearer), false);
  assert.equal(calls, 1);
});

test("missing grant paths and blank paths report sanitized failures", async () => {
  const root = tempDir("pi-sigma-search-bridge-");
  const missing = await requestLibrarianSearch(join(root, "missing-grant"), { query: "x" });
  assert.equal(missing.ok, false);
  assert.equal(missing.failures[0]?.code, "unavailable");

  const blank = await requestLibrarianSearch("", { query: "x" });
  assert.equal(blank.ok, false);
  assert.equal(blank.failures[0]?.code, "not-configured");
});

test("dispatcher errors are sanitized and outcomes are bounded and passed through", async (t) => {
  const root = tempDir("pi-sigma-search-bridge-");
  const secret = "raw-secret-token-must-not-leak";
  let mode: "throw" | "fail" | "echo" = "throw";
  let leakedBearer = "";
  const bridge = await openLibrarianSearchBridge(
    root,
    async (): Promise<LibrarianSearchOutcome> => {
      if (mode === "throw") throw new Error(`backend exploded: ${secret}`);
      if (mode === "fail") {
        return {
          ok: false,
          failures: [{ backend: "exa", code: "rate-limit", message: "quota exhausted" }],
        };
      }
      return {
        ok: true,
        backend: "stub",
        text: `token=${leakedBearer}`,
        failures: [{ code: "auth", message: `Bearer ${leakedBearer}` }],
      };
    },
    new AbortController().signal,
  );
  t.after(() => bridge.close());

  const thrown = await requestLibrarianSearch(bridge.grantPath, { query: "boom" });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.failures[0]?.code, "backend-error");
  const serialized = JSON.stringify(thrown);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(grantOf(bridge.grantPath).bearer), false);
  assert.doesNotMatch(thrown.failures[0]?.message ?? "", /exploded/);

  mode = "fail";
  const failed = await requestLibrarianSearch(bridge.grantPath, { query: "quota" });
  assert.deepEqual(failed, {
    ok: false,
    failures: [{ backend: "exa", code: "rate-limit", message: "quota exhausted" }],
  });

  leakedBearer = grantOf(bridge.grantPath).bearer;
  mode = "echo";
  const echoed = await requestLibrarianSearch(bridge.grantPath, { query: "echo" });
  assert.equal(echoed.ok, true);
  assert.equal(JSON.stringify(echoed).includes(leakedBearer), false);
  assert.match(echoed.ok ? echoed.text : "", /\[redacted\]/);
});
