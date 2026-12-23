import { Buffer } from "node:buffer";
import { encodeThreadLinkComponent } from "@codexhost/shared-contracts";
import { threadWatchLabel } from "./delegation-title.js";
import { originClientName } from "./external-client-origin.js";
import { DelegationControlError, type ThreadSendMailboxResult } from "./delegation-types.js";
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

/** Find a pending, unexpired, not-yet-delivering mailbox entry matching `threadId` and `dedupeKey`. */
export function findCoalesceableMailboxEntry<T extends PersistedWatch>(
  watches: readonly T[],
  threadId: string,
  dedupeKey: string | undefined,
  now = Date.now(),
): T | undefined {
  if (!dedupeKey) return undefined;
  return watches.find(
    (entry) =>
      entry.state === "pendingDelivery" &&
      !entry.mailDelivered &&
      !entry.delivering &&
      (entry.deliveryDeadline === undefined || entry.deliveryDeadline > now) &&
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

export interface StageCoalescedMailboxInput {
  readonly message: string;
  readonly now: number;
  readonly deliveryWindowMs: number;
  readonly from?: string | undefined;
  readonly senderTitle?: string | undefined;
  readonly directDelivery?: true | undefined;
  readonly scheduleOriginated?: true | undefined;
  readonly watch?: { notifyThreadId: string; timeoutMs: number } | undefined;
}

/** Build a staged coalesced copy of an existing mailbox entry without mutating `existing`. */
export function stageCoalescedMailboxEntry<T extends PersistedWatch & { senderTitle?: string }>(
  existing: T,
  input: StageCoalescedMailboxInput,
): T {
  return {
    ...existing,
    message: input.message,
    registeredAt: new Date(input.now).toISOString(),
    deadline: input.now + input.deliveryWindowMs,
    deliveryDeadline: input.now + input.deliveryWindowMs,
    coalescedCount: (existing.coalescedCount ?? 1) + 1,
    ...(input.from ? { from: input.from } : {}),
    ...(input.senderTitle ? { senderTitle: input.senderTitle } : {}),
    ...(input.directDelivery ? { directDelivery: true as const } : {}),
    ...(input.scheduleOriginated ? { scheduleOriginated: true as const } : {}),
    ...(input.watch ? { watchAfterDelivery: { ...input.watch } } : {}),
  };
}

/** Commit a successfully persisted staged coalesced update back onto the live entry. */
export function applyCoalescedMailboxEntry<T extends PersistedWatch & { senderTitle?: string }>(
  existing: T,
  staged: T,
): void {
  if (staged.message !== undefined) existing.message = staged.message;
  existing.registeredAt = staged.registeredAt;
  existing.deadline = staged.deadline;
  if (staged.deliveryDeadline !== undefined) existing.deliveryDeadline = staged.deliveryDeadline;
  if (staged.coalescedCount !== undefined) existing.coalescedCount = staged.coalescedCount;
  if (staged.from) existing.from = staged.from;
  if (staged.senderTitle) existing.senderTitle = staged.senderTitle;
  if (staged.directDelivery) existing.directDelivery = true;
  if (staged.scheduleOriginated) existing.scheduleOriginated = true;
  if (staged.watchAfterDelivery) existing.watchAfterDelivery = staged.watchAfterDelivery;
}

/**
 * Keep ordinary automatic notifications separate from direct-delivery scheduled mail so
 * automatic notifications preserve sticky group context while private scheduled mail detaches it.
 */
export function selectMailboxDeliveryBatch<T extends PersistedWatch>(pending: readonly T[]): T[] {
  const automatic = pending.filter((watch) => !watch.directDelivery);
  return automatic.length > 0 && automatic.length < pending.length ? automatic : [...pending];
}

export interface NewMailboxEntryInput extends StageCoalescedMailboxInput {
  readonly id: string;
  readonly threadId: string;
  readonly dedupeKey?: string | undefined;
}

/** Build a new pending mailbox `PersistedWatch` record. */
export function createMailboxEntry(input: NewMailboxEntryInput): MailboxEntryLike {
  return {
    id: input.id,
    threadId: input.threadId,
    notifyThreadId: input.threadId,
    state: "pendingDelivery",
    registeredAt: new Date(input.now).toISOString(),
    timeoutMs: input.deliveryWindowMs,
    deadline: input.now + input.deliveryWindowMs,
    deliveryDeadline: input.now + input.deliveryWindowMs,
    message: input.message,
    ...(input.from ? { from: input.from } : {}),
    ...(input.senderTitle ? { senderTitle: input.senderTitle } : {}),
    ...(input.dedupeKey ? { dedupeKey: input.dedupeKey, coalescedCount: 1 } : {}),
    ...(input.directDelivery ? { directDelivery: true as const } : {}),
    ...(input.scheduleOriginated ? { scheduleOriginated: true as const } : {}),
    ...(input.watch ? { watchAfterDelivery: { ...input.watch } } : {}),
  };
}

/** Tracks active schedule-originated mailbox delivery Turns by Thread ID until Turn completion. */
export class ScheduledMailboxTurnTracker {
  readonly #active = new Map<string, string>();
  begin(threadId: string, scheduleOriginated: boolean): void {
    if (scheduleOriginated) this.#active.set(threadId, "pending");
    else this.#active.delete(threadId);
  }
  started(threadId: string, turnId: string, scheduleOriginated: boolean): void {
    if (scheduleOriginated) this.#active.set(threadId, turnId);
  }
  failed(threadId: string, scheduleOriginated: boolean): void {
    if (scheduleOriginated && this.#active.get(threadId) === "pending") {
      this.#active.delete(threadId);
    }
  }
  has(threadId: string): boolean {
    return this.#active.has(threadId);
  }
  complete(threadId: string, turnId?: string): void {
    const active = this.#active.get(threadId);
    if (active && (turnId === undefined || active === turnId)) this.#active.delete(threadId);
  }
  clear(): void {
    this.#active.clear();
  }
}

export function formatMailboxQueuedResult(input: {
  readonly threadId: string;
  readonly harnessId: ThreadSendMailboxResult["harnessId"];
  readonly status: ThreadSendMailboxResult["status"];
  readonly coalesced: boolean;
  readonly coalescedCount?: number | undefined;
  readonly watch?: ThreadSendMailboxResult["watch"];
}): ThreadSendMailboxResult {
  return {
    threadId: input.threadId,
    harnessId: input.harnessId,
    status: input.status,
    delivery: "mailbox",
    ...(input.coalesced && input.coalescedCount !== undefined
      ? { coalesced: true, coalescedCount: input.coalescedCount }
      : {}),
    ...(input.watch ? { watch: input.watch } : {}),
    next: {
      read: `codexhost thread read ${input.threadId}`,
      wait: `codexhost thread wait ${input.threadId} --timeout-ms 30000`,
    },
  };
}
