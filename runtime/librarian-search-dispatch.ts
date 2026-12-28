import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { EXA_REST_BACKEND } from "./librarian-exa-search.ts";
import { abortable, checkRunning } from "./run-lifecycle.ts";
import type {
  LibrarianSearchDispatch,
  LibrarianSearchFailure,
  LibrarianSearchRequest,
} from "./librarian-search-bridge.ts";

/** An exact native MCP tool, and optional overrides for its search argument names. */
export interface McpSearchBackend {
  tool: string;
  queryParam?: string;
  limitParam?: string;
  objectiveParam?: string;
}

export type LibrarianSearchBackend = McpSearchBackend | typeof EXA_REST_BACKEND;
export const EXA_REST_TOOL_NAME = "pi_sigma_exa_rest_search";
export const DEFAULT_MCP_SEARCH_BACKEND: Readonly<McpSearchBackend> = { tool: "mcp__exa__web_search_exa" };
const MAX_BACKENDS = 4;
const TOOL_NAME = /^mcp__[a-zA-Z0-9_]+__[a-zA-Z0-9_]+$/;
const PARAM_NAME = /^(?!__proto__$|constructor$|prototype$)[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;
const MAPPING_FIELDS = ["queryParam", "limitParam", "objectiveParam"] as const;
const BACKEND_FIELDS: readonly string[] = ["tool", ...MAPPING_FIELDS];
const QUERY_FIELDS = ["query", "q", "searchQuery", "search_query", "keywords"];
const LIMIT_FIELDS = ["limit", "numResults", "num_results", "maxResults", "max_results", "count"];
const OBJECTIVE_FIELDS = ["objective"];
const DEFAULT_LIMIT = 5;
const TOOL_BUDGET_MS = 15_000;
const MAX_TEXT_CHARS = 12_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Invalid bindings never silently activate a default back end. */
export function normalizeLibrarianSearchBackends(value: unknown): LibrarianSearchBackend[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_BACKENDS) return undefined;
  const normalized: LibrarianSearchBackend[] = [];
  const names = new Set<string>();
  for (const item of value) {
    if (item === EXA_REST_BACKEND) {
      if (names.has(item)) return undefined;
      names.add(item);
      normalized.push(item);
      continue;
    }
    const entry = typeof item === "string" ? { tool: item } : record(item);
    if (!entry || !Object.keys(entry).every((key) => BACKEND_FIELDS.includes(key))) return undefined;
    const tool = typeof entry.tool === "string" ? entry.tool.trim() : "";
    if (tool.length > 160 || !TOOL_NAME.test(tool) || names.has(tool)) return undefined;
    const backend: McpSearchBackend = { tool };
    const params = new Set<string>();
    for (const key of MAPPING_FIELDS) {
      if (!Object.hasOwn(entry, key)) continue;
      const param = entry[key];
      if (typeof param !== "string" || !PARAM_NAME.test(param) || params.has(param)) return undefined;
      backend[key] = param;
      params.add(param);
    }
    names.add(tool);
    normalized.push(backend);
  }
  return normalized;
}

function propertyName(
  properties: Record<string, unknown>,
  explicit: string | undefined,
  aliases: readonly string[],
): string | undefined {
  return explicit ?? aliases.find((key) => Object.hasOwn(properties, key));
}

/** Send only semantic search fields published by the approved tool's live schema. */
function searchArguments(
  backend: McpSearchBackend,
  parameters: unknown,
  request: LibrarianSearchRequest,
): Record<string, string | number> | undefined {
  const schema = record(parameters);
  const properties = record(schema?.properties);
  if (!properties) return undefined;
  const query = propertyName(properties, backend.queryParam, QUERY_FIELDS);
  const limit = propertyName(properties, backend.limitParam, LIMIT_FIELDS);
  const objective = propertyName(properties, backend.objectiveParam, OBJECTIVE_FIELDS);
  if (!query || !Object.hasOwn(properties, query)) return undefined;
  if ((limit && !Object.hasOwn(properties, limit)) || (objective && !Object.hasOwn(properties, objective))) return undefined;
  const assigned = [query, limit, objective].filter(Boolean);
  if (new Set(assigned).size !== assigned.length) return undefined;

  const args: Record<string, string | number> = { [query]: request.query };
  if (limit) args[limit] = request.limit ?? DEFAULT_LIMIT;
  if (objective) args[objective] = request.objective ?? `Find web sources relevant to this search query: ${request.query}`;
  if (Array.isArray(schema?.required) && schema.required.some((key: unknown) => typeof key !== "string" || !Object.hasOwn(args, key))) {
    return undefined;
  }
  return args;
}

const DIAGNOSTICS: Record<LibrarianSearchFailure["code"], string> = {
  "not-configured": "No approved search backend is configured. Set librarian.searchBackends in /pi-sigma.",
  unavailable: "Search backend is not callable in the parent session. Check its connection and exposure in /mcp.",
  incompatible: "Search argument schema does not match this binding. Check the tool's parameters and librarian.searchBackends.",
  auth: "Search backend needs authentication. Check the parent session's /mcp connection.",
  "rate-limit": "Search backend reported a rate limit or exhausted quota.",
  timeout: "Search backend did not respond before the search deadline.",
  policy: "The parent Pi tool or permission pipeline declined the call; no other backend was tried for this request.",
  "backend-error": "The search backend returned an error. Check the parent session's /mcp connection.",
  "no-results": "Search backend returned no text results.",
  "invalid-request": "Search requires a non-empty query and valid optional limit and objective.",
};

const EXA_DIAGNOSTICS: Partial<typeof DIAGNOSTICS> = {
  "not-configured": 'Exa REST is not enabled. Select ["exa-rest"] in /pi-sigma before dispatching a librarian.',
  unavailable: "The parent's local Exa REST tool is unavailable. Check the Pi tool allowlist and reload Pi Sigma.",
  auth: "Exa REST requires a valid EXA_API_KEY in the owning Pi process. Check the key in the Exa dashboard.",
  "rate-limit": "Exa REST reported a rate limit or exhausted credits. Check usage in the Exa dashboard.",
  "backend-error": "The Exa REST search failed. Check the parent process's connection to api.exa.ai.",
};

function failure(code: LibrarianSearchFailure["code"], backend?: string): LibrarianSearchFailure {
  const message = (backend === EXA_REST_BACKEND ? EXA_DIAGNOSTICS[code] : undefined) ?? DIAGNOSTICS[code];
  return { ...(backend ? { backend } : {}), code, message };
}

function resultText(content: readonly unknown[]): string {
  const blocks: string[] = [];
  let remaining = MAX_TEXT_CHARS;
  for (const item of content) {
    const block = record(item);
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    // Bound before stripping controls, so unexpected backend output cannot
    // inject terminal escapes or make the bridge serialize an oversized result.
    blocks.push(block.text.slice(0, remaining).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
    remaining -= block.text.length + 1;
    if (remaining <= 0) break;
  }
  return blocks.join("\n").trim();
}

/** Classify failures without passing arbitrary upstream messages to the child. */
function classifyBackendFailure(text: string): LibrarianSearchFailure["code"] {
  if (/\b(401|403|unauthorized|needs sign-in|invalid api key|authentication required)\b/i.test(text)) return "auth";
  if (/\b(429|rate.limit(?:ed)?|quota|too many requests)\b/i.test(text)) return "rate-limit";
  if (/\b(timeout|timed out|deadline exceeded)\b/i.test(text)) return "timeout";
  return "backend-error";
}

export function createLibrarianSearchDispatch(
  pi: Pick<ExtensionAPI, "getAllTools" | "getPendingNamespaces">,
  ctx: Pick<ExtensionToolContext, "tools" | "executeTool">,
  backends: readonly LibrarianSearchBackend[],
  sessionSignal: AbortSignal,
): LibrarianSearchDispatch {
  return async (request, signal) => {
    checkRunning(signal);
    const failures: LibrarianSearchFailure[] = [];
    if (!backends.length) return { ok: false, failures: [failure("not-configured")] };
    for (const backend of backends) {
      if (sessionSignal.aborted) break;
      const toolName = backend === EXA_REST_BACKEND ? EXA_REST_TOOL_NAME : backend.tool;
      const label = backend === EXA_REST_BACKEND ? EXA_REST_BACKEND : toolName;
      const budget = AbortSignal.timeout(TOOL_BUDGET_MS);
      const callSignal = AbortSignal.any([signal, sessionSignal, budget]);
      let waitingForConnection = false;
      let invokedPipeline = false;
      try {
        checkRunning(callSignal);
        const findTool = () => pi.getAllTools().find(({ name }) => name === toolName);
        let info = findTool();
        if (!info && backend !== EXA_REST_BACKEND) {
          const pending = pi.getPendingNamespaces()
            .filter(({ namespace }) => toolName.startsWith(`${namespace.name}__`))
            .sort((a, b) => b.namespace.name.length - a.namespace.name.length)[0];
          if (pending) {
            waitingForConnection = true;
            await abortable(pending.ready, callSignal);
            waitingForConnection = false;
            checkRunning(callSignal);
            info = findTool();
          }
        }
        // MCP must come from the native client, not just have an mcp__ name.
        // The reserved REST tool must come from the same extension as subagent.
        const expectedSource = backend === EXA_REST_BACKEND
          ? pi.getAllTools().find(({ name }) => name === "subagent")?.sourceInfo.path
          : "builtin:mcp";
        if (!info || !expectedSource || info.sourceInfo.path !== expectedSource || !ctx.tools.some(({ name }) => name === toolName)) {
          failures.push(failure("unavailable", label));
          continue;
        }
        if (info.annotations?.destructiveHint === true || info.annotations?.readOnlyHint === false) {
          failures.push(failure("policy", label));
          return { ok: false, failures };
        }
        const args = backend === EXA_REST_BACKEND ? request : searchArguments(backend, info.parameters, request);
        if (!args) {
          failures.push(failure("incompatible", label));
          continue;
        }
        invokedPipeline = true;
        const outcome = await abortable(ctx.executeTool(toolName, args, { signal: callSignal }), callSignal);
        checkRunning(callSignal);
        const text = resultText(outcome.result.content);
        if (!outcome.isError) {
          if (text) return { ok: true, backend: label, text, failures };
          failures.push(failure("no-results", label));
          continue;
        }
        if (outcome.durationMs === undefined) {
          // Pi didn't run the tool. In particular, a permission extension
          // can choose any denial text, so don't classify it by message.
          return { ok: false, failures: [...failures, failure("policy", label)] };
        }
        const tagged = backend === EXA_REST_BACKEND ? record(outcome.result.details)?.exaRestFailure : undefined;
        const code = backend !== EXA_REST_BACKEND ? classifyBackendFailure(text)
          : typeof tagged === "string" && Object.hasOwn(DIAGNOSTICS, tagged) ? tagged as LibrarianSearchFailure["code"]
          : "backend-error";
        failures.push(failure(code, label));
        if (code === "policy") return { ok: false, failures };
      } catch {
        checkRunning(signal);
        if (sessionSignal.aborted) break;
        if (invokedPipeline) {
          // A timed-out or interrupted permission decision is not approval
          // to send the same query to another backend.
          return { ok: false, failures: [...failures, failure(budget.aborted ? "timeout" : "policy", label)] };
        }
        if (budget.aborted && waitingForConnection) {
          failures.push({ backend: label, code: "timeout", message: "The parent Pi MCP connection did not become ready. No search was sent; check /mcp in the parent session." });
        } else {
          failures.push(failure(budget.aborted ? "timeout" : "unavailable", label));
        }
      }
    }
    checkRunning(signal);
    if (sessionSignal.aborted) {
      failures.push({ code: "unavailable", message: "The owning Pi session was closed or reloaded. Start or resume a librarian from the current parent session." });
    }
    return { ok: false, failures };
  };
}
