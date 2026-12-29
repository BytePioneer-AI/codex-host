/**
 * Zero-dependency, pure-TypeScript JSX/TSX -> ES2020 JavaScript transpiler for offline Web Artifacts.
 *
 * Context-aware scanner + recursive-descent parser covering JSX elements/fragments/props/comments/
 * entities, TypeScript type stripping, and ESM import/export rewriting to `__require`/`__exports`.
 */

export interface TranspileJsxResult {
  readonly code: string;
  readonly imports: readonly string[];
}

type TokenKind =
  "start" | "ident" | "keyword" | "number" | "literal" | "template" | "punct" | "jsx";
interface LastToken {
  readonly kind: TokenKind;
  readonly value: string;
}

const wordSet = (s: string): ReadonlySet<string> => new Set(s.split(" "));

const REACT_ENTRY_EXT_RE = /\.(?:jsx|tsx)$/iu;
const INLINE_JSX_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"text\/(?:jsx|tsx|babel)"|'text\/(?:jsx|tsx|babel)'|text\/(?:jsx|tsx|babel)(?=[\s>]))[^>]*>/iu;
const VALID_JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

const EXPR_PREFIX_KW = wordSet(
  "return throw case in of instanceof typeof void delete new else do await yield default export",
);
const CONTROL_PAREN_KW = wordSet("if for while switch catch with function");
const TS_MODIFIERS = wordSet("public private protected readonly override abstract declare");
const TS_TYPE_CONT_KW = wordSet("extends keyof typeof readonly infer is asserts unique");
const AMBIENT_KW = wordSet(
  "const let var function class interface type enum namespace module global",
);
const BAD_TYPE_OPS = wordSet("&& || == != === !== <= >= += -= *= /= %= ++ --");
const OPS_3 = wordSet("=== !== ... >>> &&= ||= ??= **= >>=");
const OPS_2 = wordSet("=> == != >= && || ?? ?. ++ -- += -= *= %= ** >>");
const EXPR_CONT = wordSet(". ? : + - * / & | = < > ,");
const CLASS_PREFIX_KW = wordSet("static async get set");
const NON_EXPR_START_PUNCT = wordSet(") ] ++ --");
const EXPR_END_KINDS = wordSet("ident number literal template jsx");
const CLOSING_PUNCT = wordSet(") ] }");
const STMT_START_PUNCT = wordSet("; { }");
const METHOD_PREV_PUNCT = wordSet("{ , ;");
const TYPE_STOP_OPS_2 = wordSet("|| && ?? == !=");
const NUMBER_RE =
  /^(?:0[xXbBoO][0-9a-fA-F_]+|(?:[0-9_]+(?:\.[0-9_]+)?|\.[0-9_]+)(?:[eE][+-]?[0-9_]+)?)n?/u;

const ENTITIES: Readonly<Record<string, string>> = Object.fromEntries(
  "amp:&|lt:<|gt:>|quot:\"|apos:'|nbsp:\u00a0|mdash:\u2014|ndash:\u2013|hellip:\u2026|copy:\u00a9|reg:\u00ae|trade:\u2122|times:\u00d7|divide:\u00f7|plusmn:\u00b1|rarr:\u2192|larr:\u2190|uarr:\u2191|darr:\u2193|bull:\u2022|middot:\u00b7|laquo:\u00ab|raquo:\u00bb|lsquo:\u2018|rsquo:\u2019|ldquo:\u201c|rdquo:\u201d"
    .split("|")
    .map((p) => [p.slice(0, p.indexOf(":")), p.slice(p.indexOf(":") + 1)]),
);

export function isReactWebEntryPath(entryPath: string): boolean {
  return REACT_ENTRY_EXT_RE.test(entryPath.split(/[?#]/u)[0]?.trim() ?? "");
}

export function hasInlineJsxScript(html: string): boolean {
  return INLINE_JSX_SCRIPT_RE.test(html.replace(/<!--[\s\S]*?-->/gu, ""));
}

const isIdentStart = (ch: string | undefined): boolean => {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
};
const isDigit = (ch: string | undefined): boolean => Boolean(ch && ch >= "0" && ch <= "9");
const isIdentPart = (ch: string | undefined): boolean => isDigit(ch) || isIdentStart(ch);
const isWs = (ch: string | undefined): boolean => Boolean(ch && " \t\n\r\f\v".includes(ch));

function decodeEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/gu, (m, hex, dec, name) => {
    const code = hex ? Number.parseInt(hex, 16) : dec ? Number.parseInt(dec, 10) : Number.NaN;
    if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) return String.fromCodePoint(code);
    return name && Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : m;
  });
}

function cleanJsxText(raw: string): string {
  if (!raw.includes("\n") && !raw.includes("\r")) return decodeEntities(raw);
  const lines = raw.split(/\r\n|\n|\r/u);
  const out = lines
    .map((l, i) => (i > 0 ? l.replace(/^[ \t]+/u, "") : l))
    .map((l, i) => (i < lines.length - 1 ? l.replace(/[ \t]+$/u, "") : l))
    .filter((l) => l.length > 0);
  return out.length === 0 ? "" : decodeEntities(out.join(" "));
}

const canStartExpr = (t: LastToken): boolean =>
  t.kind === "start" ||
  t.kind === "keyword" ||
  (t.kind === "punct" && !NON_EXPR_START_PUNCT.has(t.value));
const isExprEnd = (t: LastToken): boolean =>
  EXPR_END_KINDS.has(t.kind) || (t.kind === "punct" && CLOSING_PUNCT.has(t.value));
const isPropAccess = (t: LastToken): boolean =>
  t.kind === "punct" && (t.value === "." || t.value === "?.");
const canStartStmt = (t: LastToken, nl: boolean): boolean =>
  t.kind === "start" ||
  (t.kind === "punct" && (STMT_START_PUNCT.has(t.value) || (t.value === ":" && nl))) ||
  (t.kind === "keyword" && (t.value === "else" || t.value === "do")) ||
  (nl && isExprEnd(t));

function scanNonTrivia(src: string, from: number): { index: number; hadNewline: boolean } {
  let i = from;
  let hadNewline = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (isWs(ch)) {
      if (ch === "\n" || ch === "\r") hadNewline = true;
      i += 1;
    } else if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i += 1;
    } else if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n" || src[i] === "\r") hadNewline = true;
        i += 1;
      }
      if (i < src.length) i += 2;
    } else break;
  }
  return { index: i, hadNewline };
}

function skipCommentOrStringAt(src: string, i: number, noNlInStr = false): number | null {
  const ch = src[i];
  if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) return scanNonTrivia(src, i).index;
  if (ch === '"' || ch === "'") {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") j += 2;
      else if (noNlInStr && src[j] === "\n") return -1;
      else if (src[j++] === ch) break;
    }
    return j;
  }
  if (ch === "`") {
    let j = i + 1;
    let depth = 0;
    while (j < src.length) {
      if (src[j] === "\\") j += 2;
      else if (depth === 0 && src[j] === "`") return j + 1;
      else if (src[j] === "$" && src[j + 1] === "{") {
        depth += 1;
        j += 2;
      } else {
        if (depth > 0 && src[j] === "{") depth += 1;
        else if (depth > 0 && src[j] === "}") depth -= 1;
        j += 1;
      }
    }
    return j;
  }
  return null;
}

class JsxTsxTranspiler {
  private readonly src: string;
  private readonly len: number;
  private readonly isTs: boolean;
  private pos = 0;
  private lastToken: LastToken = { kind: "start", value: "" };
  private lastHadNewline = false;
  private usedJsx = false;
  private usedInterop = false;
  private usedExports = false;
  private tempCounter = 0;
  private readonly importsList: string[] = [];
  private readonly importsSeen = new Set<string>();

  constructor(source: string, filename?: string) {
    this.src = source;
    this.len = source.length;
    const clean = (filename ?? "").split(/[?#]/u)[0] ?? "";
    this.isTs = clean === "" || /\.(?:tsx?|mts|cts)$/iu.test(clean);
  }

  run(): TranspileJsxResult {
    const body = this.transform({ allowStatements: true });
    const pre: string[] = [];
    if (this.usedExports) pre.push("__exports.__esModule = true;");
    if (this.usedInterop) {
      pre.push(
        'const __interopDefault = (m) => (m && m.__esModule && Object.prototype.hasOwnProperty.call(m, "default") ? m.default : m);',
      );
    }
    if (this.usedJsx) {
      pre.push(
        'const __jsx_react = __require("react");',
        "const __jsx_h = __jsx_react.createElement;",
        "const __jsx_Fragment = __jsx_react.Fragment;",
      );
    }
    return {
      code: pre.length > 0 ? `${pre.join("\n")}\n${body}` : body,
      imports: this.importsList,
    };
  }

  private recordImport(spec: string): void {
    if (!this.importsSeen.has(spec)) {
      this.importsSeen.add(spec);
      this.importsList.push(spec);
    }
  }

  private nextTemp(p: string): string {
    return `__${p}_${String((this.tempCounter += 1))}`;
  }

  private setToken(kind: TokenKind, value: string): void {
    this.lastToken = { kind, value };
    this.lastHadNewline = false;
  }

  private skipTrivia(): { text: string; hadNewline: boolean } {
    const start = this.pos;
    const res = scanNonTrivia(this.src, this.pos);
    this.pos = res.index;
    return { text: this.src.slice(start, this.pos), hadNewline: res.hadNewline };
  }

  private eatChar(ch: string): boolean {
    this.skipTrivia();
    if (this.src[this.pos] !== ch) return false;
    this.pos += 1;
    return true;
  }

  private eatKw(kw: string): boolean {
    this.skipTrivia();
    const id = this.readIdentAt(this.pos);
    if (id?.value !== kw) return false;
    this.pos = id.end;
    return true;
  }

  private skipOptionalAngle(): void {
    this.skipTrivia();
    if (this.isTs && this.src[this.pos] === "<") {
      this.pos = this.scanTypeAngle(this.pos) ?? this.pos;
      this.skipTrivia();
    }
  }

  private readIdentAt(i: number): { value: string; end: number } | null {
    if (i >= this.len || !isIdentStart(this.src[i])) return null;
    let end = i + 1;
    while (end < this.len && isIdentPart(this.src[end])) end += 1;
    return { value: this.src.slice(i, end), end };
  }

  private readIdent(): string | null {
    this.skipTrivia();
    const id = this.readIdentAt(this.pos);
    if (!id) return null;
    this.pos = id.end;
    return id.value;
  }

  private scanString(): string {
    const start = this.pos;
    const end = skipCommentOrStringAt(this.src, this.pos);
    this.pos = end !== null && end > start ? end : this.pos + 1;
    return this.src.slice(start, this.pos);
  }

  private readStringVal(): string {
    this.skipTrivia();
    if (this.src[this.pos] !== '"' && this.src[this.pos] !== "'") return "";
    const raw = this.scanString();
    return raw.length < 2 ? "" : raw.slice(1, -1).replace(/\\(.)/gu, "$1");
  }

  private scanRegex(): string {
    const start = this.pos;
    this.pos += 1;
    let inClass = false;
    while (this.pos < this.len) {
      const ch = this.src[this.pos++]!;
      if (ch === "\\") this.pos += 1;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        while (this.pos < this.len && /[a-z]/iu.test(this.src[this.pos]!)) this.pos += 1;
        break;
      } else if (ch === "\n" || ch === "\r") break;
    }
    return this.src.slice(start, this.pos);
  }

  private scanNumber(): string {
    const m = NUMBER_RE.exec(this.src.slice(this.pos));
    const text = m?.[0] || this.src[this.pos]!;
    this.pos += text.length;
    return text;
  }

  private transformTemplate(): string {
    let out = "`";
    this.pos += 1;
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === "\\") {
        out += this.src.slice(this.pos, Math.min(this.len, this.pos + 2));
        this.pos = Math.min(this.len, this.pos + 2);
      } else if (ch === "`") {
        out += "`";
        this.pos += 1;
        break;
      } else if (ch === "$" && this.src[this.pos + 1] === "{") {
        this.pos += 2;
        out += `\${${this.transformEmbedded("}")}}`;
        if (this.src[this.pos] === "}") this.pos += 1;
      } else {
        out += ch;
        this.pos += 1;
      }
    }
    return out;
  }

  private withFreshState<T>(fn: () => T): T {
    const savedTok = this.lastToken;
    const savedNl = this.lastHadNewline;
    this.lastToken = { kind: "start", value: "" };
    this.lastHadNewline = false;
    try {
      return fn();
    } finally {
      this.lastToken = savedTok;
      this.lastHadNewline = savedNl;
    }
  }

  private transformEmbedded(stop: "}" | ")" | "]"): string {
    return this.withFreshState(() =>
      this.transform({ stopChars: new Set([stop]), allowStatements: stop === "}" }),
    );
  }

  private transformExprUntil(stops: ReadonlySet<string>, nlStop: boolean): string {
    return this.withFreshState(() =>
      this.transform({ stopChars: stops, allowNewlineStop: nlStop, allowStatements: false }),
    );
  }

  private transform(opts: {
    readonly stopChars?: ReadonlySet<string>;
    readonly allowNewlineStop?: boolean;
    readonly allowStatements: boolean;
  }): string {
    const out: string[] = [];
    let brace = 0;
    let paren = 0;
    let bracket = 0;

    while (this.pos < this.len) {
      const beforeTriviaPos = this.pos;
      const ws = this.skipTrivia();
      if (this.pos >= this.len) {
        if (ws.text) out.push(ws.text);
        break;
      }
      const ch = this.src[this.pos]!;
      if (brace === 0 && paren === 0 && bracket === 0) {
        if (opts.stopChars?.has(ch)) break;
        if (
          opts.allowNewlineStop &&
          ws.hadNewline &&
          isExprEnd(this.lastToken) &&
          !EXPR_CONT.has(ch)
        ) {
          this.pos = beforeTriviaPos;
          break;
        }
      }
      if (ws.text) {
        out.push(ws.text);
        if (ws.hadNewline) this.lastHadNewline = true;
      }

      if (ch === '"' || ch === "'") {
        out.push(this.scanString());
        this.setToken("literal", "");
      } else if (ch === "`") {
        out.push(this.transformTemplate());
        this.setToken("template", "");
      } else if (isDigit(ch) || (ch === "." && isDigit(this.src[this.pos + 1]))) {
        out.push(this.scanNumber());
        this.setToken("number", "");
      } else if (ch === "/") {
        if (canStartExpr(this.lastToken)) {
          out.push(this.scanRegex());
          this.setToken("literal", "");
        } else {
          const op = this.src[this.pos + 1] === "=" ? "/=" : "/";
          out.push(op);
          this.pos += op.length;
          this.setToken("punct", op);
        }
      } else if (ch === "<") {
        this.handleLessThan(out);
      } else if (ch === "(" && this.isTs && canStartExpr(this.lastToken)) {
        const arrowPos = this.tryMatchParenFollowedBy(this.pos, "=>");
        if (arrowPos !== null) {
          out.push(`${this.parseParamList()} =>`);
          this.pos = arrowPos + 2;
          this.setToken("punct", "=>");
        } else {
          out.push("(");
          paren += 1;
          this.pos += 1;
          this.setToken("punct", "(");
        }
      } else if (!opts.allowStatements && (ch === "{" || ch === "(" || ch === "[")) {
        const close = ch === "{" ? "}" : ch === "(" ? ")" : "]";
        this.pos += 1;
        out.push(`${ch}${this.transformEmbedded(close)}${close}`);
        if (this.src[this.pos] === close) this.pos += 1;
        this.setToken("punct", close);
      } else if (ch === "!") {
        if (this.src[this.pos + 1] === "=") {
          const op = this.src[this.pos + 2] === "=" ? "!==" : "!=";
          out.push(op);
          this.pos += op.length;
          this.setToken("punct", op);
        } else if (this.isTs && !this.lastHadNewline && isExprEnd(this.lastToken)) {
          this.pos += 1;
        } else {
          out.push("!");
          this.pos += 1;
          this.setToken("punct", "!");
        }
      } else if (isIdentStart(ch)) {
        this.handleIdentifier(out, opts.allowStatements);
      } else {
        const punct = this.readPunct();
        if (punct === "{") brace += 1;
        else if (punct === "}") brace = Math.max(0, brace - 1);
        else if (punct === "(") paren += 1;
        else if (punct === ")") paren = Math.max(0, paren - 1);
        else if (punct === "[") bracket += 1;
        else if (punct === "]") bracket = Math.max(0, bracket - 1);
        out.push(punct);
        this.setToken("punct", punct);
      }
    }
    return out.join("");
  }

  private handleLessThan(out: string[]): void {
    if (this.src[this.pos + 1] === "=" || this.src[this.pos + 1] === "<") {
      const op = this.src.startsWith("<<=", this.pos)
        ? "<<="
        : this.src.slice(this.pos, this.pos + 2);
      out.push(op);
      this.pos += op.length;
      this.setToken("punct", op);
      return;
    }
    if (canStartExpr(this.lastToken)) {
      if (this.src[scanNonTrivia(this.src, this.pos + 1).index] === ">") {
        out.push(this.parseJsxFragment());
        this.setToken("jsx", "");
        return;
      }
      const genEnd = this.isTs ? this.tryMatchGenericArrow(this.pos) : null;
      if (genEnd !== null) {
        this.pos = genEnd;
        return;
      }
      if (this.looksLikeJsxOpen(this.pos)) {
        out.push(this.parseJsxElement());
        this.setToken("jsx", "");
        return;
      }
    } else if (this.isTs && isExprEnd(this.lastToken)) {
      const end = this.scanTypeAngle(this.pos);
      if (end !== null && "(`".includes(this.src[scanNonTrivia(this.src, end).index] ?? "\0")) {
        this.pos = end;
        return;
      }
    }
    out.push("<");
    this.pos += 1;
    this.setToken("punct", "<");
  }

  private handleIdentifier(out: string[], allowStmt: boolean): void {
    const id = this.readIdentAt(this.pos)!;
    const w = id.value;
    const prop = isPropAccess(this.lastToken);
    const stmtStart = allowStmt && canStartStmt(this.lastToken, this.lastHadNewline);

    if (!prop) {
      if (
        allowStmt &&
        w === "import" &&
        !"(.".includes(this.src[scanNonTrivia(this.src, id.end).index] ?? "\0")
      ) {
        this.pos = id.end;
        out.push(this.parseImport());
        this.setToken("punct", ";");
        return;
      }
      if (allowStmt && w === "export") {
        this.pos = id.end;
        const code = this.parseExport();
        out.push(code);
        this.setToken("punct", code.endsWith("= ") ? "=" : ";");
        return;
      }
      if (this.isTs && stmtStart) {
        const nextIdx = scanNonTrivia(this.src, id.end).index;
        const nextId = this.readIdentAt(nextIdx);
        if (w === "interface" && nextId) {
          const after = scanNonTrivia(this.src, nextId.end).index;
          if ("{<".includes(this.src[after] ?? "\0") || this.src.startsWith("extends", after)) {
            return ((this.pos = id.end), this.skipInterface(), this.setToken("punct", ";"));
          }
        }
        if (w === "type" && this.looksLikeTypeAlias(id.end)) {
          return ((this.pos = id.end), this.skipTypeAlias(), this.setToken("punct", ";"));
        }
        if (w === "declare" && AMBIENT_KW.has(nextId?.value ?? "")) {
          return ((this.pos = id.end), this.skipAmbient(), this.setToken("punct", ";"));
        }
        if ((w === "enum" && nextId) || (w === "const" && nextId?.value === "enum")) {
          this.pos = w === "enum" ? id.end : nextId!.end;
          return (out.push(this.parseEnum().code), this.setToken("punct", ";"));
        }
      }
      if (this.isTs && allowStmt && (w === "const" || w === "let" || w === "var")) {
        this.pos = id.end;
        out.push(this.parseVarDecl(w).code);
        this.setToken("ident", w);
        return;
      }
      if (w === "async") {
        const next = scanNonTrivia(this.src, id.end);
        if (!next.hadNewline) {
          const nid = this.readIdentAt(next.index);
          if (nid?.value === "function") {
            this.pos = nid.end;
            out.push(this.parseFunction(true).code);
            this.setToken("punct", "}");
            return;
          }
          const genEnd =
            this.isTs && this.src[next.index] === "<"
              ? this.tryMatchGenericArrow(next.index)
              : null;
          if (genEnd !== null) {
            out.push("async ");
            this.pos = genEnd;
            this.setToken("keyword", "async");
            return;
          }
          const arrowPos =
            this.isTs && this.src[next.index] === "("
              ? this.tryMatchParenFollowedBy(next.index, "=>")
              : null;
          if (arrowPos !== null) {
            out.push("async ");
            this.pos = next.index;
            out.push(`${this.parseParamList()} =>`);
            this.pos = arrowPos + 2;
            this.setToken("punct", "=>");
            return;
          }
        }
      }
      if (w === "function" || w === "class") {
        this.pos = id.end;
        out.push((w === "function" ? this.parseFunction(false) : this.parseClass()).code);
        this.setToken("punct", "}");
        return;
      }
      if (
        this.isTs &&
        (w === "as" || w === "satisfies") &&
        !this.lastHadNewline &&
        isExprEnd(this.lastToken)
      ) {
        if (!":(".includes(this.src[scanNonTrivia(this.src, id.end).index] ?? "\0")) {
          this.pos = id.end;
          this.skipTypeExpr({ stopAtComma: !allowStmt });
          return;
        }
      }
      if (
        this.isTs &&
        allowStmt &&
        !CONTROL_PAREN_KW.has(w) &&
        (this.lastToken.kind === "start" ||
          (this.lastToken.kind === "punct" && METHOD_PREV_PUNCT.has(this.lastToken.value)) ||
          this.lastHadNewline)
      ) {
        let mp = scanNonTrivia(this.src, id.end).index;
        if (this.src[mp] === "<") mp = scanNonTrivia(this.src, this.scanTypeAngle(mp) ?? mp).index;
        const bracePos = this.src[mp] === "(" ? this.tryMatchParenFollowedBy(mp, "{") : null;
        if (bracePos !== null) {
          out.push(w);
          this.pos = mp;
          const params = this.parseParamList();
          this.pos = bracePos + 1;
          const body = this.transformEmbedded("}");
          if (this.src[this.pos] === "}") this.pos += 1;
          out.push(`${params} {${body}}`);
          this.setToken("punct", "}");
          return;
        }
      }
    }

    this.pos = id.end;
    out.push(w);
    this.setToken(!prop && EXPR_PREFIX_KW.has(w) ? "keyword" : "ident", w);
  }

  private readPunct(): string {
    const t3 = this.src.slice(this.pos, this.pos + 3);
    if (OPS_3.has(t3)) return ((this.pos += 3), t3);
    const t2 = this.src.slice(this.pos, this.pos + 2);
    if (OPS_2.has(t2)) return ((this.pos += 2), t2);
    return this.src[this.pos++]!;
  }

  // --- JSX ---

  private scanJsxTagEnd(start: number, allowColon: boolean): number {
    let i = start;
    while (i < this.len && (isIdentPart(this.src[i]) || this.src[i] === "-")) i += 1;
    while (this.src[i] === "." && isIdentStart(this.src[i + 1])) {
      i += 1;
      while (i < this.len && isIdentPart(this.src[i])) i += 1;
    }
    if (allowColon && this.src[i] === ":" && isIdentStart(this.src[i + 1])) {
      i += 1;
      while (i < this.len && (isIdentPart(this.src[i]) || this.src[i] === "-")) i += 1;
    }
    return i;
  }

  private looksLikeJsxOpen(start: number): boolean {
    if (!isIdentStart(this.src[start + 1])) return false;
    const i = this.scanJsxTagEnd(start + 1, false);
    const ch = this.src[i];
    if (ch === ">" || (ch === "/" && this.src[i + 1] === ">")) return true;
    if (!isWs(ch)) return false;
    const ai = scanNonTrivia(this.src, i).index;
    const ac = this.src[ai];
    return ac === ">" || (ac === "/" && this.src[ai + 1] === ">") || ac === "{" || isIdentStart(ac);
  }

  private parseJsxFragment(): string {
    this.usedJsx = true;
    this.pos += 1;
    this.eatChar(">");
    const kids = this.parseJsxChildren();
    return kids.length === 0
      ? "__jsx_h(__jsx_Fragment, null)"
      : `__jsx_h(__jsx_Fragment, null, ${kids.join(", ")})`;
  }

  private parseJsxElement(): string {
    this.usedJsx = true;
    this.pos += 1;
    const tagStart = this.pos;
    this.pos = this.scanJsxTagEnd(this.pos, true);
    const tag = this.src.slice(tagStart, this.pos);
    const isComp =
      tag.includes(".") ||
      tag.startsWith("_") ||
      tag.startsWith("$") ||
      (tag[0]! >= "A" && tag[0]! <= "Z");
    const tagExpr = isComp ? tag : JSON.stringify(tag);

    const props: string[] = [];
    let selfClose = false;
    while (this.pos < this.len) {
      this.skipTrivia();
      if (this.pos >= this.len) break;
      if (this.src.startsWith("/>", this.pos)) {
        selfClose = true;
        this.pos += 2;
        break;
      }
      if (this.src[this.pos] === ">") {
        this.pos += 1;
        break;
      }
      if (this.src[this.pos] === "{") {
        this.pos += 1;
        this.skipTrivia();
        const isSpread = this.src.startsWith("...", this.pos);
        if (isSpread) this.pos += 3;
        const expr = this.transformEmbedded("}");
        if (this.src[this.pos] === "}") this.pos += 1;
        if (isSpread) props.push(`...(${expr.trim()})`);
        continue;
      }
      const aStart = this.pos;
      while (
        this.pos < this.len &&
        (isIdentPart(this.src[this.pos]) ||
          this.src[this.pos] === "-" ||
          this.src[this.pos] === ":")
      ) {
        this.pos += 1;
      }
      if (this.pos === aStart) {
        this.pos += 1;
        continue;
      }
      const attr = this.src.slice(aStart, this.pos);
      const key = VALID_JS_IDENT_RE.test(attr) ? attr : JSON.stringify(attr);
      if (!this.eatChar("=")) {
        props.push(`${key}: true`);
        continue;
      }
      this.skipTrivia();
      const vch = this.src[this.pos];
      if (vch === '"' || vch === "'") {
        this.pos += 1;
        const vs = this.pos;
        while (this.pos < this.len && this.src[this.pos] !== vch) this.pos += 1;
        props.push(`${key}: ${JSON.stringify(decodeEntities(this.src.slice(vs, this.pos)))}`);
        if (this.src[this.pos] === vch) this.pos += 1;
      } else if (vch === "{") {
        this.pos += 1;
        const expr = this.transformEmbedded("}").trim();
        if (this.src[this.pos] === "}") this.pos += 1;
        props.push(`${key}: (${expr || "undefined"})`);
      } else if (vch === "<") {
        const next =
          this.src[scanNonTrivia(this.src, this.pos + 1).index] === ">"
            ? this.parseJsxFragment()
            : this.parseJsxElement();
        props.push(`${key}: ${next}`);
      } else {
        props.push(`${key}: true`);
      }
    }

    const propsExpr = props.length === 0 ? "null" : `{ ${props.join(", ")} }`;
    if (selfClose) return `__jsx_h(${tagExpr}, ${propsExpr})`;
    const kids = this.parseJsxChildren();
    return kids.length === 0
      ? `__jsx_h(${tagExpr}, ${propsExpr})`
      : `__jsx_h(${tagExpr}, ${propsExpr}, ${kids.join(", ")})`;
  }

  private parseJsxChildren(): string[] {
    const kids: string[] = [];
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      if (ch === "<") {
        if (this.src[this.pos + 1] === "/") {
          this.pos += 2;
          while (this.pos < this.len && this.src[this.pos] !== ">") this.pos += 1;
          if (this.src[this.pos] === ">") this.pos += 1;
          break;
        }
        kids.push(
          this.src[scanNonTrivia(this.src, this.pos + 1).index] === ">"
            ? this.parseJsxFragment()
            : this.parseJsxElement(),
        );
      } else if (ch === "{") {
        this.pos += 1;
        const expr = this.transformEmbedded("}");
        if (this.src[this.pos] === "}") this.pos += 1;
        if (scanNonTrivia(expr, 0).index < expr.length) kids.push(expr.trim());
      } else {
        const s = this.pos;
        while (this.pos < this.len && this.src[this.pos] !== "<" && this.src[this.pos] !== "{")
          this.pos += 1;
        const cleaned = cleanJsxText(this.src.slice(s, this.pos));
        if (cleaned.length > 0) kids.push(JSON.stringify(cleaned));
      }
    }
    return kids;
  }

  // --- ESM Import / Export ---

  private parseSpecifiers(): Array<{ first: string; second: string }> {
    const items: Array<{ first: string; second: string }> = [];
    if (!this.eatChar("{")) return items;
    while (this.pos < this.len && !this.eatChar("}")) {
      const first = this.readIdent();
      if (!first) {
        this.pos += 1;
        continue;
      }
      this.skipTrivia();
      const isType =
        first === "type" &&
        !",}".includes(this.src[this.pos] ?? "\0") &&
        this.readIdentAt(this.pos)?.value !== "as";
      if (isType) {
        this.readIdent();
        if (this.eatKw("as")) this.readIdent();
        this.eatChar(",");
        continue;
      }
      const second = this.eatKw("as") ? (this.readIdent() ?? first) : first;
      items.push({ first, second });
      this.eatChar(",");
    }
    return items;
  }

  private parseImport(): string {
    this.skipTrivia();
    const maybeType = this.readIdentAt(this.pos);
    if (maybeType?.value === "type") {
      const after = scanNonTrivia(this.src, maybeType.end).index;
      const nid = this.readIdentAt(after);
      if (this.src[after] === "{" || this.src[after] === "*" || (nid && nid.value !== "from")) {
        this.pos = maybeType.end;
        while (this.pos < this.len) {
          const ch = this.src[this.pos]!;
          if (ch === '"' || ch === "'") {
            this.scanString();
            this.consumeSemi();
            return "";
          }
          if (ch === ";") return ((this.pos += 1), "");
          const sk = skipCommentOrStringAt(this.src, this.pos);
          this.pos = sk !== null && sk > this.pos ? sk : this.pos + 1;
        }
        return "";
      }
    }
    if (this.src[this.pos] === '"' || this.src[this.pos] === "'") {
      const spec = this.readStringVal();
      this.consumeSemi();
      this.recordImport(spec);
      return `__require(${JSON.stringify(spec)});`;
    }
    let defBind: string | null = null;
    let nsBind: string | null = null;
    const first = this.readIdent();
    if (first) {
      defBind = first;
      this.eatChar(",");
    }
    if (this.eatChar("*") && this.eatKw("as")) nsBind = this.readIdent();
    const named =
      this.src[scanNonTrivia(this.src, this.pos).index] === "{" ? this.parseSpecifiers() : [];
    this.eatKw("from");
    const spec = this.readStringVal();
    this.consumeSemi();
    if (!defBind && !nsBind && named.length === 0) return "";
    this.recordImport(spec);
    const req = `__require(${JSON.stringify(spec)})`;
    const destruct = named
      .map((x) => (x.first === x.second ? x.first : `${x.first}: ${x.second}`))
      .join(", ");
    if (defBind && !nsBind && named.length === 0) {
      this.usedInterop = true;
      return `const ${defBind} = __interopDefault(${req});`;
    }
    if (!defBind && nsBind && named.length === 0) return `const ${nsBind} = ${req};`;
    if (!defBind && !nsBind) return `const { ${destruct} } = ${req};`;
    const tmp = this.nextTemp("imp");
    const out = [`const ${tmp} = ${req};`];
    if (defBind) {
      this.usedInterop = true;
      out.push(`const ${defBind} = __interopDefault(${tmp});`);
    }
    if (nsBind) out.push(`const ${nsBind} = ${tmp};`);
    if (named.length > 0) out.push(`const { ${destruct} } = ${tmp};`);
    return out.join(" ");
  }

  private emitExport(decl: { name: string | null; code: string }, asDef: boolean): string {
    this.usedExports = true;
    const target = asDef ? "default" : decl.name;
    if (!target) return decl.code;
    return decl.name
      ? `${decl.code}\n__exports.${target} = ${decl.name};`
      : `__exports.${target} = ${decl.code};`;
  }

  private parseExport(): string {
    this.skipTrivia();
    if (this.src[this.pos] === "*") {
      this.pos += 1;
      const asName = this.eatKw("as") ? this.readIdent() : null;
      this.eatKw("from");
      const spec = this.readStringVal();
      this.consumeSemi();
      this.usedExports = true;
      this.recordImport(spec);
      return asName
        ? `__exports.${asName} = __require(${JSON.stringify(spec)});`
        : `Object.assign(__exports, __require(${JSON.stringify(spec)}));`;
    }
    if (this.src[this.pos] === "{") {
      const items = this.parseSpecifiers();
      const fromSpec = this.eatKw("from") ? this.readStringVal() : null;
      this.consumeSemi();
      if (items.length === 0) return "";
      this.usedExports = true;
      if (fromSpec !== null) {
        this.recordImport(fromSpec);
        const tmp = this.nextTemp("reexp");
        const lines = [`const ${tmp} = __require(${JSON.stringify(fromSpec)});`];
        for (const { first, second } of items) {
          if (first === "default") {
            this.usedInterop = true;
            lines.push(`__exports.${second} = __interopDefault(${tmp});`);
          } else lines.push(`__exports.${second} = ${tmp}.${first};`);
        }
        return lines.join(" ");
      }
      return items.map(({ first, second }) => `__exports.${second} = ${first};`).join(" ");
    }
    const kw = this.readIdentAt(this.pos);
    if (!kw) return "";
    this.pos = kw.end;
    if (kw.value === "type") {
      if (this.src[scanNonTrivia(this.src, this.pos).index] === "{") {
        this.skipTrivia();
        this.skipBalanced("{", "}");
        if (this.eatKw("from")) this.readStringVal();
        this.consumeSemi();
      } else if (this.looksLikeTypeAlias(this.pos)) {
        this.skipTypeAlias();
      }
      return "";
    }
    if (kw.value === "interface") return (this.skipInterface(), "");
    if (kw.value === "declare") return (this.skipAmbient(), "");
    if (kw.value === "default") {
      this.usedExports = true;
      const isAsync = this.eatKw("async");
      if (this.eatKw("function")) return this.emitExport(this.parseFunction(isAsync), true);
      if (!isAsync && this.eatKw("class")) return this.emitExport(this.parseClass(), true);
      return isAsync ? "__exports.default = async " : "__exports.default = ";
    }
    if (kw.value === "async" && this.eatKw("function"))
      return this.emitExport(this.parseFunction(true), false);
    if (kw.value === "function") return this.emitExport(this.parseFunction(false), false);
    if (kw.value === "class") return this.emitExport(this.parseClass(), false);
    if (kw.value === "enum" || (kw.value === "const" && this.eatKw("enum"))) {
      return this.emitExport(this.parseEnum(), false);
    }
    if (kw.value === "const" || kw.value === "let" || kw.value === "var") {
      this.usedExports = true;
      const decl = this.parseVarDecl(kw.value);
      const assigns = decl.names.map((n) => `__exports.${n} = ${n};`).join(" ");
      return assigns ? `${decl.code}\n${assigns}` : decl.code;
    }
    return "";
  }

  // --- TypeScript Type Stripping ---

  private looksLikeTypeAlias(afterPos: number): boolean {
    const p1 = scanNonTrivia(this.src, afterPos);
    if (p1.hadNewline) return false;
    const name = this.readIdentAt(p1.index);
    if (!name) return false;
    let p2 = scanNonTrivia(this.src, name.end).index;
    if (this.src[p2] === "<") {
      const end = this.scanTypeAngle(p2);
      if (end === null) return false;
      p2 = scanNonTrivia(this.src, end).index;
    }
    return this.src[p2] === "=" && this.src[p2 + 1] !== "=" && this.src[p2 + 1] !== ">";
  }

  private skipInterface(): void {
    this.readIdent();
    this.skipOptionalAngle();
    while (this.pos < this.len && this.src[this.pos] !== "{") {
      const sk = skipCommentOrStringAt(this.src, this.pos);
      if (sk !== null && sk > this.pos) this.pos = sk;
      else if (this.src[this.pos] === "<") this.skipBalanced("<", ">");
      else this.pos += 1;
    }
    if (this.src[this.pos] === "{") this.skipBalanced("{", "}");
    this.consumeSemi();
  }

  private skipTypeAlias(): void {
    this.readIdent();
    this.skipOptionalAngle();
    if (this.eatChar("=")) this.skipTypeExpr({ stopAtStmtEnd: true });
    this.consumeSemi();
  }

  private skipAmbient(): void {
    if (this.eatKw("interface")) return this.skipInterface();
    if (this.eatKw("type")) return this.skipTypeAlias();
    let depth = 0;
    while (this.pos < this.len) {
      const sk = skipCommentOrStringAt(this.src, this.pos);
      if (sk !== null && sk > this.pos) {
        this.pos = sk;
        continue;
      }
      const ch = this.src[this.pos]!;
      if (ch === "{") {
        this.skipBalanced("{", "}");
        if (depth === 0) return this.consumeSemi();
        continue;
      }
      if ("([".includes(ch)) depth += 1;
      else if (")]".includes(ch)) depth = Math.max(0, depth - 1);
      else if (depth === 0 && (ch === ";" || ch === "\n")) {
        if (ch === ";") this.pos += 1;
        return;
      }
      this.pos += 1;
    }
  }

  private parseEnum(): { name: string; code: string } {
    const name = this.readIdent() ?? "";
    if (!this.eatChar("{")) return { name, code: "" };
    const entries: string[] = [];
    let nextNum = 0;
    while (this.pos < this.len && !this.eatChar("}")) {
      this.skipTrivia();
      const key =
        this.src[this.pos] === '"' || this.src[this.pos] === "'"
          ? this.scanString()
          : (this.readIdent() ?? "");
      if (!key) {
        this.pos += 1;
        continue;
      }
      if (this.eatChar("=")) {
        const val = this.transformExprUntil(new Set([",", "}"]), false).trim();
        if (Number.isInteger(Number(val))) nextNum = Number(val) + 1;
        entries.push(`${key}: ${val}`);
      } else {
        entries.push(`${key}: ${String(nextNum++)}`);
      }
      this.eatChar(",");
    }
    this.consumeSemi();
    return { name, code: `const ${name} = { ${entries.join(", ")} };` };
  }

  private skipTypeExpr(
    opts: {
      readonly stopAtStmtEnd?: boolean;
      readonly stopAtEq?: boolean;
      readonly stopAtArrow?: boolean;
      readonly stopAtComma?: boolean;
      readonly stopAtBrace?: boolean;
    } = {},
  ): void {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let angle = 0;
    let cont = true;

    while (this.pos < this.len) {
      const ws = this.skipTrivia();
      if (this.pos >= this.len) break;
      const ch = this.src[this.pos]!;
      const top = paren === 0 && bracket === 0 && brace === 0 && angle === 0;

      if (top) {
        const two = this.src.slice(this.pos, this.pos + 2);
        if (
          ";)]}".includes(ch) ||
          (opts.stopAtComma && ch === ",") ||
          (opts.stopAtBrace && ch === "{" && !cont)
        )
          break;
        if ((opts.stopAtEq && ch === "=" && two !== "=>") || (opts.stopAtArrow && two === "=>"))
          break;
        if (
          ws.hadNewline &&
          !cont &&
          !((ch === "|" && two !== "||") || (ch === "&" && two !== "&&") || "?:".includes(ch))
        )
          break;
        if (TYPE_STOP_OPS_2.has(two) || "+*/%".includes(ch)) break;
        if (!cont && isIdentStart(ch) && !TS_TYPE_CONT_KW.has(this.readIdentAt(this.pos)!.value))
          break;
      }

      const sk = skipCommentOrStringAt(this.src, this.pos);
      if (sk !== null && sk > this.pos) {
        this.pos = sk;
        cont = false;
      } else if (ch === "(") {
        paren += 1;
        this.pos += 1;
        cont = true;
      } else if (ch === ")") {
        paren = Math.max(0, paren - 1);
        this.pos += 1;
        if (paren === 0 && bracket === 0 && brace === 0 && angle === 0 && !opts.stopAtArrow) {
          const after = scanNonTrivia(this.src, this.pos).index;
          if (this.src.startsWith("=>", after)) {
            this.pos = after + 2;
            cont = true;
            continue;
          }
        }
        cont = false;
      } else if ("[{<".includes(ch)) {
        if (ch === "[") bracket += 1;
        else if (ch === "{") brace += 1;
        else angle += 1;
        this.pos += 1;
        cont = true;
      } else if ("]}>".includes(ch)) {
        if (ch === ">" && angle === 0) break;
        if (ch === "]") bracket = Math.max(0, bracket - 1);
        else if (ch === "}") brace = Math.max(0, brace - 1);
        else angle -= 1;
        this.pos += 1;
        cont = false;
      } else if (this.src.startsWith("=>", this.pos)) {
        this.pos += 2;
        cont = true;
      } else if ("|&?:.,-".includes(ch)) {
        if (top && (("?:".includes(ch) && !opts.stopAtStmtEnd) || ch === ",")) break;
        this.pos += 1;
        cont = true;
      } else if (isIdentStart(ch)) {
        const w = this.readIdentAt(this.pos)!;
        this.pos = w.end;
        cont = TS_TYPE_CONT_KW.has(w.value);
      } else if (isDigit(ch)) {
        this.scanNumber();
        cont = false;
      } else {
        this.pos += 1;
        cont = false;
      }
    }
  }

  private skipBalanced(open: string, close: string): void {
    const end = this.findMatching(this.pos, open, close);
    if (end !== null) this.pos = end + 1;
  }

  private findMatching(start: number, open: string, close: string): number | null {
    if (this.src[start] !== open) return null;
    let i = start;
    let depth = 0;
    while (i < this.len) {
      const sk = skipCommentOrStringAt(this.src, i);
      if (sk !== null && sk > i) {
        i = sk;
        continue;
      }
      if (this.src[i] === open) depth += 1;
      else if (this.src[i] === close && (depth -= 1) === 0) return i;
      i += 1;
    }
    return null;
  }

  private consumeSemi(): void {
    const next = scanNonTrivia(this.src, this.pos);
    if (!next.hadNewline && this.src[next.index] === ";") this.pos = next.index + 1;
  }

  private tryMatchGenericArrow(start: number): number | null {
    const first = this.readIdentAt(scanNonTrivia(this.src, start + 1).index);
    if (!first) return null;
    const afterFirst = scanNonTrivia(this.src, first.end).index;
    if (
      !",=".includes(this.src[afterFirst] ?? "\0") &&
      this.readIdentAt(afterFirst)?.value !== "extends"
    )
      return null;
    const end = this.scanTypeAngle(start);
    if (end === null) return null;
    const after = scanNonTrivia(this.src, end).index;
    return this.src[after] === "(" && this.tryMatchParenFollowedBy(after, "=>") !== null
      ? end
      : null;
  }

  private scanTypeAngle(start: number): number | null {
    if (this.src[start] !== "<") return null;
    let i = start + 1;
    let angle = 1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    while (i < this.len && angle > 0) {
      const ch = this.src[i]!;
      if (isWs(ch)) {
        i += 1;
        continue;
      }
      const sk = skipCommentOrStringAt(this.src, i, true);
      if (sk === -1) return null;
      if (sk !== null && sk > i) {
        i = sk;
        continue;
      }
      if (ch === "=" && this.src[i + 1] === ">") {
        i += 2;
        continue;
      }
      if (BAD_TYPE_OPS.has(this.src.slice(i, i + 3)) || BAD_TYPE_OPS.has(this.src.slice(i, i + 2)))
        return null;
      if (ch === ";" && brace === 0) return null;
      if (ch === "(") paren += 1;
      else if (ch === ")" && (paren -= 1) < 0) return null;
      else if (ch === "[") bracket += 1;
      else if (ch === "]" && (bracket -= 1) < 0) return null;
      else if (ch === "{") brace += 1;
      else if (ch === "}" && (brace -= 1) < 0) return null;
      else if (ch === "<") angle += 1;
      else if (ch === ">") angle -= 1;
      i += 1;
    }
    return angle === 0 && paren === 0 && bracket === 0 && brace === 0 ? i : null;
  }

  // --- Declarations ---

  private parseVarDecl(kw: string): { code: string; names: string[] } {
    const names: string[] = [];
    const parts: string[] = [];
    while (this.pos < this.len) {
      const target = this.parseBinding(names);
      if (!target) break;
      this.skipTrivia();
      if (this.src[this.pos] === "!" && this.src[this.pos + 1] !== "=") this.pos += 1;
      if (this.eatChar(":"))
        this.skipTypeExpr({ stopAtEq: true, stopAtComma: true, stopAtStmtEnd: true });
      this.skipTrivia();
      if (this.src[this.pos] === "=" && this.src[this.pos + 1] !== "=") {
        this.pos += 1;
        parts.push(
          `${target} = ${this.transformExprUntil(new Set([",", ";", ")", "}"]), true).trim()}`,
        );
      } else parts.push(target);
      const afterInitPos = this.pos;
      if (this.eatChar(",")) continue;
      if (this.eatChar(";")) return { code: `${kw} ${parts.join(", ")};`, names };
      this.pos = afterInitPos;
      break;
    }
    return { code: `${kw} ${parts.join(", ")}`, names };
  }

  private parseBinding(names: string[]): string {
    this.skipTrivia();
    const ch = this.src[this.pos];
    if (ch === "{" || ch === "[") {
      const close = ch === "{" ? "}" : "]";
      this.pos += 1;
      const items: string[] = [];
      while (this.pos < this.len && !this.eatChar(close)) {
        if (ch === "[" && this.eatChar(",")) {
          items.push("");
          continue;
        }
        let entry: string;
        if (this.src.startsWith("...", this.pos)) {
          this.pos += 3;
          entry = `...${this.parseBinding(names)}`;
        } else if (ch === "[") {
          entry = this.parseBinding(names);
        } else {
          let key: string;
          if (this.src[this.pos] === "[") {
            this.pos += 1;
            key = `[${this.transformEmbedded("]")}]`;
            if (this.src[this.pos] === "]") this.pos += 1;
          } else if (this.src[this.pos] === '"' || this.src[this.pos] === "'") {
            key = this.scanString();
          } else {
            const id = this.readIdent();
            if (!id) {
              this.pos += 1;
              continue;
            }
            key = id;
          }
          entry = this.eatChar(":")
            ? `${key}: ${this.parseBinding(names)}`
            : (VALID_JS_IDENT_RE.test(key) && names.push(key), key);
        }
        if (this.eatChar("="))
          entry += ` = ${this.transformExprUntil(new Set([",", close]), false).trim()}`;
        items.push(entry);
        this.eatChar(",");
      }
      return ch === "{" ? `{ ${items.join(", ")} }` : `[${items.join(", ")}]`;
    }
    const id = this.readIdent();
    if (id) names.push(id);
    return id ?? "";
  }

  private parseFunction(isAsync: boolean): { name: string | null; code: string } {
    const star = this.eatChar("*") ? "*" : "";
    const name = this.readIdent();
    this.skipOptionalAngle();
    const params = this.src[this.pos] === "(" ? this.parseParamList() : "()";
    if (this.isTs && this.eatChar(":"))
      this.skipTypeExpr({ stopAtBrace: true, stopAtStmtEnd: true });
    if (!this.eatChar("{")) {
      this.consumeSemi();
      return { name: null, code: "" };
    }
    const body = this.transformEmbedded("}");
    if (this.src[this.pos] === "}") this.pos += 1;
    return {
      name,
      code: `${isAsync ? "async " : ""}function${star}${name ? ` ${name}` : ""}${params} {${body}}`,
    };
  }

  private parseParamList(): string {
    if (!this.eatChar("(")) return "()";
    const params: string[] = [];
    while (this.pos < this.len && !this.eatChar(")")) {
      if (this.isTs) {
        while (true) {
          const mod = this.readIdentAt(this.pos);
          if (!mod || !TS_MODIFIERS.has(mod.value)) break;
          const after = scanNonTrivia(this.src, mod.end).index;
          if (",):=?".includes(this.src[after] ?? "\0")) break;
          this.pos = after;
        }
      }
      const isRest = this.src.startsWith("...", this.pos);
      if (isRest) this.pos += 3;
      const binding = this.parseBinding([]);
      if (!binding) {
        this.pos += 1;
        continue;
      }
      if (this.isTs) this.eatChar("?");
      if (this.isTs && this.eatChar(":")) this.skipTypeExpr({ stopAtEq: true, stopAtComma: true });
      let p = `${isRest ? "..." : ""}${binding}`;
      if (this.eatChar("="))
        p += ` = ${this.transformExprUntil(new Set([",", ")"]), false).trim()}`;
      if (!(params.length === 0 && !isRest && binding === "this")) params.push(p);
      this.eatChar(",");
    }
    return `(${params.join(", ")})`;
  }

  private tryMatchParenFollowedBy(openPos: number, target: "=>" | "{"): number | null {
    const close = this.findMatching(openPos, "(", ")");
    if (close === null) return null;
    const after = scanNonTrivia(this.src, close + 1);
    const matchAt = (p: { index: number; hadNewline: boolean }) =>
      target === "=>"
        ? !p.hadNewline && this.src.startsWith("=>", p.index)
        : this.src[p.index] === "{";
    if (matchAt(after)) return after.index;
    if (this.src[after.index] === ":") {
      const saved = this.pos;
      this.pos = after.index + 1;
      this.skipTypeExpr(
        target === "=>" ? { stopAtArrow: true } : { stopAtBrace: true, stopAtStmtEnd: true },
      );
      const afterT = scanNonTrivia(this.src, this.pos);
      this.pos = saved;
      if (matchAt(afterT)) return afterT.index;
    }
    return null;
  }

  private parseClass(): { name: string | null; code: string } {
    this.skipTrivia();
    const id = this.readIdentAt(this.pos);
    const name =
      id && id.value !== "extends" && id.value !== "implements"
        ? ((this.pos = id.end), id.value)
        : null;
    this.skipOptionalAngle();
    let ext = "";
    if (this.eatKw("extends")) {
      this.skipTrivia();
      const parts: string[] = [];
      while (this.pos < this.len && this.src[this.pos] !== "{") {
        if (this.readIdentAt(this.pos)?.value === "implements") break;
        if (this.isTs && this.src[this.pos] === "<") {
          const g = this.scanTypeAngle(this.pos);
          if (g !== null) {
            this.pos = g;
            this.skipTrivia();
            continue;
          }
        }
        parts.push(this.src[this.pos++]!);
      }
      ext = ` extends ${parts.join("").trim()}`;
    }
    if (this.eatKw("implements")) {
      while (this.pos < this.len && this.src[this.pos] !== "{") {
        if (this.src[this.pos] === "<") this.skipBalanced("<", ">");
        else this.pos += 1;
      }
    }
    return {
      name,
      code: `class${name ? ` ${name}` : ""}${ext} ${this.src[this.pos] === "{" ? this.parseClassBody() : "{}"}`,
    };
  }

  private parseClassBody(): string {
    this.pos += 1;
    const out: string[] = [];
    while (this.pos < this.len) {
      const ws = this.skipTrivia();
      if (ws.text) out.push(ws.text);
      if (this.pos >= this.len || this.src[this.pos] === "}") {
        if (this.src[this.pos] === "}") this.pos += 1;
        break;
      }
      if (this.src[this.pos] === ";") {
        this.pos += 1;
        continue;
      }
      const prefixes: string[] = [];
      let isDeclare = false;
      while (true) {
        const mod = this.readIdentAt(this.pos);
        if (!mod) break;
        const after = scanNonTrivia(this.src, mod.end).index;
        if ("(:=;?".includes(this.src[after] ?? "\0")) break;
        if (CLASS_PREFIX_KW.has(mod.value)) prefixes.push(mod.value);
        else if (this.isTs && TS_MODIFIERS.has(mod.value)) isDeclare ||= mod.value === "declare";
        else break;
        this.pos = after;
      }
      let mName = this.eatChar("*") ? "*" : "";
      this.skipTrivia();
      if (this.src[this.pos] === "[") {
        this.pos += 1;
        mName += `[${this.transformEmbedded("]")}]`;
        if (this.src[this.pos] === "]") this.pos += 1;
      } else if (this.src[this.pos] === "#") {
        this.pos += 1;
        mName += `#${this.readIdent() ?? ""}`;
      } else if (this.src[this.pos] === '"' || this.src[this.pos] === "'") {
        mName += this.scanString();
      } else {
        const id = this.readIdent();
        if (!id) {
          out.push(this.src[this.pos++]!);
          continue;
        }
        mName += id;
      }
      this.skipOptionalAngle();
      const pfx = prefixes.length > 0 ? `${prefixes.join(" ")} ` : "";
      if (this.src[this.pos] === "(") {
        const params = this.parseParamList();
        if (this.isTs && this.eatChar(":"))
          this.skipTypeExpr({ stopAtBrace: true, stopAtStmtEnd: true });
        if (this.eatChar("{")) {
          const body = this.transformEmbedded("}");
          if (this.src[this.pos] === "}") this.pos += 1;
          out.push(`${pfx}${mName}${params} {${body}}`);
        } else this.consumeSemi();
        continue;
      }
      if (this.isTs) {
        if (!this.eatChar("?")) this.eatChar("!");
        if (this.eatChar(":")) this.skipTypeExpr({ stopAtEq: true, stopAtStmtEnd: true });
      }
      if (this.eatChar("=")) {
        const init = this.transformExprUntil(new Set([";", "}"]), true).trim();
        this.consumeSemi();
        if (!isDeclare) out.push(`${pfx}${mName} = ${init};`);
      } else this.consumeSemi();
    }
    return `{${out.join("")}}`;
  }
}

export function transpileJsxToJs(source: string, filename?: string): TranspileJsxResult {
  return new JsxTsxTranspiler(source, filename).run();
}
