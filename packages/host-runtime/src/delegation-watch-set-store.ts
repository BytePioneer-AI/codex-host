import path from "node:path";
import { OwnedRecordFileStore, type RecordStore } from "./owned-record-file-store.js";
import { z } from "zod";
import { THREAD_WATCH_NOTICE_OUTCOMES, remotePeerHostIdSchema } from "@codexhost/shared-contracts";
import { codexhostDataDirectory } from "./external-clients.js";

export const memberFailures = {
  failed: "memberFailed",
  interrupted: "memberInterrupted",
  needsInput: "memberNeedsInput",
  timedOut: "memberTimedOut",
  unreadable: "memberUnreadable",
  notFound: "memberNotFound",
  cancelled: "memberCancelled",
} as const;
const memberSchema = z
  .object({
    threadId: z.string().regex(/^[^\s()<>"?#/]+$/u),
    hostId: remotePeerHostIdSchema.optional(),
    label: z.string().min(1),
    state: z.enum([...THREAD_WATCH_NOTICE_OUTCOMES, "pending", "running", "cancelled"]),
    lastObservedAt: z.iso.datetime().nullable(),
    turnId: z.string().min(1).optional(),
    requestedTurnId: z.string().min(1).optional(),
    interactionId: z.string().min(1).optional(),
    note: z.string().optional(),
  })
  .refine((m) => m.state !== "needsInput" || Boolean(m.turnId && m.interactionId));
const setIdSchema = z.string().regex(/^[a-zA-Z0-9-]{1,64}$/u);
const recordSchema = z
  .object({
    watchSetId: setIdSchema,
    /** Host-only identity shared by handback copies of the original set. */
    handoffOriginSetId: setIdSchema.optional(),
    requestId: z.string().min(1).optional(),
    notifyThreadId: z.string().min(1),
    revision: z.number().int().positive(),
    members: z.array(memberSchema).min(1).max(64),
    deadline: z.number().finite(),
    deliveryDeadline: z.number().finite().optional(),
    deliveryState: z.enum([
      "watching",
      "pendingDelivery",
      "inFlight",
      "deliveryUnknown",
      "undeliverable",
      "delivered",
      "settled",
      "revoked",
    ]),
    reason: z.enum([...Object.values(memberFailures), "allCompleted", "watchTimedOut"]).optional(),
    deliveryError: z.string().optional(),
  })
  .refine((record) => {
    if (record.deliveryState === "watching") return !record.reason;
    if (record.deliveryState === "revoked") return true;
    return record.reason !== undefined && record.deliveryDeadline !== undefined;
  }, "Invalid settlement or delivery deadline");
export type PersistedWatchSet = z.infer<typeof recordSchema>;
export type DelegationWatchSetStore = RecordStore<PersistedWatchSet>;
export function defaultDelegationWatchSetDirectory(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), "delegation-watch-sets");
}
export class FileDelegationWatchSetStore extends OwnedRecordFileStore<PersistedWatchSet> {
  constructor(directory: string, diagnose?: (error: unknown) => void) {
    super(directory, "watchSet", (r) => r.watchSetId, recordSchema.parse, diagnose);
  }
}
