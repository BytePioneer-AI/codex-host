/**
 * Browser-safe JSX/TSX/TS -> ES2020 CommonJS transpiler powered by Sucrase for offline Web Artifacts.
 *
 * Shared by the client-side sandbox (`apps/web-ui`) and server-side public sharing (`packages/web-server`).
 * Preserves modern ES2020+ syntax (`disableESTransforms: true`), uses React's automatic JSX runtime,
 * prunes TypeScript type-only imports, and binds `require`/`exports`/`module` to the sandbox factory
 * parameters `(__require, __exports, __module)`.
 */
import { transform, type Transform } from "sucrase";
import { hasInlineJsxScript, isReactWebEntryPath } from "./artifact-jsx-detect.js";
import { renameReservedCjsTopLevelBindings } from "./artifact-jsx-scope.js";

export { hasInlineJsxScript, isReactWebEntryPath };

export interface TranspileJsxResult {
  readonly code: string;
  readonly imports: readonly string[];
}

const TS_ONLY_EXT_RE = /\.(?:ts|mts|cts)$/iu;
const JS_JSX_EXT_RE = /\.(?:jsx|js|mjs|cjs)$/iu;
const SYNTHETIC_JSX_RUNTIME_PREFIX_RE =
  /^"use strict";\s*var\s+_jsxruntime\d*\s*=\s*require\("react\/jsx-runtime"\);/u;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "await",
  "yield",
]);

function selectTransforms(filename?: string): Transform[] {
  const clean = (filename ?? "").split(/[?#]/u)[0]?.trim() ?? "";
  if (clean.length > 0 && TS_ONLY_EXT_RE.test(clean)) {
    return ["typescript", "imports"];
  }
  if (clean.length > 0 && JS_JSX_EXT_RE.test(clean)) {
    return ["jsx", "imports"];
  }
  return ["typescript", "jsx", "imports"];
}

function isIdentStart(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 0x80
  );
}

function isIdentPart(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || isIdentStart(ch);
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function scanNumericLiteralEnd(code: string, start: number): number {
  let i = start;
  const len = code.length;
  if (code[i] === "0" && i + 1 < len) {
    const prefix = code[i + 1]!;
    if (prefix === "x" || prefix === "X") {
      i += 2;
      while (i < len && /[0-9a-fA-F_]/u.test(code[i]!)) i += 1;
      if (code[i] === "n") i += 1;
      return i;
    }
    if (prefix === "b" || prefix === "B") {
      i += 2;
      while (i < len && /[01_]/u.test(code[i]!)) i += 1;
      if (code[i] === "n") i += 1;
      return i;
    }
    if (prefix === "o" || prefix === "O") {
      i += 2;
      while (i < len && /[0-7_]/u.test(code[i]!)) i += 1;
      if (code[i] === "n") i += 1;
      return i;
    }
  }
  while (i < len && (isAsciiDigit(code[i]) || code[i] === "_")) i += 1;
  if (code[i] === "." && !isIdentStart(code[i + 1]) && code[i + 1] !== ".") {
    i += 1;
    while (i < len && (isAsciiDigit(code[i]) || code[i] === "_")) i += 1;
  }
  if (code[i] === "e" || code[i] === "E") {
    let j = i + 1;
    if (code[j] === "+" || code[j] === "-") j += 1;
    if (isAsciiDigit(code[j])) {
      i = j;
      while (i < len && (isAsciiDigit(code[i]) || code[i] === "_")) i += 1;
    }
  }
  if (code[i] === "n") i += 1;
  return i;
}

function decodeJsStringLiteral(raw: string): string {
  const quote = raw[0];
  const inner = raw.slice(1, -1);
  if (quote === '"') {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return inner;
    }
  }
  return inner.replace(/\\(.)/gu, (_match, escaped: string) => {
    switch (escaped) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "\\":
        return "\\";
      case "'":
        return "'";
      case '"':
        return '"';
      default:
        return escaped;
    }
  });
}

function skipWsAndComments(code: string, from: number): number {
  let i = from;
  const len = code.length;
  while (i < len) {
    const ch = code[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
    } else if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i += 1;
    } else if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      if (i < len) i += 2;
    } else {
      break;
    }
  }
  return i;
}

function scanQuotedStringEnd(code: string, start: number): number {
  const quote = code[start]!;
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\\") {
      i += 2;
    } else if (ch === quote) {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return i;
}

function scanRegexEnd(code: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\\") {
      i += 2;
    } else if (ch === "[") {
      inClass = true;
      i += 1;
    } else if (ch === "]") {
      inClass = false;
      i += 1;
    } else if (ch === "/" && !inClass) {
      i += 1;
      while (i < code.length && /[a-z]/iu.test(code[i]!)) i += 1;
      return i;
    } else if (ch === "\n" || ch === "\r") {
      return start + 1;
    } else {
      i += 1;
    }
  }
  return i;
}

/**
 * Extract static `require("...")` / `require('...')` module specifiers from transpiled JS while
 * ignoring comments, string literals, template text, regex literals, and property accesses.
 */
function extractRequireSpecifiers(code: string, startOffset: number): string[] {
  const imports: string[] = [];
  const seen = new Set<string>();
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let i = startOffset;
  const len = code.length;
  let prevKind: "start" | "ident" | "keyword" | "literal" | "punct" = "start";
  let prevValue = "";

  const canRegexFollow = (): boolean =>
    prevKind === "start" ||
    prevKind === "keyword" ||
    (prevKind === "punct" &&
      prevValue !== ")" &&
      prevValue !== "]" &&
      prevValue !== "+++" &&
      prevValue !== "--");

  while (i < len) {
    const ch = code[i]!;

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      if (i < len) i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(code, i);
      prevKind = "literal";
      prevValue = "";
      continue;
    }
    if (ch === "`") {
      i += 1;
      while (i < len) {
        const tc = code[i]!;
        if (tc === "\\") {
          i += 2;
        } else if (tc === "`") {
          i += 1;
          break;
        } else if (tc === "$" && code[i + 1] === "{") {
          i += 2;
          braceDepth += 1;
          templateBraceDepths.push(braceDepth);
          prevKind = "punct";
          prevValue = "{";
          break;
        } else {
          i += 1;
        }
      }
      if (templateBraceDepths[templateBraceDepths.length - 1] !== braceDepth) {
        prevKind = "literal";
        prevValue = "";
      }
      continue;
    }
    if (ch === "/" && canRegexFollow()) {
      i = scanRegexEnd(code, i);
      prevKind = "literal";
      prevValue = "";
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      prevKind = "punct";
      prevValue = "{";
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        braceDepth -= 1;
        i += 1;
        while (i < len) {
          const tc = code[i]!;
          if (tc === "\\") {
            i += 2;
          } else if (tc === "`") {
            i += 1;
            prevKind = "literal";
            prevValue = "";
            break;
          } else if (tc === "$" && code[i + 1] === "{") {
            i += 2;
            braceDepth += 1;
            templateBraceDepths.push(braceDepth);
            prevKind = "punct";
            prevValue = "{";
            break;
          } else {
            i += 1;
          }
        }
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      prevKind = "punct";
      prevValue = "}";
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(code[i])) i += 1;
      const word = code.slice(start, i);
      const isPropertyAccess = prevKind === "punct" && (prevValue === "." || prevValue === "?.");

      if (word === "require" && !isPropertyAccess) {
        const openIdx = skipWsAndComments(code, i);
        if (code[openIdx] === "(") {
          const argStart = skipWsAndComments(code, openIdx + 1);
          const argQuote = code[argStart];
          if (argQuote === '"' || argQuote === "'") {
            const argEnd = scanQuotedStringEnd(code, argStart);
            const closeIdx = skipWsAndComments(code, argEnd);
            if (code[closeIdx] === ")") {
              const specifier = decodeJsStringLiteral(code.slice(argStart, argEnd));
              if (!seen.has(specifier)) {
                seen.add(specifier);
                imports.push(specifier);
              }
              i = closeIdx + 1;
              prevKind = "punct";
              prevValue = ")";
              continue;
            }
          }
        }
      }

      prevKind = REGEX_PRECEDING_KEYWORDS.has(word) ? "keyword" : "ident";
      prevValue = word;
      continue;
    }

    if (isAsciiDigit(ch) || (ch === "." && isAsciiDigit(code[i + 1]))) {
      i = scanNumericLiteralEnd(code, i);
      prevKind = "literal";
      prevValue = "";
      continue;
    }

    if (ch === "?" && code[i + 1] === ".") {
      prevKind = "punct";
      prevValue = "?.";
      i += 2;
      continue;
    }
    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      prevKind = "punct";
      prevValue = ch === "+" ? "+++" : "--";
      i += 2;
      continue;
    }

    prevKind = "punct";
    prevValue = ch;
    i += 1;
  }

  return imports;
}

export function transpileJsxToJs(source: string, filename?: string): TranspileJsxResult {
  const transforms = selectTransforms(filename);
  const preparedSource = renameReservedCjsTopLevelBindings(source, {
    isJsx: transforms.includes("jsx"),
    isTs: transforms.includes("typescript"),
  });
  const { code: rawCode } = transform(preparedSource, {
    transforms,
    jsxRuntime: "automatic",
    production: true,
    disableESTransforms: true,
    ...(filename !== undefined && filename.length > 0 ? { filePath: filename } : {}),
  });

  const syntheticPrefix = SYNTHETIC_JSX_RUNTIME_PREFIX_RE.exec(rawCode);
  const scanOffset = syntheticPrefix !== null ? syntheticPrefix[0].length : 0;
  const imports = extractRequireSpecifiers(rawCode, scanOffset);

  const body = rawCode.startsWith('"use strict";')
    ? rawCode.slice('"use strict";'.length)
    : rawCode;
  const code = `"use strict";\nvar require = __require, exports = __exports, module = __module;\n${body}`;

  return { code, imports };
}
