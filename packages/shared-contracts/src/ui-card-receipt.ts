/** Pure parser for 1:1 `[codexhost ui-card receipt]` user-turn delivery envelopes (bare or mailbox-wrapped). */

export const UI_CARD_RECEIPT_HEADER = "[codexhost ui-card receipt]";
const MAILBOX_ENVELOPE_HEADER =
  "[codexhost mailbox] Messages sent to you while you were busy, oldest first:";
const MAILBOX_SECTION_HEADER_PATTERN =
  /^--- From .+, sent .+ ago(?: \(merged \d+ updates\))? ---$/u;

export interface ParsedUiCardReceiptMessage {
  readonly cardId: string;
  readonly title: string;
  readonly status: "submitted" | "dismissed";
  readonly summary?: string | undefined;
}

function parseBareUiCardReceiptMessage(normalized: string): ParsedUiCardReceiptMessage | null {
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
  if (
    status === "dismissed" &&
    (summary === "Dismissed" ||
      summary === "Dismissed: skipped" ||
      summary === "Dismissed: ignored")
  ) {
    summary = undefined;
  }

  return {
    cardId,
    title,
    status,
    ...(summary ? { summary } : {}),
  };
}

function extractMailboxSectionBodies(normalized: string): string[] | null {
  if (!normalized.startsWith(`${MAILBOX_ENVELOPE_HEADER}\n`)) return null;
  const lines = normalized.slice(MAILBOX_ENVELOPE_HEADER.length + 1).split("\n");
  let index = 0;
  while (index < lines.length && lines[index]!.trim() === "") {
    index += 1;
  }
  if (index >= lines.length || !MAILBOX_SECTION_HEADER_PATTERN.test(lines[index]!)) {
    return null;
  }

  const sections: string[] = [];
  let currentLines: string[] = [];
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (MAILBOX_SECTION_HEADER_PATTERN.test(line)) {
      if (currentLines.length > 0) {
        const body = currentLines.join("\n").trim();
        if (!body) return null;
        sections.push(body);
        currentLines = [];
      }
      continue;
    }
    currentLines.push(line);
  }
  const lastBody = currentLines.join("\n").trim();
  if (!lastBody) return null;
  sections.push(lastBody);
  return sections.length > 0 ? sections : null;
}

/**
 * Parse one or more Host-generated 1:1 UI Card receipt envelopes, whether delivered
 * bare or wrapped inside a `[codexhost mailbox]` turn. Returns `null` if any section
 * in a mailbox envelope is a non-receipt message so ordinary mail is never hidden.
 */
export function parseUiCardReceiptMessages(text: string): ParsedUiCardReceiptMessage[] | null {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  if (normalized.startsWith(`${UI_CARD_RECEIPT_HEADER}\n`)) {
    const bare = parseBareUiCardReceiptMessage(normalized);
    return bare ? [bare] : null;
  }
  if (normalized.startsWith(`${MAILBOX_ENVELOPE_HEADER}\n`)) {
    const sections = extractMailboxSectionBodies(normalized);
    if (!sections) return null;
    const parsed: ParsedUiCardReceiptMessage[] = [];
    for (const section of sections) {
      const receipt = parseBareUiCardReceiptMessage(section);
      if (!receipt) return null;
      parsed.push(receipt);
    }
    return parsed.length > 0 ? parsed : null;
  }
  return null;
}

/**
 * Parse a Host-generated 1:1 UI Card receipt envelope (bare or mailbox-wrapped) so UI
 * surfaces can render a compact human-readable notice without exposing internal IDs or raw JSON.
 */
export function parseUiCardReceiptMessage(text: string): ParsedUiCardReceiptMessage | null {
  const receipts = parseUiCardReceiptMessages(text);
  return receipts?.[0] ?? null;
}
