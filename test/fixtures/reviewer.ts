import { fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { bind, REVIEW_CHANNEL, sha, type ReviewStatus, type ReviewWork } from "../../runtime/modules/reviewer/reviewer-v2.ts";

export default function testReview(pi: ExtensionAPI) {
  const base = process.env.PI_REVIEW_FIXTURE;
  if (!base || !/^\/tmp\/pi-review-[^/]+$/.test(base) || join(base, "project") !== process.cwd()) {
    throw Error("Requires the private reviewer test project");
  }
  pi.on("project_trust", event => ({ trusted: event.cwd === process.cwd() ? "yes" : "no", remember: false }));
  const scenario = process.env.PI_REVIEW_SCENARIO ?? "review";
  const continuation = ["continuation", "completion-tool", "declined"].includes(scenario);
  const metadata = ["package", "protected-package"].includes(scenario);
  let reading: () => void;
  let revoke: () => void;
  pi.on("tool_call", event => {
    if ((scenario === "denied" && event.toolName === "subagent") ||
      (scenario === "read-denied" && event.toolName === "read" && event.parentToolCallId)) {
      return { block: true, reason: "Fixture veto" };
    }
  });
  pi.on("session_start", (_, ctx) => {
    reading = () => ctx.ui.notify("Reviewer is reading", "info");
    pi.setSessionName("Fixture");
    ctx.ui.notify("Faux ready", "info");
  });
  const faux = fauxProvider();
  const tool = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args));
  const path = "src/main.ts";
  const result = (context: any) => {
    const last = context.messages.at(-1);
    assert.equal(last.role, "toolResult");
    return JSON.parse(last.content[0].text);
  };
  let main: { text: string; id: string };
  let bound: { text: string; id: string };
  faux.setResponses([
    tool("review_probe", {}),
    async (context, options) => {
      assert.deepEqual(context.messages.filter(m => m.role !== "system").map(m => m.role), ["user"]);
      assert.doesNotMatch(JSON.stringify(context.messages), /parent-only-marker|bound\.ts|limit = 3|project-injection/);
      if (scenario === "forbidden") return tool("write", { path, content: "unauthorized" });
      if (scenario === "out-of-scope") return tool("read", { path: "extra.ts" });
      if (scenario === "bad-model") return { ...tool("read", { path }), responseModel: "wrong" };
      if (scenario === "revoke") revoke();
      if (scenario === "disconnect") {
        reading();
        await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
      }
      return tool("read", { path });
    },
    context => {
      main = result(context);
      assert.match(main.text, /export.*from/);
      return tool("grep", { path, pattern: "limit" });
    },
    context => {
      assert.match(result(context).text, /1:export/);
      return tool("ls", { path: "src" });
    },
    context => {
      assert.match(result(context).text, /main.ts/);
      return tool("find", { path: "src", pattern: main.text.split('"')[1].slice(2) });
    },
    context => tool("read", { path: join("src", result(context).text) }),
    context => {
      const dep = bound = result(context);
      if (scenario === "versions") {
        assert.deepEqual(dep.differences, [{ patch: main.id, source: dep.id, line: 1 }]);
        assert.match(dep.check, /checksum alone cannot establish behavior/);
      } else assert.equal(dep.differences, undefined);
      const limit = metadata ? Number(JSON.parse(dep.text).version.split(".")[0]) : Number(/limit = (\d+)/.exec(dep.text)?.[1]);
      assert(Number.isFinite(limit));
      const first = { criterion: "A1", pass: limit >= 4,
        reason: `入口导出的上限为 ${limit}，要求至少为 4。`,
        evidence: scenario === "missing" ? undefined : [{ id: scenario === "citations" ? "invented" : main.id, quote: main.text.trim() },
          { id: dep.id, quote: scenario === "quotes" ? dep.text.trim().replace(" = ", "  = ") : dep.text.trim() }] };
      if (continuation) return fauxAssistantMessage('{"findings":[' + JSON.stringify(first)
        + "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>");
      return fauxAssistantMessage(JSON.stringify({ findings: [first], suggestions: [], gaps: [] }));
    },
    context => {
      const prompt = context.messages.at(-1);
      assert.equal(prompt?.role, "user");
      if (continuation) {
        assert.match(JSON.stringify(prompt), /only the missing findings \(A2/i);
        if (scenario === "completion-tool") return tool("read", { path });
        if (scenario === "declined") return fauxAssistantMessage('{"confirmRejection":false}');
        return fauxAssistantMessage(JSON.stringify({ confirmRejection: true, remaining: [
          { criterion: "A2", pass: true, reason: "入口确实导出该值。", evidence: [{ id: main.id, quote: main.text.trim() }] },
        ], suggestions: [], gaps: [] }));
      }
      assert.match(JSON.stringify(prompt), /decisions, reasons, suggestions and gaps are sealed/);
      if (scenario === "quotes") {
        const task = JSON.stringify(prompt);
        assert.match(task, /Only these quotes/);
        assert(task.includes(bound.id) && !task.includes(main.id));
        return fauxAssistantMessage(JSON.stringify({ quotes: [{ criterion: "A1", id: bound.id, quote: bound.text.trim() }] }));
      }
      assert(["missing", "citations"].includes(scenario));
      assert.match(JSON.stringify(prompt), scenario === "missing" ? /missing read evidence/ : /unknown id/);
      const quote = scenario === "missing" ? bound.text.trim().replace(" = ", "  = ") : bound.text.trim();
      return fauxAssistantMessage(JSON.stringify({ citations: [{ criterion: "A1",
        evidence: { [main.id]: main.text.trim(), [bound.id]: quote } }] }));
    },
    context => {
      assert.equal(scenario, "missing");
      const prompt = context.messages.at(-1);
      assert.equal(prompt?.role, "user");
      const task = JSON.stringify(prompt);
      assert.match(task, /Only these quotes/);
      assert(task.includes(bound.id) && !task.includes(main.id));
      return fauxAssistantMessage(JSON.stringify({ quotes: [{ criterion: "A1", id: bound.id, quote: bound.text.trim() }] }));
    },
  ]);
  pi.registerProvider(faux.provider);
  pi.registerTool({
    name: "review_probe", label: "probe", description: "Isolated owner fixture", parameters: Type.Object({}),
    async execute(id, _params, _signal, _update, ctx) {
      function failure(e: unknown) {
        writeFileSync(join(base, "failure.txt"), String(e));
        ctx.ui.notify("REVIEW FIXTURE FAILED", "error");
      }
      try {
        let port: any;
        pi.events.emit(REVIEW_CHANNEL, { connect(value: unknown) { port = value; } });
        if (scenario === "unsupported-1.12") {
          assert.equal(port, undefined, "a mismatched SDK must not publish a reviewer port");
          const denied = await ctx.executeTool("subagent", { role: "reviewer", task: randomUUID(), workspaceRoot: ctx.cwd });
          assert(denied.isError && JSON.stringify(denied).includes("Reviewer requires Pi 1.11.0 with usage accounting (found 1.12.0)"),
            "expected the 1.12.0 usage-accounting refusal");
          ctx.ui.notify("Verified refusal", "info");
          return { content: [{ type: "text", text: "Declined" }], details: {}, terminate: true };
        }
        assert(port, "port unavailable");
        const controller = ctx.sessionManager.getSessionId();
        const files = [path, metadata ? "src/package.json" : "src/bound.ts"].map(path => {
          const text = readFileSync(join(ctx.cwd, path), "utf8");
          return { path, size: Buffer.byteLength(text), sha256: sha(text) };
        });
        const criteria = [metadata ? "入口导出的版本号以主版本为上限，至少为 4。" : "入口导出的上限至少为 4。"];
        if (continuation) criteria.push("入口导出该值。");
        const contract = { acceptance: criteria };
        const brief = JSON.stringify({ contract, evidence: criteria.map(() => "请核对入口实际导出的值。") });
        const work: ReviewWork = {
          version: 2, kind: "dispatch", reviewId: randomUUID(), goalId: "fixture", controller, workspace: ctx.cwd,
          model: "faux/faux-1", engine: port.engine, contractVersion: bind(contract), evidenceVersion: sha(brief), permissionVersion: sha(id),
          round: 1, criteria, manifest: [files[0]], scope: { files, directories: ["src"] }, trace: true, reproduce: false, brief,
        };
        let taskId: string;
        revoke = () => port.cancel(work);
        const ticket = port.open(work, id, {
          valid: () => controller === ctx.sessionManager.getSessionId(),
          notify() {
            try {
              if (scenario === "change") writeFileSync(join(ctx.cwd, "src/bound.ts"), "export const limit = 4;\n");
              const status: ReviewStatus = port.lookup(work);
              writeFileSync(join(base, "receipt.json"), JSON.stringify({ controller, taskId, status }));
              if (["review", "citations", "quotes", "missing", "continuation", "versions", "package"].includes(scenario) && status.decision?.outcome === "rejected") ctx.ui.notify("Verified rejection", "info");
              else if (scenario === "declined" && status.decision?.outcome === "invalid") ctx.ui.notify("Verified stop", "info");
              else if (scenario !== "review" && !status.decision &&
                status.state === (scenario === "revoke" ? "cancelled" : "failed")) ctx.ui.notify("Verified stop", "info");
              else failure(JSON.stringify(status));
            } catch (e) { failure(e); }
          },
        });
        const receipt = await ctx.executeTool("subagent", { role: "reviewer", task: scenario === "forged" ? randomUUID() : ticket,
          workspaceRoot: ctx.cwd });
        if (scenario === "denied" || scenario === "forged") {
          assert(receipt.isError && !port.lookup(work));
          port.release(work, ticket);
          ctx.ui.notify("Verified refusal", "info");
          return { content: [{ type: "text", text: "Declined" }], details: {}, terminate: true };
        }
        assert(!receipt.isError && receipt.result.details?.kind === "receipt", JSON.stringify(receipt));
        taskId = receipt.result.details.taskId;
        assert.equal(port.lookup(work)?.taskId, taskId);
        return { content: [{ type: "text", text: "Dispatched" }], details: {}, terminate: true };
      } catch (e) {
        failure(e);
        throw e;
      }
    },
  });
}
