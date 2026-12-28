/**
 * Unit tests for the pure/deterministic parts of runtime/sigma/herdr.ts.
 *
 * The live-server behaviour is covered separately by `node scripts/probe-herdr.ts`
 * (scripts/probe-herdr.ts); these tests pin the guards that cannot be
 * reproduced on demand against a running server — notably the backlog-replay
 * filter and derived request-id matching.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { releaseTabClaim, tabClaimsDir } from "../../runtime/sigma/tab-claims.ts";
import {
  HERDR_EVENT,
  OwnedSurfaces,
  Herdr,
  HerdrError,
  HerdrSocket,
  canonicalEventName,
  closeTabViaCli,
  decodeBlockedLabel,
  detectContext,
  encodeBlockedLabel,
  herdrCli,
  herdrCliAsync,
  isHerdrNotFoundError,
  parseStatus,
  reportPaneMetadata,
  status,
  toAgentName,
  toPaneLabel,
} from "../../runtime/sigma/herdr.ts";

/** Point HERDR_BIN_PATH at a stub so exit/empty semantics are testable. */
function withStub(name: string, body: string): string {
  const dir = tempDir("sigma-herdr-test-");
  const path = join(dir, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
  return path;
}

test("empty stdout with exit 0 is a success, not a parse error", () => {
  const previous = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = withStub("empty-ok", "exit 0");
  try {
    assert.equal(herdrCli(["pane", "run", "wA:p1", "true"]), null);
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("empty stdout with a non-zero exit still fails loudly", () => {
  const previous = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = withStub("empty-bad", "exit 3");
  try {
    assert.throws(() => herdrCli(["pane", "run", "wA:p1", "true"]), (error: any) => {
      assert.ok(error instanceof HerdrError);
      assert.equal(error.code, "cli_failed");
      return true;
    });
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("server error JSON on stderr surfaces herdr's own code", async () => {
  const previous = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = withStub(
    "err-json",
    `printf '{"id":"x","error":{"code":"pane_not_found","message":"pane wA:p9 not found"}}' 1>&2\nexit 1`,
  );
  try {
    await assert.rejects(herdrCliAsync(["agent", "get", "wA:p9"]), (error: any) => {
      assert.equal(error.code, "pane_not_found");
      return true;
    });
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

const STATUS_TEXT = `client:
  version: 0.8.2
  channel: stable
  protocol: 20

server:
  status: running
  version: 0.8.2
  protocol: 20
  compatible: yes
  socket: /home/oyxl/.config/herdr/herdr.sock

update:
  restart_needed: no
`;

/** herdr 0.9.0 text report: the server's socket-protocol line was renamed. */
const STATUS_TEXT_090 = `client:
  version: 0.9.0
  channel: stable
  protocol: 22
  endpoint_protocol_generation: 1

server:
  status: running
  version: 0.9.0
  endpoint_compatible: yes
  private_protocol: 22
  private_protocol_compatible: yes
  socket: /home/oyxl/.config/herdr/herdr.sock

update:
  restart_needed: no
  server_binary_stale: no
`;

/** `herdr status --json` (0.9.0): stable field names, no text scraping. */
const STATUS_JSON_090 =
  '{"client":{"version":"0.9.0","channel":"stable","protocol":22,"endpoint_protocol_generation":1,' +
  '"binary":"/home/oyxl/.local/bin/herdr"},"server":{"status":"running","running":true,"version":"0.9.0",' +
  '"protocol":22,"capabilities":{"surface_interest":true},"compatible":true,"endpoint_compatible":true,' +
  '"socket":"/home/oyxl/.config/herdr/herdr.sock"},"update":{"restart_needed":false}}';

test("reportPaneMetadata sends tokens as standalone metadata without state_labels", async () => {
  const socketPath = join(tempDir("sigma-herdr-metadata-"), "herdr.sock");
  let resolvePayload!: (payload: any) => void;
  const payload = new Promise<any>((resolve) => { resolvePayload = resolve; });
  const server = net.createServer((client) => {
    let buffer = "";
    client.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      resolvePayload(request);
      client.write(`${JSON.stringify({ id: request.id, result: { type: "ok" } })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    assert.equal(await reportPaneMetadata({
      paneId: "wT:p1",
      socketPath,
      source: "sigma-test",
      tokens: { sigma_gen: "7:19" },
      ttlMs: 60_000,
    }), true);
    const request = await payload;
    assert.equal(request.method, "pane.report_metadata");
    assert.deepEqual(request.params.tokens, { sigma_gen: "7:19" });
    assert.equal(Object.hasOwn(request.params, "state_labels"), false, "token-only writes must not touch H5 state_labels");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("detectContext gates on the herdr environment", () => {
  assert.equal(detectContext({}).available, false);
  assert.match(detectContext({}).reason ?? "", /HERDR_ENV/);
  assert.equal(detectContext({ HERDR_ENV: "1" }).available, false);
  const full = detectContext({
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: "/tmp/h.sock",
    HERDR_PANE_ID: "wA:p1",
    HERDR_TAB_ID: "wA:t1",
    HERDR_WORKSPACE_ID: "wA",
  });
  assert.equal(full.available, true);
  assert.equal(full.paneId, "wA:p1");
  assert.equal(full.socketPath, "/tmp/h.sock");
});

test("parseStatus reads the live text format", () => {
  const info = parseStatus(STATUS_TEXT);
  assert.equal(info.serverRunning, true);
  assert.equal(info.serverProtocol, 20);
  assert.equal(info.compatible, true);
  assert.equal(info.socket, "/home/oyxl/.config/herdr/herdr.sock");

  const down = parseStatus("server:\n  status: stopped\n  protocol: 19\n  compatible: no\n");
  assert.equal(down.serverRunning, false);
  assert.equal(down.compatible, false);

  // A protocol bump must fail the gate loudly rather than silently misbehave.
  const newer = parseStatus(STATUS_TEXT.replace("protocol: 20\n  compatible: yes", "protocol: 23\n  compatible: no"));
  assert.equal(newer.compatible, false);
});

test("parseStatus reads the herdr 0.9.0 text report (private_protocol)", () => {
  const info = parseStatus(STATUS_TEXT_090);
  assert.equal(info.serverRunning, true);
  assert.equal(info.serverVersion, "0.9.0");
  assert.equal(info.serverProtocol, 22);
  assert.equal(info.clientProtocol, 22);
  assert.equal(info.compatible, true);
  assert.equal(info.socket, "/home/oyxl/.config/herdr/herdr.sock");
  // A protocol this layer has not been measured against stays refused even
  // when herdr itself claims the client/server pair is compatible.
  const unknown = parseStatus(STATUS_TEXT_090.replace("private_protocol: 22", "private_protocol: 23"));
  assert.equal(unknown.serverProtocol, 23);
  assert.equal(unknown.compatible, false);
});

test("parseStatus reads `herdr status --json`", () => {
  const info = parseStatus(STATUS_JSON_090);
  assert.equal(info.serverRunning, true);
  assert.equal(info.serverProtocol, 22);
  assert.equal(info.serverVersion, "0.9.0");
  assert.equal(info.clientProtocol, 22);
  assert.equal(info.compatible, true);
  assert.equal(info.socket, "/home/oyxl/.config/herdr/herdr.sock");
  // `{id, result}` envelopes are accepted too (other herdr commands use them).
  const enveloped = parseStatus(`{"id":"cli:status","result":${STATUS_JSON_090}}`);
  assert.equal(enveloped.serverProtocol, 22);
  // The CLI's own error JSON must not be mistaken for a status report.
  assert.equal(parseStatus('{"error":{"code":"unknown_flag","message":"no such flag"}}').serverProtocol, null);
  assert.equal(parseStatus('{"error":{"code":"unknown_flag"}}').serverRunning, false);
});

test("status() prefers `--json` and falls back to text on herdr 0.8.x", () => {
  const previous = process.env.HERDR_BIN_PATH;
  // herdr 0.9.0: the structured report is the primary read.
  process.env.HERDR_BIN_PATH = withStub(
    "status-json",
    `printf '%s' '${STATUS_JSON_090}'\n`,
  );
  try {
    const info = status();
    assert.equal(info.serverProtocol, 22);
    assert.equal(info.serverRunning, true);
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }

  // herdr 0.8.x: `--json` is an unknown flag, so the error envelope must not be
  // mistaken for a report and the plain-text form has to be re-read.
  process.env.HERDR_BIN_PATH = withStub(
    "status-old",
    [
      `if [ "$2" = "--json" ]; then printf '{"id":"cli:status","error":{"code":"unknown_flag","message":"unexpected --json"}}' 1>&2; exit 2; fi`,
      `printf 'client:\\n  version: 0.8.2\\n  protocol: 20\\n\\nserver:\\n  status: running\\n  version: 0.8.2\\n  protocol: 20\\n  compatible: yes\\n  socket: /tmp/h.sock\\n\\n'`,
    ].join("\n"),
  );
  try {
    const info = status();
    assert.equal(info.serverProtocol, 20);
    assert.equal(info.serverRunning, true);
    assert.equal(info.compatible, true);
    assert.equal(info.socket, "/tmp/h.sock");
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("agent names satisfy herdr's [a-z][a-z0-9_-]{0,31} rule", () => {
  assert.equal(toAgentName("explorer", "5ef4"), "explorer-5ef4");
  assert.equal(toAgentName("Fix/er", "AB 99"), "fix-er-ab-99");
  assert.match(toAgentName("Librarian", "x"), /^[a-z][a-z0-9_-]{0,31}$/);
  // Leading digit must be repaired, length capped, trailing separators trimmed.
  const long = toAgentName("role", "0".repeat(80));
  assert.match(long, /^[a-z]/);
  assert.ok(long.length <= 32);
  assert.ok(!long.endsWith("-"));
  assert.match(toAgentName("9lives", "x"), /^[a-z]/);
});

test("pane labels stay display-safe", () => {
  assert.equal(toPaneLabel("explorer", "fs1a"), "σ explorer·fs1a");
  assert.equal(toPaneLabel("fixer", "pl9d", "✓"), "✓ fixer·pl9d");
  assert.ok(toPaneLabel("explorer", "x".repeat(200)).length <= 48);
});

test("blocked labels round-trip a routing kind on one line", () => {
  const encoded = encodeBlockedLabel("sigma:permission", "write /tmp/x.md\nneeds approval");
  assert.ok(!encoded.includes("\n"));
  const decoded = decodeBlockedLabel(encoded);
  assert.equal(decoded.kind, "sigma:permission");
  assert.equal(decoded.text, "write /tmp/x.md needs approval");
  assert.equal(decodeBlockedLabel("some random message").kind, null);
  assert.equal(decodeBlockedLabel(null).text, "");
  assert.ok(encodeBlockedLabel("sigma:ask", "y".repeat(500)).length <= 200);
});

test("event names are canonicalized across the mixed server vocabulary", () => {
  assert.equal(canonicalEventName("pane.agent_status_changed"), HERDR_EVENT.agentStatusChanged);
  assert.equal(canonicalEventName("pane_exited"), HERDR_EVENT.paneExited);
  assert.equal(canonicalEventName("tab_closed"), HERDR_EVENT.tabClosed);
});

test("OwnedSurfaces refuses anything it did not create", () => {
  const owned = new OwnedSurfaces();
  owned.link("wA:p9", "wA:t9");
  assert.doesNotThrow(() => owned.assertPane("wA:p9"));
  assert.doesNotThrow(() => owned.assertTab("wA:t9"));
  assert.throws(() => owned.assertPane("wA:p1"), (error: any) => {
    assert.ok(error instanceof HerdrError);
    assert.equal(error.code, "not_owned");
    return true;
  });
  owned.releaseTab("wA:t9");
  assert.deepEqual(owned.list(), { panes: [], tabs: [] });
});

test("socket drops non-watched panes (backlog replay guard)", () => {
  const socket = new HerdrSocket("/tmp/definitely-not-a-herdr.sock");
  const delivered: any[] = [];
  let ignored = 0;
  socket.on("event", (event) => delivered.push(event));
  socket.on("ignored_event", () => {
    ignored += 1;
  });

  socket.watch("wA:p2", "wA:t2");
  // Measured shape of the historical replay this must survive: other sessions'
  // pane_exited, plus tabs closed earlier in this very session.
  socket.ingestLine(JSON.stringify({ event: "pane_exited", data: { pane_id: "w8:p4", workspace_id: "w8" } }));
  socket.ingestLine(JSON.stringify({ event: "tab_closed", data: { tab_id: "wA:t7", workspace_id: "wA" } }));
  socket.ingestLine(
    JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "wA:p2", agent_status: "working" } }),
  );

  assert.equal(ignored, 2, "foreign panes and tab-only events must not reach task logic");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].event, HERDR_EVENT.agentStatusChanged);
  assert.equal(delivered[0].rawEvent, "pane.agent_status_changed");
  socket.close();
});

test("watched tab events are delivered; unwatch prunes immediately", () => {
  const socket = new HerdrSocket("/tmp/definitely-not-a-herdr.sock");
  const delivered: any[] = [];
  socket.on("event", (event) => delivered.push(event));
  socket.watch("wA:p3", "wA:t3");
  socket.ingestLine(
    JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "wA:p3", agent_status: "idle" } }),
  );
  // The user closing our child tab must be visible to the runner.
  socket.ingestLine(JSON.stringify({ event: "tab_closed", data: { tab_id: "wA:t3" } }));
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].event, HERDR_EVENT.tabClosed);

  socket.unwatch("wA:p3", "wA:t3");
  socket.ingestLine(JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "wA:p3", agent_status: "done" } }));
  socket.ingestLine(JSON.stringify({ event: "tab_closed", data: { tab_id: "wA:t3" } }));
  assert.equal(delivered.length, 2, "nothing may arrive after unwatch");
  socket.close();
});

test("events without a pane or tab reference are never actionable", () => {
  const socket = new HerdrSocket("/tmp/definitely-not-a-herdr.sock");
  const delivered: any[] = [];
  let ignored = 0;
  socket.on("event", (event) => delivered.push(event));
  socket.on("ignored_event", () => {
    ignored += 1;
  });
  socket.watch("wA:p8", "wA:t8");
  socket.ingestLine(JSON.stringify({ event: "layout_updated", data: { workspace_id: "wA" } }));
  assert.equal(delivered.length, 0);
  assert.equal(ignored, 1);
  socket.close();
});

test("socket applies the monotonic seq guard where the server sends one", () => {
  const socket = new HerdrSocket("/tmp/definitely-not-a-herdr.sock");
  const delivered: any[] = [];
  let stale = 0;
  socket.on("event", (event) => delivered.push(event));
  socket.on("stale_event", () => {
    stale += 1;
  });
  socket.watch("wA:p4");
  socket.prime("wA:p4", 100);
  socket.ingestLine(
    JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "wA:p4", state_change_seq: 90, agent_status: "working" } }),
  );
  socket.ingestLine(
    JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "wA:p4", state_change_seq: 105, agent_status: "done" } }),
  );
  assert.equal(stale, 1);
  assert.equal(delivered.length, 1);
  socket.close();
});

test("derived error ids still resolve the pending request", async () => {
  const socket = new HerdrSocket("/tmp/definitely-not-a-herdr.sock");
  const pending = (socket as any).pending as Map<string, any>;
  const request = new Promise<any>((resolve, reject) => {
    pending.set("sigma:1:1", { resolve, reject, timer: setTimeout(() => {}, 1000) });
  });
  // Measured: an error for subscription 0 came back as id "sub2:sub:0:probe".
  socket.ingestLine(JSON.stringify({ id: "sigma:1:1:sub:0:probe", error: { code: "pane_not_found", message: "pane * not found" } }));

  await assert.rejects(request, (error: any) => {
    assert.ok(error instanceof HerdrError);
    assert.equal(error.code, "pane_not_found");
    return true;
  });
  assert.equal(pending.size, 0);
  socket.close();
});

test("closing a socket rejects every outstanding RPC instead of leaving waiters hung", async () => {
  const socket = new HerdrSocket("/tmp/not-a-live-herdr.sock");
  const pending = (socket as any).pending as Map<string, any>;
  const requests = ["first", "second"].map((id) => new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, timer: setTimeout(() => {}, 10_000) });
  }));
  const checks = requests.map((request) => assert.rejects(request, (error: any) => error.code === "socket_closed"));
  socket.close(); socket.close();
  await Promise.all(checks);
  assert.equal(pending.size, 0);
  await assert.rejects(socket.connect(), (error: any) => error.code === "socket_closed");
});

test("malformed lines surface as protocol_error instead of throwing", () => {
  const socket = new HerdrSocket("/tmp/definitely-not-a-herdr.sock");
  let protocolError = "";
  socket.on("protocol_error", (line) => {
    protocolError = line;
  });
  assert.doesNotThrow(() => socket.ingestLine("not json at all"));
  assert.equal(protocolError, "not json at all");
  socket.close();
});

// ── cross-process tab-close fence ────────────────────────────────────────────

/**
 * Redirect the shared claim store into this test's temp root.
 * The store is process-wide by design, so a test that plants a claim must not
 * write into the real /tmp/pi-sigma/tab-claims (and a prune must not read it).
 */
function isolateClaimStore(t: { after: (fn: () => void) => void }): string {
  const root = tempDir("sigma-claims-root-");
  const previous = process.env.PI_SIGMA_TMP_ROOT;
  process.env.PI_SIGMA_TMP_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SIGMA_TMP_ROOT;
    else process.env.PI_SIGMA_TMP_ROOT = previous;
  });
  return root;
}

/** A claim held by a foreign but still-live pid (1 = init: always alive, never us). */
function foreignTabClaim(tabId: string, pid = 1): void {
  const dir = tabClaimsDir();
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  writeFileSync(
    join(dir, `${tabId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`),
    JSON.stringify({
      pid,
      tabId,
      claimedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
    }),
    "utf8",
  );
}

/** Stub bin that records whether the close command was ever reached. */
function closingStub(marker: string): void {
  process.env.HERDR_BIN_PATH = withStub("close-fence", `touch '${marker}'\nexit 0`);
}

test("closeTab refuses a tab a live foreign parent owns, without reaching the CLI", (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  const dir = tempDir("sigma-herdr-test-");
  const marker = join(dir, "close-foreign-marker");
  rmSync(marker, { force: true });
  closingStub(marker);
  const herdr = new Herdr({ available: true });
  const tabId = "wA:tForeignFence";
  foreignTabClaim(tabId);
  // The in-memory fence is deliberately satisfied: this is exactly what the
  // loose "close every sigma tab" script cleanups do before closing.
  herdr.owned.claimTab(tabId);
  try {
    assert.throws(
      () => herdr.closeTab(tabId),
      (error: unknown) => error instanceof HerdrError && error.code === "owned_by_other_parent",
    );
    assert.equal(existsSync(marker), false, "the herdr CLI must never be reached for a foreign tab");
  } finally {
    releaseTabClaim(tabId);
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("closeTab still closes an unclaimed tab (leftovers and sweeps keep working)", async (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  const dir = tempDir("sigma-herdr-test-");
  const marker = join(dir, "close-unclaimed-marker");
  rmSync(marker, { force: true });
  closingStub(marker);
  const herdr = new Herdr({ available: true });
  const tabId = "wA:tUnclaimedFence";
  releaseTabClaim(tabId);
  herdr.owned.claimTab(tabId);
  try {
    await herdr.closeTabAsync(tabId);
    assert.equal(existsSync(marker), true, "an unclaimed tab must still be closable");
  } finally {
    releaseTabClaim(tabId);
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("closeTab still closes a tab this process owns (mine wins over the fence)", (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  const dir = tempDir("sigma-herdr-test-");
  const marker = join(dir, "close-mine-marker");
  rmSync(marker, { force: true });
  closingStub(marker);
  const herdr = new Herdr({ available: true });
  const tabId = "wA:tOwnFence";
  foreignTabClaim(tabId, process.pid); // own pid => verdict "mine"
  herdr.owned.claimTab(tabId);
  try {
    herdr.closeTab(tabId);
    assert.equal(existsSync(marker), true, "a parent must still reclaim its own child tab");
  } finally {
    releaseTabClaim(tabId);
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("closeTabViaCli obeys the same fence as closeTab (no raw-CLI bypass)", (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  const dir = tempDir("sigma-herdr-test-");
  const marker = join(dir, "cli-close-marker");
  rmSync(marker, { force: true });
  closingStub(marker);
  const tabId = "wA:tCliFence";
  foreignTabClaim(tabId);
  try {
    assert.throws(
      () => closeTabViaCli(tabId),
      (error: unknown) => error instanceof HerdrError && error.code === "owned_by_other_parent",
    );
    assert.equal(existsSync(marker), false, "a raw-CLI close must not reach herdr for a foreign tab");
    // Own claim still goes through, which is what keeps probe/verify cleanup working.
    foreignTabClaim(tabId, process.pid);
    closeTabViaCli(tabId);
    assert.equal(existsSync(marker), true, "a tab this process owns must still be reclaimable");
  } finally {
    releaseTabClaim(tabId);
    process.env.HERDR_BIN_PATH = previous;
  }
});

// ── idempotent close (the wJ:t25 false-alarm fix) ─────────────────────────────

/** Stub bin that answers every call with a herdr error envelope. */
function failingCloseStub(name: string, code: string, message: string): void {
  process.env.HERDR_BIN_PATH = withStub(
    name,
    `printf '{"id":"x","error":{"code":"${code}","message":"${message}"}}' 1>&2\nexit 1`,
  );
}

test("isHerdrNotFoundError recognises the not-found vocabulary", () => {
  assert.equal(isHerdrNotFoundError(new HerdrError("tab wJ:t25 not found [tab_not_found]", "tab_not_found")), true);
  assert.equal(isHerdrNotFoundError(new HerdrError("gone", "pane_not_found")), true);
  assert.equal(isHerdrNotFoundError(new HerdrError("gone", "agent_not_found")), true);
  assert.equal(isHerdrNotFoundError(new HerdrError("gone", "not_found")), true);
  assert.equal(isHerdrNotFoundError(new HerdrError("gone", "workspace_not_found")), true);
  assert.equal(isHerdrNotFoundError(new HerdrError("session not found", "weird_code")), true, "message fallback");
  assert.equal(isHerdrNotFoundError(new HerdrError("refused", "owned_by_other_parent")), false);
  assert.equal(isHerdrNotFoundError(new HerdrError("herdr tab close failed (exit 3): boom", "cli_failed")), false);
  assert.equal(isHerdrNotFoundError(undefined), false);
  assert.equal(isHerdrNotFoundError(new Error("boom")), false);
});

test("closeTab treats an already-vanished tab as successfully closed and frees the owned slot", (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  // The exact wire response from the incident: user closed the tab, herdr says tab_not_found.
  failingCloseStub("close-gone-sync", "tab_not_found", "tab wA:tGoneSync not found");
  const herdr = new Herdr({ available: true });
  const tabId = "wA:tGoneSync";
  herdr.owned.claimTab(tabId);
  try {
    assert.doesNotThrow(() => herdr.closeTab(tabId), "not-found is the desired end state, not a failure");
    assert.equal(herdr.owned.ownsTab(tabId), false, "the owned slot must still be released");
    assert.equal(herdr.owned.ownsPane("wA:pGoneSync"), false);
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("closeTabAsync treats an already-vanished tab as successfully closed", async (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  failingCloseStub("close-gone-async", "tab_not_found", "tab wA:tGoneAsync not found");
  const herdr = new Herdr({ available: true });
  const tabId = "wA:tGoneAsync";
  herdr.owned.claimTab(tabId);
  try {
    await assert.doesNotReject(() => herdr.closeTabAsync(tabId));
    assert.equal(herdr.owned.ownsTab(tabId), false, "the owned slot must still be released");
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("closeTabViaCli is idempotent on a vanished tab too", (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  failingCloseStub("close-gone-cli", "tab_not_found", "tab wA:tGoneCli not found");
  try {
    assert.doesNotThrow(() => closeTabViaCli("wA:tGoneCli"));
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});

test("closeTab still propagates every non-not-found herdr error", (t) => {
  const previous = process.env.HERDR_BIN_PATH;
  isolateClaimStore(t);
  const tabId = "wA:tRealFail";
  const herdr = new Herdr({ available: true });
  herdr.owned.claimTab(tabId);
  failingCloseStub("close-real-fail", "owned_by_other_parent", "tab is owned elsewhere");
  assert.throws(
    () => herdr.closeTab(tabId),
    (error: unknown) => error instanceof HerdrError && error.code === "owned_by_other_parent",
  );
  assert.equal(herdr.owned.ownsTab(tabId), true, "a real failure must not free the slot silently");
  failingCloseStub("close-cli-fail", "cli_failed", "herdr exploded");
  assert.throws(
    () => herdr.closeTab(tabId),
    (error: unknown) => error instanceof HerdrError && error.code === "cli_failed",
  );
  process.env.HERDR_BIN_PATH = previous;
});

// ── global vs workspace-scoped tab listing ────────────────────────────────

// Pinned by live measurement: `tab list --workspace wF` returns only wF's
// tabs, bare `tab list` returns every workspace's. The claim-prune decides
// "vanished" from the global view only, so the argv difference between the
// two methods is load-bearing and must not be "unified" by a future edit.
test("listAllTabs is the global view; listTabs stays workspace-scoped (argv pin)", () => {
  const previous = process.env.HERDR_BIN_PATH;
  const dir = tempDir("sigma-herdr-test-");
  const argsFile = join(dir, "argv.log");
  const path = join(dir, "argv.sh");
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s ' "$@" > '${argsFile}'\necho '{"result":{"tabs":[]}}'\n`,
    "utf8",
  );
  chmodSync(path, 0o755);
  process.env.HERDR_BIN_PATH = path;
  const herdr = new Herdr({ available: true, workspaceId: "wA" });
  try {
    assert.deepEqual(herdr.listAllTabs(), []);
    assert.equal(readFileSync(argsFile, "utf8").trim(), "tab list", "the global listing must never carry --workspace");
    assert.deepEqual(herdr.listTabs(), []);
    assert.equal(
      readFileSync(argsFile, "utf8").trim(),
      "tab list --workspace wA",
      "the scoped listing must keep its workspace flag",
    );
  } finally {
    process.env.HERDR_BIN_PATH = previous;
  }
});
