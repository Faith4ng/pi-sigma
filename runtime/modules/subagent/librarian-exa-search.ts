import { INVALID_SEARCH_REQUEST, normalizeSearchRequest, SEARCH_LIMITS } from "./librarian-search-request.ts";
import { asRecord } from "../../sigma/values.ts";
import { abortable, checkRunning } from "../../sigma/run-lifecycle.ts";
import { EXA_REST_BACKEND } from "../../sigma/search-backends.ts";
import { boundedResponse, cancelResponse, requestBudget, WebResponseError } from "./child/web-response.ts";
import type {
  LibrarianSearchDispatch,
  LibrarianSearchFailure,
  LibrarianSearchOutcome,
  LibrarianSearchRequest,
} from "./librarian-search-bridge.ts";

export { EXA_REST_BACKEND };

const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 12_000;
const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2048;
const MAX_HIGHLIGHTS_PER_RESULT = 5;
const MAX_HIGHLIGHT_CHARS = 1000;

const AUTH_MISSING_MESSAGE = "Exa REST search requires EXA_API_KEY. Set EXA_API_KEY in the parent Pi process environment, then respawn the librarian task.";
const AUTH_REJECTED_MESSAGE = "Exa REST search authentication failed. Check EXA_API_KEY in the parent Pi process environment, then respawn the librarian task.";
const RATE_LIMIT_MESSAGE = "Exa REST search reported a rate limit or exhausted quota. Wait and retry later, or check the Exa plan and billing.";
const TIMEOUT_MESSAGE = "Exa REST search exceeded its request deadline. Retry later.";
const NETWORK_ERROR_MESSAGE = "Exa REST search failed before a valid response was received. Retry later or check network connectivity.";
const INVALID_RESPONSE_MESSAGE = "Exa REST search returned an invalid or oversized response. Retry later or check the Exa service.";
const NO_RESULTS_MESSAGE = "Exa REST search returned no usable results. Try a broader or different query.";

function failure(code: LibrarianSearchFailure["code"], message: string): LibrarianSearchOutcome {
  return { ok: false, failures: [{ backend: EXA_REST_BACKEND, code, message }] };
}

function createRedactor(apiKey: string): (value: string) => string {
  const variants = new Set<string>([apiKey]);
  try {
    const encoded = encodeURIComponent(apiKey);
    if (encoded) variants.add(encoded);
  } catch {
    // A malformed surrogate cannot be URL-encoded; the raw key is still redacted.
  }
  try {
    const escaped = JSON.stringify(apiKey).slice(1, -1);
    if (escaped) variants.add(escaped);
  } catch {
    // Ignore unrepresentable variants; the raw key is still redacted.
  }
  const ordered = [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
  const placeholder = "[redacted]".includes(apiKey) ? "" : "[redacted]";
  return (value: string) => {
    let result = value;
    for (const secret of ordered) result = result.split(secret).join(placeholder);
    // A replacement boundary can synthesize another occurrence; finish without
    // a placeholder so no variant of the known key survives.
    for (const secret of ordered) {
      while (result.includes(secret)) result = result.split(secret).join("");
    }
    return result;
  };
}

function cleanText(value: string): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function boundedText(value: unknown, maxChars: number, redact: (value: string) => string): string {
  if (typeof value !== "string") return "";
  return redact(cleanText(value)).slice(0, maxChars).trim();
}

function safeSourceUrl(value: unknown, redact: (value: string) => string): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw || raw.length > MAX_URL_CHARS) return undefined;
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(raw)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (!parsed.hostname || parsed.username || parsed.password) return undefined;
  const authority = raw.match(/^https?:\/\/([^/?#]*)/i)?.[1];
  if (!authority || authority.includes("@")) return undefined;
  // Keep a usable source URL when only its query/fragment reflects the key.
  // Never rewrite a credential-containing host/path into a different target.
  if (redact(raw) !== raw || redact(parsed.href) !== parsed.href) {
    parsed.search = "";
    parsed.hash = "";
    if (redact(parsed.href) !== parsed.href) return undefined;
  }
  return parsed.href.length <= MAX_URL_CHARS ? parsed.href : undefined;
}

function boundedHighlights(value: unknown, redact: (value: string) => string): string[] {
  if (!Array.isArray(value)) return [];
  const highlights: string[] = [];
  for (const item of value) {
    if (highlights.length >= MAX_HIGHLIGHTS_PER_RESULT) break;
    if (typeof item !== "string") continue;
    const text = redact(cleanText(item)).slice(0, MAX_HIGHLIGHT_CHARS).trim();
    if (text) highlights.push(text);
  }
  return highlights;
}

/** Select only title, safe http(s) URL, and bounded highlights from Exa results. */
function formatResults(payload: unknown, limit: number, redact: (value: string) => string): string | undefined {
  const input = asRecord(payload);
  if (!input || !Array.isArray(input.results)) return undefined;
  const blocks: string[] = [];
  const maxResults = Math.min(limit, SEARCH_LIMITS.max);
  for (const item of input.results) {
    if (blocks.length >= maxResults) break;
    const result = asRecord(item);
    if (!result) continue;
    const url = safeSourceUrl(result.url, redact);
    if (!url) continue;
    const title = boundedText(result.title, MAX_TITLE_CHARS, redact);
    const highlights = boundedHighlights(result.highlights, redact);
    const lines: string[] = [];
    if (title) lines.push(`Title: ${title}`);
    lines.push(`URL: ${url}`);
    if (highlights.length > 0) {
      lines.push("Highlights:");
      for (const highlight of highlights) lines.push(`- ${highlight}`);
    }
    blocks.push(lines.join("\n"));
  }
  const text = blocks.join("\n\n");
  return text ? redact(text).slice(0, MAX_TEXT_CHARS).trim() : "";
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof WebResponseError) return error.category === "timeout";
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "TimeoutError");
}

export function createExaRestSearch(options: {
  fetch?: typeof fetch;
  readApiKey?: () => string | undefined;
  timeoutMs?: number;
} = {}): LibrarianSearchDispatch {
  const fetchImpl = options.fetch ?? fetch;
  const readApiKey = options.readApiKey ?? (() => process.env.EXA_API_KEY);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("Exa REST search timeout must be positive");
  }

  return async (request: LibrarianSearchRequest, signal?: AbortSignal): Promise<LibrarianSearchOutcome> => {
    const caller = signal ?? new AbortController().signal;
    checkRunning(caller);
    const input = normalizeSearchRequest(request);
    if (!input) return failure("invalid-request", INVALID_SEARCH_REQUEST);
    const limit = input.limit ?? SEARCH_LIMITS.default;

    let apiKey = "";
    try {
      const value = readApiKey();
      apiKey = typeof value === "string" ? value.trim() : "";
    } catch {
      apiKey = "";
    }
    checkRunning(caller);
    if (!apiKey) return failure("auth", AUTH_MISSING_MESSAGE);
    const redact = createRedactor(apiKey);

    const requestBody = {
      type: "lite",
      query: input.query,
      numResults: limit,
      ...(input.objective ? { objective: input.objective } : {}),
      contents: { highlights: true },
    };
    const body = JSON.stringify(requestBody);
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      return failure("invalid-request", INVALID_SEARCH_REQUEST);
    }

    const budget = requestBudget([caller], timeoutMs);
    try {
      const pending = Promise.resolve().then(() => {
        checkRunning(budget.signal);
        return fetchImpl(EXA_SEARCH_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": apiKey },
          body,
          redirect: "error",
          signal: budget.signal,
        });
      });
      void pending.then((late) => {
        if (budget.signal.aborted) cancelResponse(late, budget.signal.reason);
      }, () => {});
      let response: Response;
      try {
        response = await abortable(pending, budget.signal);
      } catch (error) {
        if (caller.aborted) checkRunning(caller);
        if (budget.signal.aborted || isTimeoutError(error)) return failure("timeout", TIMEOUT_MESSAGE);
        return failure("backend-error", NETWORK_ERROR_MESSAGE);
      }
      if (caller.aborted) {
        cancelResponse(response, caller.reason);
        checkRunning(caller);
      }
      if (budget.signal.aborted) {
        cancelResponse(response, budget.signal.reason);
        return failure("timeout", TIMEOUT_MESSAGE);
      }
      if (!response.ok) {
        const status = response.status;
        cancelResponse(response);
        if (status === 401 || status === 403) return failure("auth", AUTH_REJECTED_MESSAGE);
        if (status === 402 || status === 429) return failure("rate-limit", RATE_LIMIT_MESSAGE);
        return failure("backend-error", `Exa REST search returned HTTP ${status}.`);
      }

      const bounded = boundedResponse(response, budget, { maxBytes: MAX_RESPONSE_BYTES, truncate: false });
      let payload: unknown;
      try {
        payload = await abortable(bounded.response.json(), budget.signal);
      } catch (error) {
        if (caller.aborted) checkRunning(caller);
        if (budget.signal.aborted || isTimeoutError(error)) return failure("timeout", TIMEOUT_MESSAGE);
        return failure("backend-error", INVALID_RESPONSE_MESSAGE);
      }
      if (caller.aborted) checkRunning(caller);
      if (budget.signal.aborted) return failure("timeout", TIMEOUT_MESSAGE);

      const text = formatResults(payload, limit, redact);
      if (text === undefined) return failure("backend-error", INVALID_RESPONSE_MESSAGE);
      if (!text) return failure("no-results", NO_RESULTS_MESSAGE);
      return { ok: true, backend: EXA_REST_BACKEND, text, failures: [] };
    } catch (error) {
      if (caller.aborted) checkRunning(caller);
      if (budget.signal.aborted || isTimeoutError(error)) return failure("timeout", TIMEOUT_MESSAGE);
      return failure("backend-error", NETWORK_ERROR_MESSAGE);
    } finally {
      budget.dispose();
    }
  };
}
