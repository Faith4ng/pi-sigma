import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import net from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "../temp-dir.ts";
import { connectableHerdrSocketPath, HerdrSocket } from "../../runtime/sigma/herdr.ts";

/** A transport with independently controllable connect/data/close ordering. */
class Transport extends EventEmitter {
  destroyed = false;
  writes: any[] = [];
  autoReply = true;
  eventStream = false;
  write(raw: string, callback?: (error?: Error) => void) {
    const request = JSON.parse(raw);
    if (this.eventStream) { this.destroy(); callback?.(); return true; }
    if (request.method === "events.subscribe") this.eventStream = true;
    this.writes.push(request);
    if (this.autoReply) queueMicrotask(() => this.emit("data", Buffer.from(JSON.stringify({ id: request.id, result: { ok: true } }) + "\n")));
    callback?.();
    return true;
  }
  destroy() {
    if (!this.destroyed) { this.destroyed = true; queueMicrotask(() => this.emit("close")); }
    return this;
  }
}

function setup(
  t: Parameters<Parameters<typeof test>[1]>[0],
  autoConnect = false,
  socketPath = "/tmp/synthetic-herdr-socket",
) {
  const transports: Transport[] = [];
  const dialedPaths: string[] = [];
  t.mock.method(net, "createConnection", ((path: string) => {
    dialedPaths.push(path);
    const transport = new Transport(); transports.push(transport);
    if (autoConnect) queueMicrotask(() => transport.emit("connect"));
    return transport;
  }) as unknown as typeof net.createConnection);
  const client = new HerdrSocket(socketPath);
  t.after(() => client.close());
  return { client, transports, dialedPaths,
    async connect() { const pending = client.connect(); transports.at(-1)!.emit("connect"); await pending; },
  };
}

test("connectableHerdrSocketPath prefixes bare Windows paths exactly once", () => {
  const raw = "C:\\Users\\user\\AppData\\Roaming\\herdr\\herdr.sock";
  assert.equal(connectableHerdrSocketPath(raw, "win32"), `\\\\.\\pipe\\${raw}`);
  assert.equal(connectableHerdrSocketPath(`\\\\.\\pipe\\${raw}`, "win32"), `\\\\.\\pipe\\${raw}`);
  assert.equal(connectableHerdrSocketPath("\\\\?\\pipe\\herdr", "win32"), "\\\\?\\pipe\\herdr");
  assert.equal(connectableHerdrSocketPath(`\\\\?\\${raw}`, "win32"), `\\\\.\\pipe\\${raw}`);
  assert.equal(connectableHerdrSocketPath("/tmp/herdr.sock", "linux"), "/tmp/herdr.sock");
});

test("HerdrSocket dials through the connectable Windows path", async (t) => {
  const raw = "C:\\Users\\user\\AppData\\Roaming\\herdr\\herdr.sock";
  const h = setup(t, false, raw);
  await h.connect();
  assert.equal(h.dialedPaths[0], connectableHerdrSocketPath(raw));
  if (process.platform === "win32") {
    assert.equal(h.dialedPaths[0], `\\\\.\\pipe\\${raw}`);
  } else {
    assert.equal(h.dialedPaths[0], raw);
  }
});

test("concurrent connect and RPC calls share one dialing transport", async (t) => {
  const h = setup(t);
  const first = h.client.connect(), second = h.client.connect();
  const requests = [h.client.request("first"), h.client.request("second")];
  assert.equal(first, second);
  assert.equal(h.transports.length, 1);
  h.transports[0].emit("connect");
  await Promise.all([first, second, ...requests]);
  assert.equal(h.transports[0].writes.length, 2);
  assert.equal((h.client as any).pending.size, 0);
});

test("close during connect settles every waiter and a late connect cannot resurrect the transport", async (t) => {
  const h = setup(t);
  const pending = h.client.connect();
  const request = h.client.request("late request");
  const checks = [pending, request].map((work) => assert.rejects(work, (error: any) => error.code === "socket_closed"));
  h.client.close();
  await Promise.all(checks);
  h.transports[0].emit("connect");
  assert.equal(h.transports[0].destroyed, true);
  assert.equal((h.client as any).socket, null);
  assert.equal(h.transports[0].writes.length, 0);
});

test("connect errors release the shared dial so a later explicit attempt can recover", async (t) => {
  const h = setup(t);
  const failed = h.client.connect();
  const check = assert.rejects(failed, /connect failed/);
  h.transports[0].emit("error", new Error("offline"));
  await check;
  await h.connect();
  assert.equal(h.transports.length, 2);
  assert.deepEqual(await h.client.request("recovered"), { ok: true });
});

test("UTF-8 split at every byte boundary is decoded without corrupting event metadata", async (t) => {
  const h = setup(t); await h.connect(); h.client.watch("pane");
  const text = "中文🙂等待输入é";
  const bytes = Buffer.from(JSON.stringify({ event: "pane_agent_status_changed", data: { pane_id: "pane", terminal_title: text } }) + "\n");
  const observed: string[] = [];
  h.client.on("event", (event) => observed.push(event.data.terminal_title));
  for (const byte of bytes) h.transports[0].emit("data", Buffer.from([byte]));
  assert.deepEqual(observed, [text]);
});

test("a replacement transport starts with a clean frame buffer and UTF-8 decoder", async (t) => {
  const h = setup(t); await h.connect(); h.client.watch("pane");
  const first = h.transports[0];
  first.emit("data", Buffer.concat([Buffer.from('{"discarded":"'), Buffer.from("中").subarray(0, 1)]));
  first.destroy(); await nextTurn();
  await h.connect();
  const observed: string[] = [], errors: unknown[] = [];
  h.client.on("event", (event) => observed.push(event.data.terminal_title));
  h.client.on("protocol_error", (error) => errors.push(error));
  h.transports[1].emit("data", Buffer.from(JSON.stringify({ event: "pane_agent_status_changed", data: { pane_id: "pane", terminal_title: "fresh中文" } }) + "\n"));
  assert.deepEqual(observed, ["fresh中文"]);
  assert.deepEqual(errors, []);
});

test("late close and data from the old transport settle only its RPCs, never the replacement's", async (t) => {
  const h = setup(t); await h.connect();
  const old = h.transports[0]; old.autoReply = false;
  const oldRequest = h.client.request("old request");
  const oldCheck = assert.rejects(oldRequest, (error: any) => error.code === "socket_closed");
  old.destroy(); // close is queued, so open its replacement first.
  const newConnect = h.client.connect();
  const fresh = h.transports[1]; fresh.autoReply = false; fresh.emit("connect");
  const freshRequest = h.client.request("fresh request");
  const freshId = fresh.writes[0].id;
  old.emit("data", Buffer.from(JSON.stringify({ id: freshId, result: "wrong connection" }) + "\n"));
  await newConnect; await oldCheck;
  assert.equal((h.client as any).pending.size, 1);
  fresh.emit("data", Buffer.from(JSON.stringify({ id: freshId, result: "right connection" }) + "\n"));
  assert.equal(await freshRequest, "right connection");
  assert.equal((h.client as any).reconnectTimer, null);
});

test("subscriptions retain every distinct pane through reconnect and are not aliased to caller objects", async (t) => {
  const h = setup(t, true); await h.connect();
  const first = { type: "pane.agent_status_changed" as const, pane_id: "first" };
  await h.client.subscribe([first]);
  first.pane_id = "mutated outside";
  await h.client.subscribe([{ type: "pane.agent_status_changed", pane_id: "second" }]);
  await h.client.subscribe([{ type: "pane.agent_status_changed", pane_id: "second" }]);
  const expected = [
    { type: "pane.agent_status_changed", pane_id: "first" },
    { type: "pane.agent_status_changed", pane_id: "second" },
  ];
  assert.equal(h.transports.length, 2, "a changed union requires a fresh event-only connection; a duplicate needs none");
  assert.deepEqual(h.transports.at(-1)!.writes.at(-1).params.subscriptions, expected);
  h.transports.at(-1)!.destroy(); await nextTurn(); await h.connect();
  assert.equal(h.transports.at(-1)!.writes.length, 1, "exactly one subscription restore");
  assert.deepEqual(h.transports.at(-1)!.writes[0].params.subscriptions, expected);
});

test("the first subscribe on a disconnected client sends one request, not duplicate implicit subscriptions", async (t) => {
  const h = setup(t);
  const subscribing = h.client.subscribe([{ type: "pane.exited" }]);
  await nextTurn();
  h.transports[0].emit("connect");
  await subscribing;
  assert.equal(h.transports[0].writes.length, 1);
});

test("subscribe after a previous connection died restores once, never sends a second command to the event stream", async (t) => {
  const h = setup(t, true); await h.connect();
  h.transports[0].destroy(); await nextTurn();
  await h.client.subscribe([{ type: "pane.exited" }]);
  assert.equal(h.transports.length, 2);
  assert.equal(h.transports[1].writes.length, 1);
  assert.equal(h.transports[1].destroyed, false);
});

test("concurrent subscription additions coalesce into one union before dialing", async (t) => {
  const h = setup(t, true);
  await Promise.all([
    h.client.subscribe([{ type: "pane.exited" }]),
    h.client.subscribe([{ type: "tab.closed" }]),
    h.client.subscribe([{ type: "tab.closed" }]),
  ]);
  assert.equal(h.transports.length, 1);
  assert.equal(h.transports[0].writes.length, 1);
  assert.deepEqual(h.transports[0].writes[0].params.subscriptions, [{ type: "pane.exited" }, { type: "tab.closed" }]);
});

test("an RPC on an event-only stream fails locally without destroying a live subscription", async (t) => {
  const h = setup(t, true);
  await h.client.subscribe([{ type: "pane.exited" }]);
  await assert.rejects(h.client.request("session.snapshot"), (error: any) => error.code === "event_stream_only");
  assert.equal(h.transports[0].writes.length, 1);
  assert.equal(h.transports[0].destroyed, false);
});

test("reconnect waits for subscription acknowledgement before reporting recovery, including explicit connect", async (t) => {
  const h = setup(t); await h.connect();
  await h.client.subscribe([{ type: "pane.exited" }]);
  h.transports[0].destroy(); await nextTurn();
  let recovered = 0, connected = false;
  h.client.on("reconnected", () => recovered++);
  const pending = h.client.connect().then(() => { connected = true; });
  const replacement = h.transports[1]; replacement.autoReply = false;
  replacement.emit("connect");
  const second = h.client.connect();
  await nextTurn();
  assert.equal(connected, false);
  assert.equal(recovered, 0);
  assert.equal(replacement.writes.length, 1);
  replacement.emit("data", Buffer.from(JSON.stringify({ id: replacement.writes[0].id, result: { ok: true } }) + "\n"));
  await Promise.all([pending, second]);
  assert.equal(connected, true);
  assert.equal(recovered, 1);
});

test("a rejected subscription restore closes the replacement and preserves the retry budget", async (t) => {
  const h = setup(t); await h.connect();
  await h.client.subscribe([{ type: "pane.exited" }]);
  h.transports[0].destroy(); await nextTurn();
  (h.client as any).reconnectAttempts = 4;
  let recovered = 0;
  h.client.on("reconnected", () => recovered++);
  const pending = h.client.connect();
  const rejected = assert.rejects(pending, /subscription denied/);
  const replacement = h.transports[1]; replacement.autoReply = false;
  replacement.emit("connect");
  replacement.emit("data", Buffer.from(JSON.stringify({ id: replacement.writes[0].id, error: { code: "denied", message: "subscription denied" } }) + "\n"));
  await rejected; await nextTurn();
  assert.equal(replacement.destroyed, true);
  assert.equal(recovered, 0);
  assert.equal((h.client as any).reconnectAttempts, 5, "failed restore schedules another bounded attempt, not a fresh retry budget");
  assert.ok((h.client as any).reconnectTimer);
  await h.connect();
  assert.equal(recovered, 1);
  assert.equal((h.client as any).reconnectAttempts, 0);
});
