import { redactDiagnosticSecrets } from "@codexhost/harness-adapter";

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

function diagnosticValue(value: unknown, maxLength = MAX_FIELD_LENGTH): string {
  const isBuffer = Buffer.isBuffer(value);
  if (isBuffer && value.length > MAX_BUFFER_BYTES) return "[diagnostic buffer exceeds 64 KiB]";
  const raw = isBuffer ? value.toString("utf8") : value;
  if (typeof raw !== "string") {
    return typeof raw === "number" || typeof raw === "boolean" ? String(raw) : "";
  }
  const redacted = redactDiagnosticSecrets(raw);
  const normalized = redacted.replace(/\s+/gu, " ").trim();
  const text = isBuffer ? normalized.slice(-maxLength).trimStart() : normalized;
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

/** Redacts credentials and URLs and bounds diagnostic text for Host error details. */
export function sanitizeHostDiagnosticText(value: string, maxLength = MAX_FIELD_LENGTH): string {
  return diagnosticValue(value, maxLength);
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
