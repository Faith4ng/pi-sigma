import assert from "node:assert/strict";
import { test } from "node:test";
import registerGenerationBridge, {
  DEFAULT_GENERATION_TOKEN_TTL_MS,
  DEFAULT_GENERATION_REFRESH_MS,
  DEFAULT_TOOL_INFLIGHT_MAX_MS,
  GENERATION_TOKEN_KEY,
  GenerationHeartbeat,
  generationBridgeEnabled,
  generationHeartbeatMetadata,
  generationTokenTtlMs,
  generationTokenToolTicks,
  generationRefreshMs,
  isGenerationDelta,
  formatGenerationToken,
  toolInFlightEnabled,
  toolInFlightMaxMs,
} from "../../runtime/modules/subagent/child/generation-bridge.ts";

const fakeTimer = (callback: () => void) => ({ callback, unref() {} }) as unknown as NodeJS.Timeout;

/**
 * A fake scheduler that keeps every armed callback, so a test can open the
 * refresh window as often as it likes and still tell "the ticker was re-armed"
 * apart from "a stale callback was run again".
 */
function fakeClock(startAt = 0) {
  const armed: Array<{ callback: () => void; delayMs: number }> = [];
  const clock = {
    now: startAt,
    armed,
    schedule: (callback: () => void, delayMs: number) => {
      armed.push({ callback, delayMs });
      return fakeTimer(callback);
    },
    /** Run every callback armed so far (in arming order), like a due timer. */
    runAll(): void {
      const pending = armed.splice(0, armed.length);
      for (const timer of pending) timer.callback();
    },
  };
  return clock;
}

/** Every tool event payload pi sends; the bridge must read NONE of it. */
const poisonedToolPayload = {
  get toolCallId(): never {
    throw new Error("the generation bridge must not read a tool call id");
  },
  get toolName(): never {
    throw new Error("the generation bridge must not read a tool name");
  },
  get args(): never {
    throw new Error("the generation bridge must not read tool arguments");
  },
  get result(): never {
    throw new Error("the generation bridge must not read a tool result");
  },
  get isError(): never {
    throw new Error("the generation bridge must not read a tool outcome");
  },
};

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
  for (const invalid of ["0.5", "2147483648", "Infinity"]) {
    assert.equal(generationRefreshMs({ PI_SIGMA_GENERATION_REFRESH_MS: invalid }), DEFAULT_GENERATION_REFRESH_MS);
    assert.equal(toolInFlightMaxMs({ PI_SIGMA_TOOL_INFLIGHT_MAX_MS: invalid }), DEFAULT_TOOL_INFLIGHT_MAX_MS);
  }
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

test("a tool in flight publishes at once and keeps the token moving on every refresh", () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 15_000,
    now: () => clock.now,
    toolHeartbeat: true,
    toolInFlightMaxMs: 900_000,
    publish: (value) => sent.push(value),
    schedule: clock.schedule,
  });

  // The moment a tool starts, the token moves: a silent `run` must not have to
  // wait for the next refresh window to be provably alive.
  assert.equal(heartbeat.toolStart(1_000), true);
  assert.deepEqual(sent, ["0:0:t1"], "a tool start publishes immediately, without any provider delta");

  // Nothing else happens in this child: no delta, no message end, no mtime move.
  clock.now = 16_000;
  clock.runAll();
  assert.deepEqual(sent, ["0:0:t1", "0:0:t2"], "the in-flight ticker moves the token every refresh");
  assert.equal(clock.armed.length, 1, "the ticker re-arms itself while the tool is still flying");
  clock.now = 31_000;
  clock.runAll();
  assert.deepEqual(sent, ["0:0:t1", "0:0:t2", "0:0:t3"]);

  // The last tool ending stops the ticker and publishes once more.
  assert.equal(heartbeat.toolEnd(40_000), true);
  assert.deepEqual(sent, ["0:0:t1", "0:0:t2", "0:0:t3", "0:0:t4"], "a tool end gets one final publication");
  clock.runAll();
  assert.equal(sent.length, 4, "the stopped ticker publishes nothing further");
  assert.equal(heartbeat.toolEnd(41_000), false, "an end with nothing in flight is not evidence");
  assert.equal(sent.length, 4, "and it does not invent a second publication");
  heartbeat.dispose();
});

test("concurrent tool calls share one in-flight window opened by the first start", () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 15_000,
    now: () => clock.now,
    toolHeartbeat: true,
    toolInFlightMaxMs: 900_000,
    publish: (value) => sent.push(value),
    schedule: clock.schedule,
  });

  heartbeat.toolStart(1_000);
  heartbeat.toolStart(2_000);
  assert.deepEqual(sent, ["0:0:t1", "0:0:t2"], "each start publishes once");
  heartbeat.toolEnd(3_000);
  assert.equal(sent.length, 2, "an end with another tool still flying changes nothing yet");
  clock.runAll();
  assert.equal(sent[sent.length - 1], "0:0:t3", "one tool is still flying, so the ticker keeps moving");
  assert.equal(clock.armed.length, 1);
  heartbeat.toolEnd(20_000);
  assert.equal(sent[sent.length - 1], "0:0:t4", "the last end stops the ticker and publishes once");
  clock.runAll();
  assert.equal(sent.length, 4, "the window is closed: the ticker is gone");
  heartbeat.dispose();
});

test("the in-flight ceiling stops every publication so a wedged tool is reported", () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 10_000,
    now: () => clock.now,
    toolHeartbeat: true,
    toolInFlightMaxMs: 30_000,
    publish: (value) => sent.push(value),
    schedule: clock.schedule,
  });

  heartbeat.toolStart(0);
  clock.now = 10_000;
  clock.runAll();
  clock.now = 20_000;
  clock.runAll();
  assert.deepEqual(sent, ["0:0:t1", "0:0:t2", "0:0:t3"], "20s of a 30s budget still gets published");

  // The ceiling: at `first tool start + max` the token goes silent on purpose, so
  // it expires out of herdr's TTL and the parent reports the wedged tool.
  clock.now = 30_000;
  clock.runAll();
  assert.equal(sent.length, 3, "nothing is published at or past the ceiling");
  assert.equal(clock.armed.length, 0, "and the ticker is not re-armed past the ceiling");

  // Even a fresh tool start inside the same wedged window buys no evidence.
  heartbeat.toolStart(40_000);
  heartbeat.toolEnd(41_000);
  assert.equal(sent.length, 3, "a wedged round cannot launder itself back to life");

  // A boundary opens a new round, with a fresh budget.
  heartbeat.boundary(42_000);
  assert.deepEqual(sent[3], "1:0:t0", "the boundary is still the real turn edge it always was");
  heartbeat.toolStart(43_000);
  assert.deepEqual(sent[4], "1:0:t1", "the next round gets its own ceiling");
  heartbeat.dispose();
});

test("a tool heartbeat round never loses provider-delta motion and always keeps three segments", () => {
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 15_000,
    toolHeartbeat: true,
    toolInFlightMaxMs: 900_000,
    publish: (value) => sent.push(value),
  });

  heartbeat.observe("thinking_delta", 1);
  assert.deepEqual(sent, ["0:1:t0"], "with the heartbeat on, the token is three-segment from the first write");
  heartbeat.toolStart(2);
  assert.deepEqual(sent, ["0:1:t0", "0:1:t1"], "the delta count is not reset by a tool start");
  heartbeat.observe("text_delta", 20_000);
  assert.deepEqual(sent, ["0:1:t0", "0:1:t1", "0:2:t1"], "deltas keep counting while a tool flies");
  assert.equal(generationTokenToolTicks("0:2:t1"), 1);
  assert.equal(generationTokenToolTicks("0:2"), undefined, "the legacy two-segment token has no tool part");
  assert.equal(generationTokenToolTicks(undefined), undefined);
  assert.equal(generationTokenToolTicks("garbage"), undefined);
  heartbeat.dispose();
});

test("boundaries zero the tool tick as well as the epoch and the count", () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 15_000,
    now: () => clock.now,
    toolHeartbeat: true,
    toolInFlightMaxMs: 900_000,
    publish: (value) => sent.push(value),
    schedule: clock.schedule,
  });

  heartbeat.toolStart(1_000);
  heartbeat.boundary(2_000);
  assert.deepEqual(sent, ["0:0:t1", "1:0:t0"], "toolTicks go back to zero with the count");
  clock.runAll();
  assert.equal(sent.length, 2, "a boundary retires the ticker of the round it closes");
  assert.equal(heartbeat.toolEnd(3_000), false, "a late end for the retired round is not evidence");
  assert.equal(sent.length, 2);
  heartbeat.dispose();
});

test("PI_SIGMA_TOOL_INFLIGHT=0 is exactly today's behaviour: two segments, no tool tracking", () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const heartbeat = new GenerationHeartbeat({
    refreshMs: 15_000,
    publish: (value) => sent.push(value),
    schedule: clock.schedule,
  });

  assert.equal(heartbeat.toolStart(1_000), false, "the switch-off heartbeat does not track tools at all");
  assert.equal(heartbeat.toolEnd(2_000), false);
  assert.deepEqual(sent, [], "and publishes nothing");
  heartbeat.observe("thinking_delta", 3);
  assert.deepEqual(sent, ["0:1"], "the token keeps the pre-fix two-segment format");
  heartbeat.boundary(4);
  assert.deepEqual(sent, ["0:1", "1:0"], "byte-identical to the behaviour before tool ticks existed");
  heartbeat.dispose();
});

test("the tool-heartbeat knobs are deterministic: default on, 0 off, junk falls back", () => {
  assert.equal(DEFAULT_TOOL_INFLIGHT_MAX_MS, 900_000);
  assert.equal(toolInFlightEnabled({}), true, "on by default");
  assert.equal(toolInFlightEnabled({ PI_SIGMA_TOOL_INFLIGHT: "1" }), true);
  assert.equal(toolInFlightEnabled({ PI_SIGMA_TOOL_INFLIGHT: "0" }), false, "the one documented off value");
  assert.equal(toolInFlightEnabled({ PI_SIGMA_TOOL_INFLIGHT: " 0 " }), false, "surrounding space is tolerated");
  for (const junk of ["", "off", "no", "NaN", "-1"]) {
    assert.equal(toolInFlightEnabled({ PI_SIGMA_TOOL_INFLIGHT: junk }), true, `junk falls back to the default: ${junk}`);
  }
  assert.equal(toolInFlightMaxMs({}), DEFAULT_TOOL_INFLIGHT_MAX_MS);
  assert.equal(toolInFlightMaxMs({ PI_SIGMA_TOOL_INFLIGHT_MAX_MS: "1234.9" }), 1_234);
  for (const junk of ["", "0", "-1", "soon", "NaN"]) {
    assert.equal(toolInFlightMaxMs({ PI_SIGMA_TOOL_INFLIGHT_MAX_MS: junk }), DEFAULT_TOOL_INFLIGHT_MAX_MS, junk);
  }
  assert.equal(formatGenerationToken(3, 9), "3:9", "the legacy shape stays reachable");
  assert.equal(formatGenerationToken(3, 9, 4), "3:9:t4", "and the new shape is epoch:count:tN");
});

test("PI_SIGMA_TOOL_INFLIGHT=0 registers no tool listeners and never reads a tool payload", () => {
  const saved = {
    bridge: process.env.PI_SIGMA_GENERATION_BRIDGE,
    inflight: process.env.PI_SIGMA_TOOL_INFLIGHT,
    pane: process.env.HERDR_PANE_ID,
    socket: process.env.HERDR_SOCKET_PATH,
  };
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
  const register = (env: Record<string, string>) => {
    handlers.clear();
    Object.assign(process.env, env);
    registerGenerationBridge({ on: (name: string, handler: any) => handlers.set(name, handler) } as never);
  };
  try {
    register({
      PI_SIGMA_GENERATION_BRIDGE: "1",
      PI_SIGMA_TOOL_INFLIGHT: "0",
      HERDR_PANE_ID: "",
      HERDR_SOCKET_PATH: "",
    });
    assert.deepEqual([...handlers.keys()], ["message_update", "message_end", "turn_end", "agent_end", "session_start"],
      "with the switch off, the registration is what it always was");

    register({
      PI_SIGMA_GENERATION_BRIDGE: "1",
      PI_SIGMA_TOOL_INFLIGHT: "1",
      HERDR_PANE_ID: "",
      HERDR_SOCKET_PATH: "",
    });
    assert.deepEqual(
      handlers.get("tool_execution_start")?.(poisonedToolPayload, {}),
      undefined,
      "a tool start must not read, return or rethrow any part of the payload",
    );
    assert.deepEqual(
      handlers.get("tool_execution_end")?.(poisonedToolPayload, {}),
      undefined,
      "same for a tool end",
    );
    assert.ok(handlers.has("tool_execution_start"), "the tool events are subscribed by name");
  } finally {
    for (const [key, value] of [
      ["PI_SIGMA_GENERATION_BRIDGE", saved.bridge],
      ["PI_SIGMA_TOOL_INFLIGHT", saved.inflight],
      ["HERDR_PANE_ID", saved.pane],
      ["HERDR_SOCKET_PATH", saved.socket],
    ] as Array<[string, string | undefined]>) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a tool tick travels in the same token payload and still never writes state_labels", () => {
  const metadata = generationHeartbeatMetadata(formatGenerationToken(7, 19, 4), 60_000);
  assert.deepEqual(metadata, { tokens: { sigma_gen: "7:19:t4" }, ttlMs: 60_000 });
  assert.equal(Object.hasOwn(metadata, "stateLabels"), false);
  assert.equal(Object.hasOwn(metadata, "state_labels"), false, "the tool tick must not open a second, forbidden channel");
  assert.equal(Object.hasOwn(metadata.tokens, "state_labels"), false);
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
