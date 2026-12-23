import fs from "node:fs";
import path from "node:path";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_FIELD_CHARS = 2048;
const REDACTED = "[redacted]";

export type StartupDiagnosticKind = "error" | "resource-error" | "unhandled-rejection";

export interface StartupDiagnosticInput {
  kind: StartupDiagnosticKind;
  page: string;
  source: string;
  message: string;
  stack: string;
  line: number | null;
  column: number | null;
}

function stripControls(value: string): string {
  return value.replace(/[\p{Cc}\p{Cs}]/gu, "");
}

function limitField(value: string): string {
  return Array.from(stripControls(value)).slice(0, MAX_FIELD_CHARS).join("");
}

export function sanitizeDiagnosticUrl(value: string): string {
  if (!value) {
    return "";
  }
  if (Buffer.byteLength(value, "utf8") > MAX_INPUT_BYTES) {
    return REDACTED;
  }
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return limitField(`${url.origin}${url.pathname}`);
    }
  } catch {
    // non-URL value
  }
  return REDACTED;
}

export function sanitizeDiagnosticText(value: string): string {
  if (Buffer.byteLength(value, "utf8") > MAX_INPUT_BYTES) {
    return REDACTED;
  }
  const normalized = stripControls(value);
  const words = normalized.split(/\s+/).filter((word) => word.length > 0);
  const cleanWords = words.map((word) => {
    const slashIdx = word.indexOf("//");
    if (slashIdx !== -1) {
      const prefix = word.slice(0, slashIdx);
      const match = prefix.match(/^([(\[{"']*)(https?:)$/i);
      if (match) {
        return `${match[1]}${sanitizeDiagnosticUrl(word.slice(match[1].length))}`;
      }
      return REDACTED;
    }
    const cutIdx = word.search(/[?#]/);
    return cutIdx === -1 ? word : word.slice(0, cutIdx);
  });
  const clean = cleanWords.join(" ");
  const credentialCheck = clean.replace(/\s+/g, "").toLowerCase();
  if (
    credentialCheck.includes("token=") ||
    credentialCheck.includes("token%3d") ||
    credentialCheck.includes("bearer")
  ) {
    return REDACTED;
  }
  return limitField(clean);
}

export function normalizeDiagnosticInput(raw: unknown): StartupDiagnosticInput {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid startup diagnostic payload");
  }
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  if (kind !== "error" && kind !== "resource-error" && kind !== "unhandled-rejection") {
    throw new Error("Invalid startup diagnostic kind");
  }
  const toPosition = (val: unknown): number | null =>
    typeof val === "number" && Number.isInteger(val) && val > 0 && val <= 0xffffffff ? val : null;

  return {
    kind,
    page: typeof input.page === "string" ? input.page : "",
    source: typeof input.source === "string" ? input.source : "",
    message: typeof input.message === "string" ? input.message : "",
    stack: typeof input.stack === "string" ? input.stack : "",
    line: toPosition(input.line),
    column: toPosition(input.column),
  };
}

export function startupLogPath(dataDir: string, pid = process.pid): string {
  return path.join(dataDir, "logs", `desktop-shell-${pid}.log`);
}

export function recordStartupDiagnostic(
  dataDir: string,
  diagnostic: StartupDiagnosticInput,
  pid = process.pid,
): void {
  const entry = {
    timestampMs: Date.now(),
    kind: diagnostic.kind,
    page: sanitizeDiagnosticUrl(diagnostic.page),
    source: sanitizeDiagnosticUrl(diagnostic.source),
    message: sanitizeDiagnosticText(diagnostic.message),
    stack: sanitizeDiagnosticText(diagnostic.stack),
    line: diagnostic.line,
    column: diagnostic.column,
  };
  const line = `${JSON.stringify(entry)}\n`;

  const logsDir = path.join(dataDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = startupLogPath(dataDir, pid);

  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
      fs.fchmodSync(fd, 0o600);
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (stat.size + lineBytes <= MAX_FILE_BYTES) {
      fs.writeSync(fd, line, undefined, "utf8");
    }
  } finally {
    fs.closeSync(fd);
  }
}
