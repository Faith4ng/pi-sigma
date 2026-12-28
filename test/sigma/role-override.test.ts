import assert from "node:assert/strict";
import { composeRolePin, resolveRolePin } from "../../runtime/sigma/role-override.ts";
import { settingsPath } from "../../runtime/sigma/settings.ts";
import { test } from "../temp-dir.ts";

/**
 * The pure role model/thinking composition boundary. The persisted defaults are
 * the single source of truth (`settings.roles`), the session override is the
 * parent-session temporary value, and the shipped role profile no longer pins a
 * model. Both axes resolve independently; an invalid tier falls back one step
 * without ever adopting a profile pin.
 */
test("composeRolePin resolves model and thinking as independent axes", () => {
  // Session wins on both axes.
  assert.deepEqual(
    composeRolePin({ model: "default/m", thinking: "low" }, { model: "session/m", thinking: "max" }),
    { pin: "session/m:max", modelSource: "session", thinkingSource: "session" },
  );
  // Per axis: session model, default thinking.
  assert.deepEqual(
    composeRolePin({ thinking: "low" }, { model: "session/m" }),
    { pin: "session/m:low", modelSource: "session", thinkingSource: "default" },
  );
  // Per axis: session thinking, default model.
  assert.deepEqual(
    composeRolePin({ model: "default/m", thinking: "high" }, { thinking: "max" }),
    { pin: "default/m:max", modelSource: "default", thinkingSource: "session" },
  );
  // Default only.
  assert.deepEqual(
    composeRolePin({ model: "default/m", thinking: "high" }, undefined),
    { pin: "default/m:high", modelSource: "default", thinkingSource: "default" },
  );
  // Parent model with a default thinking axis attached to it.
  assert.deepEqual(
    composeRolePin({ thinking: "max" }, undefined, "parent/m"),
    { pin: "parent/m:max", modelSource: "parent", thinkingSource: "default" },
  );
  // A parent model carrying its own thinking suffix, no explicit axis.
  assert.deepEqual(
    composeRolePin(undefined, undefined, "parent/m:low"),
    { pin: "parent/m:low", modelSource: "parent", thinkingSource: "model" },
  );
  // Nothing configured and no parent: no pin at all.
  assert.deepEqual(
    composeRolePin(undefined, undefined),
    { modelSource: "none", thinkingSource: "model" },
  );
  // Thinking-only without any model to attach to is inert, and visible as such.
  assert.deepEqual(
    composeRolePin(undefined, { thinking: "max" }),
    { modelSource: "none", thinkingSource: "session", thinkingInert: true },
  );
});

test("resolveRolePin vets each tier and falls back one step, keeping the thinking axis", () => {
  const available = (ref: string) => ref.startsWith("good/");

  // A valid session model wins and is vetted by its base reference.
  const vetted: string[] = [];
  assert.deepEqual(resolveRolePin({
    defaults: { model: "good/default", thinking: "low" },
    session: { model: "good/session", thinking: "max" },
    parent: "parent/model",
    vet: (ref) => { vetted.push(ref); return { ok: available(ref) }; },
  }), { pin: "good/session:max", modelSource: "session", thinkingSource: "session" });
  assert.deepEqual(vetted, ["good/session"]);

  // An invalid session model falls back to the default, and the session's
  // thinking axis survives on the default model.
  const droppedSession = resolveRolePin({
    defaults: { model: "good/default", thinking: "low" },
    session: { model: "bad/session", thinking: "max" },
    parent: "parent/model",
    vet: (ref) => ({ ok: available(ref), reason: "credentials missing" }),
  });
  assert.equal(droppedSession.pin, "good/default:max");
  assert.equal(droppedSession.modelSource, "default");
  assert.equal(droppedSession.thinkingSource, "session");
  assert.match(droppedSession.notice ?? "", /bad\/session/);
  assert.match(droppedSession.notice ?? "", /good\/default:max/);
  assert.ok((droppedSession.notice ?? "").includes(settingsPath()), "the notice must name the file to edit");

  // Both configured tiers invalid: the parent model is the last resort.
  const droppedBoth = resolveRolePin({
    defaults: { model: "bad/default" },
    session: { model: "bad/session", thinking: "xhigh" },
    parent: "parent/model",
    vet: () => ({ ok: false, reason: "unavailable" }),
  });
  assert.equal(droppedBoth.pin, "parent/model:xhigh");
  assert.equal(droppedBoth.modelSource, "parent");
  assert.equal(droppedBoth.thinkingSource, "session");
  assert.match(droppedBoth.notice ?? "", /bad\/session/);
  assert.match(droppedBoth.notice ?? "", /bad\/default/);

  // Invalid default, no session, no parent: nothing to pin, but the notice says so.
  const droppedAll = resolveRolePin({
    defaults: { model: "bad/default" },
    vet: () => ({ ok: false, reason: "unavailable" }),
  });
  assert.equal(droppedAll.pin, undefined);
  assert.equal(droppedAll.modelSource, "none");
  assert.match(droppedAll.notice ?? "", /bad\/default/);
  assert.match(droppedAll.notice ?? "", /pi's own model default/);
  assert.doesNotMatch(droppedAll.notice ?? "", /runs on undefined/);

  // A valid tier and no thinking axis stays quiet.
  assert.deepEqual(resolveRolePin({
    defaults: { model: "good/default", thinking: "high" },
    vet: () => ({ ok: true }),
  }), { pin: "good/default:high", modelSource: "default", thinkingSource: "default" });

  // Nothing configured at all: no model to vet, no notice.
  let vettedNothing = false;
  assert.deepEqual(resolveRolePin({
    vet: () => { vettedNothing = true; return { ok: false }; },
  }), { modelSource: "none", thinkingSource: "model" });
  assert.equal(vettedNothing, false);
});

test("each axis composes independently across every session/default presence combination", () => {
  for (const defaultModel of [undefined, "default/model"]) {
    for (const sessionModel of [undefined, "session/model"]) {
      for (const defaultThinking of [undefined, "off"] as const) {
        for (const sessionThinking of [undefined, "max"] as const) {
          for (const parent of [undefined, "parent/model:low"]) {
            const defaults = { model: defaultModel, thinking: defaultThinking };
            const session = { model: sessionModel, thinking: sessionThinking };
            const original = structuredClone({ defaults, session });
            const result = composeRolePin(defaults, session, parent);
            const model = sessionModel ?? defaultModel ?? (parent ? "parent/model" : undefined);
            const thinking = sessionThinking ?? defaultThinking ?? (model === "parent/model" ? "low" : undefined);
            assert.equal(result.pin, model ? `${model}${thinking ? `:${thinking}` : ""}` : undefined);
            assert.equal(result.modelSource, sessionModel ? "session" : defaultModel ? "default" : parent ? "parent" : "none");
            assert.equal(result.thinkingSource, sessionThinking !== undefined ? "session" : defaultThinking !== undefined ? "default" : "model");
            assert.equal(Boolean(result.thinkingInert), !model && thinking !== undefined);
            assert.deepEqual({ defaults, session }, original, "composition must not mutate either layer");
          }
        }
      }
    }
  }
});

test("vetted fallback preserves default thinking and reports exact model sources", () => {
  const calls: string[] = [];
  const defaults = { model: "bad/default", thinking: "off" as const };
  const session = { model: "bad/session" };
  const resolved = resolveRolePin({
    defaults, session, parent: "parent/model:high",
    vet: (ref) => { calls.push(ref); return { ok: false }; },
  });
  assert.deepEqual(calls, ["bad/session", "bad/default"]);
  assert.equal(resolved.pin, "parent/model:off");
  assert.equal(resolved.modelSource, "parent");
  assert.equal(resolved.thinkingSource, "default");
  assert.match(resolved.notice ?? "", /the model is unavailable/);
  assert.equal(defaults.model, "bad/default");
  assert.equal(session.model, "bad/session");
  // The UI shows the configured layer, not the vetted dispatch fallback.
  assert.deepEqual(composeRolePin(defaults, session, "parent/model:high"), {
    pin: "bad/session:off", modelSource: "session", thinkingSource: "default",
  });

  const onlyDefault = resolveRolePin({ defaults, parent: "parent/model", vet: () => ({ ok: false }) });
  assert.equal(onlyDefault.pin, "parent/model:off");
  assert.equal(onlyDefault.modelSource, "parent");
  assert.equal(onlyDefault.thinkingSource, "default");

  const inert = resolveRolePin({ defaults, vet: () => ({ ok: false }) });
  assert.equal(inert.pin, undefined);
  assert.equal(inert.modelSource, "none");
  assert.equal(inert.thinkingSource, "default");
  assert.equal(inert.thinkingInert, true);
  assert.match(inert.notice ?? "", /bad\/default/);
});

test("a throwing model validator degrades a tier loudly instead of failing dispatch", () => {
  const result = resolveRolePin({
    defaults: { model: "good/default", thinking: "low" },
    session: { model: "bad/session" },
    vet: (ref) => {
      if (ref === "bad/session") throw new Error("registry refresh");
      return { ok: true };
    },
  });
  assert.equal(result.pin, "good/default:low");
  assert.equal(result.modelSource, "default");
  assert.equal(result.thinkingSource, "default");
  assert.match(result.notice ?? "", /registry refresh/);
});

test("a thinking-only configuration without a model is inert and reported", () => {
  const resolved = resolveRolePin({
    session: { thinking: "max" },
    vet: () => ({ ok: true }),
  });
  assert.equal(resolved.pin, undefined);
  assert.equal(resolved.thinkingInert, true);
  assert.match(resolved.notice ?? "", /thinking "max"/);
  assert.match(resolved.notice ?? "", /inert until a model is set/);

  // The same thinking axis attaches to the parent model when there is one.
  const onParent = resolveRolePin({
    defaults: { thinking: "max" },
    parent: "parent/model",
    vet: () => ({ ok: true }),
  });
  assert.equal(onParent.pin, "parent/model:max");
  assert.equal(onParent.modelSource, "parent");
  assert.equal(onParent.thinkingSource, "default");
  assert.equal(onParent.notice, undefined);
});
