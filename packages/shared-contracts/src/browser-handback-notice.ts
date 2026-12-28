/**
 * Browser handback notice: the wake-up message delivered to a bound Thread when
 * the user clicks "Hand back" on a collaborative sidebar browser tab.
 *
 * The same text instructs the agent to re-snapshot and continue without
 * repeating completed steps, while Web folds it into a compact system event
 * card instead of rendering an ordinary user bubble.
 */

export const BROWSER_HANDBACK_NOTICE_PREFIX = "[codexhost browser handback]";

const HANDBACK_LINE_PREFIX = `${BROWSER_HANDBACK_NOTICE_PREFIX} User handed back tab `;
const HANDBACK_LINE_SUFFIX =
  ". Run 'codexhost browser snapshot' to inspect the latest page state and continue without repeating completed steps.";
const REASON_LINE_PREFIX = "Reason: ";

export interface BrowserHandbackNotice {
  readonly tabKey: string;
  readonly url?: string | undefined;
  readonly reason?: string | undefined;
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function formatBrowserHandbackNotice(notice: BrowserHandbackNotice): string {
  const tabKey = oneLine(notice.tabKey);
  const url = notice.url !== undefined ? oneLine(notice.url) : "";
  const reason = notice.reason !== undefined ? oneLine(notice.reason) : "";
  const target = url ? `${tabKey} (${url})` : tabKey;
  const firstLine = `${HANDBACK_LINE_PREFIX}${target}${HANDBACK_LINE_SUFFIX}`;
  return reason ? `${firstLine}\n${REASON_LINE_PREFIX}${reason}` : firstLine;
}

/** Parse a well-formed browser handback wake-up notice; returns undefined for any other text. */
export function parseBrowserHandbackNotice(text: string): BrowserHandbackNotice | undefined {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  if (!normalized.startsWith(HANDBACK_LINE_PREFIX)) return undefined;
  const lines = normalized.split("\n");
  if (lines.length > 2) return undefined;

  const firstLine = lines[0]!;
  if (!firstLine.endsWith(HANDBACK_LINE_SUFFIX)) return undefined;
  const target = firstLine.slice(
    HANDBACK_LINE_PREFIX.length,
    firstLine.length - HANDBACK_LINE_SUFFIX.length,
  );
  if (!target) return undefined;

  let tabKey: string;
  let url: string | undefined;
  const openParen = target.indexOf(" (");
  if (openParen >= 0) {
    if (!target.endsWith(")")) return undefined;
    tabKey = target.slice(0, openParen);
    url = target.slice(openParen + 2, -1).trim();
    if (!url) return undefined;
  } else {
    tabKey = target;
  }

  if (!tabKey || /\s/u.test(tabKey) || /[\u0000-\u001f\u007f]/u.test(tabKey)) {
    return undefined;
  }
  if (url !== undefined && /[\u0000-\u001f\u007f]/u.test(url)) {
    return undefined;
  }

  let reason: string | undefined;
  if (lines.length === 2) {
    const secondLine = lines[1]!;
    if (!secondLine.startsWith(REASON_LINE_PREFIX)) return undefined;
    reason = secondLine.slice(REASON_LINE_PREFIX.length).trim();
    if (!reason || /[\u0000-\u001f\u007f]/u.test(reason)) return undefined;
  }

  return {
    tabKey,
    ...(url === undefined ? {} : { url }),
    ...(reason === undefined ? {} : { reason }),
  };
}
