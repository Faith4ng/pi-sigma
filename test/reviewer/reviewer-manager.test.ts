import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, tempDir } from "../temp-dir.ts";
import { ReviewerManager, type Runtime } from "../../runtime/modules/reviewer/reviewer-manager.ts";
import type { ReviewRun } from "../../runtime/modules/reviewer/reviewer-pane.ts";
import { ReviewEvidence } from "../../runtime/modules/reviewer/reviewer-evidence.ts";
import { adjudicate, bind, checkedWork, citationRequest, compareReadVersions, decode, followupQuoteRequest, judgeDelivery, rejectionRequest, sha, type ReviewWork } from "../../runtime/modules/reviewer/reviewer-v2.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { maxActiveChildren } from "../../runtime/sigma/config.ts";

const main = "src/main.ts", dependency = "src/bound.ts";
const code = 'export { limit } from "./bound.ts";\n';
const bound = "export const limit = 3;\n";
const report = () => ({
  findings: [{ criterion: "A1", pass: false, reason: "The exported limit is 3. At least 4 was required.",
    evidence: [{ id: "o1", quote: code.trim() }, { id: "o2", quote: bound.trim() }] }],
  suggestions: [], gaps: [],
});

function fixture(source = code, requirement = "The exported limit must be at least 4.") {
  const root = tempDir("review-test-");
  const workspace = join(root, "project");
  const dir = join(root, "agent");
  mkdirSync(join(workspace, "src"), { recursive: true });
  const files = [main, dependency].map((path, index) => {
    const text = index ? bound : source;
    writeFileSync(join(workspace, path), text);
    return { path, sha256: sha(text), size: Buffer.byteLength(text) };
  });
  const criteria = [requirement];
  const contract = { acceptance: criteria };
  const brief = JSON.stringify({ contract, evidence: ["Check the export."] });
  const work: ReviewWork = {
    version: 2, kind: "dispatch", controller: randomUUID(), workspace, model: "faux/faux-1", engine: "faux/faux-1",
    goalId: randomUUID(), reviewId: randomUUID(), contractVersion: bind(contract), evidenceVersion: sha(brief),
    permissionVersion: sha("read scope 1"), round: 1, criteria, manifest: [files[0]], scope: { files, directories: ["src"] },
    trace: true, reproduce: false, brief,
  };
  let reads = 0;
  const allowed = new Set(["read", "ls", "grep", "find"]);
  const context = {
    cwd: workspace, sessionManager: { getSessionId: () => work.controller }, model: { id: "faux-1", provider: "faux" },
    isProjectTrusted: () => true,
    async executeTool(tool: string, { path, offset }: any) {
      reads++;
      assert(["ls", "read"].includes(tool));
      const text = tool === "ls" ? readdirSync(path).join("\n") : readFileSync(path, "utf8").split("\n").slice(offset - 1).join("\n");
      return { result: { content: [{ type: "text", text }] }, isError: false };
    },
  } as any;
  const runtime: Runtime = {
    context, packageRoot: root, allowed: tool => allowed.has(tool),
    manager: { runReview: async (_id, _signal, run) => run() },
  };
  const signal = new AbortController().signal;
  const evidence = new ReviewEvidence(work, tool => assert(allowed.has(tool)));
  const read = (path: string, offset?: number) => evidence.deliver(context, signal, "read", offset == null ? { path } : { path, offset });
  return { work, dir, workspace, context, runtime, allowed, signal, evidence, read, reads: () => reads };
}

const execution = (run: ReviewRun) => ({
  ...run.ids, child: randomUUID(), tabId: "t1", paneId: "p1", pid: process.pid,
  role: "reviewer" as const, model: run.evidence.work.model, engine: run.evidence.work.engine, attempt: 1 as const,
});
async function respond(run: ReviewRun) {
  run.ready(execution(run));
  run.meter(100);
  for (const path of [main, dependency]) await run.evidence.deliver(run.context, run.signal, "read", { path });
  return JSON.stringify(report());
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(ok => { resolve = ok; });
  return { resolve, promise };
}

test("only host reviewer usage goes to the controller once, even on invalid delivery and duplicate lookup", async () => {
  const { work, dir, runtime } = fixture();
  const recorded: unknown[] = [];
  const done = deferred();
  const lease = { valid: () => true, notify: done.resolve };
  runtime.appendUsage = entry => recorded.push(entry);
  const bill = { input: 7, output: 5, cacheRead: 12, cacheWrite: 0, reasoning: 2, totalTokens: 24,
    cost: { input: .01, output: .04, cacheRead: .01, cacheWrite: 0, total: .06, totalFromProvider: false } };
  const manager = new ReviewerManager(dir, async run => {
    run.ready(execution(run));
    run.meter(24, { ...bill, extra: "not-accounting" } as typeof bill);
    run.meter(24, { ...bill, cost: { ...bill.cost, total: NaN } });
    return JSON.stringify({ findings: [], usage: bill });
  });
  const id = manager.dispatch(work, lease, runtime);
  await done.promise;
  assert.equal(manager.lookup(work)?.decision?.outcome, "invalid");
  assert.deepEqual(manager.dispatch(work, lease, runtime), id);
  assert.equal(manager.lookup(work)?.tokens, 48);
  assert.deepEqual(recorded, [{ kind: "sigma-reviewer", provider: "faux", model: "faux-1", usage: bill }]);
  await manager.shutdown();
});

test("v2 requires an exact bound model, acceptance text, evidence, scope and canonical wire object", () => {
  const { work } = fixture();
  assert.deepEqual(checkedWork(work), work);
  for (const bad of [
    { version: 1 }, { model: "parent" }, { engine: "elsewhere/other" }, { engine: "faux/" }, { role: "explorer" },
    { criteria: ["changed"] }, { contractVersion: sha("other") }, { evidenceVersion: sha("x") }, { round: 0 },
    { manifest: [{ ...work.manifest[0], path: "../x" }] }, { manifest: [{ ...work.manifest[0], size: 0 }] },
    { scope: { ...work.scope, files: [...work.scope.files, work.manifest[0]] } }, { manifest: [] }, { extra: undefined },
  ]) assert.throws(() => checkedWork({ ...work, ...bad }));
  assert.throws(() => decode('{"foo":1,"\\u0066oo":2}'), /duplicate/);
  assert.throws(() => decode('{"a":1}', 2), /oversized/);
});

test("diff comparison only relates complete permitted reads in either order and supplies no evidence", async () => {
  const diff = "--- a/src/bound.ts\n+++ b/src/bound.ts\n@@ -1 +1 @@\n-export const limit = 2;\n+export const limit = 4;\n";
  const { work, read, evidence, reads } = fixture(diff);
  await read(main);
  await read(dependency);
  const entries = [...evidence.recheck().values()];
  for (const [first, second] of [entries, entries.slice().reverse()]) {
    const compare = compareReadVersions(work.scope.files);
    assert.deepEqual(compare(first.ref, first.output), []);
    assert.deepEqual(compare({ ...second.ref, tool: "grep" }, second.output), []);
    assert.deepEqual(compare({ ...second.ref, pages: [] }, second.output), []);
    assert.deepEqual(compare(second.ref, second.output.slice(1)), []);
    assert.deepEqual(compare(second.ref, second.output), [{ source: "o2", patch: "o1", line: 1 }]);
    assert.deepEqual(compare(second.ref, second.output), []);
  }
  const observe = compareReadVersions(work.manifest);
  for (const item of entries) assert.deepEqual(observe(item.ref, item.output), []);
  assert.equal(reads(), 2);
  const bad = report();
  bad.findings[0].evidence[0].quote = "differences";
  assert.deepEqual(adjudicate(work, evidence.recheck(), JSON.stringify(bad)), { outcome: "invalid" });
});

test("unchanged, incomplete, wrong-target and malformed diff hunks never produce discrepancy locations", async () => {
  const diff = "--- a/src/bound.ts\n+++ b/src/bound.ts\n@@ -1 +1 @@\n-export const limit = 2;\n+export const limit = 3;\n";
  for (const source of [diff, diff.replace("+1", "+1,2"), diff.replace("b/src", "b/other"),
    diff.replace("+1", "+0"), diff.replace("+1", "+999999999999999999999"), diff.replace("+export", "!export")]) {
    const { work, read, evidence } = fixture(source);
    await read(main);
    await read(dependency);
    const compare = compareReadVersions(work.scope.files);
    for (const item of evidence.recheck().values()) assert.deepEqual(compare(item.ref, item.output), []);
  }
});

test("a stopped rejection stays invalid until the same reviewer confirms and completes every missing row", async () => {
  const { work, read, evidence } = fixture();
  await read(main);
  await read(dependency);
  const data = evidence.observations;
  const first = report().findings[0];
  const last = { criterion: "A2", pass: true, reason: "The entry re-exports the value.", evidence: [first.evidence[0]] };
  const criteria = [...work.criteria, "The entry must re-export the value."];
  const contract = { acceptance: criteria };
  const brief = JSON.stringify({ contract, evidence: ["Check the export.", "Inspect the entry."] });
  const w = checkedWork({ ...work, criteria, brief, contractVersion: bind(contract), evidenceVersion: sha(brief) });
  const prefix = '{"findings":[' + JSON.stringify(first);
  const trailer = "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>";
  const update = { confirmRejection: true, remaining: [last], suggestions: ["Adjust the limit."], gaps: [] };
  const completion = JSON.stringify(update);
  for (const original of [prefix, prefix + trailer]) {
    assert.deepEqual(judgeDelivery(w, data, original), { outcome: "invalid" });
    assert.equal(citationRequest(w, data, original), undefined);
    const prompt = rejectionRequest(w, data, original)!;
    assert.match(prompt, /only the missing findings \(A2/i);
    assert(!prompt.includes(first.reason) && !prompt.includes("DSML"));
    assert.deepEqual(judgeDelivery(w, data, { original, completion }), {
      outcome: "rejected", report: { findings: [first, last], suggestions: update.suggestions, gaps: [] },
    });
  }
});

test("no rejection continuation after malformed, ambiguous, positive, incomplete or altered evidence", async () => {
  const { work, read, evidence } = fixture();
  const w = { ...work, criteria: [...work.criteria, "Check the entry"] };
  const item = report().findings[0];
  const head = '{"findings":[';
  const row = JSON.stringify(item);
  const original = head + row;
  const last = { ...item, criterion: "A2", pass: true };
  const good = { confirmRejection: true, remaining: [last], suggestions: [], gaps: [] };
  const completion = JSON.stringify(good);
  await read(main);
  assert.equal(rejectionRequest(w, evidence.observations, original), undefined);
  await read(dependency);
  const data = evidence.recheck();
  assert.equal(rejectionRequest({ ...w, reproduce: true }, data, original), undefined);
  assert.equal(rejectionRequest(work, data, original), undefined);
  for (const bad of [
    head + JSON.stringify({ ...item, pass: true }), head + JSON.stringify({ ...item, criterion: "A2" }),
    head + JSON.stringify({ ...item, evidence: [item.evidence[0]] }),
    head + JSON.stringify({ ...item, evidence: [...item.evidence, item.evidence[0]] }),
    original.replace("export const", "export let"), original.slice(0, -1), original + ",", original + ",{",
    original + "</tool>", original + " trailing text", original + "]}", head + row + "," + JSON.stringify(last),
    original.replace('"pass":', '"\\u0070ass":true,"pass":'), original.replace("{", '{"gaps":[],'),
    original + "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>\nother",
  ]) {
    assert.equal(rejectionRequest(w, data, bad), undefined);
    assert.deepEqual(judgeDelivery(w, data, { original: bad, completion }), { outcome: "invalid" });
  }
  const tampered = structuredClone(data);
  tampered.get("o2")!.output += "!";
  assert.deepEqual(judgeDelivery(w, tampered, { original, completion }), { outcome: "invalid" });
  for (const update of [
    { confirmRejection: false }, { confirmRejection: 1 }, { confirmRejection: undefined },
    { remaining: [] }, { remaining: [item] }, { remaining: [item, last] },
    { remaining: [{ ...last, evidence: [] }] }, { remaining: [{ ...last, reason: "" }] },
    { suggestions: null }, { gaps: ["unknown"] }, { findings: [last] }, { original: "changed" },
  ]) {
    const attempt = { original, completion: JSON.stringify({ ...good, ...update }) };
    assert.deepEqual(judgeDelivery(w, data, attempt), { outcome: "invalid" });
  }
  const forged = { original, completion, citations: "{}" };
  assert.deepEqual(judgeDelivery(w, data, forged), { outcome: "invalid" });
  assert.deepEqual(judgeDelivery(w, data, { original, completion }, "legacy-citations"), { outcome: "invalid" });
  assert.deepEqual(judgeDelivery(w, data, { original, completion: completion.replace("{", '{"gaps":[],') }), { outcome: "invalid" });
});

test("missing references can advance to exact quote correction, never another vote", async () => {
  const { evidence, work, read } = fixture();
  const { criterion, pass, reason } = report().findings[0];
  const missing = { findings: [{ criterion, pass, reason }], suggestions: [], gaps: [] };
  const original = JSON.stringify(missing);
  await read(main);
  assert.equal(citationRequest(work, evidence.recheck(), original), undefined);
  await read(dependency);
  const data = evidence.recheck();
  assert.deepEqual(adjudicate(work, data, original), { outcome: "invalid" });
  assert.match(citationRequest(work, data, original)!, /A1: missing read/);
  const matrix = (quote: string) => JSON.stringify({ citations: [{ criterion, evidence: { o1: code.trim(), o2: quote } }] });
  const citations = matrix("export  const limit = 3;");
  const quotes = JSON.stringify({ quotes: [{ criterion, id: "o2", quote: bound.trim() }] });
  const success = { outcome: "rejected", report: report() };
  const invalid = { outcome: "invalid" };
  assert.deepEqual(judgeDelivery(work, data, { original, citations: matrix(bound.trim()) }), success);
  assert.deepEqual(judgeDelivery(work, data, { original, citations }), invalid);
  assert.match(followupQuoteRequest(work, data, original, citations)!, /"quotes":\[\{"criterion":"A1","id":"o2"/);
  assert.deepEqual(judgeDelivery(work, data, { original, citations, quotes }), success);
  for (const edit of [matrix(bound.trim()), "{}", quotes, citations.replace('"o1"', '"o3"'),
    citations.replace('"o2"', '"o1"'), citations.replace('"evidence"', '"pass":true,"evidence"')]) {
    assert.equal(followupQuoteRequest(work, data, original, edit), undefined);
    assert.deepEqual(judgeDelivery(work, data, { original, citations: edit, quotes }), invalid);
  }
  for (const edit of [quotes.replace('"o2"', '"o1"'), quotes.replace('"A1"', '"A2"'), matrix(bound.trim()),
    quotes.replace(' = ', '  = '), quotes.replace('"quote"', '"pass":true,"quote"')]) {
    assert.deepEqual(judgeDelivery(work, data, { original, citations, quotes: edit }), invalid);
  }
  for (const change of [{ criterion, pass }, { criterion, reason }, { ...missing.findings[0], evidence: null },
    { ...missing.findings[0], citations: [] }, { ...missing.findings[0], extra: true }]) {
    const raw = JSON.stringify({ ...missing, findings: [change] });
    assert.equal(citationRequest(work, data, raw), undefined);
    assert.deepEqual(judgeDelivery(work, data, { original: raw, citations, quotes }), invalid);
  }
  assert.equal(citationRequest(work, data, JSON.stringify({ ...missing, gaps: ["incomplete"] })), undefined);
});

test("a quote typo asks for only its bound slot and revalidates the entire sealed report", async () => {
  const { evidence, work, read } = fixture();
  await read(main);
  await read(dependency);
  const data = evidence.recheck();
  work.criteria.push("Check the dependency.");
  const expected = report();
  expected.findings.push({ ...structuredClone(expected.findings[0]), criterion: "A2", pass: true,
    reason: "The dependency exports an integer." });
  const broken = structuredClone(expected);
  broken.findings[1].evidence[1].quote = "export  const limit = 3;";
  const original = JSON.stringify(broken);
  const prompt = citationRequest(work, data, original)!;
  assert.match(prompt, /"quotes":\[\{"criterion":"A2","id":"o2","quote":/);
  assert.doesNotMatch(prompt, /A1|src\/main\.ts/);
  const fix = { criterion: "A2", id: "o2", quote: bound.trim() };
  const submit = (...quotes: unknown[]) => judgeDelivery(work, data, { original, citations: JSON.stringify({ quotes }) });
  assert.deepEqual(submit(fix), { outcome: "rejected", report: expected });
  const matrix = JSON.stringify({ citations: expected.findings.map(({ criterion, evidence }) => ({ criterion, evidence })) });
  assert.deepEqual(judgeDelivery(work, data, { original, citations: matrix }), { outcome: "invalid" });
  assert.deepEqual(judgeDelivery(work, data, { original, citations: matrix }, "legacy-citations"),
    { outcome: "rejected", report: expected });
  const forged = JSON.stringify({ original, citations: matrix, replay: "legacy-citations" });
  assert.deepEqual(judgeDelivery(work, data, JSON.parse(forged)), { outcome: "invalid" });
  for (const quotes of [[], [fix, fix], [{ ...fix, criterion: "A1" }], [{ ...fix, id: "o1" }],
    [{ ...fix, pass: true }], [{ ...fix, quote: "export const limit = 4;" }], [{ ...fix, quote: " " }]]) {
    assert.deepEqual(submit(...quotes), { outcome: "invalid" });
  }
  const other = { criterion: "A1", id: "o1", quote: code.trim() };
  broken.findings[0].evidence[0].quote = "not present";
  const pair = (quotes: unknown[]) => judgeDelivery(work, data, {
    original: JSON.stringify(broken), citations: JSON.stringify({ quotes }),
  });
  assert.deepEqual(pair([other, fix]), { outcome: "rejected", report: expected });
  assert.deepEqual(pair([fix, other]), { outcome: "invalid" });
  assert.deepEqual(pair([fix]), { outcome: "invalid" });
  broken.findings[0].evidence.push({ id: "o1", quote: code.trim() });
  assert.deepEqual(pair([other, fix]), { outcome: "invalid" });
  data.get("o1")!.output += "\n";
  assert.deepEqual(submit(fix), { outcome: "invalid" });
});

test("same-session citation repair can replace references only, never a vote, reason or coverage gap", async () => {
  const { evidence, work, read } = fixture();
  const broken = report();
  broken.findings[0].evidence[0].id = "invented";
  const original = JSON.stringify(broken);
  await read(main);
  assert.equal(citationRequest(work, evidence.recheck(), original), undefined);
  await read(dependency);
  const data = evidence.recheck();
  assert.equal(adjudicate(work, data, original).outcome, "invalid");
  assert.match(citationRequest(work, data, original)!, /"o1","src\/main.ts"/);
  const row = { criterion: "A1", evidence: report().findings[0].evidence };
  const citations = JSON.stringify({ citations: [row] });
  assert.deepEqual(judgeDelivery(work, data, { original, citations }), { outcome: "rejected", report: report() });
  const keyed = JSON.stringify({ citations: [{ criterion: "A1", evidence: { o1: code.trim(), o2: bound.trim() } }] });
  assert.deepEqual(judgeDelivery(work, data, { original, citations: keyed }), { outcome: "rejected", report: report() });
  const repeated = report();
  repeated.findings[0].evidence.push({ id: "o2", quote: "wrong text" });
  const raw = JSON.stringify(repeated);
  const diagnostics = citationRequest(work, data, raw);
  assert.match(diagnostics!, /A1: duplicate o2/);
  assert.match(diagnostics!, /check exact quote for o2/);
  assert.equal(adjudicate(work, data, raw).outcome, "invalid");
  assert.deepEqual(judgeDelivery(work, data, { original: raw, citations: keyed }), { outcome: "rejected", report: report() });
  for (const invalid of [keyed.replace('"o1":', '"o1":"omitted","\\u006f1":'), keyed.replace('"o1":', '"extra":'),
    keyed.replace('"o2":', '"o3":'), keyed.replace('limit = 3', 'limit = 4'), keyed.replace('"A1"', '"A9"')]) {
    assert.deepEqual(judgeDelivery(work, data, { original: raw, citations: invalid }), { outcome: "invalid" });
  }
  for (const replacement of [
    { ...row, pass: true }, { ...row, reason: "changed" }, { ...row, criterion: "A2" }, { ...row, evidence: [row.evidence[0]] },
    { ...row, evidence: [...row.evidence, row.evidence[0]] }, { ...row, evidence: [{ id: "o1", quote: "not seen" }, row.evidence[1]] },
  ]) assert.equal(judgeDelivery(work, data, { original, citations: JSON.stringify({ citations: [replacement] }) }).outcome, "invalid");
  for (const value of [report(), { ...broken, gaps: ["missing material"] }, { ...broken, findings: [] },
    { ...broken, findings: [{ ...broken.findings[0], pass: "false" }] }, { ...broken, extra: [] }]) {
    const raw = JSON.stringify(value);
    assert.equal(citationRequest(work, data, raw), undefined);
    assert.equal(judgeDelivery(work, data, { original: raw, citations }).outcome, "invalid");
  }
  assert.equal(judgeDelivery(work, data, { original, citations: '{"citations":[],"citations":[]}' }).outcome, "invalid");
  assert.equal(citationRequest({ ...work, reproduce: true }, data, original), undefined);
});

test("semantic report requires every criterion and every full read with a real quote", async () => {
  const { evidence, work, read } = fixture();
  await read(main);
  await read(dependency);
  const data = evidence.recheck();
  const item = report().findings[0];
  const validate = (input: unknown) => adjudicate(work, data, typeof input === "string" ? input : JSON.stringify(input)).outcome;
  assert.equal(validate(report()), "rejected");
  const good = fixture(code, "The limit exported by main must be exactly 3.");
  await good.read(main);
  await good.read(dependency);
  const positive = { ...report(), findings: [{ ...item, pass: true, reason: "The declaration exports 3 via main." }] };
  assert.equal(adjudicate(good.work, good.evidence.recheck(), JSON.stringify(positive)).outcome, "passed");
  for (const bad of [
    { findings: [] }, { findings: [item, item] }, { gaps: ["a missing dependency"] }, { reviewId: work.reviewId },
    { suggestions: [1] }, { findings: [{ ...item, reason: "" }] }, { findings: [{ ...item, pass: "true" }] },
    { findings: [{ ...item, criterion: "A2" }] }, { findings: [{ ...item, evidence: item.evidence.slice(0, 1) }] },
    { findings: [{ ...item, evidence: [item.evidence[0], item.evidence[0]] }] },
    { findings: [{ ...item, evidence: [...item.evidence, { id: "o4", quote: "new" }] }] },
    { findings: [{ ...item, evidence: item.evidence.map(e => ({ ...e, quote: "invented" })) }] },
    { findings: [{ ...item, evidence: item.evidence.map(e => ({ ...e, hash: sha("x") })) }] },
  ]) assert.equal(validate({ ...report(), ...bad }), "invalid");
  assert.equal(validate(JSON.stringify(report()).replace('"pass":', '"pass":true,"pass":')), "invalid");
  assert.equal(adjudicate({ ...work, reproduce: true }, data, JSON.stringify(report())).outcome, "invalid");
  data.get("o2")!.output = "changed";
  assert.equal(validate(report()), "invalid");
});

test("cross-page UTF-8, Pi line pagination and 192 KiB plus a dependency, no prefix or skipped bytes", async () => {
  const source = code + ("中文文档🙂".repeat(40) + "\n").repeat(400);
  assert(Buffer.byteLength(source) > 192 * 1024);
  const { evidence, read, context, work } = fixture(source);
  const offsets: number[] = [];
  context.executeTool = async (_name: string, { path, offset }: any) => {
    offsets.push(offset);
    const lines = readFileSync(path, "utf8").split("\n").slice(offset - 1);
    const truncated = lines.length > 23;
    const content = lines.slice(0, 23).join("\n");
    return { isError: false, result: { content: [{ type: "text", text: content + (truncated ? "\n\n[Showing lines 1-23]" : "") }],
      details: { truncation: { truncated, outputLines: 23, content } } } };
  };
  let page = await read(main);
  let actual = page.text;
  assert.throws(() => evidence.recheck(), /incomplete/);
  await assert.rejects(read(main, 0), /nonsequential/);
  await assert.rejects(read(main, page.next! + 1), /nonsequential/);
  while (page.next !== null) {
    page = await read(main, page.next);
    actual += page.text;
  }
  assert.equal(actual, source);
  assert(Math.max(...offsets) > 300);
  await read(dependency);
  const data = evidence.recheck();
  assert.equal(adjudicate(work, data, JSON.stringify(report())).outcome, "rejected");
  data.get("o1")!.ref.pages[0].hash = sha("preview");
  assert.equal(adjudicate(work, data, JSON.stringify(report())).outcome, "invalid");
});

test("invalid paths, hidden files, extras, links and disabled tools are rejected before the parent read", async () => {
  const { context, evidence, signal, reads, allowed, workspace, read } = fixture();
  for (const path of ["../bound.ts", "/tmp/x", "src/other.ts", "src/.env"]) await assert.rejects(read(path));
  await assert.rejects(evidence.deliver(context, signal, "grep", { path: main, pattern: ".*" }));
  await assert.rejects(evidence.deliver(context, signal, "read", { path: main, note: "override" }));
  await assert.rejects(evidence.deliver(context, signal, "write" as any, { path: main }));
  allowed.delete("ls");
  await assert.rejects(evidence.deliver(context, signal, "find", { path: "src", pattern: "bound.ts" }));
  renameSync(join(workspace, main), join(workspace, "copy.ts"));
  symlinkSync("../copy.ts", join(workspace, main));
  await assert.rejects(read(main));
  assert.equal(reads(), 0);
});

test("host veto, same-length redaction, truncated line, changed file and cancelled read never produce evidence", async () => {
  for (const mode of ["denied", "redacted", "truncated", "changed", "cancel"]) {
    const { read, context, evidence, workspace, signal } = fixture();
    const execute = context.executeTool;
    context.executeTool = async (...args: any[]) => {
      const outcome = await execute(...args);
      if (mode === "denied") outcome.isError = true;
      if (mode === "redacted") outcome.result.content[0].text = code.replace("limit", "other");
      if (mode === "truncated") outcome.result.details = { truncation: { truncated: true, firstLineExceedsLimit: true } };
      if (mode === "changed") writeFileSync(join(workspace, main), code + "changed");
      return outcome;
    };
    if (mode === "cancel") await assert.rejects(evidence.deliver(context, AbortSignal.abort(), "read", { path: main }));
    else await assert.rejects(read(main));
    assert(!signal.aborted);
    assert.equal(evidence.observations.size, 0);
  }
});

test("a validated counterexample with a gap is only feedback, never a verdict or a request for new citations", async () => {
  const { work, read, evidence } = fixture();
  await read(main);
  await read(dependency);
  const data = evidence.recheck();
  const raw = { ...report(), gaps: ["No raw output supplied."] };
  const asDecision = (value: unknown) => judgeDelivery(work, data, JSON.stringify(value));
  assert.deepEqual(asDecision(raw), { outcome: "invalid", feedback: raw });
  assert.equal(citationRequest(work, data, JSON.stringify(raw)), undefined);
  const item = raw.findings[0];
  for (const bad of [
    { ...raw, findings: [{ ...item, pass: true }] },
    { ...raw, findings: [{ ...item, evidence: [item.evidence[0]] }] },
    { ...raw, gaps: [""] }, { ...raw, gaps: [42] }, { ...raw, suggestions: [{}] },
  ]) assert.deepEqual(asDecision(bad), { outcome: "invalid" });
  const altered = structuredClone(raw);
  altered.findings[0].evidence[0].quote = "not in file";
  assert.deepEqual(asDecision(altered), { outcome: "invalid" });
});

test("each live read/ls checks a given capability once per gate and still observes revocation after await", async () => {
  for (const tool of ["read", "grep", "ls", "find"] as const) {
    const { work, signal, context, allowed } = fixture();
    const base = tool === "read" || tool === "grep" ? "read" : "ls";
    const args = { path: base === "read" ? main : "src",
      ...(tool === "find" ? { pattern: "main.ts" } : tool === "grep" ? { pattern: "limit" } : {}) };
    const seen: string[] = [];
    const evidence = new ReviewEvidence(work, name => {
      assert(allowed.has(name), "changed permission");
      seen.push(name);
    });
    const gate = tool === base ? [tool] : [tool, base];
    const execute = context.executeTool.bind(context);
    context.executeTool = async (...a: any[]) => {
      assert.deepEqual(seen, gate);
      return execute(...a);
    };
    await evidence.deliver(context, signal, tool, args);
    assert.deepEqual(seen, [...gate, ...gate, tool]);
    evidence.recheck();
    assert.deepEqual(seen, [...gate, ...gate, tool, tool]);
    for (const capability of gate) {
      seen.length = 0;
      context.executeTool = async (...a: any[]) => {
        const result = await execute(...a);
        allowed.delete(capability);
        return result;
      };
      await assert.rejects(evidence.deliver(context, signal, tool, args), /changed permission/);
      allowed.add(capability);
      assert.equal(evidence.observations.size, 1);
    }
  }
});

test("unchanged search output is not proof of an unchanged directory or underlying file", async () => {
  for (const tool of ["ls", "find", "grep"] as const) {
    const { context, signal, evidence, workspace } = fixture();
    await evidence.deliver(context, signal, tool, tool === "ls" ? { path: "src" }
      : tool === "find" ? { path: "src", pattern: "main.ts" } : { path: dependency, pattern: "absent" });
    assert.equal(evidence.recheck().size, 1);
    assert.throws(() => evidence.recheck([]));
    writeFileSync(join(workspace, dependency), "export const limit = 5;\n");
    assert.throws(() => evidence.recheck());
    writeFileSync(join(workspace, dependency), bound);
    assert.throws(() => evidence.recheck(), /review evidence changed/);
  }
});

test("one durable asynchronous dispatch, duplicate callers, immutable work and status while metering", async () => {
  const { dir, work, runtime } = fixture();
  const done = deferred(), running = deferred(), resume = deferred();
  let runs = 0, told = 0;
  const manager = new ReviewerManager(dir, async run => {
    runs++;
    const raw = await respond(run);
    running.resolve();
    await resume.promise;
    return raw;
  });
  const lease = { valid: () => true, notify: () => { told++; done.resolve(); } };
  const first = manager.dispatch(work, lease, runtime);
  assert.equal(manager.lookup(work)?.state, "queued");
  assert.equal(readdirSync(join(dir, "reviewer-v2")).length, 1);
  assert.deepEqual(manager.dispatch(structuredClone(work), lease, runtime), first);
  const other = new ReviewerManager(dir, respond);
  assert.deepEqual(other.dispatch(work, lease, runtime), first);
  assert.equal(other.lookup(work)?.error, "lease lost");
  for (const patch of [{ goalId: "other" }, { permissionVersion: sha("removed") }, { round: 2 }]) {
    assert.throws(() => manager.dispatch({ ...work, ...patch }, lease, runtime), /conflicting/);
    assert.throws(() => manager.lookup({ ...work, ...patch }), /conflicting/);
  }
  await running.promise;
  assert.equal(manager.lookup(work)?.state, "running");
  resume.resolve();
  await done.promise;
  const result = manager.lookup(work)!;
  assert.equal(result.state, "finished");
  assert.equal(result.decision?.outcome, "rejected");
  assert.equal(result.tokens, 100);
  assert.equal(result.execution?.taskId, first.taskId);
  result.execution!.model = "different";
  assert.equal(manager.lookup(work)!.execution!.model, work.model);
  assert.equal(told, 1);
  assert.equal(runs, 1);
  manager.release(work);
  assert.equal(manager.lookup(work)?.error, "lease lost");
  await manager.shutdown();
});

test("every execution identity field and confirmed start are mandatory, transport errors cannot deliver", async () => {
  const { dir, work, runtime } = fixture();
  for (const bad of [{ taskId: "alien" }, { reviewId: "alien" }, { binding: "fake" }, { version: 1 }, { attempt: 2 },
    { child: work.controller }, { role: "fixer" }, { engine: "fallback" }, { model: "unselected" }, { tabId: "" },
    { paneId: "" }, { pid: 0 }, null, "disconnect"]) {
    const done = deferred();
    const job = { ...work, reviewId: randomUUID() };
    const manager = new ReviewerManager(dir, async run => {
      if (bad === "disconnect") throw Error("https://private.example/internal");
      if (bad && typeof bad === "object") run.ready({ ...execution(run), ...bad } as any);
      return JSON.stringify(report());
    });
    manager.dispatch(job, { valid: () => true, notify: done.resolve }, runtime);
    await done.promise;
    const status = manager.lookup(job)!;
    assert.equal(status.state, "failed");
    assert(!status.decision && !JSON.stringify(status).includes("private.example"));
    await manager.shutdown();
  }
});

test("task completion is not a verdict, stale materials or a lost lease invalidate a delivered result", async () => {
  for (const mode of ["malformed", "replace", "grant", "model", "tool", "record", "ledger", "shutdown"]) {
    const { dir, work, runtime, context, workspace, allowed } = fixture();
    let valid = true;
    const done = deferred();
    const manager = new ReviewerManager(dir, mode === "malformed" ? async run => {
      run.ready(execution(run));
      return '{"state":"completed"}';
    } : respond);
    manager.dispatch(work, { valid: () => valid, notify: done.resolve }, runtime);
    await done.promise;
    const first = manager.lookup(work)!;
    assert.equal(first.state, "finished");
    assert.equal(first.decision?.outcome, mode === "malformed" ? "invalid" : "rejected");
    if (mode === "replace") writeFileSync(join(workspace, dependency), bound);
    if (mode === "grant") valid = false;
    if (mode === "model") context.model.id = "other";
    if (mode === "tool") allowed.delete("read");
    if (mode === "record") {
      const file = join(dir, "reviewer-v2", sha(work.reviewId) + ".json");
      const data = JSON.parse(readFileSync(file, "utf8"));
      data.status.decision.outcome = "passed";
      writeFileSync(file, JSON.stringify(data));
    }
    if (mode === "ledger") {
      renameSync(join(dir, "reviewer-v2"), join(dir, "backup"));
      symlinkSync("backup", join(dir, "reviewer-v2"));
    }
    if (mode === "shutdown") await manager.shutdown();
    if (["ledger", "record"].includes(mode)) assert.throws(() => manager.lookup(work));
    else if (mode !== "malformed") {
      const status = manager.lookup(work)!;
      assert.equal(status.state, "failed");
      assert(!status.decision);
      valid = true;
      assert(!manager.lookup(work)?.decision);
    }
    await manager.shutdown();
  }
});

test("abort wins a late report and prevents queued work, including a lost subscriber", async () => {
  for (const early of [false, true]) {
    const { dir, work, runtime } = fixture();
    const done = deferred(), started = deferred(), resume = deferred();
    let runs = 0;
    const manager = new ReviewerManager(dir, async run => {
      runs++;
      const answer = await respond(run);
      started.resolve();
      await resume.promise;
      return answer;
    });
    manager.dispatch(work, { valid: () => true, notify() { done.resolve(); throw Error("lost notification"); } }, runtime);
    if (!early) await started.promise;
    manager.cancel(work);
    resume.resolve();
    await done.promise;
    assert.equal(runs, early ? 0 : 1);
    assert.equal(manager.lookup(work)!.state, "cancelled");
    assert(!manager.lookup(work)!.decision);
    await manager.shutdown();
  }
});

test("the real Sigma queue shares its capacity, cancels waiting reviews and never exposes ordinary records", async () => {
  const dir = tempDir("queue-test-");
  const manager = new TaskManager({
    store: { dir, legacyDir: dir, list: () => [] }, parentSessionPath: join(dir, "parent.jsonl"),
  } as any);
  const gate = deferred();
  const started: number[] = [];
  const max = maxActiveChildren();
  const queue = Array.from({ length: max + 2 }, () => new AbortController());
  const tasks = queue.map((controller, i) => manager.runReview("r" + i, controller.signal, async () => {
    started.push(i);
    await gate.promise;
  }));
  assert.equal(started.length, max);
  await assert.rejects(manager.runReview("r0", new AbortController().signal, async () => {}), /duplicate/);
  queue[max].abort();
  await assert.rejects(tasks[max], /cancelled/);
  gate.resolve();
  await Promise.allSettled(tasks);
  assert.deepEqual(started, Array.from({ length: max }, (_, i) => i).concat(max + 1));
  assert.equal(manager.list().length, 0);
  manager.releaseOwnership();
});
