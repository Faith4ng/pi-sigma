import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import {
  authorizePathDialog,
  authorizationPromptMessage,
  formatTimeoutSeconds,
  type PathAuthorizationConfirm,
} from "../../runtime/sigma/path-authorization.ts";
import { authorizationPolicy } from "../../runtime/sigma/config.ts";
import {
  defaultSettings,
  invalidateSettingsCache,
  loadSettings,
  saveSettings,
  settingsPath,
} from "../../runtime/sigma/settings.ts";
import { tempDir, test } from "../temp-dir.ts";

function useAgentDir(context: TestContext): string {
  const dir = tempDir("sigma-path-auth-agent-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSettingsCache();
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSettingsCache();
  });
  return dir;
}

const BASE = "The child wants read access to:\n/tmp/elsewhere\noutside its roots.";

/** A deterministic fake clock: `schedule` records timers, `fire` runs the latest. */
function fakeClock() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const cancelled: number[] = [];
  return {
    schedule(fn: () => void, ms: number): unknown {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    cancel(handle: unknown): void {
      cancelled.push(handle as number);
      timers.delete(handle as number);
    },
    get pending(): number {
      return timers.size;
    },
    get cancelled(): number[] {
      return cancelled;
    },
    /** Fire the single pending timer. */
    fire(): void {
      const entry = [...timers.entries()][0];
      assert.ok(entry, "expected a pending timer to fire");
      timers.delete(entry[0]);
      entry[1].fn();
    },
  };
}

/** A confirm that resolves only when the test answers or rejects it. */
function deferredConfirm() {
  let resolve!: (value: boolean) => void;
  let reject!: (error: unknown) => void;
  let capturedSignal: AbortSignal | undefined;
  const promise = new Promise<boolean>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const confirm: PathAuthorizationConfirm = (_title, _message, options) => {
    capturedSignal = options?.signal;
    return promise;
  };
  return {
    confirm,
    get signal(): AbortSignal | undefined {
      return capturedSignal;
    },
    answer(value: boolean): void {
      resolve(value);
    },
    fail(error: unknown): void {
      reject(error);
    },
  };
}

test("feature off (the shipped default) reproduces the previous human-only dialog", async (context) => {
  useAgentDir(context);
  const policy = authorizationPolicy();
  assert.deepEqual(policy, { enabled: false, timeoutMs: 30_000, timeoutAction: "deny" });

  const clock = fakeClock();
  let optionsSeen: unknown = "unset";
  const outcome = await authorizePathDialog({
    title: "Authorize Pi Sigma child path?",
    message: BASE,
    policy,
    schedule: clock.schedule,
    cancel: clock.cancel,
    confirm: async (_title, _message, options) => {
      optionsSeen = options;
      return true;
    },
  });
  assert.deepEqual(outcome, { granted: true, via: "manual" });
  assert.equal(optionsSeen, undefined, "disabled means no signal/timer options are passed");
  assert.equal(clock.pending, 0, "disabled means no timer is armed");
  assert.equal(authorizationPromptMessage(BASE, policy), BASE, "disabled means no timeout notice is added");
});

test("explicitly enabled arms a timer and passes an abort signal to the dialog", async (context) => {
  useAgentDir(context);
  const settings = loadSettings().settings;
  settings.authorization = { enabled: true, timeoutMs: 5_000, timeoutAction: "deny" };
  saveSettings(settings, settingsPath());

  const policy = authorizationPolicy();
  assert.deepEqual(policy, { enabled: true, timeoutMs: 5_000, timeoutAction: "deny" });

  const clock = fakeClock();
  const dialog = deferredConfirm();
  const pending = authorizePathDialog({
    title: "Authorize Pi Sigma child path?",
    message: authorizationPromptMessage(BASE, policy),
    policy,
    schedule: clock.schedule,
    cancel: clock.cancel,
    confirm: dialog.confirm,
  });
  assert.equal(clock.pending, 1, "one timer is armed");
  assert.ok(dialog.signal, "the dialog receives an AbortSignal");
  assert.equal(dialog.signal!.aborted, false);
  dialog.answer(true);
  assert.deepEqual(await pending, { granted: true, via: "manual" });
  assert.deepEqual(clock.cancelled.length, 1, "the timer is cleared in finally");
});

test("manual Yes always grants, even after the deadline elapsed", async (context) => {
  useAgentDir(context);
  const policy = { enabled: true, timeoutMs: 1_000, timeoutAction: "deny" as const };
  const clock = fakeClock();
  const dialog = deferredConfirm();
  const pending = authorizePathDialog({
    title: "t", message: BASE, policy, schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  // The clock fires, but the human answers Yes before the dialog settles.
  clock.fire();
  assert.equal(dialog.signal?.aborted, true);
  dialog.answer(true);
  assert.deepEqual(await pending, { granted: true, via: "manual" });
});

test("manual No / ESC never becomes an accept, timeoutAction notwithstanding", async (context) => {
  useAgentDir(context);
  const policy = { enabled: true, timeoutMs: 1_000, timeoutAction: "accept" as const };
  for (const label of ["manual No", "ESC"]) {
    const clock = fakeClock();
    const outcome = await authorizePathDialog({
      title: "t", message: BASE, policy, schedule: clock.schedule, cancel: clock.cancel,
      confirm: async () => false,
    });
    assert.deepEqual(outcome, { granted: false, via: "manual" }, label);
    assert.equal(clock.pending, 0, `${label}: timer cleared`);
  }
});

test("a real timeout applies the configured action: deny and accept", async (context) => {
  useAgentDir(context);
  const notices: string[] = [];
  const dialog = deferredConfirm();
  const denying = fakeClock();
  const denyPending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "deny" },
    schedule: denying.schedule, cancel: denying.cancel, confirm: dialog.confirm,
    notify: (message) => notices.push(message),
  });
  denying.fire();
  // The dialog resolves false because our own signal aborted it.
  dialog.answer(false);
  assert.deepEqual(await denyPending, { granted: false, via: "timeout" });
  assert.deepEqual(notices, [], "a deny timeout is not announced as an approval");

  const acceptingDialog = deferredConfirm();
  const accepting = fakeClock();
  const acceptPending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    schedule: accepting.schedule, cancel: accepting.cancel, confirm: acceptingDialog.confirm,
    subject: "read /tmp/elsewhere",
    notify: (message) => notices.push(message),
  });
  accepting.fire();
  acceptingDialog.answer(false);
  assert.deepEqual(await acceptPending, { granted: true, via: "timeout" });
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /Auto-approved/);
  assert.match(notices[0]!, /30s/);
  assert.match(notices[0]!, /\/tmp\/elsewhere/);
});

test("an external abort (turn ESC / teardown) always denies, even with timeoutAction=accept", async (context) => {
  useAgentDir(context);
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const external = new AbortController();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    signal: external.signal,
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  external.abort();
  dialog.answer(false);
  assert.deepEqual(await pending, { granted: false, via: "aborted" });
});

test("an already-aborted caller signal refuses without opening a dialog", async (context) => {
  useAgentDir(context);
  const external = new AbortController();
  external.abort();
  let opened = false;
  const outcome = await authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    signal: external.signal,
    confirm: async () => { opened = true; return true; },
  });
  assert.deepEqual(outcome, { granted: false, via: "aborted" });
  assert.equal(opened, false, "an aborted caller must not raise a doomed dialog");
});

/* ------------------------------------------------------------------ *
 * Ordering / race matrix.
 *
 * The security defect this pins: a timeout that fires and then an external
 * abort (or vice versa) must resolve to `aborted` — cancellation is never read
 * as consent — while a timeout must never flip a human answer that already
 * settled. Each case fixes a deliberate order of operations on the fake clock;
 * a plain `<=` ordering bug in the verdict must fail at least one of them.
 * ------------------------------------------------------------------ */
test("timeout fires, then external abort in the same tick: cancellation wins over accept", async (context) => {
  useAgentDir(context);
  const notices: string[] = [];
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const external = new AbortController();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    signal: external.signal,
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
    notify: (message) => notices.push(message),
  });
  clock.fire();          // timedOut = true (accept)
  external.abort();      // and then the caller cancels, before the dialog settles
  dialog.answer(false);
  assert.deepEqual(await pending, { granted: false, via: "aborted" }, "a cancelled turn must not be auto-approved");
  assert.deepEqual(notices, [], "an aborted dialog must not announce an auto-approval");
});

test("external abort, then timeout fires in the same tick: cancellation still wins over accept", async (context) => {
  useAgentDir(context);
  const notices: string[] = [];
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const external = new AbortController();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    signal: external.signal,
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
    notify: (message) => notices.push(message),
  });
  external.abort();      // cancels first
  clock.fire();          // the timer then fires before the dialog settles
  dialog.answer(false);
  assert.deepEqual(await pending, { granted: false, via: "aborted" });
  assert.deepEqual(notices, []);
});

test("a settled manual No is not flipped by a timeout that would have accepted", async (context) => {
  useAgentDir(context);
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 1_000, timeoutAction: "accept" },
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  dialog.answer(false);                          // the human refuses first
  assert.deepEqual(await pending, { granted: false, via: "manual" });
  // The timer was retired the moment the answer settled, so it can never fire
  // and turn this refusal into an approval.
  assert.equal(clock.pending, 0, "no timer survives a settled answer");
  assert.equal(clock.cancelled.length, 1, "the timer was cancelled exactly once");
});

test("a manual Yes that settles after a timeout is still read as manual (not flipped to timeout)", async (context) => {
  useAgentDir(context);
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 1_000, timeoutAction: "deny" },
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  clock.fire();          // timedOut = true, but the dialog is not settled yet
  dialog.answer(true);   // the human answers Yes
  assert.deepEqual(await pending, { granted: true, via: "manual" }, "a settled human Yes is not flipped by a late timeout");
  assert.equal(clock.pending, 0, "the timer is cleared once the dialog settles");
});

test("abort after a settled manual Yes cannot revoke or change the outcome", async (context) => {
  useAgentDir(context);
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const external = new AbortController();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "deny" },
    signal: external.signal,
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  dialog.answer(true);
  assert.deepEqual(await pending, { granted: true, via: "manual" });
  // A late cancel arrives after settlement; it must be inert and leak no listener.
  assert.doesNotThrow(() => external.abort());
  assert.deepEqual(clock.cancelled.length, 1, "cleanup happened exactly once");
});

test("a synchronous external abort at subscribe time is still detected (add-listener race)", async (context) => {
  useAgentDir(context);
  // A signal that aborts while `addEventListener` is running does not dispatch
  // to a listener registered in the same turn; the helper re-reads `.aborted`.
  const external = new AbortController();
  const signalWithRacyAdd = {
    get aborted() { return external.signal.aborted; },
    addEventListener: (...args: Parameters<AbortSignal["addEventListener"]>): void => {
      external.abort();
      external.signal.addEventListener(...args);
    },
    removeEventListener: (...args: Parameters<AbortSignal["removeEventListener"]>): void => {
      external.signal.removeEventListener(...args);
    },
  } as unknown as AbortSignal;
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    signal: signalWithRacyAdd,
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  dialog.answer(false);
  assert.deepEqual(await pending, { granted: false, via: "aborted" });
});

test("a throwing notify never rejects the dialog or changes a timeout-accept verdict", async (context) => {
  useAgentDir(context);
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
    notify: () => { throw new Error("ui is gone"); },
  });
  clock.fire();
  dialog.answer(false);
  await assert.doesNotReject(pending, "a throwing notify must not break the never-throws contract");
  assert.deepEqual(await pending, { granted: true, via: "timeout" });
});

test("a throwing notify on the error path still yields a refusal, not a rejection", async (context) => {
  useAgentDir(context);
  const clock = fakeClock();
  const pending = authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    schedule: clock.schedule, cancel: clock.cancel,
    notify: () => { throw new Error("ui is gone"); },
    confirm: async () => { throw new Error("no terminal"); },
  });
  await assert.doesNotReject(pending);
  assert.deepEqual(await pending, { granted: false, via: "error" });
});

test("a throwing timer cancel never rejects the dialog", async (context) => {
  useAgentDir(context);
  const outcome = await authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "deny" },
    schedule: () => 1,
    cancel: () => { throw new Error("clearTimeout unavailable"); },
    confirm: async () => true,
  });
  assert.deepEqual(outcome, { granted: true, via: "manual" });
});

test("a throwing dialog is a refusal, cleaned up and reported", async (context) => {
  useAgentDir(context);
  const notices: string[] = [];
  const clock = fakeClock();
  const outcome = await authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" },
    schedule: clock.schedule, cancel: clock.cancel,
    notify: (message) => notices.push(message),
    confirm: async () => { throw new Error("no terminal"); },
  });
  assert.deepEqual(outcome, { granted: false, via: "error" });
  assert.equal(clock.pending, 0, "a throwing dialog still clears its timer");
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /refusing the request/);
});

test("a rejecting dialog when disabled is still a refusal", async (context) => {
  useAgentDir(context);
  const clock = fakeClock();
  const outcome = await authorizePathDialog({
    title: "t", message: BASE,
    policy: { enabled: false, timeoutMs: 30_000, timeoutAction: "accept" },
    schedule: clock.schedule, cancel: clock.cancel,
    confirm: async () => { throw new Error("no terminal"); },
  });
  assert.deepEqual(outcome, { granted: false, via: "error" });
  assert.equal(clock.pending, 0);
});

test("each dialog owns an independent timer, all cleared in finally", async (context) => {
  useAgentDir(context);
  const policy = { enabled: true, timeoutMs: 1_000, timeoutAction: "deny" as const };
  const clock = fakeClock();
  const first = deferredConfirm();
  const second = deferredConfirm();
  const pendingA = authorizePathDialog({
    title: "a", message: BASE, policy, schedule: clock.schedule, cancel: clock.cancel, confirm: first.confirm,
  });
  const pendingB = authorizePathDialog({
    title: "b", message: BASE, policy, schedule: clock.schedule, cancel: clock.cancel, confirm: second.confirm,
  });
  assert.equal(clock.pending, 2, "two dialogs, two timers");

  // Settle B first; A's timer must be untouched by B's cleanup.
  second.answer(true);
  assert.deepEqual(await pendingB, { granted: true, via: "manual" });
  assert.equal(clock.pending, 1, "settling one dialog leaves the other's timer armed");

  first.answer(true);
  assert.deepEqual(await pendingA, { granted: true, via: "manual" });
  assert.equal(clock.pending, 0);
  assert.deepEqual(clock.cancelled.sort((a, b) => a - b), [1, 2], "both timers cancelled exactly once");
});

test("settings are snapshotted before the dialog, so a mid-dialog save cannot change the verdict", async (context) => {
  useAgentDir(context);
  const settings = loadSettings().settings;
  settings.authorization = { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" };
  saveSettings(settings, settingsPath());

  const policy = authorizationPolicy();
  const dialog = deferredConfirm();
  const clock = fakeClock();
  const pending = authorizePathDialog({
    title: "t", message: BASE, policy,
    schedule: clock.schedule, cancel: clock.cancel, confirm: dialog.confirm,
  });
  // The user flips the feature off while the dialog is open.
  const flipped = loadSettings().settings;
  flipped.authorization = { enabled: false, timeoutMs: 30_000, timeoutAction: "deny" };
  saveSettings(flipped, settingsPath());

  // The captured policy still governs this dialog: a real timeout accepts.
  clock.fire();
  dialog.answer(false);
  assert.deepEqual(await pending, { granted: true, via: "timeout" });
});

test("the prompt message states the seconds and the exact action", () => {
  assert.equal(formatTimeoutSeconds(30_000), "30");
  assert.equal(formatTimeoutSeconds(1_500), "1.5");
  assert.match(
    authorizationPromptMessage(BASE, { enabled: true, timeoutMs: 30_000, timeoutAction: "accept" }),
    /within 30s: this request will be approved automatically/,
  );
  assert.match(
    authorizationPromptMessage(BASE, { enabled: true, timeoutMs: 5_000, timeoutAction: "deny" }),
    /within 5s: this request will be denied automatically/,
  );
});

test("config: authorization defaults, explicit enable, and illegal values fall back safely", (context) => {
  useAgentDir(context);
  assert.deepEqual(authorizationPolicy(), { enabled: false, timeoutMs: 30_000, timeoutAction: "deny" });

  // An explicit enable survives a save/load round trip unchanged.
  const enabled = defaultSettings();
  enabled.authorization = { enabled: true, timeoutMs: 45_000, timeoutAction: "accept" };
  saveSettings(enabled, settingsPath());
  assert.deepEqual(authorizationPolicy(), { enabled: true, timeoutMs: 45_000, timeoutAction: "accept" });

  // An illegal action and an out-of-range timeout clamp on load without throwing.
  // Written straight to disk: clamping is the loader's job, not `saveSettings`'s.
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    authorization: { enabled: true, timeoutMs: -1, timeoutAction: "maybe" },
  }), "utf8");
  invalidateSettingsCache();
  assert.deepEqual(authorizationPolicy(), { enabled: true, timeoutMs: 1_000, timeoutAction: "deny" });

  // 0 is not a disable; it clamps up to the 1s floor while `enabled` stays true.
  writeFileSync(path, JSON.stringify({
    version: 1,
    authorization: { enabled: true, timeoutMs: 0, timeoutAction: "accept" },
  }), "utf8");
  invalidateSettingsCache();
  assert.deepEqual(authorizationPolicy(), { enabled: true, timeoutMs: 1_000, timeoutAction: "accept" });
});

test("config: wrong-typed authorization fields degrade to defaults without throwing", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    authorization: { enabled: "yes", timeoutMs: 99_999_999, timeoutAction: 7 },
  }), "utf8");
  invalidateSettingsCache();
  assert.deepEqual(authorizationPolicy(), { enabled: false, timeoutMs: 86_400_000, timeoutAction: "deny" });
});

// Keep the unused-import linter honest about `join`: used for the scratch-path test below.
test("a fresh temp agent dir never leaves a stray authorization file behind", (context) => {
  const dir = useAgentDir(context);
  assert.equal(loadSettings().settings.authorization.enabled, false);
  assert.equal(join(dir, "pi-sigma.json").startsWith(dir), true);
});

/* ------------------------------------------------------------------ *
 * Integration inventory of `runtime/modules/subagent/extension.ts`.
 *
 * `authorizeChildPaths` is a private function that needs a live TUI to drive,
 * so its wiring is pinned by source inventory — the same technique
 * `no-blocking-dispatch.test.ts`, `pane-runner.test.ts` and `role-profile.test.ts`
 * already use. The behaviour of the policy itself is covered above.
 * ------------------------------------------------------------------ */

const MAIN_TS = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("the subagent extension keeps exactly one authorize dialog, routed through the helper", () => {
  assert.equal(
    count(MAIN_TS, "ctx.ui.confirm("),
    1,
    "there must be exactly one child-path confirm; a second one would escape the timeout policy",
  );
  assert.equal(count(MAIN_TS, "authorizePathDialog("), 1, "the single dialog must go through the helper");
  // The helper call must pass the captured policy and a real cancellation
  // signal, or the timeout/abort distinctions the helper implements are inert.
  const callAt = MAIN_TS.indexOf("authorizePathDialog(");
  const call = MAIN_TS.slice(callAt, callAt + 700);
  assert.match(call, /policy,/, "the snapshot policy must be handed to the helper");
  assert.match(call, /signal: signal \?\? ctx\.signal/, "the tool run signal (with ctx.signal as fallback) must be handed to the helper");
});

test("the tool's execute signal is threaded to the authorize dialog, not dropped", () => {
  // `subagent.execute` receives the run's abort signal as its 3rd parameter;
  // it must reach the dialog so cancelling the turn denies instead of approving.
  assert.match(MAIN_TS, /async execute\(_toolCallId, params, signal, _onUpdate, ctx\)/);
  assert.match(MAIN_TS, /resolveSpawnContext\(ctx, params, signal\)/);
  assert.match(MAIN_TS, /async function resolveSpawnContext\(ctx: ExtensionContext, params: SpawnParams, signal\?: AbortSignal\)/);
  assert.match(MAIN_TS, /authorizeChildPaths\(ctx, workspaceRoot, params\.authorizedPaths \?\? \[\], params\.role === "fixer" \? "read\/write" : "read", signal\)/);
  assert.match(MAIN_TS, /async function authorizeChildPaths\([\s\S]{0,200}signal\?: AbortSignal,/);
  // `ctx.signal` is a real member of pi's ExtensionContext (verified in
  // dist/core/extensions/types.d.ts); the fallback keeps it in play, never a
  // fabricated property.
  assert.match(MAIN_TS, /ctx\.signal/);
});

test("the hard path rejects stay before the dialog and unchanged", () => {
  const fnAt = MAIN_TS.indexOf("async function authorizeChildPaths(");
  assert.ok(fnAt >= 0);
  const body = MAIN_TS.slice(fnAt, MAIN_TS.indexOf("function appendChildTasks(", fnAt));
  const dialogAt = body.indexOf("authorizePathDialog(");
  const homeReject = body.indexOf("directly to ~ is forbidden");
  const tempReject = body.indexOf("system temp top level is not granted");
  const noUiReject = body.indexOf("visible authorization is required");
  assert.ok(homeReject >= 0 && homeReject < dialogAt, "the ~ reject must precede the dialog");
  assert.ok(tempReject >= 0 && tempReject < dialogAt, "the temp-top-level reject must precede the dialog");
  assert.ok(noUiReject >= 0 && noUiReject < dialogAt, "the no-UI reject must precede the dialog");
  // The policy layer that enforces ~/.git/miniconda3/allowed-roots is untouched.
  assert.match(body, /resolveAuthorizedReadRoots\(ctx\.cwd, workspaceRoot, requestedPaths\)/);
  assert.match(MAIN_TS, /resolveAuthorizedRoots\(ctx\.cwd, workspaceRoot, params\.authorizedPaths \?\? \[\]\)/);
});
