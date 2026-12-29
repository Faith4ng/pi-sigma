import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, getPackageDir, VERSION, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { ReviewerManager, type Lease, type ReviewQueue } from "./reviewer-manager.ts";
import { linuxProcessRequirement } from "../../sigma/process-identity.ts";
import { CAPABILITY, checkedWork, ensure, REVIEW_CHANNEL, type ReviewWork, type Tool } from "./reviewer-v2.ts";

export type ReviewerDispatch = ReturnType<typeof registerReviewer>;

type Order = { work: ReviewWork; lease: Lease; parent: string; call?: string };

// Discovery is host-local. Events carry neither evidence nor decisions.
// The one-use dispatch ticket is useless without a matching nested subagent
// call, and goes through every installed Pi permission handler.
export function registerReviewer(pi: ExtensionAPI, origin: string) {
  const appendUsage = "appendUsage" in pi && typeof pi.appendUsage === "function" ? pi.appendUsage.bind(pi) : undefined;
  function unavailable(): string | undefined {
    const missing = linuxProcessRequirement();
    if (missing) return `Reviewer ${missing}`;
    if (VERSION !== "1.11.0" || !appendUsage) return `Reviewer requires Pi 1.11.0 with usage accounting (found ${VERSION})`;
    return undefined;
  }
  let session: ExtensionContext | undefined;
  let broker: ReviewerManager | undefined;
  let actual: string | undefined;
  let engine: string | undefined;
  const orders = new Map<string, Order>();
  const shutdown = async () => {
    session = undefined;
    actual = undefined;
    engine = undefined;
    orders.clear();
    const old = broker;
    broker = undefined;
    await old?.shutdown();
  };
  const current = () => {
    const tools = pi.getActiveTools();
    const entry = pi.getAllTools().find(t => t.name === "subagent")?.sourceInfo.path;
    return session && session.isProjectTrusted() && session.sessionManager.getSessionFile()
      && tools.includes("subagent") && tools.includes("read") && entry && realpathSync(entry) === realpathSync(origin);
  };
  const allowed = (name: Tool) => !!current() && pi.getActiveTools().includes(name)
    && pi.getAllTools().some(t => t.name === name && t.sourceInfo.path === "builtin:" + name);
  pi.on("session_start", (_e, ctx) => { session = ctx; });
  pi.on("session_shutdown", shutdown);
  pi.on("session_tree", async (_e, ctx) => { await shutdown(); session = ctx; });
  pi.on("message_end", event => {
    const m = event.message;
    if (m.role === "assistant") {
      actual = `${m.provider}/${m.model}`;
      engine = `${m.provider}/${m.responseModel ?? m.model}`;
    }
  });

  pi.events.on(REVIEW_CHANNEL, event => {
    const connect = (event as { connect?: unknown })?.connect;
    if (typeof connect !== "function" || unavailable() || !current()) return;
    const ctx = session!;
    const check = (input: unknown) => {
      const work = checkedWork(input);
      ensure(ctx === session && current() && ctx.sessionManager.getSessionId() === work.controller && ctx.cwd === work.workspace,
        "review controller mismatch");
      broker ??= new ReviewerManager(join(getAgentDir(), "pi-sigma"));
      return work;
    };
    connect(Object.freeze({
      capability: CAPABILITY, origin, engine,
      open(input: unknown, parent: string, lease: Lease) {
        const work = check(input);
        ensure(parent && actual === work.model && engine === work.engine && lease.valid() && typeof lease.notify === "function");
        const ticket = randomUUID();
        orders.set(ticket, { work, lease, parent });
        return ticket;
      },
      lookup(input: unknown) { const work = check(input); return broker!.lookup(work); },
      cancel(input: unknown) { const work = checkedWork(input); if (ctx === session) broker?.cancel(work); },
      release(input: unknown, ticket?: string) {
        if (ticket) orders.delete(ticket);
        if (ctx === session) broker?.release(input);
      },
    }));
  });

  pi.on("tool_call", e => {
    if (e.toolName !== "subagent" || e.input.role !== "reviewer") return;
    const missing = unavailable();
    if (missing) return { block: true, reason: missing };
    const order = orders.get(String(e.input.task));
    if (!order || order.call || e.parentToolCallId !== order.parent || !order.lease.valid()
      || e.input.workspaceRoot !== order.work.workspace || Object.keys(e.input).length !== 3) {
      return { block: true, reason: "Missing bound reviewer dispatch" };
    }
    order.call = e.toolCallId;
  });
  function dispatch(call: string, ticket: string, workspace: string | undefined, ctx: ExtensionToolContext, manager: ReviewQueue) {
    const order = orders.get(ticket);
    orders.delete(ticket);
    ensure(order && broker && current() && order.call === call && workspace === order.work.workspace
      && ctx.sessionManager.getSessionId() === order.work.controller && order.work.model === actual
      && order.work.engine === engine, "review ticket invalid");
    const packageRoot = realpathSync(getPackageDir());
    ensure(!process.env.PI_PACKAGE_DIR || realpathSync(process.argv[1]).startsWith(join(packageRoot, "dist") + "/"),
      "unverified Pi package");
    const owner = session;
    const ids = broker.dispatch(order.work, order.lease, { context: ctx, manager, packageRoot, allowed, thinking: pi.getThinkingLevel(),
      appendUsage(record) {
        if (owner && owner === session && owner.sessionManager.getSessionId() === order.work.controller) appendUsage?.(record);
      } });
    return { content: [{ type: "text" as const, text: "Independent review accepted." }],
      details: { kind: "receipt", ...ids } };
  }
  return Object.assign(dispatch, { bound: (call: string, ticket: string) =>
    orders.has(ticket) || Array.from(orders.values()).some(order => order.call === call) });
}
