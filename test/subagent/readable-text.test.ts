import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_TEXT_LINE_CHARS,
  toReadableText,
} from "../../runtime/modules/subagent/child/readable-text.ts";

test("a long single-line JSON value gains enough bounded logical lines to fold", () => {
  const raw = JSON.stringify({ text: Array.from({ length: 450 }, (_, index) => `word${index}`).join(" ") });
  assert.ok(raw.length >= 400);
  assert.equal(raw.includes("\n"), false);

  const lines = toReadableText(raw).split("\n");
  assert.ok(lines.length > 10);
  assert.ok(lines.every((line) => line.length <= MAX_TEXT_LINE_CHARS));
  assert.equal(lines.join(" "), raw.replace(/\s+/g, " ").trim());
});

test("paragraph closing tags produce logical lines", () => {
  assert.deepEqual(toReadableText("<p>alpha</p><p>beta</p>").split("\n"), ["alpha", "beta"]);
});

test("br tags produce logical lines", () => {
  assert.deepEqual(toReadableText("one<br>two").split("\n"), ["one", "two"]);
});

test("style contents are removed", () => {
  assert.equal(toReadableText("<style>x{}</style><p>keep</p>"), "keep");
});

test("HTML entities are decoded", () => {
  assert.equal(toReadableText("a &amp; b &#39;c&#39;"), "a & b 'c'");
});

test("inline whitespace is collapsed", () => {
  assert.equal(toReadableText("  a   b  "), "a b");
});

test("empty and whitespace-only input stays empty", () => {
  assert.equal(toReadableText(""), "");
  assert.equal(toReadableText(" \t\r\n "), "");
});

test("an oversized token is hard-wrapped without losing characters", () => {
  const raw = "x".repeat(500);
  const lines = toReadableText(raw).split("\n");
  assert.ok(lines.every((line) => line.length <= MAX_TEXT_LINE_CHARS));
  assert.equal(lines.join(""), raw);
});

test("div, li, and h1 closing tags each produce a line break", () => {
  assert.deepEqual(
    toReadableText("a</div>b</li>c</h1>d").split("\n"),
    ["a", "b", "c", "d"],
  );
});
