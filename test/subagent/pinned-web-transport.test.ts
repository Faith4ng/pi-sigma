import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSecureServer, type ServerOptions } from "node:https";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPinnedDispatcher, pinnedLookup, proxyForTarget, pinnedFetch as fetch } from "../../runtime/modules/subagent/child/pinned-web-transport.ts";
import { fetchSafeUrl, normalizeWebError, parseEgressTrustPolicy } from "../../runtime/modules/subagent/child/librarian-tools.ts";
import { test, tempDir } from "../temp-dir.ts";

const exec = promisify(execFile);
type Context = Parameters<Parameters<typeof test>[1]>[0];
async function listen(t: Context, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return (server.address() as { port: number }).port;
}
function withProxyEnvironment(t: Context, values: Record<string, string>) {
  const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
}
const loopbackPolicy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "127.0.0.1/32" });

test("proxy selection preserves lowercase precedence, ALL_PROXY, NO_PROXY domains and ports", () => {
  const target = new URL("https://Child.Example.test.:8443/path");
  const env = { HTTPS_PROXY: "http://upper.test:80", https_proxy: "http://lower.test:81", ALL_PROXY: "http://all.test:82" };
  assert.equal(proxyForTarget(target, env)?.hostname, "lower.test");
  assert.equal(proxyForTarget(target, { ALL_PROXY: env.ALL_PROXY })?.hostname, "all.test");
  for (const no_proxy of ["*", "example.test", ".example.test", "*.example.test:8443", "CHILD.EXAMPLE.TEST."]) {
    assert.equal(proxyForTarget(target, { ...env, no_proxy }), undefined, no_proxy);
  }
  assert.ok(proxyForTarget(target, { ...env, NO_PROXY: "example.test:443" }));
  assert.equal(proxyForTarget(new URL("http://[::1]:8080"), { HTTP_PROXY: "http://proxy.test", NO_PROXY: "[::1]:8080" }), undefined);
  assert.throws(() => proxyForTarget(target, { HTTPS_PROXY: "socks5://user:fixture-password@proxy.test" }), (error: Error) => {
    assert.doesNotMatch(error.message, /fixture-password/); return true;
  });
});

test("pinned lookup rejects hostname changes and never invents addresses for another family", async () => {
  const lookup = pinnedLookup(new URL("https://origin.invalid"), ["93.184.216.34", "2606:4700:4700::1111"]);
  const ask = (host: string, options: any) => new Promise<any>((resolve, reject) => lookup(host, options,
    ((error: Error | null, ...values: unknown[]) => error ? reject(error) : resolve(values)) as any));
  assert.deepEqual(await ask("origin.invalid", { all: true }), [[{ address: "93.184.216.34", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]]);
  assert.deepEqual(await ask("origin.invalid", { family: 6 }), ["2606:4700:4700::1111", 6]);
  await assert.rejects(ask("different.invalid", {}), /Unexpected hostname/);
  const onlyV4 = pinnedLookup(new URL("http://origin.invalid"), ["93.184.216.34"]);
  await assert.rejects(new Promise((resolve, reject) => onlyV4("origin.invalid", { family: 6 }, ((error, value) => error ? reject(error) : resolve(value)) as any)), /No validated address/);
});

test("fetch's nested DNS/TLS/timeout causes retain their failure category", () => {
  for (const [code, category] of [["ENOTFOUND", "dns"], ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"], ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls"], ["UND_ERR_CONNECT_TIMEOUT", "timeout"]]) {
    const error = new TypeError("fetch failed", { cause: Object.assign(new Error("transport failure"), { code }) });
    assert.equal(normalizeWebError(error, "https://origin.invalid/").category, category);
  }
  const cyclic = Object.assign(new Error("cycle"), { cause: undefined as unknown }); cyclic.cause = cyclic;
  assert.equal(normalizeWebError(cyclic, "").category, "network");
});

test("real direct fetch connects only to the checked address and preserves the original Host", async (t) => {
  withProxyEnvironment(t, {});
  let host = "", lookups = 0;
  const port = await listen(t, createServer((request, response) => { host = request.headers.host ?? ""; response.end("direct fixture"); }));
  const fetched = await fetchSafeUrl(`http://origin.invalid:${port}/fixture`, undefined, undefined,
    async () => (++lookups === 1 ? ["127.0.0.1"] : ["127.0.0.2"]), loopbackPolicy);
  assert.equal(await fetched.response.text(), "direct fixture");
  assert.equal(host, `origin.invalid:${port}`); assert.equal(lookups, 1);
});

async function proxyFixture(t: Context, tls?: ServerOptions) {
  const destinations: string[] = [], auth: string[] = [];
  const server = tls ? createSecureServer(tls) : createServer();
  server.on("connect", (request, client, head) => {
    destinations.push(request.url!); auth.push(request.headers["proxy-authorization"] ?? "");
    const target = new URL(`http://${request.url}`);
    if (target.hostname !== "127.0.0.1") { client.destroy(); return; }
    const upstream = connect(Number(target.port), "127.0.0.1");
    upstream.on("error", () => client.destroy()); client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy()); upstream.on("close", () => client.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream); upstream.pipe(client);
    });
  });
  return { port: await listen(t, server), destinations, auth };
}

test("HTTP proxy CONNECT uses the pinned IP, retaining target Host and isolating proxy credentials", async (t) => {
  const proxy = await proxyFixture(t);
  withProxyEnvironment(t, { HTTP_PROXY: `http://fixture-user:fixture-password@127.0.0.1:${proxy.port}` });
  let originAuth: string | undefined;
  const port = await listen(t, createServer((request, response) => {
    originAuth = request.headers["proxy-authorization"]; response.end(request.headers.host);
  }));
  const fetched = await fetchSafeUrl(`http://origin.invalid:${port}/`, undefined, fetch, async () => ["127.0.0.1"], loopbackPolicy);
  assert.equal(await fetched.response.text(), `origin.invalid:${port}`);
  assert.deepEqual(proxy.destinations, [`127.0.0.1:${port}`]);
  assert.equal(proxy.auth[0], `Basic ${Buffer.from("fixture-user:fixture-password").toString("base64")}`);
  assert.equal(originAuth, undefined);
});

test("every redirect is freshly validated and pinned; a rebound private address is never connected", async (t) => {
  withProxyEnvironment(t, {});
  let requests = 0, lookups = 0;
  const port = await listen(t, createServer((_request, response) => { requests++; response.writeHead(302, { location: "/rebound" }); response.end(); }));
  await assert.rejects(fetchSafeUrl(`http://origin.invalid:${port}/`, undefined, fetch,
    async () => (++lookups === 1 ? ["127.0.0.1"] : ["169.254.169.254"]), loopbackPolicy), /blocked/);
  assert.equal(requests, 1); assert.equal(lookups, 2);
});

for (const secureProxy of [false, true]) test(`actual HTTPS through the pinned ${secureProxy ? "HTTPS" : "HTTP"} proxy retains SNI and verifies the hostname certificate`, async (t) => {
  withProxyEnvironment(t, {});
  const root = tempDir("sigma-pinned-tls-");
  const keyPath = join(root, "fixture-key.pem"), certPath = join(root, "fixture-cert.pem");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=origin.invalid",
    "-addext", "subjectAltName=DNS:origin.invalid,IP:127.0.0.1", "-keyout", keyPath, "-out", certPath]);
  const key = readFileSync(keyPath), cert = readFileSync(certPath);
  let sni = "", host = "";
  const origin = createSecureServer({ key, cert }, (request, response) => {
    host = request.headers.host ?? ""; sni = (request.socket as any).servername; response.end("secure fixture");
  });
  const port = await listen(t, origin);
  const proxy = await proxyFixture(t, secureProxy ? { key, cert } : undefined);
  const env = { HTTPS_PROXY: `${secureProxy ? "https" : "http"}://127.0.0.1:${proxy.port}` };
  const url = new URL(`https://origin.invalid:${port}/`);
  const dispatcher = createPinnedDispatcher(url, ["127.0.0.1"], env, { ca: cert });
  t.after(() => dispatcher.destroy());
  const response = await fetch(url, { dispatcher } as RequestInit);
  assert.equal(await response.text(), "secure fixture");
  assert.equal(sni, "origin.invalid"); assert.equal(host, `origin.invalid:${port}`);
  assert.deepEqual(proxy.destinations, [`127.0.0.1:${port}`]);
  const wrong = createPinnedDispatcher(new URL(`https://wrong.invalid:${port}/`), ["127.0.0.1"], env, { ca: cert });
  t.after(() => wrong.destroy());
  await assert.rejects(fetch(`https://wrong.invalid:${port}/`, { dispatcher: wrong } as RequestInit), (error: any) => {
    assert.equal(error.cause?.code, "ERR_TLS_CERT_ALTNAME_INVALID"); return true;
  });
  await assert.rejects(fetchSafeUrl(url.toString(), undefined, undefined, async () => ["127.0.0.1"], loopbackPolicy),
    (error: any) => error.category === "tls", "production defaults must not trust the fixture's self-signed certificate");
});

test("a blackhole proxy tunnel is destroyed at the overall deadline", async (t) => {
  let connected!: () => void, closed!: () => void;
  const reached = new Promise<void>((resolve) => { connected = resolve; });
  const retired = new Promise<void>((resolve) => { closed = resolve; });
  const proxy = createServer();
  proxy.on("connect", (_request, socket) => {
    connected(); socket.once("close", closed);
    // CONNECT hands the server a half-open socket. A client FIN proves the
    // transport was retired; finish the server half instead of keeping it open.
    socket.once("end", () => { closed(); socket.end(); }); socket.resume();
  });
  const port = await listen(t, proxy);
  withProxyEnvironment(t, { HTTPS_PROXY: `http://127.0.0.1:${port}` });
  const pending = fetchSafeUrl("https://origin.invalid/", undefined, fetch, async () => ["93.184.216.34"], parseEgressTrustPolicy({}), {}, "any-public", { timeoutMs: 150 });
  const check = assert.rejects(pending, (error: any) => error.category === "timeout");
  await reached; await check;
  await Promise.race([retired, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("proxy socket survived cancellation")), 1000); timer.unref(); })]);
});
