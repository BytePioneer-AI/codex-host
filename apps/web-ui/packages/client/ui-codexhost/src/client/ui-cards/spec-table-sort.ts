/** Numeric sort key for V1b Spec UI Card table cells. */
import type { UiCardSpecPrimitive } from "@codexhost/shared-contracts";

/** The sign is captured on its own because it can stand before or after a currency symbol. */
const NUMERIC_SORT_RE =
  /^[\s$€£¥₩%,_]*(?:([-−+])[\s$€£¥₩%,_]*)?(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)[\s%a-zA-Z/]*$/u;

export function parseSortableNumber(raw: UiCardSpecPrimitive, display: string): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const trimmed = display.trim();
  if (trimmed.length === 0 || trimmed === "—") return null;
  const direct = Number(trimmed.replace(/,/gu, ""));
  if (Number.isFinite(direct)) return direct;
  const match = NUMERIC_SORT_RE.exec(trimmed);
  if (!match?.[2]) return null;
  const parsed = Number(match[2].replace(/,/gu, ""));
  if (!Number.isFinite(parsed)) return null;
  return match[1] === "-" || match[1] === "−" ? -parsed : parsed;
}
