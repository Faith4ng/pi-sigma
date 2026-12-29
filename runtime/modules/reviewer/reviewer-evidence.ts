import { basename, join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { reviewerGuard } from "./child/reviewer-guard.ts";
import { reviewerConfig } from "./reviewer-role.ts";
import { bind, ensure, sha, type Observation, type ReviewWork, type Tool } from "./reviewer-v2.ts";

export type Evidence = { ref: Observation; output: string };
export type EvidencePage = { id: string; offset: number; text: string; next: number | null };
const PAGE = 32 * 1024;

// The Pi child receives only these broker-backed tools. The broker acts on the
// exact, fully inspected bytes and never spawns a search binary or opens a
// second path. Only the four operations, not the cursor, reach R1b.
export class ReviewEvidence {
  readonly work: ReviewWork;
  readonly config: ReturnType<typeof reviewerConfig>;
  readonly guard: ReturnType<typeof reviewerGuard>;
  readonly observations = new Map<string, Evidence>();
  private readonly authorize: (tool: Tool) => void;
  private readonly partial = new Map<string, Evidence>();
  private readonly versions = new Map<string, string>();
  private materialChanged = false;

  // A file can be rewritten and restored within one filesystem clock tick.
  // Once we have actually observed a mismatch, this review cannot reuse it.
  private checkMaterial(matches: boolean, message: string) {
    if (!matches) this.materialChanged = true;
    ensure(!this.materialChanged, message);
  }

  constructor(work: ReviewWork, authorize: (tool: Tool) => void) {
    this.work = work;
    this.authorize = authorize;
    this.config = reviewerConfig({
      workspace: work.workspace, files: work.scope.files.map(f => f.path), directories: work.scope.directories,
    });
    this.guard = reviewerGuard(this.config.env);
    ensure(bind(this.guard.tools) === bind(this.config.tools), "reviewer guard unavailable");
  }

  private observe(id: string, tool: Tool, args: Observation["args"]): Evidence {
    this.authorize(tool);
    const checked = this.guard.capture({ toolName: tool, input: args }, { cwd: this.work.workspace });
    const directory = tool === "ls" || tool === "find";
    const members = checked.members.map(member => {
      const grant = this.work.scope.files.find(f => f.path === member.name);
      const hash = sha(member.text);
      this.checkMaterial(!!grant && grant.sha256 === hash && grant.size === member.count, "changed or unauthorized material");
      const previous = this.versions.get(member.name);
      this.checkMaterial(!previous || previous === member.version, "changed material identity");
      this.versions.set(member.name, member.version);
      return [member.name, member.version, hash];
    });
    const text = checked.members[0].text;
    const output = directory
      ? members.map(([path]) => basename(path)).filter(name => tool === "ls" || name === args.pattern).join("\n")
      : tool === "read" ? text : text.split("\n").flatMap((line, i) => line.includes(args.pattern!) ? [`${i + 1}:${line}`] : []).join("\n");
    const ref: Observation = {
      id, tool, target: args.path, args: structuredClone(args),
      source: this.work.manifest.some(f => f.path === args.path) ? "delivery" : "dependency",
      argsHash: bind([tool, args]), contentHash: directory ? bind(members) : sha(text),
      resultHash: sha(output), version: bind([checked.version, members]), bytes: Buffer.byteLength(output), pages: [],
    };
    return { ref, output };
  }

  // Each page has a live Pi authorization. grep and find here are only
  // filters on approved read / ls results, never calls to an external binary.
  async deliver(ctx: Pick<ExtensionToolContext, "executeTool">, signal: AbortSignal,
    tool: Tool, input: unknown): Promise<EvidencePage> {
    ensure(input && typeof input === "object" && !Array.isArray(input) && Object.getPrototypeOf(input) === Object.prototype);
    const { offset = 0, ...args } = input as Observation["args"] & { offset?: number };
    ensure(Number.isSafeInteger(offset) && offset >= 0 && (!Object.hasOwn(input, "offset") || tool === "read"), "invalid cursor");
    const key = bind([tool, args]);
    const prior = this.partial.get(key);
    const prev = prior?.ref.pages.at(-1);
    ensure(offset === (prev ? prev.offset + prev.size : 0), "nonsequential read");
    const directory = tool === "ls" || tool === "find";
    const baseTool = directory ? "ls" : "read";
    const path = join(this.work.workspace, String(args.path));
    const check = () => {
      signal.throwIfAborted();
      this.authorize(tool);
      // The same capability was just checked in this synchronous gate.
      // Search filters still require both the filter and the underlying read.
      if (baseTool !== tool) this.authorize(baseTool);
      return this.guard.capture({ toolName: tool, input: args }, { cwd: this.work.workspace }, true);
    };
    const target = check();
    const names = target.members.map(m => basename(m.name));
    const prefix = prior ? Buffer.from(prior.output).subarray(0, offset) : Buffer.alloc(0);
    const start = prefix.lastIndexOf(10) + 1;
    let line = 1;
    for (const b of prefix) if (b === 10) line++;
    let approved = "";
    const size = target.members[0].count;
    const need = tool === "read" ? Math.min(size, offset + PAGE) : size;
    for (;;) {
      const args = directory ? { path } : { path, offset: line };
      const outcome = await ctx.executeTool(baseTool, args, { signal });
      ensure(bind(check()) === bind(target) && !outcome.isError && outcome.result.content.length === 1,
        "review read declined");
      const part = outcome.result.content[0];
      ensure(part.type === "text", "review requires text");
      const t = outcome.result.details?.truncation;
      if (directory) {
        ensure(!t?.truncated && bind(part.text.split("\n").sort()) === bind(names.sort()), "changed directory result");
        break;
      }
      if (!t?.truncated) {
        approved += part.text;
        ensure(start + Buffer.byteLength(approved) === size, "incomplete review material");
        break;
      }
      ensure(!t.firstLineExceedsLimit && Number.isSafeInteger(t.outputLines) && t.outputLines > 0
        && typeof t.content === "string" && part.text.startsWith(t.content + "\n\n[Showing lines "), "incomplete review material");
      line += t.outputLines;
      approved += t.content + "\n";
      const complete = start + Buffer.byteLength(approved);
      ensure(complete < size && line <= size + 1, "invalid review pagination");
      if (complete >= need && need < size) break;
    }
    const id = prior?.ref.id ?? `o${this.observations.size + this.partial.size + 1}`;
    const item = this.observe(id, tool, args);
    if (prior) {
      ensure(bind(item.ref) === bind({ ...prior.ref, pages: [] }), "changed between pages");
      item.ref.pages = prior.ref.pages;
    }
    if (tool === "grep") ensure(sha(approved) === item.ref.contentHash, "changed review result");
    const bytes = Buffer.from(item.output);
    if (tool === "read") {
      const authorized = Buffer.from(approved);
      ensure(start + authorized.length >= need && bytes.subarray(start, start + authorized.length).equals(authorized),
        "changed review result");
    }
    let end = tool === "read" ? Math.min(bytes.length, offset + PAGE) : bytes.length;
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    const text = bytes.subarray(offset, end).toString();
    item.ref.pages.push({ offset, size: end - offset, hash: sha(text) });
    const next = end === bytes.length ? null : end;
    if (next === null) {
      this.partial.delete(key);
      this.observations.set(id, item);
    } else this.partial.set(key, item);
    return { id, offset, text, next };
  }

  // Used at delivery AND again at consumption. Rebuild every result, including
  // searches with no matches and directory members omitted by a find filter.
  recheck(refs: Observation[] = [...this.observations.values()].map(o => o.ref)) {
    ensure(!this.materialChanged, "review evidence changed");
    ensure(!this.partial.size && refs.length === this.observations.size, "incomplete reviewer read");
    const outputs = new Map<string, Evidence>();
    for (const ref of refs) {
      ensure(!outputs.has(ref.id) && this.observations.has(ref.id)
        && bind(ref) === bind(this.observations.get(ref.id)!.ref), "changed evidence reference");
      const live = this.observe(ref.id, ref.tool, ref.args);
      live.ref.pages = ref.pages;
      this.checkMaterial(bind(live.ref) === bind(ref), "review evidence changed");
      outputs.set(ref.id, live);
    }
    return outputs;
  }
}
