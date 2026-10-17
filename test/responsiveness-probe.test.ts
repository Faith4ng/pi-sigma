import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "./temp-dir.ts";

test("responsiveness evidence rejects stale redraws and empty/invalid timing samples", () => {
  const checks = `
import importlib.util
spec = importlib.util.spec_from_file_location("probe", "scripts/probe-responsiveness.py")
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)
assert probe.observed_frame("a", 9, "a", 10) is None
assert probe.observed_frame("old editor", 12, "zqjxprobea", 10) is None
assert probe.observed_frame("zqjxprobea", 12, "zqjxprobea", 10) == 12
assert probe.observed_frame("zqjxprobea", 10, "zqjxprobea", 10) == 10
assert probe.stats(list(range(1, 21))) == dict(samples=20,p50_ms=11,p95_ms=19,max_ms=20)
for values in ([], [-1], [float("nan")], [float("inf")]):
    try:
        probe.stats(values)
    except AssertionError:
        continue
    raise AssertionError(f"invalid samples accepted: {values}")
print("measurement guards passed")
`;
  assert.match(execFileSync("python3", ["-B", "-c", checks], { encoding: "utf8", timeout: 10_000 }), /measurement guards passed/);
});
