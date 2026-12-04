/** Browser-safe contract for explicit desktop display listing and single-display screenshots. */
export const DESKTOP_SCREENSHOT_PATH = "/api/desktop/screenshot";
export const DESKTOP_SCREENSHOT_DISPLAYS_PATH = "/api/desktop/screenshot/displays";
export const DESKTOP_SCREENSHOT_TIME_HEADER = "x-codexhost-captured-at";
export const DESKTOP_SCREENSHOT_ERRORS = [
  "unsupported",
  "permission-denied",
  "display-unavailable",
  "invalid-display",
  "capture-failed",
  "image-too-large",
  "busy",
  "timeout",
  "unavailable",
] as const;
export type DesktopScreenshotErrorCode = (typeof DESKTOP_SCREENSHOT_ERRORS)[number];

export interface DesktopScreenshotDisplay {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly isPrimary: boolean;
}

export interface DesktopScreenshotDisplaysResponse {
  readonly displays: readonly DesktopScreenshotDisplay[];
}

export interface DesktopScreenshotCaptureRequest {
  readonly displayId?: string;
}

const CANONICAL_UINT32_PATTERN = /^(?:0|[1-9][0-9]{0,9})$/u;
const MAX_UINT32 = 0xffff_ffff;

export function isDesktopScreenshotError(value: unknown): value is DesktopScreenshotErrorCode {
  return typeof value === "string" && DESKTOP_SCREENSHOT_ERRORS.some((code) => code === value);
}

export function isValidDesktopDisplayId(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_UINT32_PATTERN.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_UINT32;
}

export function isDesktopScreenshotDisplay(value: unknown): value is DesktopScreenshotDisplay {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isValidDesktopDisplayId(candidate.id) &&
    typeof candidate.name === "string" &&
    candidate.name.trim().length > 0 &&
    typeof candidate.width === "number" &&
    Number.isSafeInteger(candidate.width) &&
    candidate.width > 0 &&
    typeof candidate.height === "number" &&
    Number.isSafeInteger(candidate.height) &&
    candidate.height > 0 &&
    typeof candidate.isPrimary === "boolean"
  );
}

export function parseDesktopScreenshotDisplaysResponse(
  value: unknown,
): DesktopScreenshotDisplaysResponse | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as { displays?: unknown };
  if (!Array.isArray(candidate.displays)) return undefined;
  if (!candidate.displays.every(isDesktopScreenshotDisplay)) return undefined;
  return { displays: candidate.displays };
}
