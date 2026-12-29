import { SEARCH_LIMITS } from "./librarian-search-request.ts";
import { Type } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExaRestSearch } from "./librarian-exa-search.ts";
import type { LibrarianSearchDispatch, LibrarianSearchFailure } from "./librarian-search-bridge.ts";
import { EXA_REST_TOOL_NAME } from "./librarian-search-dispatch.ts";

type ExaRestDetails = { exaRestFailure?: LibrarianSearchFailure["code"] };

/** A local Pi tool, not an MCP server. Nested calls still run Pi's permission hooks. */
export function registerExaRestSearchTool(
  pi: Pick<ExtensionAPI, "registerTool">,
  enabled: () => boolean,
  search: LibrarianSearchDispatch = createExaRestSearch(),
): void {
  pi.registerTool({
    name: EXA_REST_TOOL_NAME,
    label: "Exa Lite Search",
    description: "Search the web using Pi Sigma's explicitly enabled Exa REST backend.",
    exposure: "codemode",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: SEARCH_LIMITS.queryChars }),
      limit: Type.Optional(Type.Integer({ minimum: SEARCH_LIMITS.min, maximum: SEARCH_LIMITS.max })),
      objective: Type.Optional(Type.String({ maxLength: SEARCH_LIMITS.objectiveChars })),
    }, { additionalProperties: false }),
    async execute(_id, request, signal): Promise<AgentToolResult<ExaRestDetails>> {
      if (!enabled()) return {
        isError: true, content: [{ type: "text", text: "Exa REST is not enabled in /pi-sigma." }],
        details: { exaRestFailure: "not-configured" },
      };
      const result = await search(request, signal ?? new AbortController().signal);
      if (result.ok) return { content: [{ type: "text", text: result.text }], details: {} };
      const failure = result.failures[0];
      return {
        isError: true, content: [{ type: "text", text: failure?.message ?? "Exa REST search failed." }],
        details: { exaRestFailure: failure?.code ?? "backend-error" },
      };
    },
  });
}
