import assert from "node:assert/strict";
import test from "node:test";
import registerLibrarianTools from "../../runtime/modules/subagent/child/librarian-tools.ts";

const captured = new Map<string, any>();
registerLibrarianTools({ registerTool: (tool: any) => captured.set(tool.name, tool) } as any);
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as any;
const flat = (component: any) => component.render(90).join("\n");

test("web_search uses a read-style collapsible card", () => {
  const tool = captured.get("web_search");
  assert.ok(tool);

  const call = flat(tool.renderCall({ query: "pi quota" }, theme));
  assert.match(call, /web_search/);
  assert.match(call, /"pi quota"/);

  const result = { content: [{ type: "text", text: "search result body" }], details: undefined };
  const folded = flat(tool.renderResult(result, { expanded: false }, theme, { isError: false }));
  const expanded = flat(tool.renderResult(result, { expanded: true }, theme, { isError: false }));
  assert.equal(folded.trim(), "");
  assert.match(expanded, /search result body/);
});

test("web_fetch uses a read-style collapsible card", () => {
  const tool = captured.get("web_fetch");
  assert.ok(tool);

  const call = flat(tool.renderCall({ url: "https://example.com/x" }, theme));
  assert.match(call, /web_fetch/);
  assert.match(call, /https:\/\/example\.com\/x/);

  const result = { content: [{ type: "text", text: "fetched page body" }], details: undefined };
  const folded = flat(tool.renderResult(result, { expanded: false }, theme, { isError: false }));
  const expanded = flat(tool.renderResult(result, { expanded: true }, theme, { isError: false }));
  assert.equal(folded.trim(), "");
  assert.match(expanded, /fetched page body/);
});

test("folded librarian web cards still render errors", () => {
  const result = { content: [{ type: "text", text: "request failed" }], details: undefined };
  for (const name of ["web_search", "web_fetch"]) {
    const tool = captured.get(name);
    assert.ok(tool);
    const rendered = flat(tool.renderResult(result, { expanded: false }, theme, { isError: true }));
    assert.match(rendered, /request failed/);
  }
});
