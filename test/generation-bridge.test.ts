import assert from "node:assert/strict";
import { test } from "node:test";
import registerGenerationBridge, {
  DEFAULT_GENERATION_TOKEN_TTL_MS,
  DEFAULT_GENERATION_REFRESH_MS,
  GENERATION_TOKEN_KEY,
  GenerationHeartbeat,
  generationBridgeEnabled,
  generationHeartbeatMetadata,
  generationTokenTtlMs,
  generationRefreshMs,
  isGenerationDelta,
} from "../runtime/child/generation-bridge.ts";

const fakeTimer = (callback: () => void) => ({ callback, unref() {} }) as unknown as NodeJS.Timeout;

test("generation heartbeat counts only provider assistant delta event kinds", () => {
  for (const type of ["thinking_delta", "text_delta", "toolcall_delta"]) {
    assert.equal(isGenerationDelta(type), true, type);
  }
  for (const type of ["message_start", "message_end", "tool_result", "thinking", "text", undefined, null]) {
    assert.equal(isGenerationDelta(type), false, String(type));
  }

  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({ publish: (value) => sent.push(value) });
  heartbeat.observe("message_start", 0);
  heartbeat.observe("thinking_delta", 1);
  heartbeat.observe("tool_result", 2);
  assert.deepEqual(sent, ["0:1"], "neither payload contents nor non-delta events affect the count");
  heartbeat.dispose();
});

test("generation heartbeat throttles publications and never republishes an unchanged count", () => {
  let now = 1_000;
  let due: (() => void) | undefined;
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 15_000,
    now: () => now,
    publish: (value) => sent.push(value),
    schedule: (callback) => {
      due = callback;
      return fakeTimer(callback);
    },
  });

  heartbeat.observe("thinking_delta", now);
  heartbeat.observe("text_delta", now + 1_000);
  heartbeat.observe("toolcall_delta", now + 14_999);
  assert.deepEqual(sent, ["0:1"], "many deltas inside one window cost one metadata write");

  now += 15_000;
  due?.();
  assert.deepEqual(sent, ["0:1", "0:3"], "the pending changed count is published when the window opens");
  due?.();
  assert.deepEqual(sent, ["0:1", "0:3"], "running a callback with no new delta cannot publish again");
  heartbeat.dispose();
});

test("generation boundaries reset the count under a new monotonic epoch", () => {
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({ publish: (value) => sent.push(value) });
  heartbeat.observe("thinking_delta", 1);
  heartbeat.boundary(2);
  heartbeat.boundary(3);
  assert.deepEqual(sent, ["0:1", "1:0", "2:0"]);
  assert.notEqual(sent[0], sent[1], "a reset never reuses the stale generation value");
  heartbeat.dispose();
});

test("generation bridge defaults, TTL relationship, and kill switch are deterministic", () => {
  assert.equal(generationRefreshMs({}), DEFAULT_GENERATION_REFRESH_MS);
  assert.equal(generationRefreshMs({ PI_SIGMA_GENERATION_REFRESH_MS: "1234.9" }), 1_234);
  for (const junk of ["", "0", "-1", "soon", "NaN"]) {
    assert.equal(generationRefreshMs({ PI_SIGMA_GENERATION_REFRESH_MS: junk }), DEFAULT_GENERATION_REFRESH_MS, junk);
  }
  assert.equal(generationTokenTtlMs({}), DEFAULT_GENERATION_TOKEN_TTL_MS);
  assert.ok(generationTokenTtlMs({ PI_SIGMA_GENERATION_REFRESH_MS: "20000" }) >= 80_000);
  assert.equal(generationBridgeEnabled({}), true);
  assert.equal(generationBridgeEnabled({ PI_SIGMA_GENERATION_BRIDGE: "1" }), true);
  assert.equal(generationBridgeEnabled({ PI_SIGMA_GENERATION_BRIDGE: "0" }), false);
});

test("generation heartbeat uses namespaced tokens and never writes state_labels", () => {
  assert.equal(GENERATION_TOKEN_KEY, "sigma_gen");
  const metadata = generationHeartbeatMetadata("7:19", 60_000);
  assert.deepEqual(metadata, { tokens: { sigma_gen: "7:19" }, ttlMs: 60_000 });
  assert.equal(Object.hasOwn(metadata, "stateLabels"), false, "generation must not overwrite H5's fixed state_labels map");
});

test("PI_SIGMA_GENERATION_BRIDGE=0 registers nothing and is completely silent", () => {
  const previous = process.env.PI_SIGMA_GENERATION_BRIDGE;
  process.env.PI_SIGMA_GENERATION_BRIDGE = "0";
  const registrations: string[] = [];
  try {
    registerGenerationBridge({ on: (name: string) => registrations.push(name) } as never);
    assert.deepEqual(registrations, []);
  } finally {
    if (previous === undefined) delete process.env.PI_SIGMA_GENERATION_BRIDGE;
    else process.env.PI_SIGMA_GENERATION_BRIDGE = previous;
  }
});
