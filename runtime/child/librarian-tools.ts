import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { decodeHtml, toReadableText } from "./readable-text.ts";

const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_RETURN_CHARS = 300_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DUCKDUCKGO_ENDPOINT = "https://html.duckduckgo.com/html/";
const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
let exaSessionId: string | undefined;
let exaSessionPromise: Promise<void> | undefined;
let exaInitialized = false;

export type WebProviderName = "duckduckgo" | "exa";

export interface WebResearchProvider {
  readonly name: WebProviderName;
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]>;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirects: number;
}

interface SearchExecution {
  results: SearchResult[];
  provider: WebProviderName;
  fallback?: {
    from: "exa";
    category: WebFailureCategory;
  };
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

export type WebFailureCategory = "policy" | "dns" | "timeout" | "tls" | "http" | "network";

class WebRequestError extends Error {
  readonly category: WebFailureCategory;

  constructor(message: string, category: WebFailureCategory) {
    super(message);
    this.name = "WebRequestError";
    this.category = category;
  }
}

export type WebHostResolver = (hostname: string) => Promise<readonly string[]>;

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

const webSearch = makeSearchTool("web_search", "Web Search", "Search with Exa first and automatically fall back to guarded DuckDuckGo; returns titles, URLs, and snippets.");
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
        const fallbackNotice = execution.fallback
          ? `[Pi Sigma: Exa search failed (${execution.fallback.category}); using the guarded DuckDuckGo fallback]\n\n`
          : "";
        return {
          content: [{ type: "text", text: results.length > 0
            ? `${fallbackNotice}${confidence === "low" ? "[Pi Sigma: low-confidence search results; verify relevance before relying on them]\n\n" : ""}${formatted}`
            : `${fallbackNotice}No web results found.` }],
          details: {
            query: params.query,
            preferredProvider,
            provider: execution.provider,
            fallback: execution.fallback,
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
        const fetched = await fetchSafeUrl(params.url, signal);
        const response = fetched.response;
        if (!response.ok) throw new WebRequestError(`web fetch returned HTTP ${response.status}`, "http");
        const bytes = new Uint8Array(await response.arrayBuffer());
        const bounded = bytes.byteLength > MAX_FETCH_BYTES ? bytes.subarray(0, MAX_FETCH_BYTES) : bytes;
        const raw = new TextDecoder().decode(bounded);
        const text = toReadableText(raw);
        const truncated = bytes.byteLength > MAX_FETCH_BYTES || text.length > MAX_RETURN_CHARS;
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

  async search(query: string, _limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const endpoint = `${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(query)}`;
    const response = (await fetchSafeUrl(endpoint, signal)).response;
    if (!response.ok) throw new WebRequestError(`web search returned HTTP ${response.status}`, "http");
    return parseDuckDuckGo(await response.text());
  }
}

class ExaProvider implements WebResearchProvider {
  readonly name = "exa" as const;

  async search(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const payload = await exaMcpRequest("tools/call", {
      name: "web_search_exa",
      arguments: { query, numResults: limit },
    }, signal);
    const raw = mcpText(payload);
    if (isRecord(payload) && payload.isError === true) {
      const detail = raw.slice(0, 500) || "unknown tool error";
      throw new WebRequestError(`Exa MCP search failed: ${detail}`, "network");
    }
    const results = parseExaSearchResults(raw);
    if (results.length === 0 && looksLikeExaServiceFailure(raw)) {
      throw new WebRequestError("Exa MCP reported an unavailable, rate-limited, or exhausted service", "http");
    }
    return results;
  }
}

export function configuredWebProvider(): WebProviderName {
  const value = process.env.PI_SIGMA_WEB_PROVIDER?.trim().toLowerCase();
  if (!value || value === "exa") return "exa";
  if (value === "duckduckgo") return "duckduckgo";
  throw new WebFetchPolicyError(`invalid PI_SIGMA_WEB_PROVIDER: ${value}`);
}

export function createWebResearchProvider(name: WebProviderName = configuredWebProvider()): WebResearchProvider {
  return name === "exa" ? new ExaProvider() : new DuckDuckGoProvider();
}

async function searchWithFallback(
  preferredProvider: WebProviderName,
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<SearchExecution> {
  if (preferredProvider === "duckduckgo") {
    try {
      return {
        provider: "duckduckgo",
        results: await createWebResearchProvider("duckduckgo").search(query, limit, signal),
      };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      throw normalizeWebError(error, `${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(query)}`);
    }
  }

  try {
    return {
      provider: "exa",
      results: await createWebResearchProvider("exa").search(query, limit, signal),
    };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    const exaError = normalizeWebError(error, EXA_MCP_ENDPOINT);
    try {
      return {
        provider: "duckduckgo",
        results: await createWebResearchProvider("duckduckgo").search(query, limit, signal),
        fallback: { from: "exa", category: exaError.category },
      };
    } catch (fallbackError) {
      if (signal?.aborted || isAbortError(fallbackError)) throw fallbackError;
      const endpoint = `${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(query)}`;
      const duckDuckGoError = normalizeWebError(fallbackError, endpoint);
      throw new WebFetchPolicyError(
        `Exa search failed [${exaError.category}] host=${webHost(EXA_MCP_ENDPOINT)}; DuckDuckGo fallback failed [${duckDuckGoError.category}] host=${webHost(endpoint)}`,
        duckDuckGoError.category,
      );
    }
  }
}

/** Validate the URL and every address its hostname currently resolves to. */
export async function assertSafeWebUrl(
  input: string,
  resolveHost: WebHostResolver = resolveHostAddresses,
  trustedEgressCidrs: readonly string[] = trustedEgressCidrsFromEnv(),
): Promise<URL> {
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
  const blocked = addresses.find((address) => isBlockedIp(address, trustedEgressCidrs));
  if (blocked) {
    const fakeIpHint = isSyntheticProxyAddress(blocked)
      ? `; DNS returned a synthetic proxy address (set PI_SIGMA_TRUSTED_EGRESS_CIDRS=198.18.0.0/15 only when this network proxy is trusted)`
      : "";
    throw new WebFetchPolicyError(`web_fetch blocked ${hostname}: resolves to private address ${blocked}${fakeIpHint}`);
  }
  return parsed;
}

/** Fetch with redirects disabled at the platform layer and revalidated manually. */
export async function fetchSafeUrl(
  input: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  resolveHost: WebHostResolver = resolveHostAddresses,
  trustedEgressCidrs: readonly string[] = trustedEgressCidrsFromEnv(),
  requestInit: RequestInit = {},
  redirectScope: SafeRedirectScope = "any-public",
): Promise<SafeFetchResult> {
  let current = (await assertSafeWebUrl(input, resolveHost, trustedEgressCidrs)).toString();
  let redirects = 0;

  while (true) {
    await assertSafeWebUrl(current, resolveHost, trustedEgressCidrs);
    let response: Response;
    try {
      const headers = new Headers(requestInit.headers);
      if (!headers.has("user-agent")) headers.set("user-agent", "pi-sigma/0.1 (research role)");
      response = await fetchImpl(current, {
        ...requestInit,
        headers,
        signal,
        redirect: "manual",
      });
    } catch (error) {
      throw normalizeWebError(error, current);
    }
    if (!REDIRECT_STATUSES.has(response.status)) return { response, finalUrl: current, redirects };

    const location = response.headers.get("location");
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
}

interface ExaMcpResponse {
  payload: unknown;
  sessionId?: string;
}

async function exaMcpRequest(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  await ensureExaSession(signal);
  const body = JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params });
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  if (exaSessionId) headers.set("mcp-session-id", exaSessionId);

  const fetched = await fetchSafeUrl(
    EXA_MCP_ENDPOINT,
    signal,
    fetch,
    resolveHostAddresses,
    trustedEgressCidrsFromEnv(),
    { method: "POST", headers, body },
    "same-origin",
  );
  if (!fetched.response.ok) {
    throw new WebRequestError(`Exa MCP returned HTTP ${fetched.response.status}`, "http");
  }

  const response = parseMcpEnvelope(await fetched.response.text());
  const responseSessionId = fetched.response.headers.get("mcp-session-id") ?? undefined;
  if (responseSessionId) exaSessionId = responseSessionId;
  if (isRecord(response) && response.error) {
    const detail = isRecord(response.error) && typeof response.error.message === "string"
      ? response.error.message
      : "unknown MCP error";
    throw new WebRequestError(`Exa MCP error: ${detail}`, "network");
  }
  return isRecord(response) && "result" in response ? response.result : response;
}

async function ensureExaSession(signal?: AbortSignal): Promise<void> {
  if (exaInitialized) return;
  if (!exaSessionPromise) {
    exaSessionPromise = (async () => {
      const initialized = await exaMcpRequestWithoutSession("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "pi-sigma", version: "0.1" },
      }, signal);
      const result = initialized.payload;
      const sessionFromBody = isRecord(result) && typeof result.sessionId === "string" ? result.sessionId : undefined;
      exaSessionId = initialized.sessionId ?? sessionFromBody;
      exaInitialized = true;
    })().finally(() => {
      exaSessionPromise = undefined;
    });
  }
  await exaSessionPromise;
}

async function exaMcpRequestWithoutSession(
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ExaMcpResponse> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params });
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  const fetched = await fetchSafeUrl(
    EXA_MCP_ENDPOINT,
    signal,
    fetch,
    resolveHostAddresses,
    trustedEgressCidrsFromEnv(),
    { method: "POST", headers, body },
    "same-origin",
  );
  if (!fetched.response.ok) {
    throw new WebRequestError(`Exa MCP returned HTTP ${fetched.response.status}`, "http");
  }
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

export function isBlockedIp(address: string, trustedEgressCidrs: readonly string[] = []): boolean {
  const value = address.replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(value);
  if (family === 4 && isSyntheticProxyAddress(value) && trustedEgressCidrs.some((cidr) => matchesIpv4Cidr(value, cidr))) return false;
  if (family === 4) return isBlockedIpv4(value);
  if (family === 6) return isBlockedIpv6(value);
  return false;
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function isBlockedIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;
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

export function trustedEgressCidrsFromEnv(): string[] {
  const raw = process.env.PI_SIGMA_TRUSTED_EGRESS_CIDRS?.trim();
  if (!raw) return [];
  const cidrs = raw.split(",").map((value) => value.trim()).filter(Boolean);
  for (const cidr of cidrs) {
    const parts = cidr.split("/");
    const network = parts[0] ?? "";
    const prefix = parts[1] ?? "";
    const prefixNumber = Number(prefix);
    if (parts.length !== 2 || isIP(network) !== 4 || !Number.isInteger(prefixNumber) || prefixNumber < 0 || prefixNumber > 32) {
      throw new WebFetchPolicyError(`invalid PI_SIGMA_TRUSTED_EGRESS_CIDRS entry: ${cidr}`);
    }
  }
  return cidrs;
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
  if (error instanceof WebRequestError) return error.category;
  const value = error as { code?: unknown; name?: unknown; message?: unknown };
  const code = String(value?.code ?? "").toUpperCase();
  const name = String(value?.name ?? "").toLowerCase();
  const message = String(value?.message ?? error).toLowerCase();
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENODATA", "EAI_NODATA"].includes(code)) return "dns";
  if (name === "aborterror" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code) || message.includes("timed out")) return "timeout";
  if (code.startsWith("CERT_") || code.startsWith("ERR_TLS") || code === "EPROTO" || message.includes("certificate")) return "tls";
  return "network";
}

function isSyntheticProxyAddress(address: string): boolean {
  const octets = parseIpv4(address);
  return Boolean(octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19));
}

function matchesIpv4Cidr(address: string, cidr: string): boolean {
  const [network, prefix] = cidr.split("/");
  const ipNumber = ipv4Number(parseIpv4(address));
  const networkNumber = ipv4Number(parseIpv4(network));
  const prefixNumber = Number(prefix);
  if (ipNumber === undefined || networkNumber === undefined || !Number.isInteger(prefixNumber) || prefixNumber < 0 || prefixNumber > 32) return false;
  const mask = prefixNumber === 0 ? 0 : (0xffffffff << (32 - prefixNumber)) >>> 0;
  return ((ipNumber & mask) >>> 0) === ((networkNumber & mask) >>> 0);
}

function parseIpv4(address: string): [number, number, number, number] | undefined {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined;
  return octets as [number, number, number, number];
}

function ipv4Number(octets: [number, number, number, number] | undefined): number | undefined {
  if (!octets) return undefined;
  return (((octets[0] << 24) >>> 0) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function isBlockedIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups || groups.length !== 8) return true;
  const first = groups[0];
  const unspecifiedOrLoopback = groups.every((group) => group === 0) || (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1);
  const uniqueLocal = (first & 0xfe00) === 0xfc00;
  const linkLocal = (first & 0xffc0) === 0xfe80;
  const mappedIpv4 = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const mappedAddress = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  return unspecifiedOrLoopback || uniqueLocal || linkLocal || (mappedIpv4 && isBlockedIpv4(mappedAddress));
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

function looksLikeExaServiceFailure(raw: string): boolean {
  return !raw.trim()
    || /\b(?:429|api\s*key|credits?|exhausted|forbidden|insufficient|quota|rate[ -]?limit(?:ed)?|too many requests|unauthorized|unavailable)\b/i.test(raw);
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

