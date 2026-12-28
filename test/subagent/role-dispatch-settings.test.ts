import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "../temp-dir.ts";
import { resolveRolePin } from "../../runtime/sigma/role-override.ts";
import { resolveModelPlan } from "../../runtime/modules/subagent/model-chain.ts";
import { readSessionRoleOverrides, writeSessionRoleOverrides } from "../../runtime/sigma/session-role-settings.ts";

/**
 * Static inventory of the parent-side wiring that this change touches.
 *
 * `resolveSpawnContext` is private to the subagent extension and needs a live
 * extension context to run, so its tier order is pinned by source inventory —
 * the same technique `path-authorization.test.ts`, `no-blocking-dispatch.test.ts`
 * and `role-profile.test.ts` already use. The behaviour of the resolver itself
 * lives in `test/sigma/role-override.test.ts`; this file only keeps the wiring honest.
 */
const MAIN_TS = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");

test("a fresh spawn reads exactly the two role tiers plus the parent model", () => {
  const fnAt = MAIN_TS.indexOf("async function resolveSpawnContext(");
  assert.ok(fnAt >= 0, "resolveSpawnContext must still exist");
  const body = MAIN_TS.slice(fnAt, MAIN_TS.indexOf("\ninterface RuntimeEntry", fnAt));

  // One settings read (persistent defaults) and one session read (temporary),
  // both through the module that owns each store — never a raw file read here.
  assert.match(body, /loadSettings\(\)/);
  assert.match(body, /readSessionRoleOverrides\(ctx\.sessionManager\)/);
  // The resolver gets both tiers and the parent as independent inputs.
  assert.match(body, /resolveRolePin\(\{/);
  assert.match(body, /defaults: roleConfig\.settings\.roles\[params\.role\]/);
  assert.match(body, /session: sessionRoles\[params\.role\]/);
  assert.match(body, /parent: parentModel/);
  // The old profile-pin shape is gone: a profile pin must not sneak back in as
  // a third lower tier.
  assert.doesNotMatch(body, /profilePin/);
  assert.doesNotMatch(body, /override: roleConfig/);
});

test("explicit model still leads the plan unchanged (requested wins over both tiers)", () => {
  const fnAt = MAIN_TS.indexOf("async function resolveSpawnContext(");
  const body = MAIN_TS.slice(fnAt, MAIN_TS.indexOf("\ninterface RuntimeEntry", fnAt));
  // `requested: params.model` leads `resolveModelPlan`; the composed pin only
  // supplies the declared tier below it. Both the model and the chain are read
  // back the same way as before.
  assert.match(body, /requested: params\.model/);
  assert.match(body, /pinned: configuredPin/);
  assert.match(body, /const rolePin = params\.model\?\.trim\(\) \? undefined : resolveRolePin\(/);
  assert.match(body, /rolePin\?\.notice/);
  assert.match(body, /modelSource: plan\.tiers\[0\]\?\.source \?\? "none"/);
});

test("plain parent inheritance is not passed to the chain as a configured pin", () => {
  assert.match(MAIN_TS, /const configuredPin = rolePin\?\.modelSource === "parent" && rolePin\.thinkingSource === "model"\s*\? undefined\s*:\s*rolePin\?\.pin/);
  const parent = "parent/model";
  const inherited = resolveRolePin({ parent, vet: () => { throw new Error("parent must not be probed"); } });
  const pinned = inherited.modelSource === "parent" && inherited.thinkingSource === "model" ? undefined : inherited.pin;
  const plan = resolveModelPlan({
    pinned, parent, fallbacks: ["fallback/model"],
    isAvailable: (provider) => {
      assert.notEqual(provider, "parent", "ordinary inheritance must not be registry-vetted again");
      return true;
    },
  }).plan;
  assert.deepEqual(plan.tiers.map(({ model, source }) => ({ model, source })), [
    { model: parent, source: "parent" },
    { model: "fallback/model", source: "fallback" },
  ]);
  const thinkingOnly = resolveRolePin({ parent, session: { thinking: "high" }, vet: () => ({ ok: true }) });
  assert.equal(thinkingOnly.pin, "parent/model:high");
  assert.equal(thinkingOnly.thinkingSource, "session");
  assert.equal(resolveModelPlan({ pinned: thinkingOnly.pin, parent, isAvailable: () => true }).plan.tiers[0]?.model, "parent/model:high");
});

test("later snapshots change new plans, not an already-created plan", () => {
  const entries: unknown[] = [];
  const manager = { getSessionId: () => "parent-id", getEntries: () => entries.slice() };
  const writer = { appendEntry: (customType: string, data?: unknown) => { entries.push({ type: "custom", customType, data }); } };
  const dispatch = (requested?: string) => {
    const session = readSessionRoleOverrides(manager);
    const role = requested?.trim() ? undefined : resolveRolePin({
      defaults: { model: "default/model", thinking: "low" }, session: session.explorer,
      parent: "parent/model", vet: () => ({ ok: true }),
    });
    return resolveModelPlan({ requested, pinned: role?.pin, parent: "parent/model", isAvailable: () => true }).plan;
  };
  writeSessionRoleOverrides(writer, manager, { explorer: { model: "session/first" } });
  const original = dispatch();
  writeSessionRoleOverrides(writer, manager, { explorer: { model: "session/second", thinking: "high" } });
  assert.equal(dispatch().tiers[0]?.model, "session/second:high");
  assert.equal(original.tiers[0]?.model, "session/first:low");
  assert.equal(dispatch("explicit/model:off").tiers[0]?.model, "explicit/model:off");
});

test("retry consumes the retained task model/plan, with no session settings read", () => {
  const manager = readFileSync(new URL("../../runtime/modules/subagent/task-manager.ts", import.meta.url), "utf8");
  assert.doesNotMatch(manager, /readSessionRoleOverrides|session-role-settings/);
  assert.match(manager, /modelPlan: request\.modelPlan \? structuredClone\(request\.modelPlan\) : undefined/);
  assert.match(manager, /model: task\.model/);
});

test("the permission path and the resolveSpawnContext signature are untouched", () => {
  // These are pinned independently in path-authorization.test.ts; re-assert the
  // shape here so a future edit that folds role settings into the resolver
  // cannot also drift the permission call.
  assert.match(MAIN_TS, /async function resolveSpawnContext\(ctx: ExtensionContext, params: SpawnParams, signal\?: AbortSignal\)/);
  assert.match(MAIN_TS, /authorizeChildPaths\(ctx, workspaceRoot, params\.authorizedPaths \?\? \[\], params\.role === "fixer" \? "read\/write" : "read", signal\)/);
  assert.match(MAIN_TS, /resolveAuthorizedRoots\(ctx\.cwd, workspaceRoot, params\.authorizedPaths \?\? \[\]\)/);
});

test("the resume leg never routes through the session role settings", () => {
  // The product decision: resume keeps the model the task was created with
  // unless `params.model` is passed explicitly. Session role settings must only
  // affect a *fresh* spawn, so the resume branch must not call the session read
  // or the resolver.
  const resumeAt = MAIN_TS.indexOf("if (params.resume) {");
  assert.ok(resumeAt >= 0, "the resume branch must still exist");
  // Cut at the fresh-spawn comment, so the comment's own mention of the
  // resolver (which explains the ordering) is not counted as a call.
  const freshAt = MAIN_TS.indexOf("// Fresh-spawn leg only");
  assert.ok(freshAt > resumeAt, "the fresh-spawn leg must come after the resume branch returns");
  const resumeLeg = MAIN_TS.slice(resumeAt, freshAt);
  assert.doesNotMatch(resumeLeg, /readSessionRoleOverrides/);
  assert.doesNotMatch(resumeLeg, /resolveSpawnContext/);
  assert.doesNotMatch(resumeLeg, /rolePin/);
  // Resume still reads only the explicit override and the preserved task model.
  assert.match(resumeLeg, /const resumeModel = params\.model\?\.trim\(\) \|\| undefined;/);
  assert.match(resumeLeg, /const effectiveModel = resumeModel \?\? target\.model;/);
});

test("the settings command is registered with the pi writer threaded in", () => {
  const entry = readFileSync(new URL("../../runtime/main.ts", import.meta.url), "utf8");
  assert.match(entry, /registerRoleSettingsCommand\(pi\)/);
  assert.match(entry, /import \{ registerRoleSettingsCommand \} from "\.\/sigma\/role-settings\.ts"/);
  assert.match(MAIN_TS, /import \{ readSessionRoleOverrides \} from "\.\.\/\.\.\/sigma\/session-role-settings\.ts"/);
  // No stale profile-pin import survives on the parent side.
  assert.doesNotMatch(MAIN_TS, /profilePin/);
});
