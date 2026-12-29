import { LIBRARIAN_SEARCH_GRANT_ENV, SEARCH_LIMITS, type LibrarianSearchRequest } from "../librarian-search-request.ts";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { toReadableText } from "./readable-text.ts";
import { abortable, checkRunning } from "../../../sigma/run-lifecycle.ts";
import { boundedResponse, cancelResponse, requestBudget, WebResponseError, type WebResponseLimits } from "./web-response.ts";
import type { Dispatcher } from "undici";

// Pi can disable its loader's module cache. Share the import between concurrent
// calls, while each call keeps its own abort signal, grant and dispatcher.
function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= load().catch((error) => {
    pending = undefined;
    throw error;
  });
}

const loadSearchBridge = lazyModule(() => import("../librarian-search-bridge.ts"));
const loadTransport = lazyModule(async () => {
  try {
    return await import("./pinned-web-transport.ts");
  } catch {
    throw new WebFetchPolicyError("web_fetch transport unavailable. Check the pi-sigma installation and its undici dependency.", "network");
  }
});

const MAX_RETURN_CHARS = 300_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface WebSearchBridgeFailure {
  backend?: string;
  code: string;
  message: string;
}

export type WebSearchBridgeRequest = LibrarianSearchRequest;

export type WebSearchBridgeResult =
  | { ok: true; backend: string; text: string; failures: readonly WebSearchBridgeFailure[] }
  | { ok: false; failures: readonly WebSearchBridgeFailure[] };

export type WebSearchBridgeRequester = (
  grantPath: string,
  request: WebSearchBridgeRequest,
  signal?: AbortSignal,
) => Promise<WebSearchBridgeResult>;

export interface WebSearchToolOptions {
  requestSearch?: WebSearchBridgeRequester;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirects: number;
  body: { bytes: number; truncated: boolean };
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
  query: Type.String({ description: "Search query", minLength: 1, maxLength: SEARCH_LIMITS.queryChars }),
  limit: Type.Optional(Type.Number({ description: `Maximum results, default ${SEARCH_LIMITS.default}` })),
  objective: Type.Optional(Type.String({ description: "Optional research objective", maxLength: SEARCH_LIMITS.objectiveChars })),
});

const fetchParameters = Type.Object({
  url: Type.String({ description: "HTTP or HTTPS URL" }),
});

const webSearch = createWebSearchTool();
const webFetch = makeFetchTool("web_fetch", "Web Fetch", "Fetch an HTTP(S) page and return readable text for source verification.");

export function createWebSearchTool(options: WebSearchToolOptions = {}) {
  const requestSearch: WebSearchBridgeRequester = options.requestSearch ?? (async (grantPath, request, signal) => {
    const { requestLibrarianSearch } = await abortable(loadSearchBridge(), signal);
    checkRunning(signal);
    return requestLibrarianSearch(grantPath, request, signal);
  });
  return defineTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web using the owning Pi session's approved search backend; returns web results and backend diagnostics.",
    parameters: searchParameters,
    // Read-style card: folded shows only the call line, expanded shows the result.
    renderCall(args, theme) {
      return new Text(`${theme.fg("toolTitle", theme.bold("web_search"))} ${theme.fg("accent", JSON.stringify(args.query))}`, 0, 0);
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
      if (signal?.aborted) throw abortReason(signal);
      const query = typeof params?.query === "string" ? params.query.trim() : "";
      if (!query) throw new Error("web_search requires a non-empty query");
      const limit = normalizeSearchLimit(params?.limit);
      const objective = typeof params?.objective === "string" ? params.objective.trim() : "";
      const env = options.env ?? process.env;
      const grantPath = env[LIBRARIAN_SEARCH_GRANT_ENV]?.trim() ?? "";
      if (!grantPath) throw new Error("web_search is unavailable: this attempt has no librarian search grant. Start or resume it from a Pi Sigma parent with a search backend configured.");
      const request: WebSearchBridgeRequest = objective
        ? { query, limit, objective }
        : { query, limit };
      throwIfAborted(signal);
      let result: WebSearchBridgeResult;
      try {
        result = await requestSearch(grantPath, request, signal);
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal, error);
        throw new Error(`web_search failed: librarian search request failed (${safeErrorCode(error)})`);
      }
      throwIfAborted(signal);
      const raw = result as unknown as Record<string, unknown> | null | undefined;
      if (!raw || typeof raw !== "object" || typeof raw.ok !== "boolean") {
        throw new Error("web_search failed: librarian search returned an invalid response");
      }
      const backend = safeLabel(raw.backend, "unknown", 64);
      const failures = sanitizeFailures(raw.failures, query, grantPath);
      const noResultsOnly = raw.ok !== true
        && failures.length > 0
        && failures.every((failure) => failure.code === "no-results");
      if (raw.ok !== true && !noResultsOnly) {
        throw new Error(`web_search failed: ${formatFailureList(failures)}`);
      }
      const text = typeof raw.text === "string" ? raw.text : "";
      const diagnostics = failures.length > 0
        ? raw.ok === true
          ? formatFallbackDiagnostics(failures, backend)
          : formatNoResultsDiagnostics(failures)
        : "";
      const empty = text.trim().length === 0;
      const body = empty ? "No web results found." : text;
      return {
        content: [{ type: "text", text: diagnostics ? `${diagnostics}\n\n${body}` : body }],
        details: { backend, failures, empty },
      };
    },
  });
}

function normalizeSearchLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return SEARCH_LIMITS.default;
  return Math.max(SEARCH_LIMITS.min, Math.min(SEARCH_LIMITS.max, Math.floor(value)));
}

function abortReason(signal: AbortSignal, fallback?: unknown): unknown {
  return signal.reason ?? fallback ?? new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function safeLabel(value: unknown, fallback: string, max: number): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[^A-Za-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, max);
  return cleaned || fallback;
}

function safeErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "bridge_error";
  const value = error as { code?: unknown; name?: unknown };
  const raw = typeof value.code === "string" && value.code.trim()
    ? value.code
    : typeof value.name === "string" && value.name.trim()
      ? value.name
      : "bridge_error";
  return safeLabel(raw, "bridge_error", 64);
}

function sanitizeFailures(raw: unknown, query: string, grantPath: string): WebSearchBridgeFailure[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): WebSearchBridgeFailure[] => {
    if (!entry || typeof entry !== "object") return [];
    const value = entry as Record<string, unknown>;
    return [{
      ...(typeof value.backend === "string" && value.backend.trim()
        ? { backend: safeLabel(value.backend, "unknown", 64) }
        : {}),
      code: safeLabel(value.code, "error", 64),
      message: sanitizeDiagnostic(typeof value.message === "string" ? value.message : "", query, grantPath),
    }];
  });
}

function sanitizeDiagnostic(value: string, query: string, grantPath: string): string {
  let text = value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, "[url]");
  const secrets = [grantPath, query, safeEncode(query)]
    .filter((secret): secret is string => Boolean(secret));
  for (const secret of secrets) text = text.split(secret).join("[redacted]");
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}

function safeEncode(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return "";
  }
}

function formatFailureLine(failure: WebSearchBridgeFailure): string {
  const label = failure.backend ?? "unknown backend";
  return `${label} [${failure.code}]${failure.message ? `: ${failure.message}` : ""}`;
}

function formatFailureList(failures: readonly WebSearchBridgeFailure[]): string {
  return failures.length > 0
    ? failures.map(formatFailureLine).join("; ")
    : "librarian search backend failed";
}

function formatFallbackDiagnostics(failures: readonly WebSearchBridgeFailure[], servedBy: string): string {
  return `[Pi Sigma: librarian search fallback; served by ${servedBy}] ${formatFailureList(failures)}`;
}

function formatNoResultsDiagnostics(failures: readonly WebSearchBridgeFailure[]): string {
  return `[Pi Sigma: librarian search returned no results] ${formatFailureList(failures)}`;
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
        const fetched = await fetchSafeUrl(params.url, signal, undefined, resolveHostAddresses, parseEgressTrustPolicy(), {}, "any-public", { truncate: true });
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
  fetchImpl?: typeof globalThis.fetch,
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
      const transport = await abortable(loadTransport(), budget.signal);
      checkRunning(budget.signal);
      dispatcher = transport.createPinnedDispatcher(target.url, target.addresses);
      const pending = (fetchImpl ?? transport.pinnedFetch)(current, {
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
