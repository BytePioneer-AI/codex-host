import fs from "node:fs";
import path from "node:path";

const MAX_FILE_BYTES = 256 * 1024;
const MEMORY_LOG_MAX_FILE_BYTES = 192 * 1024;
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_FIELD_CHARS = 2048;
const MAX_SHORT_FIELD_CHARS = 128;
const REDACTED = "[redacted]";

const SAFE_EMBEDDED_PATHS = new Set(["/", "/loading.html", "/onboarding.html"]);
const SAFE_ERROR_CODE_PATTERN = /^(?:ERR_[A-Z0-9_]{1,48}|E[A-Z0-9_]{1,32})$/u;
const SAFE_MESSAGE_ERR_CODE_PATTERN = /^\s*(ERR_[A-Z0-9_]{1,48})(?:\s*\((-?\d{1,6})\))?(?:\s|$)/u;
const SAFE_ACTION_PATTERN = /^[a-z0-9._-]{1,64}$/iu;

const PRIVATE_PATH_PATTERN =
  /(?:^|[\s"'(=])(?:\/(?:Users|home|var|tmp|private|etc|root|Volumes)\/|[A-Za-z]:\\|\\\\)/u;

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

export type DiagnosticWindowType = "main" | "session" | "preview" | "extension";

export interface RenderProcessGoneDiagnosticInput {
  windowKind: DiagnosticWindowType;
  reason: string;
  exitCode: number;
  pid: number | null;
  windowLabel?: string | null;
  url?: string | null;
  action?: string | null;
}

export interface RecoveryNavigationErrorLogInput {
  readonly windowType: DiagnosticWindowType;
  readonly action: string;
  readonly error: unknown;
  readonly url?: string | null;
}

export interface SafeNavigationErrorCode {
  readonly code: string;
  readonly errno: number | null;
}

export interface FormattedRecoveryNavigationError {
  readonly windowType: DiagnosticWindowType;
  readonly action: string;
  readonly code: string;
  readonly errno: number | null;
  readonly origin: string;
}

export interface ChildProcessGoneDiagnosticInput {
  type: string;
  reason: string;
  exitCode: number;
  serviceName?: string | null;
}

function stripControls(value: string): string {
  return value.replace(/[\p{Cc}\p{Cs}]/gu, "");
}

function limitField(value: string, maxChars = MAX_FIELD_CHARS): string {
  return Array.from(stripControls(value)).slice(0, maxChars).join("");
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
      return url.origin && url.origin !== "null" ? limitField(url.origin) : REDACTED;
    }
    if (
      url.protocol === "codexhost-app:" &&
      url.hostname === "localhost" &&
      !url.port &&
      !url.username &&
      !url.password
    ) {
      const safePath = SAFE_EMBEDDED_PATHS.has(url.pathname) ? url.pathname : "";
      return limitField(`${url.protocol}//${url.hostname}${safePath}`);
    }
    if (url.protocol === "file:") {
      return "file://<redacted>";
    }
    if (url.protocol === "data:") {
      return "data:<redacted>";
    }
    if (url.protocol === "about:") {
      return value === "about:blank" ? "about:blank" : "about:<redacted>";
    }
  } catch {
    // non-URL value
  }
  return REDACTED;
}

function sanitizeSafeAction(action: string): string {
  const trimmed = action.trim();
  return SAFE_ACTION_PATTERN.test(trimmed) ? trimmed : "unknown";
}

export function extractSafeNavigationErrorCode(error: unknown): SafeNavigationErrorCode {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; errno?: unknown; message?: unknown };
    const rawErrno =
      typeof record.errno === "number" &&
      Number.isInteger(record.errno) &&
      record.errno >= -999999 &&
      record.errno <= 999999
        ? record.errno
        : null;

    if (typeof record.code === "string") {
      const trimmedCode = record.code.trim();
      if (SAFE_ERROR_CODE_PATTERN.test(trimmedCode)) {
        return { code: trimmedCode, errno: rawErrno };
      }
    }

    if (typeof record.message === "string") {
      const match = record.message.match(SAFE_MESSAGE_ERR_CODE_PATTERN);
      if (match?.[1]) {
        const parsedErrno =
          rawErrno ?? (match[2] !== undefined ? Number.parseInt(match[2], 10) : null);
        return {
          code: match[1],
          errno:
            parsedErrno !== null &&
            Number.isInteger(parsedErrno) &&
            parsedErrno >= -999999 &&
            parsedErrno <= 999999
              ? parsedErrno
              : null,
        };
      }
    }

    if (rawErrno !== null) {
      return {
        code: rawErrno === -3 ? "ERR_ABORTED" : `ERRNO_${rawErrno}`,
        errno: rawErrno,
      };
    }
  }
  return { code: "UNKNOWN_ERROR", errno: null };
}

export function formatRecoveryNavigationError(
  input: RecoveryNavigationErrorLogInput,
): FormattedRecoveryNavigationError {
  const { code, errno } = extractSafeNavigationErrorCode(input.error);
  return {
    windowType: input.windowType,
    action: sanitizeSafeAction(input.action),
    code,
    errno,
    origin: input.url ? sanitizeDiagnosticUrl(input.url) : "",
  };
}

export function formatRecoveryNavigationErrorLine(input: RecoveryNavigationErrorLogInput): string {
  const formatted = formatRecoveryNavigationError(input);
  const parts = [
    `windowType=${formatted.windowType}`,
    `action=${formatted.action}`,
    `code=${formatted.code}`,
  ];
  if (formatted.errno !== null) {
    parts.push(`errno=${formatted.errno}`);
  }
  if (formatted.origin) {
    parts.push(`origin=${formatted.origin}`);
  }
  return `CodexHost: recovery navigation failed (${parts.join(", ")})`;
}

export function logRecoveryNavigationError(input: RecoveryNavigationErrorLogInput): void {
  console.error(formatRecoveryNavigationErrorLine(input));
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
    if (PRIVATE_PATH_PATTERN.test(word)) {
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

export function sanitizeDiagnosticToken(value: string | null | undefined): string {
  if (typeof value !== "string") {
    return "";
  }
  const cleaned = sanitizeDiagnosticText(value).trim();
  return limitField(cleaned, MAX_SHORT_FIELD_CHARS);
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

function appendDiagnosticEntry(
  dataDir: string,
  entry: Record<string, unknown>,
  pid = process.pid,
  maxBytes = MAX_FILE_BYTES,
): void {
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
    if (stat.size + lineBytes <= maxBytes) {
      fs.writeSync(fd, line, undefined, "utf8");
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function recordStartupDiagnostic(
  dataDir: string,
  diagnostic: StartupDiagnosticInput,
  pid = process.pid,
): void {
  appendDiagnosticEntry(
    dataDir,
    {
      timestampMs: Date.now(),
      kind: diagnostic.kind,
      page: sanitizeDiagnosticUrl(diagnostic.page),
      source: sanitizeDiagnosticUrl(diagnostic.source),
      message: sanitizeDiagnosticText(diagnostic.message),
      stack: sanitizeDiagnosticText(diagnostic.stack),
      line: diagnostic.line,
      column: diagnostic.column,
    },
    pid,
  );
}

export function formatRenderProcessGoneDiagnostic(
  input: RenderProcessGoneDiagnosticInput,
): Record<string, unknown> {
  const safeUrl = input.url ? sanitizeDiagnosticUrl(input.url) : "";
  const safeLabel = input.windowLabel ? sanitizeDiagnosticToken(input.windowLabel) : "";
  const safeAction = input.action ? sanitizeDiagnosticToken(input.action) : "";
  return {
    timestampMs: Date.now(),
    kind: "render-process-gone",
    windowKind: input.windowKind,
    ...(safeLabel ? { windowLabel: safeLabel } : {}),
    reason: sanitizeDiagnosticToken(input.reason) || "unknown",
    exitCode:
      typeof input.exitCode === "number" && Number.isFinite(input.exitCode)
        ? Math.trunc(input.exitCode)
        : -1,
    pid:
      typeof input.pid === "number" && Number.isInteger(input.pid) && input.pid > 0
        ? input.pid
        : null,
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(safeAction ? { action: safeAction } : {}),
  };
}

export function recordRenderProcessGoneDiagnostic(
  dataDir: string,
  input: RenderProcessGoneDiagnosticInput,
  pid = process.pid,
): void {
  try {
    appendDiagnosticEntry(dataDir, formatRenderProcessGoneDiagnostic(input), pid, MAX_FILE_BYTES);
  } catch {
    // Best-effort diagnostics: logging failure must never disrupt crash recovery.
  }
}

export function formatChildProcessGoneDiagnostic(
  input: ChildProcessGoneDiagnosticInput,
): Record<string, unknown> {
  const safeServiceName = input.serviceName ? sanitizeDiagnosticToken(input.serviceName) : null;
  return {
    timestampMs: Date.now(),
    kind: "child-process-gone",
    type: sanitizeDiagnosticToken(input.type) || "Unknown",
    reason: sanitizeDiagnosticToken(input.reason) || "unknown",
    exitCode:
      typeof input.exitCode === "number" && Number.isFinite(input.exitCode)
        ? Math.trunc(input.exitCode)
        : -1,
    serviceName: safeServiceName && safeServiceName.length > 0 ? safeServiceName : null,
  };
}

export function recordChildProcessGoneDiagnostic(
  dataDir: string,
  input: ChildProcessGoneDiagnosticInput,
  pid = process.pid,
): void {
  try {
    appendDiagnosticEntry(dataDir, formatChildProcessGoneDiagnostic(input), pid, MAX_FILE_BYTES);
  } catch {
    // Best-effort diagnostics.
  }
}

export function recordMemoryDiagnosticEvent(
  dataDir: string,
  entry: Record<string, unknown>,
  pid = process.pid,
): void {
  try {
    appendDiagnosticEntry(dataDir, entry, pid, MEMORY_LOG_MAX_FILE_BYTES);
  } catch {
    // Best-effort diagnostics; keep headroom reserved for crash/OOM records.
  }
}

export function recordQuitStopFailureDiagnostic(
  dataDir: string,
  detail: string,
  pid = process.pid,
): void {
  try {
    appendDiagnosticEntry(
      dataDir,
      {
        timestampMs: Date.now(),
        kind: "quit-stop-failed",
        message: sanitizeDiagnosticText(detail),
      },
      pid,
      MAX_FILE_BYTES,
    );
  } catch {
    // Best-effort diagnostics: logging failure must never block quit teardown.
  }
}

export function reportQuitStopFailure(options: {
  dataDir: string;
  error: unknown;
  locale: string;
  sendNotification: (payload: { title: string; body: string }) => unknown;
}): void {
  const detail = options.error instanceof Error ? options.error.message : String(options.error);
  const zh = options.locale.toLowerCase().startsWith("zh");
  console.error(
    `CodexHost: failed to stop background services during quit (${sanitizeDiagnosticToken(detail) || "unknown"})`,
  );
  recordQuitStopFailureDiagnostic(options.dataDir, detail);
  try {
    void Promise.resolve(
      options.sendNotification({
        title: "CodexHost",
        body: zh
          ? "停止 CodexHost 后台服务失败，请查看诊断日志"
          : "Failed to stop CodexHost background services. See diagnostics log.",
      }),
    ).catch(() => undefined);
  } catch {
    // Best-effort non-blocking notification; never block quit teardown.
  }
}
