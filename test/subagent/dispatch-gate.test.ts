/**
 * No-herdr dispatch gate: the pane backend is the only backend, so subagent
 * dispatch must be *refused* (with a clear reason) when there is no herdr
 * environment — never a silent fallback, never a crash. The former rpc
 * fallback (`PI_SIGMA_BACKEND=rpc`) was removed outright.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { paneBackendAvailable, subagentDispatchBlocker } from "../../runtime/modules/subagent/pane-runner.ts";

/** Simulate a bare environment (no herdr): HERDR_ENV unset. */
async function withoutHerdr<T>(fn: () => T): Promise<T> {
  const had = process.env.HERDR_ENV;
  delete process.env.HERDR_ENV;
  try {
    return await fn();
  } finally {
    if (had !== undefined) process.env.HERDR_ENV = had;
  }
}

test("the pane gate reports exactly why herdr is missing", async () => {
  await withoutHerdr(async () => {
    const gate = await paneBackendAvailable();
    assert.equal(gate.available, false);
    assert.match(gate.reason ?? "", /HERDR_ENV/);
  });
});

test("subagent dispatch is refused with a clear herdr requirement, not a fallback", async () => {
  await withoutHerdr(async () => {
    const blocker = await subagentDispatchBlocker();
    assert.ok(blocker, "dispatch must be blocked without herdr");
    assert.match(blocker, /subagent dispatch requires a herdr environment/);
    assert.match(blocker, /only backend/);
    assert.match(blocker, /HERDR_ENV/);
  });
});
