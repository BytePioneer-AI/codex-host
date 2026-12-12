import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";

const MAX_DEPTH = 5;
const MAX_LINE_LENGTH = 4_096;
const MAX_FIELD_LENGTH = 400;
const MAX_BUFFER_BYTES = 64 * 1024;
const DETAIL_KEYS = [
  "phase",
  "stage",
  "kind",
  "code",
  "exitCode",
  "signal",
  "killed",
  "stderr",
  "diagnostic",
];
const CREDENTIAL_KIND = String.raw`(?:api[-_]?key|(?:(?:access|auth|refresh)[-_]?)?token|password|secret|authorization|auth|credentials?)`;
const CREDENTIAL_NAME = String.raw`(?:[\w-]*[-_])?${CREDENTIAL_KIND}`;
const CREDENTIAL_SCHEME = String.raw`(?:(?:Bearer|Basic|Token)\s+)?`;
const QUOTED_CREDENTIAL_VALUE = String.raw`(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`;
// Keep bracketed header/JSON arrays (e.g. Authorization: ["Bearer ..."]) single-level outside
// quotes so an unclosed `[` stops at the next `[` instead of rescanning or swallowing later logs.
const ARRAY_CREDENTIAL_VALUE = String.raw`\[(?:${QUOTED_CREDENTIAL_VALUE}|\\.|[^\[\]"'\\])*\]`;
const SPANNED_CREDENTIAL_VALUE = String.raw`(?:${QUOTED_CREDENTIAL_VALUE}|${ARRAY_CREDENTIAL_VALUE})`;
const CREDENTIAL_VALUE = String.raw`${CREDENTIAL_SCHEME}(?:${SPANNED_CREDENTIAL_VALUE}|[^\s,;]+)`;
// Try the unbounded name and scheme patterns only at the start of a token.
const FLAG_ARGUMENT = String.raw`(?=[\w-]*--)[\w-]*[-_]${CREDENTIAL_KIND}(?:=|\s+)`;
const CREDENTIAL_ASSIGNMENT = String.raw`((?<![\w-])(?:${FLAG_ARGUMENT}|${CREDENTIAL_NAME}\s*[:=]\s*)|["']${CREDENTIAL_NAME}["']\s*:\s*)`;
const CREDENTIAL_ARGUMENT = String.raw`${CREDENTIAL_ASSIGNMENT}${CREDENTIAL_VALUE}`;
const SENSITIVE_ARGUMENT = new RegExp(CREDENTIAL_ARGUMENT, "giu");
const SPANNED_SENSITIVE_ARGUMENT = new RegExp(
  `${CREDENTIAL_ASSIGNMENT}${CREDENTIAL_SCHEME}${SPANNED_CREDENTIAL_VALUE}`,
  "giu",
);
// Consume punctuation before the first possible scheme while keeping credential assignments first.
const URL_SCHEME = String.raw`(?<![a-z\d+.-])(?:[+\d.-]|(?<=\w)[a-z])*(\b(?!${CREDENTIAL_NAME}:)[a-z][a-z\d+.-]*://)`;
const DIAGNOSTIC_TOKEN = new RegExp(`${CREDENTIAL_ARGUMENT}|${URL_SCHEME}`, "giu");
const URL_ADJACENT_ASSIGNMENT = new RegExp(CREDENTIAL_ASSIGNMENT, "iuy");
const URL_ADJACENT_SCHEME = /(?:Bearer|Basic|Token)\s+/iuy;
const URL_ADJACENT_URL = new RegExp(URL_SCHEME, "iuy");
const URL_QUOTES = new Set(["'", '"', "`"]);
const URL_HOST_START = /[^/?#@\s<>'"`(),;:]/u;
const QUOTE_END_FOLLOWERS = new Set([",", ";", ")", "]", "}"]);
// Ends a value the scan hid so the plain-text passes keep the URL text that follows it. Sanitized
// text cannot contain a tab, and it is removed before the URL leaves the scan.
const HIDDEN_VALUE = "[redacted]\t";
// Locates the next URL scheme after a hidden quoted value.
const URL_NEXT_SCHEME = new RegExp(URL_SCHEME, "giu");

function redactUrlParameters(parameters: string): string {
  return parameters.replace(/(^[?#]|&)([^&]*)/gu, (_, separator: string, parameter: string) => {
    const name = /^[\w.-]+=/u.exec(parameter)?.[0] ?? "";
    return `${separator}${name}[redacted]`;
  });
}

function redactPlainText(text: string): string {
  return sanitizeDiagnosticTail(text.replace(SENSITIVE_ARGUMENT, "$1[redacted]"));
}

function redactUrl(url: string, redactAuthority = false): string {
  return url.replace(
    /^([a-z][a-z\d+.-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/iu,
    (_, scheme: string, authority: string, path: string, query = "", fragment = "") => {
      const host = redactAuthority
        ? "[redacted]"
        : redactPlainText(authority.slice(authority.lastIndexOf("@") + 1));
      return (
        scheme +
        host +
        redactPlainText(path) +
        redactUrlParameters(query) +
        redactUrlParameters(fragment)
      );
    },
  );
}

interface WrappedUserinfo {
  readonly end: number;
  readonly redactAuthority: boolean;
}

function findWrappedUserinfoEnd(
  text: string,
  authorityStart: number,
  closingQuote: string | undefined,
): WrappedUserinfo {
  let atEnd = -1;
  let firstQuote = -1;
  let colonSeen = false;
  let hasNonPortColon = false;
  const isBracketedHost = text[authorityStart] === "[";
  for (let i = authorityStart; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/\s/u.test(ch) || ch === "/" || ch === "?" || ch === "#" || ch === "<" || ch === ">") {
      break;
    }
    if (ch === closingQuote) {
      const next = text[i + 1];
      if (next === undefined) break;
      const isColonObjectOrQuote = next === ":" && /[\s'"`{[]/u.test(text[i + 2] ?? "");
      if (atEnd !== -1 && (QUOTE_END_FOLLOWERS.has(next) || isColonObjectOrQuote)) {
        break;
      }
      if (firstQuote === -1) firstQuote = i;
    } else if (ch === "@" && i + 1 < text.length && URL_HOST_START.test(text[i + 1]!)) {
      atEnd = i + 1;
    } else if (firstQuote === -1 && !isBracketedHost) {
      if (ch === ":") {
        colonSeen = true;
      } else if (colonSeen && (ch < "0" || ch > "9")) {
        hasNonPortColon = true;
      }
    }
  }
  if (atEnd === -1) return { end: authorityStart, redactAuthority: hasNonPortColon };
  if (firstQuote !== -1) {
    SENSITIVE_ARGUMENT.lastIndex = 0;
    const match = SENSITIVE_ARGUMENT.exec(text.slice(firstQuote, atEnd));
    if (match) {
      const limit = firstQuote + match.index;
      const boundary = text.lastIndexOf("@", limit - 1);
      if (
        boundary >= authorityStart &&
        boundary + 1 < limit &&
        URL_HOST_START.test(text[boundary + 1]!)
      ) {
        return { end: boundary + 1, redactAuthority: false };
      }
      return { end: authorityStart, redactAuthority: hasNonPortColon };
    }
  }
  return { end: atEnd, redactAuthority: false };
}

function scanUrlEnd(text: string, start: number, closingQuote: string | undefined): number {
  let end = start;
  while (end < text.length) {
    const ch = text[end]!;
    if (/\s/u.test(ch) || ch === "<" || ch === ">" || ch === closingQuote) break;
    end += 1;
  }
  return end;
}

// A quoted value spans the whitespace that ends the URL scan; the same URL resumes after it
// unless whitespace, a wrapper quote or bracket, or an angle bracket closes the URL.
function continuesAfterQuote(text: string, quotedEnd: number): boolean {
  const follower = text[quotedEnd];
  return follower !== undefined && !URL_QUOTES.has(follower) && !/[\s<>()[\]{}]/u.test(follower);
}

interface QuotedSpan {
  readonly start: number;
  readonly end: number;
}

function redactDiagnosticUrl(
  text: string,
  urlStart: number,
  authorityStart: number,
  quotedSpans: readonly QuotedSpan[],
  quotedIndex: number,
): { url: string; end: number } {
  const closingQuote = URL_QUOTES.has(text[urlStart - 1]!) ? text[urlStart - 1] : undefined;
  const userinfo = findWrappedUserinfoEnd(text, authorityStart, closingQuote);
  let end = scanUrlEnd(text, userinfo.end, closingQuote);
  let adjacentStart = -1;
  let inParameters = false;
  let offset = urlStart;
  let url = "";
  for (let i = userinfo.end; i < end; i += 1) {
    const separator = text[i]!;
    if (separator === "?" || separator === "#") {
      inParameters = true;
      adjacentStart = -1;
    }
    if (!",;?&#/".includes(separator)) continue;
    const start = i + 1;
    if (!inParameters && (separator === "," || separator === ";")) {
      URL_ADJACENT_URL.lastIndex = start;
      if (URL_ADJACENT_URL.test(text)) {
        end = i;
        break;
      }
    }
    URL_ADJACENT_ASSIGNMENT.lastIndex = start;
    const assignment = URL_ADJACENT_ASSIGNMENT.exec(text);
    if (!assignment) continue;
    const valueStart = start + assignment[0].length;
    if (valueStart >= text.length || /[\s,;]/u.test(text[valueStart]!)) continue;
    while (quotedSpans[quotedIndex] && quotedSpans[quotedIndex]!.end <= start) {
      quotedIndex += 1;
    }
    const quoted = quotedSpans[quotedIndex];
    const quotedEnd = quoted?.start === start ? quoted.end : undefined;
    URL_ADJACENT_SCHEME.lastIndex = valueStart;
    const hasScheme = URL_ADJACENT_SCHEME.test(text);
    const pathField = !inParameters && (separator === "," || separator === ";");
    const parameterField = inParameters && (separator === "," || separator === ";");
    const spansWhitespace = quotedEnd !== undefined && quotedEnd > end;
    // Keep the diagnostic boundary unless the URL continues into parameters or past the field.
    if (adjacentStart === -1 && (pathField || parameterField)) adjacentStart = i;
    // A `;`/`,` field inside the parameters ends the URL unless its quoted value is followed by
    // more of the URL. Values without a complete quoted span that start past the whitespace
    // boundary always end it.
    if (
      (parameterField && quotedEnd === undefined) ||
      (valueStart > end && quotedEnd === undefined) ||
      (hasScheme && quotedEnd === undefined)
    ) {
      if (adjacentStart === -1) adjacentStart = i;
      break;
    }
    if (quotedEnd !== undefined) {
      // Hide the quoted value before parsing URL components, so its punctuation cannot split
      // parameters and the text after its closing quote stays part of the URL.
      url += text.slice(offset, valueStart) + HIDDEN_VALUE;
      offset = quotedEnd;
      i = quotedEnd - 1;
      const resumes = continuesAfterQuote(text, quotedEnd);
      // The same URL resumes after the value unless a terminator closes it.
      if (parameterField && !resumes) break;
      if (spansWhitespace && resumes) end = scanUrlEnd(text, quotedEnd, closingQuote);
      // Another URL that follows the value in the path is a token of its own. A scheme inside
      // this URL's query or fragment stays part of it so that its value remains hidden, so the
      // search runs only while the scan is still in the path; once the query starts it can no
      // longer end the URL and skipping it keeps a run of parameters from rescanning the tail.
      if (!inParameters) {
        URL_NEXT_SCHEME.lastIndex = quotedEnd;
        const nextScheme = URL_NEXT_SCHEME.exec(text);
        if (
          nextScheme &&
          nextScheme.index < end &&
          !/[?#]/u.test(text.slice(quotedEnd, nextScheme.index))
        ) {
          end = nextScheme.index;
        }
      }
      if (parameterField) adjacentStart = -1;
    }
  }
  if (adjacentStart !== -1) {
    end = adjacentStart;
    url = "";
    offset = urlStart;
  } else {
    while (quotedSpans[quotedIndex] && quotedSpans[quotedIndex]!.end <= end) {
      quotedIndex += 1;
    }
    const quoted = quotedSpans[quotedIndex];
    if (quoted && quoted.start < end) end = quoted.end;
  }
  return {
    url: redactUrl(
      url + text.slice(offset, end),
      Boolean(closingQuote && userinfo.redactAuthority),
    ).replaceAll("\t", ""),
    end,
  };
}

function redactDiagnostic(text: string): string {
  const quotedSpans = Array.from(text.matchAll(SPANNED_SENSITIVE_ARGUMENT), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  let quotedIndex = 0;
  let redacted = "";
  let offset = 0;
  DIAGNOSTIC_TOKEN.lastIndex = 0;
  for (
    let match = DIAGNOSTIC_TOKEN.exec(text);
    match !== null;
    match = DIAGNOSTIC_TOKEN.exec(text)
  ) {
    const start = match.index;
    const [matched, argument, urlScheme] = match;
    if (urlScheme) {
      const authorityStart = start + matched.length;
      const urlStart = authorityStart - urlScheme.length;
      while (quotedSpans[quotedIndex] && quotedSpans[quotedIndex]!.end <= urlStart) {
        quotedIndex += 1;
      }
      const { url, end } = redactDiagnosticUrl(
        text,
        urlStart,
        authorityStart,
        quotedSpans,
        quotedIndex,
      );
      redacted += sanitizeDiagnosticTail(text.slice(offset, urlStart)) + url;
      offset = end;
      DIAGNOSTIC_TOKEN.lastIndex = end;
    } else {
      redacted += sanitizeDiagnosticTail(text.slice(offset, start));
      redacted += `${argument}[redacted]`;
      offset = start + matched.length;
    }
  }
  return redacted + sanitizeDiagnosticTail(text.slice(offset));
}

function diagnosticValue(value: unknown, maxLength = MAX_FIELD_LENGTH): string {
  const isBuffer = Buffer.isBuffer(value);
  if (isBuffer && value.length > MAX_BUFFER_BYTES) return "[diagnostic buffer exceeds 64 KiB]";
  const raw = isBuffer ? value.toString("utf8") : value;
  if (typeof raw !== "string") {
    return typeof raw === "number" || typeof raw === "boolean" ? String(raw) : "";
  }
  const redacted = redactDiagnostic(
    raw.replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "),
  );
  const normalized = redacted.replace(/\s+/gu, " ").trim();
  const text = isBuffer ? normalized.slice(-maxLength).trimStart() : normalized;
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

export function formatHostDiagnostic(error: unknown, context?: string): string {
  const seen = new WeakSet<object>();
  const prefix = context ? `${diagnosticValue(context)}: ` : "";
  let line = "";
  const append = (part: string): void => {
    const text = line ? ` | ${part}` : part;
    const remaining = MAX_LINE_LENGTH - line.length;
    if (remaining > 0) line += text.length <= remaining ? text : `${text.slice(0, remaining - 1)}…`;
  };

  const visit = (value: unknown, label: string, depth: number): void => {
    if (line.length >= MAX_LINE_LENGTH) return;
    if (depth > MAX_DEPTH) return append(`${label}[depth limit]`);
    if (typeof value !== "object" || value === null) {
      append(
        `${label}${diagnosticValue(value, depth === 0 ? MAX_LINE_LENGTH : MAX_FIELD_LENGTH) || (typeof value === "string" ? "[empty]" : typeof value)}`,
      );
      return;
    }
    if (seen.has(value)) return append(`${label}[already reported]`);
    seen.add(value);
    try {
      const details = value as Record<string, unknown>;
      append(
        `${label}${diagnosticValue(details.message) || diagnosticValue(details.name) || "[error object]"}`,
      );
      for (const key of DETAIL_KEYS) {
        const detail = diagnosticValue(details[key]);
        if (detail) append(`${key}=${detail}`);
      }
      if (details.cause !== undefined) visit(details.cause, "cause: ", depth + 1);
      if (value instanceof AggregateError && Array.isArray(details.errors)) {
        for (let i = 0; i < details.errors.length && line.length < MAX_LINE_LENGTH; i++) {
          visit(details.errors[i], `errors[${i}]: `, depth + 1);
        }
      }
    } catch {
      append(`${label}[could not read error details]`);
    }
  };

  visit(error, prefix, 0);
  return line;
}
