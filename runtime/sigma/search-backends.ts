// Settings schema only: loading Sigma settings must not load a search client.
export const EXA_REST_BACKEND = "exa-rest";

/** An exact native MCP tool, and optional overrides for its search argument names. */
export interface McpSearchBackend {
  tool: string;
  queryParam?: string;
  limitParam?: string;
  objectiveParam?: string;
}

export type LibrarianSearchBackend = McpSearchBackend | typeof EXA_REST_BACKEND;
export const DEFAULT_MCP_SEARCH_BACKEND: Readonly<McpSearchBackend> = { tool: "mcp__exa__web_search_exa" };
const MAX_BACKENDS = 4;
const TOOL_NAME = /^mcp__[a-zA-Z0-9_]+__[a-zA-Z0-9_]+$/;
const PARAM_NAME = /^(?!__proto__$|constructor$|prototype$)[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;
const MAPPING_FIELDS = ["queryParam", "limitParam", "objectiveParam"] as const;
const BACKEND_FIELDS: readonly string[] = ["tool", ...MAPPING_FIELDS];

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
    const entry = typeof item === "string" ? { tool: item } : item;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || !Object.keys(entry).every((key) => BACKEND_FIELDS.includes(key))) return undefined;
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
