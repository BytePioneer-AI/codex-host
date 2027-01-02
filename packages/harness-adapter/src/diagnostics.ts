const DIAGNOSTIC_TAIL_MAX_LENGTH = 8_000;
// A JSON layer escapes both the delimiter and any backslashes inside the value.
// Only complete pairs of encoded backslashes can precede the closing delimiter.
const BACKSLASH_PAIR = String.raw`(?:\k<slashes>\\){2}`;
const DOUBLE_QUOTED_VALUE = String.raw`(?<quote>(?<slashes>\\*)")(?:\\.|[^"\\])*?(?<!\\)(?:${BACKSLASH_PAIR})*\k<quote>`;
export const ESCAPED_QUOTED_VALUE = String.raw`(?=\\)${DOUBLE_QUOTED_VALUE}`;
const SENSITIVE_VALUE_PATTERN = new RegExp(
  String.raw`((?:api[_-]?key|token|authorization|(?<!\bo)auth|oauth(?!:)|password|secret|cookie)"?\s*[:=]\s*)(?:${DOUBLE_QUOTED_VALUE}|"?[^\s,;"]+)`,
  "giu",
);
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const NODE_WARNING_PREFIX_PATTERN = /^\(node:\d+\)\s+/u;
const NODE_TRACE_WARNINGS_HINT_PATTERN = /^\(Use\s+`node\s+--trace-warnings/u;

/**
 * Drop ambient Node.js process warnings (e.g. `(node:1234) [UNDICI-EHPA]
 * Warning: ...` plus the matching `Use \`node --trace-warnings ...\` hint)
 * from captured process output. Runtime-injected environment switches such
 * as NODE_USE_ENV_PROXY make Node >= 22 emit these on stderr for every
 * child CLI, and they carry no diagnostic signal about the harness itself.
 */
export function filterAmbientNodeWarnings(output: string): string {
  return output
    .split("\n")
    .filter(
      (line) =>
        !NODE_WARNING_PREFIX_PATTERN.test(line) && !NODE_TRACE_WARNINGS_HINT_PATTERN.test(line),
    )
    .join("\n");
}

export function redactCredentialValues(value: string): string {
  return value
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(SENSITIVE_VALUE_PATTERN, "$1$<quote>[redacted]$<quote>");
}

export function sanitizeDiagnosticTail(value: string): string {
  const redacted = redactCredentialValues(value);
  return redacted.length <= DIAGNOSTIC_TAIL_MAX_LENGTH
    ? redacted
    : redacted.slice(-DIAGNOSTIC_TAIL_MAX_LENGTH);
}
