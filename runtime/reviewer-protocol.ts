import { createHash } from "node:crypto";

// Closed JSON schemas. Decode to fresh objects in schema order for stable hashing.
type Decoder<T> = (input: unknown) => T;
type Shape = Record<string, Decoder<unknown>>;
type Fields<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid reviewer protocol data");
}

function checked<T>(fn: () => T): T | undefined {
  try { return fn(); } catch { return undefined; }
}

function field(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  requireValid(descriptor?.enumerable && Object.hasOwn(descriptor, "value"));
  return descriptor.value;
}

function record<S extends Shape>(shape: S): Decoder<Fields<S>> {
  const keys = Object.keys(shape);
  return (value) => {
    requireValid(value !== null && typeof value === "object" && !Array.isArray(value));
    const proto = Object.getPrototypeOf(value);
    requireValid((proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === keys.length);
    return Object.fromEntries(keys.map((key) => [key, shape[key](field(value, key))])) as Fields<S>;
  };
}

function list<T>(decode: Decoder<T>, min = 1): Decoder<T[]> {
  return (value) => {
    requireValid(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype);
    requireValid(value.length >= min && Reflect.ownKeys(value).length === value.length + 1);
    return Array.from({ length: value.length }, (_, i) => decode(field(value, String(i))));
  };
}

function oneOf<const T extends string | number | boolean>(...choices: T[]): Decoder<T> {
  return (value) => {
    requireValid(choices.includes(value as T));
    return value as T;
  };
}

function text(value: unknown): string {
  requireValid(typeof value === "string" && value.length > 0 && value === value.trim());
  requireValid(!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && /[^\s]/u.test(value));
  return value;
}

function size(value: unknown): number {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
  return value;
}

function positive(value: unknown): number {
  const n = size(value);
  requireValid(n > 0);
  return n;
}

function digest(value: unknown): string {
  const s = text(value);
  requireValid(/^[a-f0-9]{64}$/.test(s));
  return s;
}

function actualModel(value: unknown): string {
  const id = text(value);
  // A resolved provider/model, never the symbolic parent or a fallback tier.
  requireValid(/^[^/\s]+(?:\/[^/\s]+)+$/u.test(id));
  return id;
}

function path(value: unknown): string {
  const s = text(value);
  requireValid(s === s.normalize("NFC") && !/[\\:]/.test(s));
  for (const part of s.split("/")) requireValid(part && part === part.trim() && part !== "." && part !== "..");
  return s;
}

function checkAncestors(names: Iterable<string>, files: Set<string>) {
  for (const name of names) {
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      requireValid(!files.has(name.slice(0, i)));
    }
  }
}

function unique(keys: string[]) {
  requireValid(new Set(keys).size === keys.length);
}

function same(a: unknown, b: unknown) {
  requireValid(JSON.stringify(a) === JSON.stringify(b));
}

const version = oneOf(1);
const isolation = { role: oneOf("reviewer"), fresh: oneOf(true), isolated: oneOf(true), readOnly: oneOf(true) };
const capability = record({ version, kind: oneOf("capability"), ...isolation, sameModel: oneOf(true) });
export function supportsReviewer(input: unknown): boolean {
  return !!checked(() => capability(input));
}

// The contract binds the question, never the measured answer. Only literal
// selectors are supported: no expressions, callbacks or model-supplied regexes.
function literal(value: unknown): string {
  const s = text(value);
  requireValid(Array.from(s).length <= 256);
  return s;
}

const boolean = oneOf(true, false);
const byteCheck = record({ op: oneOf("bytes"), expected: size });
const presenceCheck = record({ op: oneOf("contains", "line"), needle: literal, expected: boolean });
const fieldCheck = record({ op: oneOf("between"), left: literal, right: literal, expected: literal });
function condition(input: unknown) {
  requireValid(input !== null && typeof input === "object");
  switch (field(input, "op")) {
    case "bytes": return byteCheck(input);
    case "between": return fieldCheck(input);
    default: return presenceCheck(input);
  }
}

const file = record({ path, size, sha256: digest });
// v2 shares the v1 identity and delivery constraints, but binds semantic
// criteria separately. Neither version accepts the other's report.
export function checkReviewEnvelope(input: unknown) {
  return checked(() => {
    const value = record({ reviewId: text, goalId: text, workspace: text, controller: text,
      contractVersion: text, evidenceVersion: text, model: actualModel, round: positive, manifest: list(file) })(input);
    const names = new Set(value.manifest.map(f => f.path));
    requireValid(names.size === value.manifest.length);
    checkAncestors(names, names);
    return value;
  });
}
const rule = record({ clause: text, check: condition });
const criterion = record({ id: text, clauses: list(rule) });
const dispatch = record({
  version, kind: oneOf("dispatch"), reviewId: text, goalId: text, workspace: text, controller: text,
  contractVersion: text, evidenceVersion: text, model: actualModel, round: positive, criteria: list(criterion), manifest: list(file),
});
export type ReviewRequest = ReturnType<typeof dispatch>;

function request(input: unknown): ReviewRequest {
  const r = dispatch(input);
  const paths = new Set(r.manifest.map((f) => f.path));
  requireValid(paths.size === r.manifest.length);
  checkAncestors(paths, paths);
  r.criteria.forEach(({ id, clauses }, i) => {
    requireValid(id === `A${i + 1}`);
    unique(clauses.map((rule) => rule.clause));
  });
  return r;
}

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hash(r: ReviewRequest): string {
  return sha256(JSON.stringify(r));
}

export function bindReview(input: unknown) {
  return checked(() => {
    const value = request(input);
    return { request: value, binding: hash(value) };
  });
}

export function compareReviews(saved: unknown, proposed: unknown) {
  return checked(() => {
    const a = request(saved), b = request(proposed);
    if (a.reviewId !== b.reviewId) return "distinct" as const;
    return JSON.stringify(a) === JSON.stringify(b) ? "same" as const : "conflict" as const;
  }) ?? "invalid";
}

const identity = { version, reviewId: text, binding: digest };
const accepted = { ...identity, taskId: text };
const receipt = record({ ...accepted, kind: oneOf("receipt") });
const status = record({ ...accepted, kind: oneOf("status"), state: oneOf("queued", "running", "failed", "finished") });
type Identity = Fields<typeof identity>;
function match(r: ReviewRequest, value: Identity) {
  requireValid(value.reviewId === r.reviewId && value.binding === hash(r));
}

/** Timeout or malformed data requires lookup, never an automatic resend. */
export function checkReceipt(expected: unknown, input: unknown) {
  return checked(() => {
    const r = request(expected), ack = receipt(input);
    match(r, ack);
    return ack;
  }) ?? "lookup-by-id";
}

/** Query by expected.reviewId. knownTask is omitted only when acceptance is uncertain. */
export function checkStatus(expected: unknown, input: unknown, knownTask?: unknown) {
  return checked(() => {
    const r = request(expected), s = status(input);
    match(r, s);
    if (knownTask !== undefined) requireValid(text(knownTask) === s.taskId);
    return s;
  });
}

const execution = record({ ...accepted, ...isolation, model: actualModel, child: text, attempt: positive });
const referenceFields = {
  id: (value: unknown) => {
    const id = text(value);
    requireValid(/^[A-Za-z0-9._-]+$/.test(id));
    return id;
  },
  source: oneOf("delivery", "dependency"), tool: oneOf("read", "grep", "find", "ls"),
  target: path, argsHash: digest, contentHash: digest, resultHash: digest,
};
const reference = record(referenceFields);
const citation = record({ ...referenceFields, quote: literal });
// The host scopes an actual operation to a clause after resolving its target.
// Discovered dependencies need not be enumerated in the dispatch.
const scope = record({ criterion: text, clause: text });
const observation = record({
  execution, observed: reference, current: reference, appliesTo: list(scope), authorized: oneOf(true), expiresAt: positive,
  successful: oneOf(true), complete: oneOf(true),
  // The exact approved tool output stays local to the host, not in the dispatch or verdict.
  output: (value: unknown) => {
    requireValid(typeof value === "string" && !/\p{Cs}/u.test(value));
    return value;
  },
});
const snapshot = record({
  version, kind: oneOf("host"), expected: request, status, execution, now: positive,
  authorized: oneOf(true), expiresAt: positive, materials: list(file), observations: list(observation),
});
// A reason is a checkable comparison, not a prose claim of having reviewed.
function measurement(input: unknown) {
  if (typeof input === "boolean") return input;
  return typeof input === "number" ? size(input) : literal(input);
}
const argument = record({
  evidenceId: text, clause: text, relation: oneOf("supports", "contradicts"),
  explanation: record({ check: condition, actual: measurement }),
});
const finding = record({ criterion: text, pass: boolean, reason: list(argument), evidence: list(citation) });
const report = record({ version, kind: oneOf("result"), execution, findings: list(finding), suggestions: list(text, 0) });
export type ReviewHost = ReturnType<typeof snapshot>;
export type ReviewReport = ReturnType<typeof report>;
export type ReviewDecision = { outcome: "invalid" } | { outcome: "rejected" | "passed"; report: ReviewReport };

function comparisonKey(criterion: string, clause: string, evidenceId: string) {
  return JSON.stringify([criterion, clause, evidenceId]);
}

function trustedEvidence(host: ReviewHost) {
  const { expected: r, execution: run, status: s } = host;
  match(r, run);
  match(r, s);
  requireValid(s.state === "finished" && s.taskId === run.taskId && host.now < host.expiresAt);
  requireValid(run.child !== r.controller && run.model === r.model);
  same(r.manifest, host.materials);
  const clauses = new Map(r.criteria.map((c) => [c.id, new Map(c.clauses.map(({ clause, check }) => [clause, check]))]));
  // Each host-designated comparison is mandatory, including counterevidence
  // for a clause that already has a supporting observation.
  const pending = new Map<string, ReturnType<typeof condition>>();
  const sizes = new Map(r.manifest.map((f) => [f.path, f.size]));
  const observations = new Map<string, ReturnType<typeof observation>>();
  const versions = new Map(r.manifest.map((f) => [f.path, f.sha256]));
  const fileTargets = new Set(sizes.keys());
  const directoryTargets = new Set<string>();
  for (const o of host.observations) {
    same(run, o.execution);
    requireValid(host.now < o.expiresAt);
    const ref = o.observed;
    same(ref, o.current);
    requireValid(!observations.has(ref.id) && sha256(o.output) === ref.resultHash);
    for (const { criterion, clause } of o.appliesTo) {
      const key = comparisonKey(criterion, clause, ref.id);
      const check = clauses.get(criterion)?.get(clause);
      requireValid(check && !pending.has(key));
      pending.set(key, check);
    }
    const bytes = sizes.get(ref.target);
    requireValid(ref.source === (bytes === undefined ? "dependency" : "delivery"));
    if (ref.tool === "read") {
      // A complete read is the file's exact UTF-8 text, not a preview or a rendered tool card.
      requireValid(ref.resultHash === ref.contentHash);
      if (bytes !== undefined) requireValid(Buffer.byteLength(o.output, "utf8") === bytes);
      fileTargets.add(ref.target);
    }
    if (ref.tool === "ls" || ref.tool === "find") directoryTargets.add(ref.target);
    const prior = versions.get(ref.target);
    requireValid(!prior || prior === ref.contentHash);
    versions.set(ref.target, ref.contentHash);
    observations.set(ref.id, o);
  }
  for (const dir of directoryTargets) requireValid(!fileTargets.has(dir));
  checkAncestors(versions.keys(), fileTargets);
  return { observations, pending };
}

function measure(check: ReturnType<typeof condition>, output: string, quote: string) {
  switch (check.op) {
    case "bytes": return Buffer.byteLength(output, "utf8");
    case "line":
    case "contains": {
      const found = check.op === "line" ? output.split(/\r?\n/).includes(check.needle) : output.includes(check.needle);
      // Absence is established only against the complete output, not the excerpt.
      if (found) requireValid(check.op === "line" ? quote === check.needle : quote.includes(check.needle));
      return found;
    }
    case "between": {
      const start = output.indexOf(check.left);
      requireValid(start >= 0 && start === output.lastIndexOf(check.left));
      const from = start + check.left.length;
      const end = output.indexOf(check.right, from);
      requireValid(end > from && quote.includes(output.slice(start, end + check.right.length)));
      return literal(output.slice(from, end).trim());
    }
  }
}

function checkReason(
  item: ReturnType<typeof finding>, expected: ReturnType<typeof criterion>,
  { observations, pending }: ReturnType<typeof trustedEvidence>,
) {
  const citations = new Map(item.evidence.map(({ id, quote }) => [id, quote]));
  const missing = new Set(expected.clauses.map(({ clause }) => clause));
  const unused = new Set(citations.keys());
  let passed = true;
  for (const { evidenceId, clause, explanation, relation } of item.reason) {
    const key = comparisonKey(expected.id, clause, evidenceId);
    const check = pending.get(key);
    const quote = citations.get(evidenceId);
    const source = observations.get(evidenceId);
    requireValid(check && quote && source);
    pending.delete(key);
    same(check, explanation.check);
    const actual = measure(check, source.output, quote);
    requireValid(actual === explanation.actual);
    const matches = actual === check.expected;
    requireValid(relation === (matches ? "supports" : "contradicts"));
    if (!matches) passed = false;
    missing.delete(clause);
    unused.delete(evidenceId);
  }
  requireValid(!missing.size && !unused.size && item.pass === passed);
}

/** Only the first argument comes from the authoritative host; never merge in model data. */
export function validateReview(hostInput: unknown, modelInput: unknown): ReviewDecision {
  return checked<ReviewDecision>(() => {
    const host = snapshot(hostInput);
    const evidence = trustedEvidence(host);
    const result = report(modelInput);
    same(host.execution, result.execution);
    const remaining = new Map(host.expected.criteria.map((c) => [c.id, c]));
    const uncovered = new Set(host.expected.manifest.map((f) => f.path));
    for (const item of result.findings) {
      const expected = remaining.get(item.criterion);
      requireValid(expected && remaining.delete(item.criterion));
      unique(item.evidence.map((ref) => ref.id));
      for (const { quote, ...ref } of item.evidence) {
        const source = evidence.observations.get(ref.id);
        requireValid(source);
        same(source.observed, ref);
        const length = Array.from(quote).length;
        requireValid(length >= 3 || quote === source.output);
        requireValid(source.output.includes(quote));
        if (ref.source === "delivery" && ref.tool === "read") uncovered.delete(ref.target);
      }
      checkReason(item, expected, evidence);
    }
    requireValid(!remaining.size && !uncovered.size && !evidence.pending.size);
    return { outcome: result.findings.every((f) => f.pass) ? "passed" : "rejected", report: result };
  }) ?? { outcome: "invalid" };
}
