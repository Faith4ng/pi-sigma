import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";

test("Librarian registers both tools without loading either transport and only loads each on demand", async (t) => {
  const imports: string[] = [];
  let unavailable = true;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith("/child/librarian-tools.ts")) {
        if (specifier.endsWith("librarian-search-bridge.ts")) imports.push("search");
        if (specifier.endsWith("pinned-web-transport.ts")) {
          imports.push("transport");
          if (unavailable) throw new Error("fixture load error with private module path");
        }
      }
      if (specifier === "undici" && context.parentURL?.endsWith("/pinned-web-transport.ts")) imports.push("undici");
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { default: register, createWebSearchTool, fetchSafeUrl } = await import("../../runtime/modules/subagent/child/librarian-tools.ts");
  const tools: string[] = [];
  register({ registerTool: (tool: { name: string }) => tools.push(tool.name) } as never);
  assert.deepEqual(tools, ["web_search", "web_fetch"]);
  assert.deepEqual(imports, []);
  const search = (env: Record<string, string>) =>
    createWebSearchTool({ env }).execute("test", { query: "fixture" }, undefined, undefined, {} as never);
  await assert.rejects(search({}), /no librarian search grant/);
  await assert.rejects(fetchSafeUrl("file:///fixture"), /only http/);
  await assert.rejects(fetchSafeUrl("https://example.test", AbortSignal.abort()), /abort/i);
  assert.deepEqual(imports, []);

  const env = { PI_SIGMA_LIBRARIAN_SEARCH_GRANT: join(tempDir("sigma-lazy-"), "missing-grant") };
  await assert.rejects(search(env), /web_search failed/);
  assert.deepEqual(imports, ["search"]);

  const fetcher = (async () => new Response("fixture")) as typeof globalThis.fetch;
  const fetchPage = async () => {
    const { response } = await fetchSafeUrl("https://example.test/", undefined, fetcher, async () => ["93.184.216.34"]);
    return response.text();
  };
  await assert.rejects(fetchPage(), (error: Error) => {
    assert.match(error.message, /transport unavailable.*undici/);
    assert.doesNotMatch(error.message, /private module path/);
    return true;
  });
  unavailable = false;
  assert.deepEqual(await Promise.all([fetchPage(), fetchPage()]), ["fixture", "fixture"]);
  assert.deepEqual(imports, ["search", "transport", "transport", "undici"]);
});
