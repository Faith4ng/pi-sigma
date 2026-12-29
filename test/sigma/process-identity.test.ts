import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesChildProcess, parseProcStat, processPresence, readProcessIdentity } from "../../runtime/sigma/process-identity.ts";
import { ownerAlive, processStartTime } from "../../runtime/sigma/file-lease.ts";
import { procStartTime } from "../../runtime/modules/job/store.ts";

test("procfs field 22 is lossless even for names containing spaces, parentheses and newlines", () => {
  const prefix = `42 (ab) c\n(d) S ${Array(18).fill("0").join(" ")} `;
  const startTime = "90071992547409931234";
  assert.deepEqual(parseProcStat(prefix + startTime + " 7\n"), { state: "S", startTime });
  for (const state of ["Z", "X"]) {
    assert.deepEqual(parseProcStat(prefix.replace(" S ", ` ${state} `) + "0"), { state, startTime: "0" });
  }
  for (const raw of ["", "no stat", prefix, prefix + "bad", prefix.slice(4) + "10", prefix.replace(" S ", " ? ") + "1"]) {
    assert.equal(parseProcStat(raw), undefined);
  }
});

test("leases retain an inaccessible owner while tracked signals require a matching start time", (t) => {
  const pid = 12345;
  const probe = t.mock.method(process, "kill", () => { throw Object.assign(new Error(), { code: "EPERM" }); });
  for (const invalid of [-1, 0, 0.5, NaN, Infinity, 2 ** 54]) {
    assert.equal(processPresence(invalid), "absent");
    assert.equal(readProcessIdentity(invalid), undefined);
  }
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(ownerAlive({ pid, startTime: "23" }), true);
  assert.deepEqual(probe.mock.calls[0].arguments, [pid, 0]);
  assert.equal(matchesChildProcess(pid, "23", () => undefined), false);
  assert.equal(matchesChildProcess(pid, "23", () => "24"), false);
  assert.equal(matchesChildProcess(pid, "23", () => "23"), true);
  assert.equal(matchesChildProcess(1, "23", () => "23"), false);
});

test("the current process retains its lease even on systems without procfs", () => {
  const pid = process.pid;
  assert.equal(processPresence(pid), "present");
  const startTime = processStartTime(pid);
  assert.equal(ownerAlive({ pid, startTime }), true);
  if (process.platform === "linux") {
    assert.match(startTime!, /^\d+$/);
    if (pid > 1) assert.equal(procStartTime(pid), startTime);
    assert.equal(ownerAlive({ pid, startTime: "old" }), false);
  } else {
    assert.equal(startTime, undefined);
    assert.equal(matchesChildProcess(pid, "old"), false);
  }
});
