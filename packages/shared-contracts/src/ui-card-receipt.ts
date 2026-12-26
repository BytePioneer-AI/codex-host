/** Pure parser for 1:1 `[codexhost ui-card receipt]` user-turn delivery envelopes. */

export const UI_CARD_RECEIPT_HEADER = "[codexhost ui-card receipt]";

export interface ParsedUiCardReceiptMessage {
  readonly cardId: string;
  readonly title: string;
  readonly status: "submitted" | "dismissed";
  readonly summary?: string | undefined;
}

/**
 * Parse a Host-generated 1:1 UI Card receipt envelope so UI surfaces can render
 * a compact human-readable notice without exposing internal IDs or raw JSON payloads.
 */
export function parseUiCardReceiptMessage(text: string): ParsedUiCardReceiptMessage | null {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  if (!normalized.startsWith(`${UI_CARD_RECEIPT_HEADER}\n`)) return null;

  const fields = new Map<string, string>();
  const lines = normalized.split("\n").slice(1);
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator <= 0) return null;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key) return null;
    fields.set(key, value);
  }

  const cardId = fields.get("cardId");
  const title = fields.get("title");
  const status = fields.get("status");
  if (!cardId || !title || (status !== "submitted" && status !== "dismissed")) {
    return null;
  }

  let summary = fields.get("summaryLine") || fields.get("summary") || undefined;
  if (!summary && status === "submitted") {
    const selectedLabel = fields.get("selectedLabel");
    const note = fields.get("note");
    if (selectedLabel) {
      summary = note ? `${selectedLabel} — ${note}` : selectedLabel;
    }
  } else if (!summary && status === "dismissed") {
    const reason = fields.get("dismissedReason");
    if (reason && reason !== "User dismissed/skipped the card") {
      summary = reason;
    }
  }
  if (status === "dismissed" && (summary === "Dismissed" || summary === "Dismissed: skipped")) {
    summary = undefined;
  }

  return {
    cardId,
    title,
    status,
    ...(summary ? { summary } : {}),
  };
}
