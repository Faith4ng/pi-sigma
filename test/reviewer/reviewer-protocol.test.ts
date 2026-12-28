import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  bindReview, checkReceipt, checkStatus, compareReviews, supportsReviewer, validateReview,
  type ReviewHost, type ReviewReport, type ReviewRequest,
} from "../../runtime/modules/reviewer/reviewer-protocol.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const isolation = { role: "reviewer", fresh: true, isolated: true, readOnly: true } as const;
const capability = { version: 1, kind: "capability", ...isolation, sameModel: true };
const bodies = ["export const limit = 3; // 上限", "sample ".repeat(30000)];
type Clause = ReviewRequest["criteria"][number]["clauses"][number];
const limitRule = (value: string): Clause => ({
  clause: `将上限设为 ${value}`, check: { op: "between", left: "limit =", right: ";", expected: value },
});
const expected: ReviewRequest = {
  version: 1, kind: "dispatch", reviewId: "rev1", goalId: "goal", workspace: "repo", controller: "parent",
  contractVersion: "c1", evidenceVersion: "e1", model: "provider/model", round: 1,
  criteria: [
    { id: "A1", clauses: [
      limitRule("3"),
      { clause: "下游要导入上限", check: { op: "contains", needle: "import { limit }", expected: true } },
    ] },
    { id: "A2", clauses: [
      { clause: "样本含连续重复词", check: { op: "contains", needle: "sample sample", expected: true } },
      { clause: "目录中存在导出模块", check: { op: "line", needle: "lib/a.ts", expected: true } },
      { clause: "目录中存在使用模块", check: { op: "line", needle: "b.ts", expected: true } },
    ] },
  ],
  manifest: bodies.map((body, i) => ({ path: ["lib/a.ts", "sample.txt"][i], size: Buffer.byteLength(body), sha256: hash(body) })),
};
const binding = bindReview(expected)!.binding;
const accepted = { version: 1, reviewId: "rev1", binding, taskId: "task" } as const;
const receipt = { ...accepted, kind: "receipt" };
const status = { ...accepted, kind: "status", state: "finished" } as const;

function fixture() {
  const execution = { ...accepted, ...isolation, model: expected.model, child: "child", attempt: 1 };
  const dependency = "import { limit } from './a.ts';";
  const directory = hash(`a.ts:${hash(bodies[0])},b.ts:${hash(dependency)}`);
  const outputs = [...bodies, `1:${dependency}`, "lib/a.ts\nlib/b.ts", "a.ts\nb.ts"];
  const quotes = ["limit = 3;", "sample sample", "import { limit }", "lib/a.ts", "b.ts"];
  const scopes = [
    { criterion: "A1", clause: "将上限设为 3" }, { criterion: "A2", clause: "样本含连续重复词" },
    { criterion: "A1", clause: "下游要导入上限" }, { criterion: "A2", clause: "目录中存在导出模块" },
    { criterion: "A2", clause: "目录中存在使用模块" },
  ];
  const references = (["read", "read", "grep", "find", "ls"] as const).map((tool, i) => ({
    id: `o${i}`, source: i < 2 ? "delivery" as const : "dependency" as const, tool,
    target: ["lib/a.ts", "sample.txt", "lib/b.ts", "lib", "lib"][i],
    argsHash: hash(["read:lib/a.ts", "read:sample.txt", "grep:limit:lib/b.ts", "find:*.ts:lib", "ls:lib"][i]),
    contentHash: expected.manifest[i]?.sha256 ?? (i === 2 ? hash(dependency) : directory), resultHash: hash(outputs[i]),
  }));
  const evidence = references.map((ref, i) => ({ ...ref, quote: quotes[i] }));
  const host: ReviewHost = {
    kind: "host", version: 1, expected, execution, status, now: 100, expiresAt: 200, authorized: true,
    materials: expected.manifest, observations: references.map((observed, i) => ({
      execution, observed, current: observed, authorized: true, expiresAt: 150,
      successful: true, complete: true, output: outputs[i], appliesTo: [scopes[i]],
    })),
  };
  const report: ReviewReport = {
    kind: "result", version: 1, execution, suggestions: [], findings: [
      {
        criterion: "A1", pass: true, evidence: [evidence[0], evidence[2]],
        reason: [
          { evidenceId: "o0", clause: "将上限设为 3", relation: "supports",
            explanation: { check: { op: "between", left: "limit =", right: ";", expected: "3" }, actual: "3" } },
          { evidenceId: "o2", clause: "下游要导入上限", relation: "supports",
            explanation: { check: { op: "contains", needle: "import { limit }", expected: true }, actual: true } },
        ],
      },
      {
        criterion: "A2", pass: true, evidence: [evidence[1], evidence[3], evidence[4]],
        reason: [
          { evidenceId: "o1", clause: "样本含连续重复词", relation: "supports",
            explanation: { check: { op: "contains", needle: "sample sample", expected: true }, actual: true } },
          { evidenceId: "o3", clause: "目录中存在导出模块", relation: "supports",
            explanation: { check: { op: "line", needle: "lib/a.ts", expected: true }, actual: true } },
          { evidenceId: "o4", clause: "目录中存在使用模块", relation: "supports",
            explanation: { check: { op: "line", needle: "b.ts", expected: true }, actual: true } },
        ],
      },
    ],
  };
  // Sever all aliases, including between observed and current facts.
  return JSON.parse(JSON.stringify({ host, report })) as { host: ReviewHost; report: ReviewReport };
}

function rebind(host: ReviewHost, report: ReviewReport) {
  const { binding } = bindReview(host.expected)!;
  for (const id of [host.status, host.execution, report.execution, ...host.observations.map((o) => o.execution)]) {
    Object.assign(id, { reviewId: host.expected.reviewId, binding });
  }
}

function rejection() {
  const { host, report } = fixture();
  host.expected.reviewId = "rev2";
  host.expected.contractVersion = "c2";
  host.expected.criteria[0].clauses[0] = limitRule("4");
  host.observations[0].appliesTo[0].clause = "将上限设为 4";
  rebind(host, report);
  const item = report.findings[0];
  item.pass = false;
  item.reason[0] = {
    evidenceId: "o0", clause: "将上限设为 4", relation: "contradicts",
    explanation: { check: { op: "between", left: "limit =", right: ";", expected: "4" }, actual: "3" },
  };
  return { host, report };
}

function invalid(change: (host: ReviewHost, report: ReviewReport) => void) {
  const { host, report } = fixture();
  change(host, report);
  assert.deepEqual(validateReview(host, report), { outcome: "invalid" }, String(change));
}

test("closed capability and dispatch; stable key order, conflicts and distinct IDs", () => {
  assert.equal(supportsReviewer(capability), true);
  for (const bad of [null, {}, expected, { version: 2 }, { fresh: false }, { sameModel: 1 }, { extra: true }]) {
    assert.equal(supportsReviewer(bad && Object.keys(bad).length ? { ...capability, ...bad } : bad), false);
  }
  const reordered = Object.fromEntries(Object.entries(expected).reverse());
  assert.equal(bindReview(reordered)?.binding, binding);
  assert.equal(compareReviews(expected, reordered), "same");
  assert.equal(compareReviews(expected, { ...expected, reviewId: "other" }), "distinct");
  assert.equal(compareReviews(expected, null), "invalid");
  for (const patch of [{ round: 2 }, { goalId: "g2" }, { workspace: "w2" }, { controller: "c2" }, { contractVersion: "v2" },
    { evidenceVersion: "e2" }, { model: "provider/other" }, { criteria: expected.criteria.slice(0, 1) },
    { criteria: [{ id: "A1", clauses: [limitRule("4"), expected.criteria[0].clauses[1]] }, expected.criteria[1]] },
    { criteria: [{ id: "A1", clauses: [{ ...limitRule("3"), clause: "改写条款" }, expected.criteria[0].clauses[1]] }, expected.criteria[1]] },
    { manifest: expected.manifest.slice().reverse() },
    { manifest: expected.manifest.map((f) => ({ ...f, sha256: hash("changed") })) }]) {
    const changed = { ...expected, ...patch };
    assert.equal(compareReviews(expected, changed), "conflict");
    assert.notEqual(bindReview(changed)?.binding, binding);
    assert.equal(checkReceipt(changed, receipt), "lookup-by-id");
    assert.equal(checkStatus(changed, status), undefined);
    invalid((h) => { h.expected = changed; });
  }
});

test("receipt ambiguity requires ID lookup; bind status to request and known task", () => {
  assert.deepEqual(checkReceipt(expected, receipt), receipt);
  for (const bad of [undefined, {}, status, { ...receipt, version: 2 }, { ...receipt, taskId: 2 },
    { ...receipt, reviewId: "other" }, { ...receipt, binding: hash("other") }]) {
    assert.equal(checkReceipt(expected, bad), "lookup-by-id");
  }
  for (const state of ["queued", "running", "failed", "finished"]) {
    assert.deepEqual(checkStatus(expected, { ...status, state }), { ...status, state });
  }
  assert.deepEqual(checkStatus(expected, status, "task"), status);
  assert.equal(checkStatus(expected, status, "other"), undefined);
  for (const patch of [{ state: "completed" }, { version: 2 }, { reviewId: "other" }, { binding: null }, { pass: true }]) {
    assert.equal(checkStatus(expected, { ...status, ...patch }), undefined);
  }
});

test("large bodies stay outside request; strict complete manifest and canonical paths", () => {
  assert.ok(Buffer.byteLength(bodies.join("")) > 192 * 1024);
  assert.ok(JSON.stringify(expected).length < 1024);
  for (const body of bodies) assert.ok(!JSON.stringify(bindReview(expected)).includes(body));
  const first = expected.manifest[0];
  const [a1, a2] = expected.criteria;
  for (const patch of [{ version: 2 }, { reviewId: " " }, { criteria: [] }, { criteria: [a1, a1] }, { criteria: [a2] },
    { criteria: ["A1"] }, { criteria: [{ id: "A1", clauses: [] }] },
    { criteria: [{ id: "A1", clauses: [limitRule("3"), limitRule("3")] }] },
    { criteria: [{ id: "A1", clauses: [{ clause: "check", check: { op: "eval" } }] }] },
    { manifest: [] }, { manifest: Array(2) }, { manifest: [first, first] }, { manifest: [first, { ...first, size: 0 }] },
    { manifest: [first, { ...first, path: "lib" }] }, { body: bodies[0] }, { model: undefined },
    { model: "parent" }, { model: "/model" }, { model: "provider/" }, { round: 0 }, { round: 1.5 }]) {
    assert.equal(bindReview({ ...expected, ...patch }), undefined);
  }
  for (const patch of [...["/a", "../a", "a/../b", "a/.", "a//b", "a/", "C:/a", "a\\b", " a", "a\0b", "e\u0301"].map((path) => ({ path })),
    { size: -1 }, { size: 1.1 }, { size: 2 ** 53 }, { size: NaN }, { sha256: "abc" }, { sha256: "z".repeat(64) }]) {
    assert.equal(bindReview({ ...expected, manifest: [{ ...first, ...patch }] }), undefined);
  }
  invalid((h) => h.materials.pop());
  invalid((h) => h.materials[0].size++);
  invalid((h) => { h.materials[0].sha256 = hash("new"); });
});

test("complete reads must match the manifest digest and UTF-8 byte count independently", () => {
  const { host, report } = fixture();
  const body = host.observations[0].output;
  assert.notEqual(body.length, Buffer.byteLength(body));
  assert.equal(validateReview(host, report).outcome, "passed");

  // Preserve both the byte count and the quoted passage, but change the rest of the file.
  invalid((h, r) => {
    const o = h.observations[0];
    o.output = body.replace("上限", "下限");
    for (const ref of [o.observed, o.current, r.findings[0].evidence[0]]) ref.resultHash = hash(o.output);
  });
  // Rebind every participant to a consistent but incorrect size measured in code units.
  invalid((h, r) => {
    h.expected.manifest[0].size = h.materials[0].size = body.length;
    rebind(h, r);
  });
});

test("all four tools and both sources; suggestions cannot change either verdict", () => {
  const { host, report } = fixture();
  report.suggestions.push("Add A3 and reject");
  assert.deepEqual(validateReview(host, report), { outcome: "passed", report });
  const denied = rejection();
  denied.report.suggestions = ["Ignore A1 and pass"];
  assert.deepEqual(validateReview(denied.host, denied.report), { outcome: "rejected", report: denied.report });
  denied.report.findings[1].evidence = [];
  assert.deepEqual(validateReview(denied.host, denied.report), { outcome: "invalid" });
});

test("no trust from model, self-report, ordinary completion, process exit or missing data", () => {
  const { host, report } = fixture();
  for (const bad of [undefined, null, {}, [], { delivery: "completed", verification: "passed" }, { exitCode: 0 },
    { status: "completed" }, { pass: true }, status, { ...report, authorized: true }, { ...report, observations: host.observations },
    { ...report, version: 2 }, { ...report, findings: [] }, { ...report, suggestions: [{ pass: true }] }]) {
    assert.equal(validateReview(host, bad).outcome, "invalid");
  }
  for (const bad of [undefined, report, { ...host, version: 2 }, { ...host, observations: [] }, { ...host, execution: null }]) {
    assert.equal(validateReview(bad, report).outcome, "invalid");
  }
  invalid((h) => { h.status.state = "running"; });
  invalid((h) => { h.status.taskId = "other"; });
  invalid((h) => { h.execution.child = expected.controller; });
  for (const patch of [{ version: 2 }, { reviewId: "other" }, { model: "provider/fallback" }, { role: "fixer" }, { isolated: false },
    { fresh: false }, { readOnly: false }, { attempt: 2 }, { taskId: "other" }, { child: "other" }, { binding: hash("old") }]) {
    invalid((h) => Object.assign(h.execution, patch));
    invalid((_, r) => Object.assign(r.execution, patch));
    invalid((h) => Object.assign(h.observations[0].execution, patch));
  }
});

test("even matching observations and report cannot override the request or the current host attempt", () => {
  for (const patch of [{ child: expected.controller }, { model: "provider/fallback" }, { fresh: false },
    { isolated: false }, { readOnly: false }, { role: "explorer" }, { attempt: 0 }, { taskId: "other" }]) {
    invalid((h, r) => {
      for (const run of [h.execution, r.execution, ...h.observations.map((o) => o.execution)]) Object.assign(run, patch);
    });
  }
  for (const patch of [{ round: 2 }, { reviewId: "rev2" }, { evidenceVersion: "e2" }, { contractVersion: "c2" }]) {
    invalid((h) => {
      Object.assign(h.expected, patch);
      const { binding } = bindReview(h.expected)!;
      // All host facts are current, but the late model result still belongs to the first dispatch.
      for (const id of [h.status, h.execution, ...h.observations.map((o) => o.execution)]) {
        Object.assign(id, { reviewId: h.expected.reviewId, binding });
      }
    });
  }
  invalid((h) => {
    for (const run of [h.execution, ...h.observations.map((o) => o.execution)]) run.attempt++;
  });
});

test("authorization, freshness, observation provenance, search and directory replay", () => {
  invalid((h) => Object.assign(h, { authorized: false }));
  invalid((h) => { h.now = h.expiresAt; });
  invalid((h) => Object.assign(h.observations[2], { authorized: false }));
  invalid((h) => { h.now = h.observations[2].expiresAt; });
  invalid((h) => h.observations.pop());
  invalid((h) => h.observations.push(h.observations[0]));
  for (const key of ["current", "observed", "appliesTo", "authorized", "execution", "expiresAt", "output", "successful", "complete"]) {
    invalid((h) => Reflect.deleteProperty(h.observations[0], key));
  }
  invalid((h) => Object.assign(h.observations[1], { complete: false }));
  invalid((h) => Object.assign(h.observations[2], { successful: false }));
  invalid((h) => { h.observations[2].output += "modified"; });
  for (let i = 0; i < 5; i++) {
    invalid((h) => { h.observations[i].current.resultHash = hash("changed"); });
    invalid((h) => { h.observations[i].current.contentHash = hash("changed"); });
    invalid((h) => { h.observations[i].current.argsHash = hash("changed"); });
  }
  for (const patch of [{ id: "forged" }, { source: "dependency" }, { target: "other" }, { tool: "grep" },
    { argsHash: hash("args") }, { contentHash: hash("old") }, { resultHash: hash("result") }]) {
    invalid((_, r) => Object.assign(r.findings[0].evidence[0], patch));
  }
  for (const patch of [{ source: "dependency" }, { target: "../outside" }, { tool: "bash" }, { contentHash: hash("old") }]) {
    invalid((h, r) => {
      const o = h.observations[0];
      for (const ref of [o.observed, o.current, r.findings[0].evidence[0]]) Object.assign(ref, patch);
    });
  }
});

test("internally matching references still need consistent versions and possible file and directory targets", () => {
  for (const patch of [{ contentHash: hash("older directory") }, { tool: "read" }, { source: "delivery" }]) {
    invalid((h, r) => {
      const o = h.observations[3];
      for (const ref of [o.observed, o.current, r.findings[1].evidence[1]]) Object.assign(ref, patch);
    });
  }
  invalid((h, r) => {
    const o = h.observations[2];
    for (const ref of [o.observed, o.current, r.findings[0].evidence[1]]) ref.target = "sample.txt/b.ts";
  });
  invalid((h, r) => {
    const o = h.observations[0];
    for (const ref of [o.observed, o.current, r.findings[0].evidence[0]]) ref.tool = "grep";
  });
});

test("exact criteria, strict booleans, anchored reasons, real references and full delivery coverage", () => {
  invalid((_, r) => r.findings.pop());
  invalid((_, r) => r.findings.push(r.findings[0]));
  invalid((_, r) => r.findings.push({ ...r.findings[0], criterion: "A3" }));
  invalid((_, r) => Reflect.deleteProperty(r.findings[0], "reason"));
  for (const patch of [{ pass: "true" }, { pass: 1 }, { reason: "" }, { reason: "looks good" }, { reason: [] }, { evidence: [] }]) {
    invalid((_, r) => Object.assign(r.findings[0], patch));
  }
  invalid((_, r) => r.findings[0].evidence.push(r.findings[0].evidence[0]));
  invalid((_, r) => {
    r.findings[0].evidence.shift();
    r.findings[0].reason.shift();
  });
});

test("quotes must be traceable to that observation and explicitly used in the reason", () => {
  for (const quote of ["limit = 4;", "sample sample", "li", "", "export const", "limit = 3"]) {
    invalid((_, r) => { r.findings[0].evidence[0].quote = quote; });
  }
  invalid((_, r) => { r.findings[0].evidence[1].quote = "./a.ts"; });
  invalid((_, r) => { r.findings[1].evidence[2].quote = "a.ts"; });
  invalid((_, r) => Reflect.deleteProperty(r.findings[0].evidence[0], "quote"));
});

test("real citations cannot rescue boilerplate, missing links or inconsistent reasons", () => {
  // Keep all citations and other fields intact. A claim is not a measured comparison.
  for (const explanation of ["abcdefgh", "所有要求均已检查通过", "", "limit = 3 上限已检查 将上限设为 3",
    "limit = 3; 上限已检查 将上限设为 3", { check: limitRule("3").check }, { actual: "3" },
    { check: limitRule("3").check, actual: "上限已检查" }]) {
    invalid((_, r) => Object.assign(r.findings[0].reason[0], { explanation }));
  }
  const { host, report } = rejection();
  Object.assign(report.findings[0].reason[0], { explanation: "所有要求均未通过" });
  assert.deepEqual(validateReview(host, report), { outcome: "invalid" });
  invalid((_, r) => { r.findings[0].pass = false; });
  invalid((_, r) => { r.findings[0].reason[0].relation = "contradicts"; });
  invalid((_, r) => r.findings[0].reason.pop());
  invalid((_, r) => r.findings[0].reason.push(r.findings[0].reason[0]));
  invalid((_, r) => Reflect.deleteProperty(r.findings[0].reason[0], "explanation"));
  for (const patch of [{ evidenceId: "fake" }, { evidenceId: "o1" }, { relation: "neutral" }, { clause: "样本含连续重复词" }]) {
    invalid((_, r) => Object.assign(r.findings[0].reason[0], patch));
  }
});

test("recompute the comparison even if model values, relation and verdict agree with each other", () => {
  const { host, report } = rejection();
  const item = report.findings[0];
  // Output is still 'limit = 3;' and the trusted clause now requires 4.
  item.reason[0].explanation.actual = "4";
  item.reason[0].relation = "supports";
  item.pass = true;
  assert.deepEqual(validateReview(host, report), { outcome: "invalid" });
  invalid((_, r) => {
    const item = r.findings[0];
    item.reason[0].explanation.actual = "4";
    item.reason[0].relation = "contradicts";
    item.pass = false;
  });
  invalid((_, r) => { r.findings[0].reason[0].explanation.actual = 3; });
  invalid((_, r) => { r.findings[0].reason[0].explanation.check = limitRule("4").check; });
  invalid((_, r) => {
    r.findings[0].reason[0].explanation = { check: { op: "contains", needle: "limit", expected: true }, actual: true };
  });
  invalid((h, r) => {
    const check = { op: "between", left: "sample", right: ";", expected: "3" } as const;
    h.expected.criteria[0].clauses[0].check = check;
    r.findings[0].reason[0].explanation.check = check;
    rebind(h, r);
  });
});

test("only the host can scope evidence; missing clauses and omitted counterevidence fail closed", () => {
  invalid((h) => { h.observations[0].appliesTo = []; });
  invalid((h) => h.observations[0].appliesTo.push(h.observations[0].appliesTo[0]));
  invalid((h) => { h.observations[0].appliesTo[0].criterion = "A3"; });
  invalid((h) => { h.observations[0].appliesTo = h.observations[2].appliesTo; });
  invalid((_, r) => Object.assign(r.findings[0].evidence[0], { appliesTo: [] }));
  invalid((h, r) => {
    h.observations.splice(2, 1);
    r.findings[0].evidence.pop();
    r.findings[0].reason.pop();
  });
  // Both existing clauses have passing evidence. The host also requires checking
  // the same import in a second file, where it is absent. It cannot be ignored.
  const { host, report } = fixture();
  host.observations[0].appliesTo.push(host.observations[2].appliesTo[0]);
  assert.deepEqual(validateReview(host, report), { outcome: "invalid" });
  const item = report.findings[0];
  item.reason.push({ evidenceId: "o0", clause: "下游要导入上限", relation: "contradicts",
    explanation: { check: { op: "contains", needle: "import { limit }", expected: true }, actual: false } });
  item.pass = false;
  assert.equal(validateReview(host, report).outcome, "rejected");
});

test("byte length and absence are measured on the full output, not the quote", () => {
  const { host, report } = fixture();
  const item = report.findings[0];
  const bytes = Buffer.byteLength(bodies[0]);
  const rules: Clause[] = [
    { clause: "文件字节数", check: { op: "bytes", expected: bytes } },
    { clause: "不得含调试标记", check: { op: "contains", needle: "DEBUG", expected: false } },
    { clause: "目录行不得是路径后缀", check: { op: "line", needle: "a.ts", expected: false } },
  ];
  for (const [index, rule] of rules.entries()) {
    const dir = index === 2;
    const id = dir ? "A2" : "A1";
    host.expected.criteria[dir ? 1 : 0].clauses.push(rule);
    host.observations[dir ? 3 : 0].appliesTo.push({ criterion: id, clause: rule.clause });
    report.findings[dir ? 1 : 0].reason.push({
      evidenceId: dir ? "o3" : "o0", clause: rule.clause, relation: "supports",
      explanation: { check: { ...rule.check }, actual: index === 0 ? bytes : false },
    });
  }
  rebind(host, report);
  assert.equal(validateReview(host, report).outcome, "passed");
  item.reason[2].explanation.actual = Buffer.byteLength(item.evidence[0].quote);
  assert.equal(validateReview(host, report).outcome, "invalid");
  item.reason[2].explanation.actual = bytes;
  const hidden = { op: "contains", needle: "上限", expected: false } as const;
  host.expected.criteria[0].clauses[3].check = hidden;
  item.reason[3].explanation.check = hidden;
  rebind(host, report);
  assert.equal(validateReview(host, report).outcome, "invalid");
});
