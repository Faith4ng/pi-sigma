/**
 * The kill switch must never be the thing that breaks children.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { selectBackend } from "../runtime/backend.ts";

const available = { available: true, reason: "herdr detected" };
const missing = { available: false, reason: "HERDR_ENV is not 1" };

test("a forced rpc never probes herdr", () => {
  const choice = selectBackend({ PI_SIGMA_BACKEND: "rpc" }, () => {
    throw new Error("must not probe the pane backend when rpc is forced");
  });
  assert.equal(choice.backend, "rpc");
  assert.equal(selectBackend({ PI_SIGMA_BACKEND: "headless" }, () => { throw new Error("nope"); }).backend, "rpc");
});

test("a typo degrades to detection, not to a broken backend", () => {
  // The measured bug: this branch returned `pane` unconditionally while claiming
  // "auto-detecting", so a typo broke every child on a bare SSH session.
  assert.equal(selectBackend({ PI_SIGMA_BACKEND: "Pnae" }, () => missing).backend, "rpc");
  assert.equal(selectBackend({ PI_SIGMA_BACKEND: "Pnae" }, () => available).backend, "pane");
  assert.equal(selectBackend({ PI_SIGMA_BACKEND: "" }, () => missing).backend, "rpc");
  assert.equal(selectBackend({ PI_SIGMA_BACKEND: "   " }, () => missing).backend, "rpc");
  assert.match(selectBackend({ PI_SIGMA_BACKEND: "Pnae" }, () => missing).reason, /unknown PI_SIGMA_BACKEND="pnae"/);
});

test("pane requested but unavailable falls back to rpc", () => {
  const choice = selectBackend({ PI_SIGMA_BACKEND: "pane" }, () => missing);
  assert.equal(choice.backend, "rpc");
  assert.match(choice.reason, /pane requested but unavailable/);
});

test("auto follows the probe in both directions", () => {
  assert.equal(selectBackend({}, () => available).backend, "pane");
  assert.equal(selectBackend({ PI_SIGMA_BACKEND: "auto" }, () => missing).backend, "rpc");
});
