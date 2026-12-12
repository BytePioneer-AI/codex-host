import { z } from "zod";
import { THREAD_WATCH_NOTICE_OUTCOMES } from "./thread-watch-notice.js";
export {
  WATCH_SETS_CHANGED_EVENT,
  WATCH_SETS_HOST_LIST_METHOD,
  WATCH_SETS_LIST_METHOD,
} from "./web-constants.js";

export const WATCH_SET_MEMBER_STATES = [
  "pending",
  "running",
  ...THREAD_WATCH_NOTICE_OUTCOMES,
  "cancelled",
] as const;
export const watchSetMemberStateSchema = z.enum(WATCH_SET_MEMBER_STATES);
export type WatchSetMemberState = z.infer<typeof watchSetMemberStateSchema>;

export const WATCH_SET_DELIVERY_STATES = [
  "watching",
  "pendingDelivery",
  "inFlight",
  "deliveryUnknown",
  "undeliverable",
  "delivered",
  "settled",
  "revoked",
] as const;
export const watchSetDeliveryStateSchema = z.enum(WATCH_SET_DELIVERY_STATES);
export type WatchSetDeliveryState = z.infer<typeof watchSetDeliveryStateSchema>;

export const WATCH_SET_REASONS = [
  "allCompleted",
  "watchTimedOut",
  "memberFailed",
  "memberInterrupted",
  "memberNeedsInput",
  "memberTimedOut",
  "memberUnreadable",
  "memberNotFound",
  "memberCancelled",
] as const;
export const watchSetReasonSchema = z.enum(WATCH_SET_REASONS);
export type WatchSetReason = z.infer<typeof watchSetReasonSchema>;

export const watchSetProgressMemberSchema = z.object({
  threadId: z.string().min(1),
  hostId: z.string().min(1).optional(),
  label: z.string().min(1),
  state: watchSetMemberStateSchema,
  lastObservedAt: z.string().min(1).nullable(),
  startedAt: z.number().finite().optional(),
  note: z.string().optional(),
});
export type WatchSetProgressMember = z.infer<typeof watchSetProgressMemberSchema>;

export const watchSetProgressSchema = z.object({
  watchSetId: z.string().min(1),
  revision: z.number().int().positive(),
  members: z.array(watchSetProgressMemberSchema).min(1),
  completedCount: z.number().int().nonnegative(),
  startedAt: z.number().finite(),
  updatedAt: z.number().finite(),
  deliveryState: watchSetDeliveryStateSchema,
  reason: watchSetReasonSchema.optional(),
});
export type WatchSetProgress = z.infer<typeof watchSetProgressSchema>;

/** Web RPC: list active and retention-window watch sets owned by the given parent thread. */
export const watchSetsListRequestSchema = z.object({
  hostId: z.string().min(1),
  threadId: z.string().min(1),
});
export type WatchSetsListRequest = z.infer<typeof watchSetsListRequestSchema>;

export const watchSetsListResponseSchema = z.object({
  hostId: z.string().min(1),
  threadId: z.string().min(1),
  watchSets: z.array(watchSetProgressSchema),
});
export type WatchSetsListResponse = z.infer<typeof watchSetsListResponseSchema>;

/** Internal Host Client Channel RPC (blocked on public /api/ch/v1/rpc gateway). */
export const watchSetsHostListParamsSchema = z
  .object({
    threadId: z.string().min(1),
  })
  .strict();
export type WatchSetsHostListParams = z.infer<typeof watchSetsHostListParamsSchema>;

export const watchSetsHostListResultSchema = z.object({
  threadId: z.string().min(1),
  watchSets: z.array(watchSetProgressSchema),
});
export type WatchSetsHostListResult = z.infer<typeof watchSetsHostListResultSchema>;

/** Web WS change notification; empty object signals reconnect-wide refresh. */
export const watchSetsChangedEventSchema = z.object({
  threadId: z.string().min(1).optional(),
});
export type WatchSetsChangedEvent = z.infer<typeof watchSetsChangedEventSchema>;
