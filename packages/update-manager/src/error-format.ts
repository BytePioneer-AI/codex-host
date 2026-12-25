export const UPDATE_ERROR_MAX_LENGTH = 500;

const MAX_CAUSE_DEPTH = 4;
const MAX_AGGREGATE_ERRORS = 4;
const DIAGNOSTIC_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/u;
// Strips userinfo (`user:pass@` or `token@`) from URLs such as HTTP/SOCKS proxy endpoints.
const URL_USERINFO_PATTERN = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/?#"<>[\]\\]+@/gu;

export interface FormatUpdateErrorOptions {
  maxLength?: number;
  fallback?: string;
}

export function sanitizeUpdateErrorText(text: string): string {
  return text
    .replace(URL_USERINFO_PATTERN, "$1")
    .replace(/[\r\n]+/gu, " ")
    .trim();
}

function diagnosticCode(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("code" in value)) return null;
  const raw = (value as { code?: unknown }).code;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return DIAGNOSTIC_CODE_PATTERN.test(trimmed) ? trimmed : null;
}

function rawMessage(value: unknown): string {
  if (value instanceof Error) return sanitizeUpdateErrorText(value.message);
  if (typeof value === "string") return sanitizeUpdateErrorText(value);
  if (typeof value === "object" && value !== null && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string") return sanitizeUpdateErrorText(message);
  }
  if (value === null || value === undefined || typeof value === "object") return "";
  return sanitizeUpdateErrorText(String(value));
}

function aggregateItems(value: unknown): readonly unknown[] {
  if (typeof value !== "object" || value === null || !("errors" in value)) return [];
  const errors = (value as { errors?: unknown }).errors;
  return Array.isArray(errors) ? errors : [];
}

function causeOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("cause" in value)) return undefined;
  return (value as { cause?: unknown }).cause;
}

function formatNodeLabel(message: string, code: string | null, codeFirst: boolean): string {
  if (!code) return message;
  if (!message) return code;
  if (message.includes(code)) return message;
  return codeFirst ? `${code}: ${message}` : `${message} [${code}]`;
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 3) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 3)}...`;
}

function formatCauseNode(
  value: unknown,
  depth: number,
  seen: Set<object>,
  ancestorLabels: readonly string[],
): string {
  if (depth > MAX_CAUSE_DEPTH || value === null || value === undefined) return "";
  if (typeof value === "object") {
    if (seen.has(value)) return "";
    seen.add(value);
  }

  const message = rawMessage(value);
  const code = diagnosticCode(value);
  const items = aggregateItems(value);
  const nestedCause = causeOf(value);

  const subSummaries: string[] = [];
  const nextAncestors = message ? [...ancestorLabels, message] : ancestorLabels;
  if (depth < MAX_CAUSE_DEPTH && items.length > 0) {
    for (const item of items) {
      if (subSummaries.length >= MAX_AGGREGATE_ERRORS) break;
      const summary = formatCauseNode(item, depth + 1, seen, nextAncestors);
      if (summary && !subSummaries.includes(summary)) {
        subSummaries.push(summary);
      }
    }
  }

  const aggregateText = subSummaries.join("; ");
  const codeCoveredBySub = code !== null && aggregateText.includes(code);
  const effectiveCode = codeCoveredBySub ? null : code;
  const ownLabel = formatNodeLabel(message, effectiveCode, true);
  const includeOwn =
    ownLabel.length > 0 &&
    !ancestorLabels.some((ancestor) => ancestor === ownLabel || ancestor.includes(ownLabel));

  const parts: string[] = [];
  if (includeOwn) parts.push(ownLabel);
  if (aggregateText && !parts.some((part) => part.includes(aggregateText))) {
    parts.push(aggregateText);
  }

  if (depth < MAX_CAUSE_DEPTH && nestedCause !== undefined) {
    const causeAncestors = includeOwn ? [...nextAncestors, ownLabel] : nextAncestors;
    const nestedText = formatCauseNode(nestedCause, depth + 1, seen, causeAncestors);
    if (nestedText && !parts.some((part) => part === nestedText || part.includes(nestedText))) {
      parts.push(nestedText);
    }
  }

  return parts.join(": ");
}

/**
 * Formats an update error for persisted status files and UI/API responses:
 * recursively expands `error.cause` and `AggregateError.errors` (bounded & cycle-safe),
 * preserves diagnostic error codes (TLS, socket, undici), strips URL userinfo credentials,
 * and truncates cleanly to `maxLength`.
 */
export function formatUpdateError(error: unknown, options: FormatUpdateErrorOptions = {}): string {
  const maxLength = options.maxLength ?? UPDATE_ERROR_MAX_LENGTH;
  const fallback = options.fallback ?? "";

  const seen = new Set<object>();
  if (typeof error === "object" && error !== null) {
    seen.add(error);
  }

  const message = rawMessage(error);
  const code = diagnosticCode(error);
  const items = aggregateItems(error);
  const nestedCause = causeOf(error);

  const subSummaries: string[] = [];
  const rootAncestors = message ? [message] : [];
  for (const item of items) {
    if (subSummaries.length >= MAX_AGGREGATE_ERRORS) break;
    const summary = formatCauseNode(item, 1, seen, rootAncestors);
    if (summary && !subSummaries.includes(summary)) {
      subSummaries.push(summary);
    }
  }

  const aggregateText = subSummaries.join("; ");
  const codeCoveredBySub = code !== null && aggregateText.includes(code);
  const rootLabel = formatNodeLabel(message, codeCoveredBySub ? null : code, false);

  const details: string[] = [];
  if (aggregateText && !rootLabel.includes(aggregateText)) {
    details.push(aggregateText);
  }
  if (nestedCause !== undefined) {
    const causeAncestors = rootLabel ? [...rootAncestors, rootLabel] : rootAncestors;
    const causeText = formatCauseNode(nestedCause, 1, seen, causeAncestors);
    if (
      causeText &&
      !rootLabel.includes(causeText) &&
      !details.some((detail) => detail === causeText || detail.includes(causeText))
    ) {
      details.push(causeText);
    }
  }

  let formatted: string;
  if (rootLabel && details.length > 0) {
    formatted = `${rootLabel} (${details.join("; ")})`;
  } else if (rootLabel) {
    formatted = rootLabel;
  } else if (details.length > 0) {
    formatted = details.join("; ");
  } else {
    formatted = fallback;
  }

  const sanitized = sanitizeUpdateErrorText(formatted || fallback);
  return truncate(sanitized, maxLength);
}
