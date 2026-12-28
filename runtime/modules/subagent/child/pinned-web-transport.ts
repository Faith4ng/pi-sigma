import { isIP, type LookupFunction } from "node:net";
import type { ConnectionOptions } from "node:tls";
import { Agent, Pool, ProxyAgent, fetch as undiciFetch, type Dispatcher, type buildConnector } from "undici";

// Keep fetch and Dispatcher on the same version: Node's bundled fetch may use
// the previous dispatcher handler protocol even on a supported Node version.
export const pinnedFetch = undiciFetch as unknown as typeof globalThis.fetch;

type Environment = Readonly<Record<string, string | undefined>>;
const hostnameOf = (value: string) => value.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
const portOf = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
const authorityOf = (address: string, port: string) => `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;

/** Matches Pi's HTTP(S)/ALL_PROXY and NO_PROXY environment conventions. */
export function proxyForTarget(url: URL, env: Environment = process.env): URL | undefined {
  const value = (key: string) => env[key.toLowerCase()] || env[key.toUpperCase()] || "";
  const host = hostnameOf(url.hostname), port = portOf(url);
  for (const raw of value("no_proxy").split(/[,\s]+/).filter(Boolean)) {
    if (raw === "*") return undefined;
    const match = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(raw);
    const domain = hostnameOf((match?.[1] ?? match?.[2] ?? raw).replace(/^\*?\./, "").replace(/^\*/, ""));
    if (match?.[3] && match[3] !== port) continue;
    if (domain && (host === domain || host.endsWith(`.${domain}`))) return undefined;
  }
  const raw = value(`${url.protocol.slice(0, -1)}_proxy`) || value("all_proxy");
  if (!raw) return undefined;
  let proxy: URL;
  try { proxy = new URL(raw.includes("://") ? raw : `${url.protocol}//${raw}`); }
  catch { throw new Error("Invalid HTTP proxy URL; credentials were omitted from this diagnostic"); }
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new Error("Only HTTP/HTTPS proxies are supported for guarded web requests");
  return proxy;
}

/** Snapshot-only lookup: never re-resolve the origin after its safety check. */
export function pinnedLookup(url: URL, addresses: readonly string[]): LookupFunction {
  const expected = hostnameOf(url.hostname);
  const records = addresses.map((address) => ({ address, family: isIP(address) }));
  if (!records.length || records.some((record) => !record.family)) throw new Error("DNS pin requires validated IP addresses");
  return ((hostname, options, callback) => {
    if (hostnameOf(hostname) !== expected) {
      callback(Object.assign(new Error("Unexpected hostname in pinned connection"), { code: "ENOTFOUND" }), "", 0); return;
    }
    const family = typeof options === "number" ? options : options?.family;
    const matching = records.filter((record) => !family || family === record.family);
    if (!matching.length) { callback(Object.assign(new Error("No validated address for the requested family"), { code: "ENOTFOUND" }), "", 0); return; }
    if (typeof options === "object" && options.all) (callback as any)(null, matching);
    else callback(null, matching[0].address, matching[0].family);
  }) as LookupFunction;
}

/** The proxy must CONNECT to an IP, while the origin's URL/Host/TLS stay intact. */
function pinConnectTarget(url: URL, addresses: readonly string[]): Dispatcher.DispatcherComposeInterceptor {
  const expected = `${url.hostname}:${portOf(url)}`;
  let cursor = 0;
  return (dispatch) => (options, handler) => {
    if (options.method !== "CONNECT" || options.path !== expected) throw new Error("Unexpected destination in pinned proxy tunnel");
    const authority = authorityOf(addresses[cursor++ % addresses.length], portOf(url));
    // ProxyAgent constructs these headers as a plain record; this interceptor
    // is private to that client's CONNECT requests, not arbitrary HTTP traffic.
    return dispatch({ ...options, path: authority, headers: { ...(options.headers as Record<string, string>), host: authority } }, handler);
  };
}

/** Per-hop dispatcher; callers destroy it when the body ends, aborts or redirects. */
export function createPinnedDispatcher(
  url: URL,
  addresses: readonly string[],
  env: Environment = process.env,
  tls: Pick<ConnectionOptions, "ca"> = {},
): Dispatcher {
  const lookup = pinnedLookup(url, addresses);
  const proxy = proxyForTarget(url, env);
  if (!proxy) return new Agent({ connect: { ...tls, lookup } });
  return new ProxyAgent({
    uri: proxy.toString(), proxyTunnel: true,
    requestTls: tls, proxyTls: tls,
    clientFactory: (origin, options) => {
      const connect = (options as { connect: buildConnector.connector }).connect;
      return new Pool(origin, { ...options, connect: (connection, callback) => connect({
        ...connection,
        // SNI is a DNS-name extension, not an IP literal. With no SNI, Node
        // still verifies the proxy certificate against its original IP host.
        servername: isIP(hostnameOf(proxy.hostname)) ? "" : connection.servername,
      }, callback) }).compose(pinConnectTarget(url, addresses));
    },
  });
}
