import { OwnedRecordFileStore, type RecordStore } from "./owned-record-file-store.js";
import { z } from "zod";
import { codexhostDataDirectory } from "./external-clients.js";
import path from "node:path";
import { remotePeerHostIdSchema, THREAD_WATCH_NOTICE_OUTCOMES } from "@codexhost/shared-contracts";

import type { ThreadWatchEntry } from "./delegation-types.js";

/**
 * A watch or mailbox message as kept on disk. Holds watch metadata and the text of mailbox
 * messages not yet delivered, never Thread transcripts.
 */
export interface PersistedWatch extends ThreadWatchEntry {
  id: string;
  timeoutMs: number;
  /** Epoch milliseconds; downtime counts against it. */
  deadline: number;
  /** Question interaction IDs intentionally skipped by this watch. */
  skipQuestions?: string[];
  deliveryDeadline?: number;
  /** A send was started and its outcome was not recorded; deliver again after a restart. */
  delivering?: boolean;
  mailDelivered?: true;
  /** Why an `interrupted` outcome was decided after a restart, for the notification. */
  restartNote?: string;
  /** Last observed title, used as the notification link label. */
  title?: string;
  /** Recorded when the watched Thread stops, for client events. */
  harnessId?: string;
  refs?: string[];
  /** Deliver as a direct 1:1 send rather than an automatic watch notification. */
  directDelivery?: true;
  /** Mark the delivered Turn as schedule-originated to prevent recursive schedule mutations. */
  scheduleOriginated?: true;
  /** Mailbox message: watch the Turn that delivers it, notifying this Thread. */
  watchAfterDelivery?: { notifyThreadId: string; timeoutMs: number; deadline?: number };
}

export type DelegationWatchStore = RecordStore<PersistedWatch>;
const optionalText = z.string().optional();
const entrySchema = z.object({
  threadId: z.string(),
  notifyThreadId: z.string(),
  registeredAt: z.string(),
  hostId: remotePeerHostIdSchema.optional(),
  state: z.enum(["watching", "pendingDelivery", "undeliverable"]),
  outcome: z.enum(THREAD_WATCH_NOTICE_OUTCOMES).optional(),
  turnId: optionalText,
  interactionId: optionalText,
  reason: optionalText,
  message: optionalText,
  from: optionalText,
  dedupeKey: optionalText,
  coalescedCount: z.number().int().positive().optional(),
});
export const watchEntry = (value: unknown) => entrySchema.parse(value) as ThreadWatchEntry;
const watchSchema = entrySchema
  .extend({
    id: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/u),
    timeoutMs: z.int(),
    deadline: z.number(),
    skipQuestions: z.array(z.string()).optional(),
    deliveryDeadline: z.number().optional(),
    mailDelivered: z.literal(true).optional(),
    delivering: z.boolean().optional(),
    restartNote: optionalText,
    title: optionalText,
    harnessId: optionalText,
    refs: z.array(z.string()).optional(),
    directDelivery: z.literal(true).optional(),
    scheduleOriginated: z.literal(true).optional(),
    watchAfterDelivery: z
      .object({ notifyThreadId: z.string(), timeoutMs: z.int(), deadline: z.number().optional() })
      .optional(),
  })
  .refine((record) => !record.mailDelivered || typeof record.message === "string");
// The persisted projection excludes transient observer and barrier state.
export const persistedWatch = (value: unknown) => watchSchema.parse(value) as PersistedWatch;
export function defaultDelegationWatchDirectory(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), "delegation-watches");
}
export class FileDelegationWatchStore extends OwnedRecordFileStore<PersistedWatch> {
  constructor(directory: string, diagnose?: (error: unknown) => void) {
    super(directory, "watch", (r) => r.id, persistedWatch, diagnose);
  }
}
