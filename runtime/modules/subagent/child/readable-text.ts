export const MAX_TEXT_LINE_CHARS = 160;

export function decodeHtml(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (match, value) => {
      const codePoint = Number(value);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    });
}

const BLOCK_CLOSING_TAG = /<\/\s*(?:p|div|section|article|aside|header|footer|main|nav|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|h1|h2|h3|h4|h5|h6|blockquote|pre|figure|figcaption|form|fieldset|details|summary)\s*>/gi;

/** Preserve logical lines because pi's fallback tool-card folding truncates by line. */
export function toReadableText(raw: string): string {
  const lines = decodeHtml(
    raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(BLOCK_CLOSING_TAG, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const wrapped: string[] = [];
  for (const line of lines) {
    let remaining = line;
    while (remaining.length > MAX_TEXT_LINE_CHARS) {
      const breakAt = remaining.lastIndexOf(" ", MAX_TEXT_LINE_CHARS);
      if (breakAt >= MAX_TEXT_LINE_CHARS / 2) {
        wrapped.push(remaining.slice(0, breakAt));
        remaining = remaining.slice(breakAt + 1);
      } else {
        wrapped.push(remaining.slice(0, MAX_TEXT_LINE_CHARS));
        remaining = remaining.slice(MAX_TEXT_LINE_CHARS);
      }
    }
    if (remaining) wrapped.push(remaining);
  }

  return wrapped.join("\n");
}
