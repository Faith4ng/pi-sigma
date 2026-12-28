import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { abortable, checkRunning } from "../../sigma/run-lifecycle.ts";

export const LIBRARIAN_SEARCH_GRANT_ENV = "PI_SIGMA_LIBRARIAN_SEARCH_GRANT";
const REQUEST_TIMEOUT_MS = 35_000;
const MAX_UNIX_PATH_BYTES = 103;
const MAX_GRANT_BYTES = 512;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const FAILURE_CODES = [
  "not-configured", "unavailable", "incompatible", "auth", "rate-limit",
  "timeout", "policy", "backend-error", "no-results", "invalid-request",
] as const;

export interface LibrarianSearchRequest {
  query: string;
  limit?: number;
  objective?: string;
}

export interface LibrarianSearchFailure {
  backend?: string;
  code: typeof FAILURE_CODES[number];
  message: string;
}

export type LibrarianSearchOutcome =
  | { ok: true; backend: string; text: string; failures: LibrarianSearchFailure[] }
  | { ok: false; failures: LibrarianSearchFailure[] };

export type LibrarianSearchDispatch = (request: LibrarianSearchRequest, signal: AbortSignal) => Promise<LibrarianSearchOutcome>;

function failure(code: LibrarianSearchFailure["code"], message: string): LibrarianSearchOutcome {
  return { ok: false, failures: [{ code, message }] };
}

const unavailable = () => failure("unavailable", "The owning attempt's librarian search bridge is unavailable.");
const timedOut = () => failure("timeout", "Librarian search exceeded its request deadline.");
const invalid = () => failure("invalid-request", "Search requires a non-empty query (max 2000 characters), an optional integer limit from 1 to 10, and an optional objective (max 8000 characters).");

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function normalizeRequest(value: unknown): LibrarianSearchRequest | undefined {
  const input = record(value);
  if (!input || !Object.keys(input).every((key) => key === "query" || key === "limit" || key === "objective")) return undefined;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query || query.length > 2000) return undefined;
  const request: LibrarianSearchRequest = { query };
  const { limit, objective } = input;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10) return undefined;
    request.limit = limit;
  }
  if (objective !== undefined) {
    if (typeof objective !== "string") return undefined;
    const trimmed = objective.trim();
    if (trimmed.length > 8000) return undefined;
    if (trimmed) request.objective = trimmed;
  }
  return request;
}

function normalizeResponse(value: unknown, bearer: string): LibrarianSearchOutcome | undefined {
  const input = record(value);
  if (!input || !Array.isArray(input.failures) || input.failures.length > 8) return undefined;
  const redact = (value: string) => value.split(bearer).join("[redacted]");
  const failures: LibrarianSearchFailure[] = [];
  for (const entry of input.failures) {
    const item = record(entry);
    const code = FAILURE_CODES.find((candidate) => candidate === item?.code);
    if (!item || !code || typeof item.message !== "string") return undefined;
    failures.push({
      code,
      message: redact(item.message).replace(/\bBearer\s+[\w.~+/=-]+/gi, "Bearer [redacted]").slice(0, 500),
      ...(typeof item.backend === "string" ? { backend: redact(item.backend).slice(0, 160) } : {}),
    });
  }
  if (input.ok === false) return { ok: false, failures };
  if (input.ok !== true || typeof input.backend !== "string" || typeof input.text !== "string") return undefined;
  return { ok: true, backend: redact(input.backend).slice(0, 160), text: redact(input.text).slice(0, 24_000), failures };
}

async function readJson(stream: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("search message exceeds byte limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

function respond(res: ServerResponse, status: number, outcome: LibrarianSearchOutcome): void {
  if (res.destroyed) return;
  const body = JSON.stringify(outcome);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" });
  res.end(body);
}

function accepts(req: IncomingMessage): boolean {
  const length = req.headers["content-length"];
  return req.method === "POST" && req.url === "/search"
    && req.headers["content-type"] === "application/json"
    && req.headers["transfer-encoding"] === undefined && req.headers["content-encoding"] === undefined
    && typeof length === "string" && /^\d+$/.test(length) && Number(length) > 0 && Number(length) <= MAX_REQUEST_BYTES;
}

/**
 * One attempt, one private Unix socket, one operation. The calling manager
 * supplies its tool-guard-protected state root, never a caller-chosen path.
 * The grant file is not a security boundary against another OS process of
 * the same user; it prevents privilege transfer through child tools or argv.
 */
export async function openLibrarianSearchBridge(
  root: string,
  dispatch: LibrarianSearchDispatch,
  signal: AbortSignal,
): Promise<{ grantPath: string; close(): Promise<void> }> {
  checkRunning(signal);
  if (!isAbsolute(root)) throw new Error("librarian search state root must be absolute");
  const directory = mkdtempSync(join(root, "l"));
  const socketPath = join(directory, "s");
  const grantPath = join(directory, "g");
  const bearer = randomBytes(32).toString("base64url");
  const auth = Buffer.from(`Bearer ${bearer}`);
  const lifetime = new AbortController();
  let busy = false;
  let closing: Promise<void> | undefined;

  async function search(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.shouldKeepAlive = false;
    if (!accepts(req)) return respond(res, 400, invalid());
    const credential = Buffer.from(req.headers.authorization ?? "");
    if (credential.length !== auth.length || !timingSafeEqual(credential, auth)) {
      return respond(res, 401, failure("auth", "Librarian search authorization failed."));
    }
    const disconnect = new AbortController();
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const call = AbortSignal.any([lifetime.signal, disconnect.signal, deadline]);
    const onClose = () => disconnect.abort();
    res.once("close", onClose);
    try {
      const input = normalizeRequest(await abortable(readJson(req, MAX_REQUEST_BYTES), call));
      checkRunning(call);
      if (!input) return respond(res, 400, invalid());
      if (busy) return respond(res, 503, unavailable());
      busy = true;
      try {
        const outcome = normalizeResponse(await abortable(dispatch(input, call), call), bearer);
        checkRunning(call);
        return respond(res, 200, outcome ?? failure("backend-error", "Invalid search backend response."));
      } catch {
        if (!call.aborted) return respond(res, 200, failure("backend-error", "Search backend failed."));
        checkRunning(call);
      } finally {
        busy = false;
      }
    } catch {
      if (deadline.aborted) respond(res, 408, timedOut());
      else if (!call.aborted) respond(res, 400, invalid());
    } finally {
      res.off("close", onClose);
    }
  }

  const server = createServer({ maxHeaderSize: 4096, requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => {
    res.on("error", () => {});
    void search(req, res).catch(() => res.destroy());
  });
  server.maxConnections = 4;
  server.maxRequestsPerSocket = 1;
  server.on("connection", (socket) => {
    const deadline = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS + 1000);
    deadline.unref();
    socket.once("close", () => clearTimeout(deadline));
  });
  server.on("error", () => {});

  const close = () => closing ??= (async () => {
    lifetime.abort();
    signal.removeEventListener("abort", onAbort);
    if (server.listening) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    // Only the directory mkdtemp allocated for this grant is ever removed.
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* already revoked */ }
  })();
  const onAbort = () => { void close(); };
  try {
    if (Buffer.byteLength(socketPath) > MAX_UNIX_PATH_BYTES) throw new Error("librarian search socket path is too long");
    chmodSync(directory, 0o700);
    const listening = once(server, "listening");
    server.listen(socketPath);
    await listening;
    checkRunning(signal);
    server.unref();
    writeFileSync(grantPath, JSON.stringify({ socketPath, bearer }), { mode: 0o600, flag: "wx" });
    signal.addEventListener("abort", onAbort, { once: true });
    return { grantPath, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function readGrant(path: string): { socketPath: string; bearer: string } | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size <= 0 || stat.size > MAX_GRANT_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_GRANT_BYTES + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes <= 0 || bytes > MAX_GRANT_BYTES) return undefined;
    const grant = record(JSON.parse(buffer.toString("utf8", 0, bytes)));
    const socketPath = join(dirname(path), "s");
    const bearer = grant?.bearer;
    if (grant?.socketPath !== socketPath || Buffer.byteLength(socketPath) > MAX_UNIX_PATH_BYTES
      || typeof bearer !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(bearer)) return undefined;
    return { socketPath, bearer };
  } finally {
    closeSync(fd);
  }
}

/** The child can call only the attempt's authenticated local socket. */
export async function requestLibrarianSearch(
  grantPath: string,
  request: LibrarianSearchRequest,
  signal?: AbortSignal,
): Promise<LibrarianSearchOutcome> {
  checkRunning(signal);
  const input = normalizeRequest(request);
  if (!input) return invalid();
  if (!grantPath) return failure("not-configured", "No librarian search bridge was granted to this attempt.");
  if (!isAbsolute(grantPath)) return unavailable();
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS + 2000);
  const call = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let req: ReturnType<typeof httpRequest> | undefined;
  try {
    const grant = readGrant(grantPath);
    if (!grant) return failure("incompatible", "Invalid librarian search grant.");
    const body = JSON.stringify(input);
    req = httpRequest({ socketPath: grant.socketPath, method: "POST", path: "/search", agent: false, signal: call, headers: {
      authorization: `Bearer ${grant.bearer}`, "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close",
    } });
    req.on("error", () => {});
    const response = once(req, "response", { signal: call });
    req.end(body);
    const [res] = await response as [IncomingMessage];
    const outcome = normalizeResponse(await abortable(readJson(res, MAX_RESPONSE_BYTES), call), grant.bearer);
    checkRunning(call);
    return outcome ?? failure("incompatible", "Invalid librarian search bridge response.");
  } catch {
    checkRunning(signal);
    return deadline.aborted ? timedOut() : unavailable();
  } finally {
    req?.destroy();
  }
}
