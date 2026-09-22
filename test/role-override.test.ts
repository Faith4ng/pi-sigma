import assert from "node:assert/strict";
import {
  composeRolePin,
  overrideDroppedNotice,
  resolveRolePin,
} from "../runtime/role-override.ts";
import { settingsPath } from "../runtime/settings.ts";
import { test } from "./temp-dir.ts";

/**
 * The role *override* rules. Loading and saving the document they live in is
 * covered by `settings.test.ts`; this file pins the resolution table that turns
 * a profile pin plus an override into a single effective pin.
 */
test("composeRolePin resolves model and thinking as independent axes", () => {
  assert.deepEqual(
    composeRolePin("profile/base:high", { model: "override/model" }),
    { pin: "override/model:high" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:high", { thinking: "max" }),
    { pin: "profile/base:max" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:high", { model: "override/model", thinking: "low" }),
    { pin: "override/model:low" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:minimal", { model: "override/model:xhigh" }),
    { pin: "override/model:xhigh" },
  );
  assert.deepEqual(
    composeRolePin("profile/base:minimal", { model: "override/model:xhigh", thinking: "off" }),
    { pin: "override/model:off" },
  );
  assert.deepEqual(composeRolePin(undefined, { model: "override/model" }), { pin: "override/model" });
  assert.deepEqual(composeRolePin(undefined, { thinking: "max" }), { thinkingInert: true });
  assert.deepEqual(composeRolePin("profile/base:high", undefined), { pin: "profile/base:high" });
});

test("resolveRolePin accepts, vetoes, and bypasses overrides without silent fallback", () => {
  assert.deepEqual(resolveRolePin({
    profilePin: "profile/base:high",
    override: { model: "override/model", thinking: "max" },
    vet: () => ({ ok: true }),
    parent: "parent/model",
  }), { pin: "override/model:max" });

  const vetoed = resolveRolePin({
    profilePin: "profile/base:high",
    override: { model: "override/model" },
    vet: () => ({ ok: false, reason: "credentials are missing" }),
    parent: "parent/model",
  });
  assert.equal(vetoed.pin, "profile/base:high");
  assert.match(vetoed.notice ?? "", /override\/model:high/);
  assert.match(vetoed.notice ?? "", /role profile pin profile\/base:high/);

  let vetted = false;
  assert.deepEqual(resolveRolePin({
    profilePin: "profile/base:high",
    vet: () => {
      vetted = true;
      return { ok: false };
    },
  }), { pin: "profile/base:high" });
  assert.equal(vetted, false);
});

test("thinking-only override without any base is inert and visible", () => {
  const resolved = resolveRolePin({
    override: { thinking: "max" },
    vet: () => ({ ok: true }),
  });
  assert.equal(resolved.pin, undefined);
  assert.equal(resolved.thinkingInert, true);
  assert.match(resolved.notice ?? "", /thinking "max"/);
  assert.match(resolved.notice ?? "", /inert until a model is set/);
});

test("override notices point at the settings file, never at role profiles", () => {
  const notice = overrideDroppedNotice("bad/model", "unavailable", undefined, "parent/model");
  assert.match(notice, /bad\/model/);
  assert.match(notice, /parent model parent\/model/);
  assert.match(notice, /\/pi-sigma/);
  assert.doesNotMatch(notice, /runtime\/agents\//);
  assert.ok(notice.includes(settingsPath()), `the notice must name the file to edit: ${notice}`);
});
