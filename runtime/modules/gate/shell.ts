// Walk literal Bash command sites without running a shell or expanding values.
// This is a scoped syntax scanner, not a complete Bash grammar or an interpreter.
const MAX_SHELL_DEPTH = 8;
const UNKNOWN_VALUE = "\0";
const REDIRECTION = /(?:(\d+)?(<<<|<<-|<<|<&|<>|<|>>|>\||>&|>)|(&>>?))/y;
const SEPARATOR = /[\n;&|()]/;
export const SHELL_PREFIXES = new Set(["!", "if", "then", "elif", "else", "while", "until", "do", "{"]);

interface Word {
  text: string;
  quoted: boolean;
}

interface Stdin {
  source?: string;
}

interface Invocation {
  argv: string[];
  stdin?: Stdin;
}

interface HereDocument {
  delimiter: Word;
  stripTabs: boolean;
  stdin?: Stdin;
}

interface CaseScope {
  phase: "subject" | "in" | "pattern" | "body";
  patternStarted: boolean;
  parens: number;
}

type Check = (argv: readonly string[], depth: number, stdin?: string) => string | undefined;

class InspectionStopped extends Error {}

function checkDepth(depth: number): void {
  if (depth > MAX_SHELL_DEPTH) throw new InspectionStopped("too many nested shell commands to inspect");
}

function specialEscape(next: string | undefined, special: string): boolean {
  return next !== undefined && special.includes(next);
}

class ShellScanner {
  private cursor = 0;
  private readonly source: string;
  private readonly check: Check;

  constructor(source: string, check: Check) {
    this.source = source;
    this.check = check;
  }

  private skipInlineSpace(): void {
    while (this.cursor < this.source.length) {
      const char = this.source[this.cursor];
      if (char === " " || char === "\t") this.cursor++;
      else if (this.source.startsWith("\\\n", this.cursor)) this.cursor += 2;
      else break;
    }
  }

  script(depth: number, substitution = false): void {
    checkDepth(depth);
    const pending: HereDocument[] = [];
    const invocations: Invocation[] = [];
    const cases: CaseScope[] = [];
    let current: Invocation = { argv: [] };
    let parens = 0;
    const finishCommand = () => {
      if (current.argv.length) invocations.push(current);
      current = { argv: [] };
    };
    const finishLine = () => {
      for (const document of pending) this.hereDocument(document, depth);
      pending.length = 0;
      for (const { argv, stdin } of invocations) {
        const reason = this.check(argv, depth, stdin?.source);
        if (reason) throw new InspectionStopped(reason);
      }
      invocations.length = 0;
    };

    while (this.cursor < this.source.length) {
      this.skipInlineSpace();
      const char = this.source[this.cursor];
      if (char === undefined) break;
      if (char === "#") {
        const end = this.source.indexOf("\n", this.cursor);
        this.cursor = end < 0 ? this.source.length : end;
        continue;
      }
      const scope = cases.at(-1);
      if (scope?.phase === "pattern" && (char === "(" || char === ")" || char === "|")) {
        // `pattern)` is part of a case arm, not the end of a $() substitution.
        if (char === "(" && scope.patternStarted) scope.parens++;
        if (char === ")") {
          if (scope.parens) scope.parens--;
          else scope.phase = "body";
        }
        scope.patternStarted = true;
        this.cursor++;
        continue;
      }
      if (char === ";" && scope?.phase === "body") {
        const endArm = [";;&", ";;", ";&"].find((op) => this.source.startsWith(op, this.cursor));
        if (endArm) {
          finishCommand();
          this.cursor += endArm.length;
          scope.phase = "pattern";
          scope.patternStarted = false;
          continue;
        }
      }
      if (this.redirection(current, pending, depth)) continue;
      if (this.source.startsWith("((", this.cursor)) {
        finishCommand();
        this.cursor += 2;
        this.arithmetic(depth);
      } else if (SEPARATOR.test(char)) {
        this.cursor++;
        finishCommand();
        if (char === "\n") finishLine();
        if (char === "(") parens++;
        if (char === ")") {
          if (parens) parens--;
          else if (substitution) {
            if (cases.length) throw new InspectionStopped("unterminated shell case in substitution");
            if (pending.length) throw new InspectionStopped("shell substitution with unresolved here-document");
            finishLine();
            return;
          }
        }
      } else {
        const { text, quoted } = this.word(depth);
        if (scope?.phase === "subject") scope.phase = "in";
        else if (scope?.phase === "in") {
          if (quoted || text !== "in") throw new InspectionStopped("unrecognized shell case syntax");
          scope.phase = "pattern";
        } else if (scope?.phase === "pattern") {
          if (!scope.patternStarted && !quoted && text === "esac") cases.pop();
          else scope.patternStarted = true;
        } else if (!quoted && (text === "case" || (text === "esac" && scope)) &&
          current.argv.every((arg) => SHELL_PREFIXES.has(arg))) {
          finishCommand();
          if (text === "case") cases.push({ phase: "subject", patternStarted: false, parens: 0 });
          else cases.pop();
        } else current.argv.push(text);
      }
    }
    if (substitution) throw new InspectionStopped("unterminated shell substitution");
    if (cases.length) throw new InspectionStopped("unterminated shell case");
    finishCommand();
    finishLine();
  }

  private redirection(current: Invocation, pending: HereDocument[], depth: number): boolean {
    REDIRECTION.lastIndex = this.cursor;
    const match = REDIRECTION.exec(this.source);
    if (!match) return false;
    const [, fd, io, both] = match;
    const end = REDIRECTION.lastIndex;
    if ((io === "<" || io === ">") && this.source[end] === "(") return false; // Process substitution is a word.
    this.cursor = end;
    this.skipInlineSpace();
    const here = io === "<<" || io === "<<-";
    if (this.source[this.cursor] === "#") throw new InspectionStopped("shell redirection without a target");
    const target = this.word(depth, here);
    const isStdin = fd === undefined ? !both && io.startsWith("<") : Number(fd) === 0;
    const stdin: Stdin | undefined = isStdin && (here || io === "<<<") ? {} : undefined;
    if (isStdin) current.stdin = stdin;
    if (here) pending.push({ delimiter: target, stripTabs: io === "<<-", stdin });
    else if (stdin) stdin.source = target.text;
    return true;
  }

  private hereDocument(document: HereDocument, depth: number): void {
    const lines: string[] = [];
    while (this.cursor < this.source.length) {
      let line = this.line();
      if (!document.delimiter.quoted) {
        // A backslash-newline in an expanding here-doc joins physical lines,
        // including when the joined text is the closing delimiter.
        while (/(?:^|[^\\])(?:\\\\)*\\\n$/.test(line)) {
          line = line.slice(0, -2);
          if (this.cursor === this.source.length) break;
          line += this.line();
        }
      }
      if (document.stripTabs) line = line.replace(/^\t+/, "");
      if (line.replace(/\n$/, "") === document.delimiter.text) {
        let input = lines.join("");
        if (!document.delimiter.quoted) input = new ShellScanner(input, this.check).hereText(depth);
        if (document.stdin) document.stdin.source = input;
        return;
      }
      lines.push(line);
    }
    throw new InspectionStopped("unterminated shell here-document");
  }

  private line(): string {
    const start = this.cursor;
    const end = this.source.indexOf("\n", start);
    this.cursor = end === -1 ? this.source.length : end + 1;
    return this.source.slice(start, this.cursor);
  }

  private hereText(depth: number): string {
    // Quotes in an expanding here-doc are text. Only expansions can run code
    // here; plain lines are not shell commands (unless passed to a shell).
    let text = "";
    while (this.cursor < this.source.length) {
      const char = this.source[this.cursor];
      const next = this.source[this.cursor + 1];
      if (char === "\\" && specialEscape(next, "\\$`\n")) {
        this.cursor += 2;
        if (next !== "\n") text += next;
      } else if (this.expansion(depth)) text += UNKNOWN_VALUE;
      else {
        text += char;
        this.cursor++;
      }
    }
    return text;
  }

  private word(depth: number, delimiter = false): Word {
    const start = this.cursor;
    let text = "";
    let quoted = false;
    while (this.cursor < this.source.length) {
      const char = this.source[this.cursor];
      if (!delimiter && this.expansion(depth, true)) text += UNKNOWN_VALUE;
      else if (SEPARATOR.test(char) || " \t<>".includes(char)) break;
      else if (char === "\\") {
        const next = this.source[++this.cursor];
        if (next === undefined) throw new InspectionStopped("unterminated shell escape");
        if (next !== "\n") {
          quoted = true;
          text += next;
        }
        this.cursor++;
      } else if (char === "'" || this.source.startsWith("$'", this.cursor)) {
        quoted = true;
        const ansi = char !== "'";
        if (ansi) this.cursor++;
        text += this.singleQuote(ansi);
      } else if (char === '"') {
        quoted = true;
        text += this.doubleQuote(depth, delimiter);
      } else {
        text += char;
        this.cursor++;
      }
    }
    if (this.cursor === start) throw new InspectionStopped("shell redirection without a target");
    return { text, quoted };
  }

  private singleQuote(ansi: boolean): string {
    const start = ++this.cursor;
    while (this.cursor < this.source.length) {
      const char = this.source[this.cursor++];
      if (char === "'") {
        const raw = this.source.slice(start, this.cursor - 1);
        return ansi && raw.includes("\\") ? UNKNOWN_VALUE : raw;
      }
      if (ansi && char === "\\") this.cursor++;
    }
    throw new InspectionStopped("unterminated shell quote");
  }

  private doubleQuote(depth: number, delimiter: boolean): string {
    this.cursor++;
    let text = "";
    while (this.cursor < this.source.length) {
      const char = this.source[this.cursor];
      const next = this.source[this.cursor + 1];
      if (char === '"') {
        this.cursor++;
        return text;
      }
      if (char === "\\" && specialEscape(next, '"\\$`\n')) {
        this.cursor += 2;
        if (next !== "\n") text += next;
      } else if (!delimiter && this.expansion(depth)) text += UNKNOWN_VALUE;
      else {
        text += char;
        this.cursor++;
      }
    }
    throw new InspectionStopped("unterminated shell quote");
  }

  private expansion(depth: number, process = false): boolean {
    const char = this.source[this.cursor];
    if (char === "`") {
      new ShellScanner(this.backticks(), this.check).script(depth + 1);
    } else if (this.source.startsWith("$((", this.cursor)) {
      this.cursor += 3;
      this.arithmetic(depth);
    } else if (this.source[this.cursor + 1] === "(" && (char === "$" || (process && (char === "<" || char === ">")))) {
      this.cursor += 2;
      this.script(depth + 1, true);
    } else return false;
    return true;
  }

  private arithmetic(depth: number): void {
    checkDepth(depth + 1);
    let parens = 2;
    while (this.cursor < this.source.length) {
      if (this.expansion(depth + 1)) continue;
      const char = this.source[this.cursor++];
      if (char === "\\") this.cursor++;
      else if (char === "(") parens++;
      else if (char === ")" && --parens === 0) return;
    }
    throw new InspectionStopped("unterminated shell arithmetic");
  }

  private backticks(): string {
    this.cursor++;
    let text = "";
    while (this.cursor < this.source.length) {
      const char = this.source[this.cursor++];
      const next = this.source[this.cursor];
      if (char === "`") return text;
      if (char === "\\" && specialEscape(next, "\\$`\n")) {
        this.cursor++;
        if (next !== "\n") text += next;
      } else text += char;
    }
    throw new InspectionStopped("unterminated backtick substitution");
  }
}

export function inspectShell(source: string, depth: number, check: Check): string | undefined {
  try {
    new ShellScanner(source, check).script(depth);
  } catch (error) {
    if (error instanceof InspectionStopped) return error.message;
    throw error;
  }
  return undefined;
}
