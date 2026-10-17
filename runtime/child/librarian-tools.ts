import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { decodeHtml, toReadableText } from "./readable-text.ts";
import { abortable, checkRunning } from "../run-lifecycle.ts";
import { boundedResponse, cancelResponse, requestBudget, WebResponseError, type WebResponseLimits } from "./web-response.ts";
import { createPinnedDispatcher, pinnedFetch as fetch } from "./pinned-web-transport.ts";
import type { Dispatcher } from "undici";

const MAX_RETURN_CHARS = 300_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DUCKDUCKGO_ENDPOINT = "https://html.duckduckgo.com/html/";
const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
const TAVILY_ENDPOINT = "https://api.tavily.com/search";

export const WEB_PROVIDER_ORDER = ["exa", "tavily", "duckduckgo"] as const;
export type WebProviderName = typeof WEB_PROVIDER_ORDER[number];

export interface WebResearchProvider {
  readonly name: WebProviderName;
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]>;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirects: number;
  body: { bytes: number; truncated: boolean };
}

export interface SearchExecution {
  results: SearchResult[];
  provider: WebProviderName;
  failures: Array<{
    provider: WebProviderName;
    category: WebFailureCategory;
  }>;
}

type SafeRedirectScope = "any-public" | "same-origin";

export class WebFetchPolicyError extends Error {
  readonly category: WebFailureCategory;

  constructor(message: string, category: WebFailureCategory = "policy") {
    super(message);
    this.name = "WebFetchPolicyError";
    this.category = category;
  }
}

export type WebFailureCategory = "policy" | "dns" | "timeout" | "tls" | "http" | "network" | "auth" | "rate_limit";

class WebRequestError extends Error {
  readonly category: WebFailureCategory;

  constructor(message: string, category: WebFailureCategory) {
    super(message);
    this.name = "WebRequestError";
    this.category = category;
  }
}

export type WebHostResolver = (hostname: string) => Promise<readonly string[]>;

export interface IpCidr {
  readonly family: 4 | 6;
  readonly prefix: number;
  readonly bytes: Uint8Array;
}

export interface EgressTrustPolicy {
  readonly cidrs: readonly IpCidr[];
  readonly trustProxyRanges: boolean;
}

// Defaults from Clash/mihomo's `fake-ip-range` and `fake-ip-range-v6` settings.
export const PROXY_FAKE_IP_CIDRS = ["198.18.0.0/15", "fdfe:dcba:9876::/48"] as const;

const resolveHostAddresses: WebHostResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

const searchParameters = Type.Object({
  query: Type.String({ description: "Search query" }),
  limit: Type.Optional(Type.Number({ description: "Maximum results, default 5" })),
});

const fetchParameters = Type.Object({
  url: Type.String({ description: "HTTP or HTTPS URL" }),
});

const webSearch = makeSearchTool("web_search", "Web Search", "Search the configured guarded provider chain; returns titles, URLs, and snippets.");
const webFetch = makeFetchTool("web_fetch", "Web Fetch", "Fetch an HTTP(S) page and return readable text for source verification.");

function makeSearchTool(name: string, label: string, description: string) {
  return defineTool({
    name,
    label,
    description,
    parameters: searchParameters,
    // Read-style card: folded shows only the call line, expanded shows the result.
    renderCall(args, theme) {
      return new Text(`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("accent", JSON.stringify(args.query))}`, 0, 0);
    },
    renderResult(result, { expanded }, theme, context) {
      if (!expanded && !context.isError) return new Text("", 0, 0);
      const text = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
      return new Text(`\n${theme.fg("toolOutput", text)}`, 0, 0);
    },
    async execute(_toolCallId, params, signal) {
      const limit = Math.max(1, Math.min(10, Math.floor(params.limit ?? 5)));
      try {
        const preferredProvider = configuredWebProvider();
        const execution = await searchWithFallback(preferredProvider, params.query, limit, signal);
        const results = execution.results.slice(0, limit);
        const confidence = searchConfidence(params.query, results);
        const formatted = results.map(formatSearchResult).join("\n\n");
        const fallbackNotice = execution.failures.length > 0
          ? `${execution.failures.map((failure) => providerFallbackNotice(failure.provider, failure.category, execution.provider)).join("\n")}\n\n`
          : "";
        return {
          content: [{ type: "text", text: results.length > 0
            ? `${fallbackNotice}${confidence === "low" ? "[Pi Sigma: low-confidence search results; verify relevance before relying on them]\n\n" : ""}${formatted}`
            : `${fallbackNotice}No web results found.` }],
          details: {
            query: params.query,
            preferredProvider,
            provider: execution.provider,
            failures: execution.failures,
            results,
            confidence,
          },
        };
      } catch (error) {
        throw normalizeWebError(error, "");
      }
    },
  });
}

function makeFetchTool(name: string, label: string, description: string) {
  return defineTool({
    name,
    label,
    description,
    parameters: fetchParameters,
    // Read-style card: folded shows only the call line, expanded shows the result.
    renderCall(args, theme) {
      return new Text(`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("accent", args.url)}`, 0, 0);
    },
    renderResult(result, { expanded }, theme, context) {
      if (!expanded && !context.isError) return new Text("", 0, 0);
      const text = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
      return new Text(`\n${theme.fg("toolOutput", text)}`, 0, 0);
    },
    async execute(_toolCallId, params, signal) {
      try {
        const fetched = await fetchSafeUrl(params.url, signal, fetch, resolveHostAddresses, parseEgressTrustPolicy(), {}, "any-public", { truncate: true });
        const response = fetched.response;
        if (!response.ok) { cancelResponse(response); throw new WebRequestError(`web fetch returned HTTP ${response.status}`, "http"); }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const raw = new TextDecoder().decode(bytes);
        const text = toReadableText(raw);
        const truncated = fetched.body.truncated || text.length > MAX_RETURN_CHARS;
        const content = text.slice(0, MAX_RETURN_CHARS);
        return {
          content: [{ type: "text", text: `${content}${truncated ? "\n\n[Pi Sigma: fetched content bounded for context safety]" : ""}` }],
          details: { url: params.url, finalUrl: fetched.finalUrl, redirects: fetched.redirects, bytes: bytes.byteLength, truncated },
        };
      } catch (error) {
        throw normalizeWebError(error, params.url);
      }
    },
  });
}

class DuckDuckGoProvider implements WebResearchProvider {
  readonly name = "duckduckgo" as const;
  readonly #options: WebProviderOptions;

  constructor(options: WebProviderOptions = {}) {
    this.#options = options;
  }

  async search(query: string, _limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const endpoint = `${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(query)}`;
    const response = (await fetchSafeUrl(
      endpoint,
      signal,
      this.#options.fetchImpl ?? fetch,
      this.#options.resolveHost ?? resolveHostAddresses,
      this.#options.policy ?? parseEgressTrustPolicy(),
      {}, "any-public", { ...this.#options.requestLimits, truncate: false },
    )).response;
    if (!response.ok) { cancelResponse(response); throw new WebRequestError(`web search returned HTTP ${response.status}`, "http"); }
    return parseDuckDuckGo(await response.text());
  }
}

export interface WebProviderOptions {
  requestLimits?: WebResponseLimits;
  fetchImpl?: typeof fetch;
  resolveHost?: WebHostResolver;
  policy?: EgressTrustPolicy;
  env?: Readonly<Record<string, string | undefined>>;
}

export type ExaProviderOptions = WebProviderOptions;

interface ExaMcpContext {
  requestLimits?: WebResponseLimits;
  fetchImpl: typeof fetch;
  resolveHost: WebHostResolver;
  policy: EgressTrustPolicy;
  env: Readonly<Record<string, string | undefined>>;
  sessionId?: string;
  sessionPromise?: Promise<void>;
  initialized: boolean;
}

class TavilyProvider implements WebResearchProvider {
  readonly name = "tavily" as const;
  readonly #options: WebProviderOptions;

  constructor(options: WebProviderOptions = {}) {
    this.#options = options;
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const key = tavilyApiKey(this.#options.env);
    if (!key) throw new WebRequestError("Tavily requires TAVILY_API_KEY", "auth");
    const fetched = await fetchSafeUrl(
      TAVILY_ENDPOINT,
      signal,
      this.#options.fetchImpl ?? fetch,
      this.#options.resolveHost ?? resolveHostAddresses,
      this.#options.policy ?? parseEgressTrustPolicy(),
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          query,
          max_results: limit,
          search_depth: "basic",
          include_answer: false,
          include_raw_content: false,
        }),
      },
      "same-origin",
      { ...this.#options.requestLimits, truncate: false },
    );
    const raw = await fetched.response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = undefined;
    }
    // Parse successful results before inspecting text for failure keywords: result
    // content can legitimately discuss authorization, quotas, or rate limits.
    if (fetched.response.ok && isRecord(payload) && Array.isArray(payload.results)) {
      return payload.results.flatMap((entry): SearchResult[] => {
        if (!isRecord(entry) || typeof entry.url !== "string" || !entry.url) return [];
        const title = (typeof entry.title === "string" && entry.title ? entry.title : entry.url).slice(0, 150);
        const snippet = typeof entry.content === "string" ? entry.content.replace(/\s+/g, " ").trim().slice(0, 300) : undefined;
        return [{ title, url: entry.url, snippet }];
      });
    }
    const failureText = raw.slice(0, 500);
    const category = fetched.response.status === 401 || fetched.response.status === 403 || looksLikeTavilyAuthFailure(failureText)
      ? "auth"
      : fetched.response.status === 429 || looksLikeTavilyRateLimit(failureText)
        ? "rate_limit"
        : "http";
    if (!fetched.response.ok) {
      throw new WebRequestError(`Tavily returned HTTP ${fetched.response.status}: ${raw.slice(0, 200)}`, category);
    }
    throw new WebRequestError(`Tavily returned invalid results: ${raw.slice(0, 200)}`, category);
  }
}

class ExaProvider implements WebResearchProvider {
  readonly name = "exa" as const;
  readonly #context: ExaMcpContext;

  constructor(options: ExaProviderOptions = {}) {
    this.#context = {
      fetchImpl: options.fetchImpl ?? fetch,
      resolveHost: options.resolveHost ?? resolveHostAddresses,
      policy: options.policy ?? parseEgressTrustPolicy(),
      env: options.env ?? process.env,
      initialized: false,
      requestLimits: options.requestLimits,
    };
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const payload = await exaMcpRequest(this.#context, "tools/call", {
      name: "web_search_exa",
      arguments: { query, numResults: limit },
    }, signal);
    const raw = mcpText(payload);
    // Parse first: a successful answer may legitimately mention 401, "unauthorized",
    // "rate limit" or "quota" in its result text, and classifying on raw text before
    // parsing would turn those searches into a silent DuckDuckGo fallback.
    const results = parseExaSearchResults(raw);
    if (results.length > 0) return results;
    const failureText = `${raw}\n${safeJson(payload)}`;
    if (looksLikeExaAuthFailure(failureText)) {
      throw new WebRequestError("Exa API key was rejected (401); check EXA_API_KEY", "auth");
    }
    if (looksLikeExaRateLimit(failureText)) {
      throw new WebRequestError("Exa rate limit or quota was exhausted; configure EXA_API_KEY or check its credits", "rate_limit");
    }
    if (isRecord(payload) && payload.isError === true) {
      const detail = raw.slice(0, 500) || "unknown tool error";
      throw new WebRequestError(`Exa MCP search failed: ${detail}`, "network");
    }
    if (looksLikeExaServiceFailure(failureText)) {
      throw new WebRequestError("Exa MCP reported an unavailable service", "http");
    }
    return results;
  }
}

export function configuredWebProvider(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WebProviderName {
  const value = env.PI_SIGMA_WEB_PROVIDER?.trim().toLowerCase();
  if (!value) return "exa";
  if ((WEB_PROVIDER_ORDER as readonly string[]).includes(value)) return value as WebProviderName;
  throw new WebFetchPolicyError(`invalid PI_SIGMA_WEB_PROVIDER: ${value}; legal values are ${WEB_PROVIDER_ORDER.join(" | ")}`);
}

export function tavilyApiKey(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.TAVILY_API_KEY?.trim() ?? "";
}

export function providerOrder(
  requested: WebProviderName,
  env: Readonly<Record<string, string | undefined>> = process.env,
): WebProviderName[] {
  return [requested, ...WEB_PROVIDER_ORDER.filter((name) => name !== requested)]
    .filter((name) => name !== "tavily" || Boolean(tavilyApiKey(env)));
}

export function createWebResearchProvider(
  name: WebProviderName = configuredWebProvider(),
  options: WebProviderOptions = {},
): WebResearchProvider {
  if (name === "exa") return new ExaProvider(options);
  if (name === "tavily") return new TavilyProvider(options);
  return new DuckDuckGoProvider(options);
}

export function exaApiKey(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.EXA_API_KEY?.trim() ?? "";
}

export function providerFallbackNotice(
  failedProvider: WebProviderName,
  category: WebFailureCategory,
  servedBy: WebProviderName,
): string {
  const advice = category === "auth"
    ? ` Check or replace ${failedProvider === "tavily" ? "TAVILY_API_KEY" : "EXA_API_KEY"}.`
    : category === "rate_limit"
      ? ` Configure ${failedProvider === "tavily" ? "TAVILY_API_KEY" : "EXA_API_KEY"} or check its quota/credits.`
      : "";
  return `[Pi Sigma: ${failedProvider} failed (${category}); served by ${servedBy}]${advice}`;
}

export async function searchWithFallback(
  preferredProvider: WebProviderName,
  query: string,
  limit: number,
  signal?: AbortSignal,
  options: WebProviderOptions = {},
): Promise<SearchExecution> {
  const env = options.env ?? process.env;
  const order = providerOrder(preferredProvider, env);
  const failures: SearchExecution["failures"] = [];
  for (let index = 0; index < order.length; index += 1) {
    const provider = order[index];
    try {
      const results = await createWebResearchProvider(provider, options).search(query, limit, signal);
      if (results.length > 0 || index === order.length - 1) return { provider, results, failures };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      const normalized = normalizeWebError(error, providerEndpoint(provider, query));
      failures.push({ provider, category: normalized.category });
    }
  }
  const detail = failures.map(({ provider, category }) => `${provider} [${category}]`).join("; ");
  const lastCategory = failures.at(-1)?.category ?? "network";
  throw new WebFetchPolicyError(`web search failed: ${detail}`, lastCategory);
}

function providerEndpoint(provider: WebProviderName, query: string): string {
  if (provider === "exa") return EXA_MCP_ENDPOINT;
  if (provider === "tavily") return TAVILY_ENDPOINT;
  return `${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(query)}`;
}

/** Validate the URL and every address its hostname currently resolves to. */
export async function assertSafeWebUrl(
  input: string,
  resolveHost: WebHostResolver = resolveHostAddresses,
  policy: EgressTrustPolicy = parseEgressTrustPolicy(),
): Promise<URL> {
  return (await resolveSafeWebTarget(input, resolveHost, policy)).url;
}

async function resolveSafeWebTarget(input: string, resolveHost: WebHostResolver, policy: EgressTrustPolicy): Promise<{ url: URL; addresses: readonly string[] }> {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new WebFetchPolicyError("web_fetch received an invalid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WebFetchPolicyError("web_fetch accepts only http:// and https:// URLs");
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) throw new WebFetchPolicyError("web_fetch requires a hostname");
  if (isBlockedHostname(hostname)) {
    throw new WebFetchPolicyError(`web_fetch blocked private or metadata host: ${hostname}`);
  }

  let addresses: readonly string[];
  try {
    addresses = isIP(hostname)
      ? [hostname]
      : await resolveHost(hostname);
  } catch (error) {
    throw normalizeWebError(error, parsed.toString());
  }
  if (addresses.length === 0) throw new WebFetchPolicyError(`web_fetch could not resolve host: ${hostname}`);
  const blocked = addresses.find((address) => isBlockedIp(address, policy));
  if (blocked) {
    const detail = describeBlockedAddress(blocked);
    const remediation = detail.coveringCidr
      ? `; if this is your transparent proxy's fake-IP range, add "${detail.coveringCidr}" to librarian.trustedEgressCidrs in the settings file${detail.coveringCidr === "fc00::/7" ? " (this trusts the broad ULA range)" : ""} (or set librarian.egressTrust to "proxy"), then respawn the task — both are on the /pi-sigma panel`
      : "";
    throw new WebFetchPolicyError(`web_fetch blocked ${hostname}: ${blocked} is ${detail.reason}${remediation}`);
  }
  return { url: parsed, addresses: [...addresses] };
}

/** Fetch with redirects disabled at the platform layer and revalidated manually. */
export async function fetchSafeUrl(
  input: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  resolveHost: WebHostResolver = resolveHostAddresses,
  policy: EgressTrustPolicy = parseEgressTrustPolicy(),
  requestInit: RequestInit = {},
  redirectScope: SafeRedirectScope = "any-public",
  limits: WebResponseLimits = {},
): Promise<SafeFetchResult> {
  const deadline = requestBudget([signal, requestInit.signal], limits.timeoutMs);
  let dispatcher: Dispatcher | undefined;
  const releaseTransport = () => {
    const current = dispatcher; dispatcher = undefined;
    if (current) void current.destroy().catch(() => {});
  };
  deadline.signal.addEventListener("abort", releaseTransport, { once: true });
  const budget = { signal: deadline.signal, dispose() {
    deadline.signal.removeEventListener("abort", releaseTransport);
    deadline.dispose(); releaseTransport();
  } };
  let current = input;
  let redirects = 0;

  try {
  while (true) {
    checkRunning(budget.signal);
    const target = await abortable(resolveSafeWebTarget(current, resolveHost, policy), budget.signal);
    current = target.url.toString();
    checkRunning(budget.signal);
    let response: Response;
    try {
      const headers = new Headers(requestInit.headers);
      if (!headers.has("user-agent")) headers.set("user-agent", "pi-sigma/0.1 (research role)");
      dispatcher = createPinnedDispatcher(target.url, target.addresses);
      const pending = fetchImpl(current, {
        ...requestInit,
        headers,
        signal: budget.signal,
        redirect: "manual",
        dispatcher,
      } as RequestInit & { dispatcher: Dispatcher });
      void pending.then((late) => { if (budget.signal.aborted) cancelResponse(late, budget.signal.reason); }, () => {});
      response = await abortable(pending, budget.signal);
    } catch (error) {
      throw normalizeWebError(error, current);
    }
    if (!REDIRECT_STATUSES.has(response.status)) return { ...boundedResponse(response, budget, limits), finalUrl: current, redirects };

    const location = response.headers.get("location");
    cancelResponse(response);
    releaseTransport();
    if (!location) throw new WebFetchPolicyError(`web_fetch received HTTP ${response.status} without a Location header`);
    if (redirects >= MAX_REDIRECTS) throw new WebFetchPolicyError(`web_fetch stopped after ${MAX_REDIRECTS} redirects`);

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new WebFetchPolicyError(`web_fetch received an invalid redirect Location: ${location}`);
    }
    const currentOrigin = new URL(current).origin;
    if (redirectScope === "same-origin" && next.origin !== currentOrigin) {
      throw new WebFetchPolicyError(`web_fetch blocked cross-origin redirect from ${currentOrigin} to ${next.origin}`);
    }
    current = next.toString();
    redirects += 1;
  }
  } catch (error) { budget.dispose(); throw error; }
}

interface ExaMcpResponse {
  payload: unknown;
  sessionId?: string;
}

async function exaMcpRequest(context: ExaMcpContext, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  await ensureExaSession(context, signal);
  const body = JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params });
  const headers = exaMcpHeaders(context.env);
  if (context.sessionId) headers.set("mcp-session-id", context.sessionId);

  const fetched = await fetchSafeUrl(
    EXA_MCP_ENDPOINT,
    signal,
    context.fetchImpl,
    context.resolveHost,
    context.policy,
    { method: "POST", headers, body },
    "same-origin",
    { ...context.requestLimits, truncate: false },
  );
  assertExaHttpOk(fetched.response);

  const response = parseMcpEnvelope(await fetched.response.text());
  const responseSessionId = fetched.response.headers.get("mcp-session-id") ?? undefined;
  if (responseSessionId) context.sessionId = responseSessionId;
  if (isRecord(response) && response.error) {
    const detail = isRecord(response.error) && typeof response.error.message === "string"
      ? response.error.message
      : "unknown MCP error";
    throw new WebRequestError(`Exa MCP error: ${detail}`, "network");
  }
  return isRecord(response) && "result" in response ? response.result : response;
}

async function ensureExaSession(context: ExaMcpContext, signal?: AbortSignal): Promise<void> {
  if (context.initialized) return;
  if (!context.sessionPromise) {
    context.sessionPromise = (async () => {
      const initialized = await exaMcpRequestWithoutSession(context, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "pi-sigma", version: "0.1" },
      }, signal);
      const result = initialized.payload;
      const sessionFromBody = isRecord(result) && typeof result.sessionId === "string" ? result.sessionId : undefined;
      context.sessionId = initialized.sessionId ?? sessionFromBody;
      context.initialized = true;
    })().finally(() => {
      context.sessionPromise = undefined;
    });
  }
  await abortable(context.sessionPromise, signal);
  checkRunning(signal);
}

async function exaMcpRequestWithoutSession(
  context: ExaMcpContext,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ExaMcpResponse> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params });
  const headers = exaMcpHeaders(context.env);
  const fetched = await fetchSafeUrl(
    EXA_MCP_ENDPOINT,
    signal,
    context.fetchImpl,
    context.resolveHost,
    context.policy,
    { method: "POST", headers, body },
    "same-origin",
    { ...context.requestLimits, truncate: false },
  );
  assertExaHttpOk(fetched.response);
  const payload = parseMcpEnvelope(await fetched.response.text());
  const responseSessionId = fetched.response.headers.get("mcp-session-id") ?? undefined;
  if (isRecord(payload) && payload.error) {
    const detail = isRecord(payload.error) && typeof payload.error.message === "string"
      ? payload.error.message
      : "unknown MCP error";
    throw new WebRequestError(`Exa MCP error: ${detail}`, "network");
  }
  return { payload: isRecord(payload) && "result" in payload ? payload.result : payload, sessionId: responseSessionId };
}

function exaMcpHeaders(env: Readonly<Record<string, string | undefined>>): Headers {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  const key = exaApiKey(env);
  if (key) headers.set("authorization", `Bearer ${key}`);
  return headers;
}

function assertExaHttpOk(response: Response): void {
  if (response.ok) return;
  cancelResponse(response);
  const auth = response.status === 401 || response.status === 403;
  throw new WebRequestError(
    auth ? "Exa API key was rejected; check EXA_API_KEY" : `Exa MCP returned HTTP ${response.status}`,
    auth ? "auth" : "http",
  );
}

function parseMcpEnvelope(raw: string): unknown {
  const events: unknown[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    try {
      events.push(JSON.parse(line.slice("data:".length).trim()));
    } catch {
      // Ignore non-JSON SSE comments and partial events.
    }
  }
  const responseEvent = [...events].reverse().find((event) => isRecord(event) && ("result" in event || "error" in event));
  if (responseEvent) return responseEvent;
  if (events.length > 0) return events.at(-1);
  try {
    return JSON.parse(raw);
  } catch {
    throw new WebRequestError("Exa MCP returned an invalid JSON response", "network");
  }
}

function mcpText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (!isRecord(payload)) return "";
  const content = payload.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Record<string, unknown> => isRecord(part))
    .map((part) => typeof part.text === "string" ? part.text : "")
    .filter(Boolean)
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function isBlockedHostname(hostname: string): boolean {
  const value = normalizeHostname(hostname);
  return value === "localhost"
    || value.endsWith(".localhost")
    || value === "localhost.localdomain"
    || value === "ip6-localhost"
    || value === "metadata"
    || value === "metadata.google.internal"
    || value === "metadata.azure.internal"
    || value === "instance-data.ec2.internal";
}

export function parseEgressTrustPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EgressTrustPolicy {
  const trustValue = env.PI_SIGMA_EGRESS_TRUST?.trim().toLowerCase() ?? "";
  if (trustValue !== "" && trustValue !== "proxy") {
    throw new WebFetchPolicyError(`invalid PI_SIGMA_EGRESS_TRUST value: ${env.PI_SIGMA_EGRESS_TRUST}; legal values are empty or proxy`);
  }

  const raw = env.PI_SIGMA_TRUSTED_EGRESS_CIDRS?.trim() ?? "";
  const entries = raw ? raw.split(",").map((entry) => entry.trim()) : [];
  const cidrs = entries.map((entry) => parseIpCidrEntry(entry));
  if (trustValue === "proxy") cidrs.push(...PROXY_FAKE_IP_CIDRS.map((entry) => parseIpCidrEntry(entry)));
  return { cidrs, trustProxyRanges: trustValue === "proxy" };
}

export function isBlockedIp(address: string, policy: EgressTrustPolicy = { cidrs: [], trustProxyRanges: false }): boolean {
  const normalized = normalizeIpAddress(address);
  if (!normalized) return true;
  if (policy.cidrs.some((cidr) => matchesCidr(normalized.family, normalized.bytes, cidr))) return false;
  if (normalized.family === 4) return isBlockedIpv4(bytesToIpv4(normalized.bytes));
  return isBlockedIpv6Bytes(normalized.bytes);
}

export function describeBlockedAddress(address: string): { family: 4 | 6; reason: string; coveringCidr?: string } {
  const raw = address.replace(/^\[|\]$/g, "").split("%")[0];
  const groups = expandIpv6(raw);
  const mapped = groups && isMappedIpv4(groups);
  const normalized = normalizeIpAddress(address);
  if (!normalized) return { family: raw.includes(":") ? 6 : 4, reason: "an invalid IP address" };

  if (normalized.family === 4) {
    const [first, second] = normalized.bytes;
    const coveringCidr = first === 198 && (second === 18 || second === 19) ? "198.18.0.0/15" : undefined;
    let reason = "a blocked private address";
    if (first === 0) reason = "unspecified";
    else if (first === 127) reason = "loopback";
    else if (first === 169 && second === 254) reason = "link-local";
    else if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) reason = "RFC1918 private";
    else if (first === 100 && second >= 64 && second <= 127) reason = "CGNAT (100.64.0.0/10)";
    else if (coveringCidr) reason = "benchmarking-fake-IP (198.18.0.0/15)";
    if (mapped) reason = `IPv4-mapped private (${reason})`;
    return { family: 4, reason, coveringCidr };
  }

  const first = (normalized.bytes[0] << 8) | normalized.bytes[1];
  const allZero = normalized.bytes.every((byte) => byte === 0);
  const loopback = normalized.bytes.slice(0, 15).every((byte) => byte === 0) && normalized.bytes[15] === 1;
  if (allZero) return { family: 6, reason: "unspecified" };
  if (loopback) return { family: 6, reason: "loopback" };
  if ((first & 0xffc0) === 0xfe80) return { family: 6, reason: "link-local" };
  if ((first & 0xfe00) === 0xfc00) {
    const fake = matchesCidr(6, normalized.bytes, parseIpCidrEntry(PROXY_FAKE_IP_CIDRS[1]));
    return {
      family: 6,
      reason: fake ? "ULA (fc00::/7) in mihomo fake-IP range" : "ULA (fc00::/7)",
      coveringCidr: fake ? PROXY_FAKE_IP_CIDRS[1] : "fc00::/7",
    };
  }
  return { family: 6, reason: "a blocked private address" };
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function isBlockedIpv4(address: string): boolean {
  const octets = parseIpv4(address);
  if (!octets) return true;
  const [first, second] = octets;
  return first === 0
    || first === 10
    || first === 127
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 198 && second >= 18 && second <= 19);
}

function parseIpCidrEntry(entry: string): IpCidr {
  const parts = entry.split("/");
  if (!entry || parts.length > 2) throw invalidCidr(entry);
  const address = parts[0] ?? "";
  const normalized = normalizeIpAddress(address);
  if (!normalized) throw invalidCidr(entry);
  let prefix = parts.length === 1 ? (normalized.family === 4 ? 32 : 128) : Number(parts[1]);
  if (!Number.isInteger(prefix)) throw invalidCidr(entry);

  const originalGroups = expandIpv6(address.replace(/^\[|\]$/g, "").split("%")[0]);
  if (normalized.family === 4 && originalGroups && isMappedIpv4(originalGroups)) {
    if (parts.length === 1) prefix = 32;
    else if (prefix >= 96 && prefix <= 128) prefix -= 96;
    else throw invalidCidr(entry);
  }
  const max = normalized.family === 4 ? 32 : 128;
  if (prefix < 0 || prefix > max) throw invalidCidr(entry);
  return { family: normalized.family, prefix, bytes: normalized.bytes };
}

function invalidCidr(entry: string): WebFetchPolicyError {
  return new WebFetchPolicyError(`invalid PI_SIGMA_TRUSTED_EGRESS_CIDRS entry: ${entry || "<empty>"}`);
}

function normalizeIpAddress(address: string): { family: 4 | 6; bytes: Uint8Array } | undefined {
  const value = address.replace(/^\[|\]$/g, "").split("%")[0];
  if (isIP(value) === 4) {
    const octets = parseIpv4(value);
    return octets ? { family: 4, bytes: Uint8Array.from(octets) } : undefined;
  }
  if (isIP(value) !== 6) return undefined;
  const groups = expandIpv6(value);
  if (!groups) return undefined;
  if (isMappedIpv4(groups)) {
    return { family: 4, bytes: Uint8Array.from([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]) };
  }
  const bytes = new Uint8Array(16);
  groups.forEach((group, index) => { bytes[index * 2] = group >> 8; bytes[index * 2 + 1] = group & 0xff; });
  return { family: 6, bytes };
}

function matchesCidr(family: 4 | 6, bytes: Uint8Array, cidr: IpCidr): boolean {
  if (family !== cidr.family || bytes.length !== cidr.bytes.length) return false;
  const wholeBytes = Math.floor(cidr.prefix / 8);
  for (let index = 0; index < wholeBytes; index += 1) if (bytes[index] !== cidr.bytes[index]) return false;
  const remaining = cidr.prefix % 8;
  if (!remaining) return true;
  const mask = (0xff << (8 - remaining)) & 0xff;
  return (bytes[wholeBytes] & mask) === (cidr.bytes[wholeBytes] & mask);
}

function bytesToIpv4(bytes: Uint8Array): string {
  return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
}

function isMappedIpv4(groups: readonly number[]): boolean {
  return groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
}

function isBlockedIpv6Bytes(bytes: Uint8Array): boolean {
  const first = (bytes[0] << 8) | bytes[1];
  const unspecifiedOrLoopback = bytes.every((byte) => byte === 0)
    || (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1);
  return unspecifiedOrLoopback || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/** Normalize transport failures without exposing query strings or credentials. */
export function normalizeWebError(error: unknown, input: string): WebFetchPolicyError {
  const host = webHost(input);
  if (error instanceof WebFetchPolicyError) {
    return error.message.includes("host=")
      ? error
      : new WebFetchPolicyError(`${error.message} [${error.category}] host=${host}`, error.category);
  }

  const category = classifyWebError(error);
  const detail = error instanceof Error ? error.message : String(error);
  return new WebFetchPolicyError(`web request failed [${category}] host=${host}: ${detail}`, category);
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || /\babort(?:ed)?\b/i.test(error.message);
}

function webHost(input: string): string {
  try {
    return new URL(input).hostname || "unknown";
  } catch {
    return "unknown";
  }
}

function classifyWebError(error: unknown): WebFailureCategory {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; current && !seen.has(current) && depth < 8; depth++) {
    seen.add(current);
    const category = classifyTransportError(current);
    if (category !== "network") return category;
    current = (current as { cause?: unknown })?.cause;
  }
  return "network";
}

function classifyTransportError(error: unknown): WebFailureCategory {
  if (error instanceof WebRequestError || error instanceof WebResponseError) return error.category;
  const value = error as { code?: unknown; name?: unknown; message?: unknown };
  const code = String(value?.code ?? "").toUpperCase();
  const name = String(value?.name ?? "").toLowerCase();
  const message = String(value?.message ?? error).toLowerCase();
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENODATA", "EAI_NODATA"].includes(code)) return "dns";
  if (name === "aborterror" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code) || message.includes("timed out")) return "timeout";
  if (code.startsWith("CERT_") || code.startsWith("ERR_TLS") || ["EPROTO", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code) || message.includes("certificate")) return "tls";
  return "network";
}

function parseIpv4(address: string): [number, number, number, number] | undefined {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined;
  return octets as [number, number, number, number];
}

function expandIpv6(address: string): number[] | undefined {
  const value = address.toLowerCase().split("%")[0];
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const expandPart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(":");
    const output: number[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const octets = token.split(".").map(Number);
        if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined;
        output.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        output.push(Number.parseInt(token, 16));
      }
    }
    return output;
  };

  const left = expandPart(halves[0]);
  const right = expandPart(halves[1] ?? "");
  if (!left || !right) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const missing = 8 - left.length - right.length;
  return missing > 0 ? [...left, ...Array.from({ length: missing }, () => 0), ...right] : undefined;
}

export default function registerLibrarianTools(pi: ExtensionAPI): void {
  // Two tools, two names: the `sigma_web_*` aliases these carried through
  // phase one are gone. `--tools` gates extension tools too (pi
  // agent-session.js isAllowedTool over getAllRegisteredTools), so an alias is
  // not an inert extra name — it is a second schema in every librarian request
  // and a coin flip for the model. Narrowing a boundary needs no migration:
  // a resumed transcript that insists on the old name just gets an unknown-tool
  // error and corrects itself.
  pi.registerTool(webSearch);
  pi.registerTool(webFetch);
}

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
}

function parseDuckDuckGo(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const pattern = /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const url = decodeRedirectUrl(match[1]);
    const title = cleanHtml(match[2]);
    if (!title || !url) continue;
    const tail = html.slice(match.index, match.index + 5000);
    const snippetMatch = tail.match(/class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a?>/i);
    results.push({ title, url, snippet: snippetMatch ? cleanHtml(snippetMatch[1]) : undefined });
  }
  return results;
}

function parseExaSearchResults(raw: string): SearchResult[] {
  const results: SearchResult[] = [];
  const blocks = raw.split(/\n---\n/).filter(Boolean);
  for (const block of blocks) {
    const titleMatch = block.match(/^Title:\s*(.+)$/m);
    const urlMatch = block.match(/^URL:\s*(.+)$/m);
    if (!titleMatch || !urlMatch) continue;

    const title = titleMatch[1].trim();
    const url = urlMatch[1].trim();
    if (!title || !url) continue;

    const publishedMatch = block.match(/^Published:\s*(.+)$/m);
    const highlightsStart = block.indexOf("Highlights:");
    let snippet: string | undefined;
    if (highlightsStart !== -1) {
      const highlightLines = block
        .slice(highlightsStart + "Highlights:".length)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && line !== "..." && line.length > 20);
      snippet = highlightLines[0]?.slice(0, 150);
    }
    results.push({
      title,
      url,
      snippet,
      published: publishedMatch?.[1].trim(),
    });
  }
  return results;
}

function looksLikeTavilyAuthFailure(raw: string): boolean {
  return /\b(?:invalid\s+api\s+key|unauthorized|forbidden)\b/i.test(raw);
}

function looksLikeTavilyRateLimit(raw: string): boolean {
  return /(?:rate[ -]?limit|quota|credits?|exhausted)/i.test(raw);
}

function looksLikeExaAuthFailure(raw: string): boolean {
  return /\b(?:401|invalid\s+api\s+key|unauthorized|forbidden)\b/i.test(raw);
}

function looksLikeExaRateLimit(raw: string): boolean {
  return /(?:rateLimited|rate[ -]?limit(?:ed)?|quota|credits?|exhausted)/i.test(raw);
}

function looksLikeExaServiceFailure(raw: string): boolean {
  return !raw.trim()
    || /\b(?:429|api\s*key|credits?|exhausted|forbidden|insufficient|quota|rate[ -]?limit(?:ed)?|too many requests|unauthorized|unavailable)\b/i.test(raw);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function decodeRedirectUrl(raw: string): string {
  const decoded = decodeHtml(raw);
  try {
    const url = new URL(decoded, "https://duckduckgo.com");
    const redirected = url.searchParams.get("uddg");
    return redirected ? decodeURIComponent(redirected) : decoded;
  } catch {
    return decoded;
  }
}

function cleanHtml(raw: string): string {
  return decodeHtml(raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function formatSearchResult(result: SearchResult): string {
  return [
    result.title,
    `URL: ${result.url}`,
    result.published && result.published !== "N/A" ? `Published: ${result.published.slice(0, 10)}` : "",
    result.snippet ? `Snippet: ${result.snippet}` : "",
  ].filter(Boolean).join("\n");
}

function searchConfidence(query: string, results: readonly SearchResult[]): "normal" | "low" {
  if (results.length === 0) return "low";
  const terms = query.toLowerCase().split(/\s+/).map((term) => term.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter((term) => Array.from(term).length >= 2);
  if (terms.length === 0) return "low";
  const relevant = results.filter((result) => {
    const haystack = `${result.title} ${result.url} ${result.snippet ?? ""}`.toLowerCase();
    return terms.some((term) => haystack.includes(term));
  }).length;
  return relevant >= Math.max(1, Math.ceil(results.length / 3)) ? "normal" : "low";
}

