import { basename } from "node:path";
import { decode } from "../reviewer-v2.ts";

const source = /\.[cm]?[jt]sx?$/i;
const manifest = (file: string) => basename(file) === "package.json";
export function reviewerFileType(file: string) {
  return source.test(file) || /\.(?:md|txt|py|sh|rs|go|c|cpp|h|css|html)$/i.test(file) || manifest(file);
}

const strong = /password|passwd|passphrase|secret|credential|authorization|cookie|apikey|accesskey|privatekey|signingkey|connectionstring|databaseurl/;
function protectedField(field: string) {
  const name = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const compact = name.replace(/[._-]/g, "");
  return strong.test(compact) || compact.includes("token") || /(?:^|[._-])(?:key|auth|pass|pwd|pat|jwt|dsn)(?:[._-]|$)/.test(name);
}

// Only recognize bounded, non-secret uses of ambiguous JS/TS names. Never
// discard a line, a comment, a test file or even the rest of an expression:
// the outer scan still checks every other field and all global markers.
function sourceUse(file: string, text: string, match: RegExpMatchArray) {
  const [spelling, field, quote, index, op] = match;
  const split = field.lastIndexOf(".") + 1;
  const leaf = field.slice(split), prefix = field.slice(0, split);
  if (strong.test(field.replace(/[._-]/g, "").toLowerCase()) || /\benv\./i.test(prefix)
    || ![":", "=", "==", "===", "=>"].includes(op)) return false;
  const at = match.index!, end = at + spelling.length;
  const before = text.slice(Math.max(0, at - 128), at);
  const rhs = text.slice(end, end + 256).trimStart();
  // KeyObject metadata is a public algorithm name, not key material.
  if (!quote && !index && op === "===" && /^(?:key|publicKey)\.asymmetricKeyType$/.test(field)) {
    return /^(['"])(?:rsa(?:-pss)?|dsa|ec|ed25519|ed448|x25519|x448|dh)\1\s*(?:[),;?]|&&|\|\|)/.test(rhs);
  }
  if (protectedField(prefix) || !/^(?:key|publicKey|projectKey|pass|auth|token|tokens|Tokens|totalTokens|tokenFields)$/.test(leaf)) return false;
  if (op === "=>") return !prefix && !quote && !index && /[(,=]\s*(?:async\s+)?$/.test(before);
  if (index) {
    // map[key] is an index expression, not map['key'] or env['SERVICE_TOKEN'].
    return !quote && field === "key" && /[\w$]\[\s*$/.test(before) && op === "="
      && /^(?:[a-zA-Z_$][\w$]*(?=\s*;)|\{\s*\.\.\.[\w$]+[, }]|Math\.\w+\()/.test(rhs);
  }
  if (leaf === "pass" && /^(?:true|false)\s*[,;})]/.test(rhs)) return true;
  if (quote) return false;
  if (op === "===" || op === "==") {
    return /^(?:[\w$]+(?:\??\.[\w$]+)*|['"][{}]['"])\s*(?:[),;?]|&&|\|\|)/.test(rhs)
      || /\btypeof\s+$/.test(before) && /^['"](?:boolean|string|number|undefined)['"]/.test(rhs)
      || leaf === "key" && /^['"][\w-]{1,4}['"]\s*(?:[)?]|&&|\|\|)/.test(rhs);
  }
  if (/\.[cm]?tsx?$/i.test(file) && !prefix && op === ":") {
    if (/^(?:string|unknown|boolean|number|KeyObject|Tokens)\s*[,;})]/.test(rhs)) return true;
    if (leaf === "key" && /^['"][a-zA-Z]+['"](?:\s*\|\s*['"][a-zA-Z]+['"])+\s*[,;)]/.test(rhs)) return true;
    if (leaf === "tokens" && /^Tokens\s*=\s*\{\s*\}\s*;/.test(rhs)) return true;
  }
  if (leaf === "auth" || leaf === "totalTokens") {
    // Localized diagnostic/usage labels, not arbitrary strings or identifiers.
    if (!prefix && op === ":" && /[,{]\s*$/.test(before) && /^['"][\p{Script=Han}，、。；：！？]{2,80}['"]\s*[,}]/u.test(rhs)) return true;
    if (leaf === "auth") return false;
  }
  if (leaf === "token") {
    if (/^(?:randomUUID\(\)|[\w$]+(?:\??\.[\w$]+)*\??\.token)\s*[,;})]/.test(rhs)) return true;
    // Only symbolic lock-owner mutations in test code, never arbitrary test credentials.
    return /\.(?:test|spec)\.[cm]?[jt]s$/.test(file) && /(?:^|\.)(?:owner|lease|lock)\.$/.test(prefix)
      && op === "=" && /^(['"])(?:other|stale|expired)\1\s*;/.test(rhs);
  }
  if (leaf === "pass") return /^(?:[\w$]+\.pass\s*[,;}]|[\w$]+\([^()\n]*\)\.(?:includes|some|every)\()/.test(rhs);
  if (leaf === "Tokens") {
    // In `const counts: Tokens = {};` the type name is a second field-shaped match.
    return /\btype\s+$/.test(before) && /^(?:Partial|Record)\s*</.test(rhs)
      || op === "=" && /:\s*$/.test(before) && /^\{\s*\}\s*;/.test(rhs);
  }
  if (leaf === "tokenFields") {
    const list = /^\[([^\]]+)\]\s*as const\s*;/.exec(rhs);
    return !!list && list[1].split(",").every(item => /^(['"])(?:input|output|cacheRead|cacheWrite|reasoning|totalTokens)\1$/.test(item.trim()));
  }
  if (leaf === "tokens" || leaf === "totalTokens") {
    return /^(?:(?:\d+|undefined|[\w$]+\??\.(?:totalTokens|tokens))\s*[,;})]|\{\s*totalTokens\s*:|Object\.keys\(tokens\)|tokenFields\.map\()/.test(rhs);
  }
  // Computed grouping keys and references. A bare value, literal, quoted
  // argument or literal-only template is not evidence of a computation.
  return /^(?:[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)+|[a-zA-Z_$][\w$]*Key)\s*[,;})]/.test(rhs)
    || /^[a-zA-Z_$][\w$]*(?:\.[\w$]+)*\(\s*(?:[a-zA-Z_$]|\[\w|\{\s*\w+\s*:)/.test(rhs)
    || /^[\w$]+(?:\.[\w$]+)*\.(?:slice|substring|substr)\(\s*-?\d{1,6}(?:\s*,\s*-?\d{1,6})?\s*\)\s*[,;})]/.test(rhs)
    || /^[\w$]+\s*===\s*['"][a-zA-Z]+['"]\s*\?\s*['"][a-zA-Z]+['"]\s*:\s*['"][a-zA-Z]+['"]\s*;/.test(rhs)
    || /^`(?:[a-z]{1,8}:|\p{Script=Han}+ )?\$\{[\w$ .()+]+\}(?: \$\{[\w$]+\})*`\s*[,;}]/u.test(rhs);
}

function protectedText(text: string, file = "") {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
    || /-----BEGIN [A-Z0-9 -]*PRIVATE KEY|\bBearer\s+\S+|:\/\/[^/?#\s@]+@/i.test(text)) return true;
  const fields = /(?<![\w.-])([\w.-]+)(["'`]?)(\s*\])?\s*(:|=>|={1,3}|(?:\?\?|\|\||&&|[+?*/%&|^-])=)/g;
  for (const match of text.matchAll(fields)) {
    if (protectedField(match[1]) && !(source.test(file) && sourceUse(file, text, match))) return true;
  }
  return false;
}

// A package manifest is data, not JS. Check decoded keys and string values as
// well as the original bytes: JSON escapes must not hide fields or URLs.
const packageFields = new Set(("name version private type description keywords homepage bugs license author contributors funding "
  + "files main types typings bin man directories repository scripts dependencies devDependencies optionalDependencies "
  + "peerDependencies peerDependenciesMeta bundledDependencies bundleDependencies overrides engines os cpu libc "
  + "packageManager workspaces exports imports module browser sideEffects typesVersions pi").split(" "));
function protectedValue(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (typeof value === "string") {
    if (protectedText(value)) return true;
    for (const flag of value.matchAll(/(?:^|\s)--([\w.-]+)(?=\s+\S)/g)) if (protectedField(flag[1])) return true;
    return false;
  }
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => protectedField(key.replace(/[^\w.-]/g, "_")) || protectedText(key) || protectedValue(item, depth + 1));
}

export function hasProtectedContent(file: string, text: string) {
  if (protectedText(text, file)) return true;
  if (!manifest(file)) return false;
  try {
    const pkg = decode(text);
    return !pkg || !Object.hasOwn(pkg, "name") || typeof pkg.name !== "string" || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(pkg.name)
      || (Object.hasOwn(pkg, "private") && typeof pkg.private !== "boolean")
      || Object.keys(pkg).some(key => !packageFields.has(key)) || protectedValue(pkg);
  } catch { return true; }
}
