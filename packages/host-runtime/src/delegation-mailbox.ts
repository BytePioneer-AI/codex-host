import { Buffer } from "node:buffer";
import { encodeThreadLinkComponent } from "@codexhost/shared-contracts";
import { threadWatchLabel } from "./delegation-title.js";
import { originClientName } from "./external-client-origin.js";
import { DelegationControlError } from "./delegation-types.js";
import type { PersistedWatch } from "./delegation-watch-store.js";

export const MAILBOX_HEADER =
  "[codexhost mailbox] Messages sent to you while you were busy, oldest first:";

export interface MailboxEntryLike extends PersistedWatch {
  senderTitle?: string;
}

export function formatWatchDuration(milliseconds: number): string {
  return milliseconds < 60_000
    ? `${Math.round(milliseconds / 1_000)} s`
    : `${Math.round(milliseconds / 60_000)} min`;
}

/** How a mailbox sender is named in the delivered Turn. */
export function formatMailboxSenderLabel({ from, senderTitle }: MailboxEntryLike): string {
  if (!from) return "an unidentified sender";
  const client = originClientName(from);
  if (client !== undefined) return `client ${client}`;
  const label = threadWatchLabel(senderTitle, from).replace(/[[\]\n]/gu, " ");
  return `[${label}](thread://${encodeThreadLinkComponent(from)})`;
}

/** Format pending mailbox sections (oldest first) for delivery to a Thread. */
export function formatMailboxSections(
  messages: readonly MailboxEntryLike[],
  now = Date.now(),
): string {
  const ordered = [...messages].sort(
    (left, right) => Date.parse(left.registeredAt) - Date.parse(right.registeredAt),
  );
  const sections = ordered.map((mail) => {
    const age = formatWatchDuration(Math.max(0, now - Date.parse(mail.registeredAt)));
    const mergedNote =
      mail.coalescedCount !== undefined && mail.coalescedCount > 1
        ? ` (merged ${mail.coalescedCount} updates)`
        : "";
    return `--- From ${formatMailboxSenderLabel(mail)}, sent ${age} ago${mergedNote} ---\n${mail.message}`;
  });
  return [MAILBOX_HEADER, "", sections.join("\n\n")].join("\n");
}

/** Find a pending, not-yet-delivering mailbox entry matching `threadId` and `dedupeKey`. */
export function findCoalesceableMailboxEntry<T extends PersistedWatch>(
  watches: readonly T[],
  threadId: string,
  dedupeKey: string | undefined,
): T | undefined {
  if (!dedupeKey) return undefined;
  return watches.find(
    (entry) =>
      entry.state === "pendingDelivery" &&
      !entry.mailDelivered &&
      !entry.delivering &&
      entry.notifyThreadId === threadId &&
      entry.message !== undefined &&
      entry.dedupeKey === dedupeKey,
  );
}

/** Verify mailbox message count and byte budget, supporting in-place replacement of an existing entry. */
export function assertMailboxCapacityForUpdate(input: {
  readonly activeEntries: readonly PersistedWatch[];
  readonly threadId: string;
  readonly message: string;
  readonly maxMessages: number;
  readonly maxBytes: number;
  readonly replacingEntry?: PersistedWatch | undefined;
}): void {
  const { activeEntries, threadId, message, maxMessages, maxBytes, replacingEntry } = input;
  const messageBytes = Buffer.byteLength(message, "utf8");
  const currentMessages = activeEntries.length;
  if (!replacingEntry && currentMessages >= maxMessages) {
    throw new DelegationControlError(
      "MAILBOX_FULL",
      `Mailbox for Thread ${threadId} already has ${maxMessages} pending messages`,
      { maxMessages, currentMessages },
    );
  }
  let currentBytes = 0;
  for (const entry of activeEntries) {
    if (entry === replacingEntry) continue;
    currentBytes += Buffer.byteLength(entry.message ?? "", "utf8");
  }
  if (currentBytes + messageBytes > maxBytes) {
    throw new DelegationControlError(
      "MAILBOX_FULL",
      `Mailbox for Thread ${threadId} would exceed its ${maxBytes}-byte pending limit`,
      { maxBytes, currentBytes, messageBytes },
    );
  }
}
