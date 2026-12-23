/** Pure helpers for tracking client submission receipts against durable Session events. */

import type { InboxTarget } from "@deepseek-ai/dsh-agent/types";
import type { FileAttachmentRef, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { SessionRequestId } from "../../types.ts";
import type { SessionEventLike } from "../contract/events.ts";

export interface SubmissionReceipt {
  readonly target: InboxTarget;
  readonly seq: number;
  readonly index: number | null;
  readonly attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[];
}

export function userCommandRequestId(
  event: Extract<SessionEventLike, { type: "command/run" }>,
): SessionRequestId | undefined {
  const source = event.data.source;
  return source.kind === "user" && typeof source.rpcId === "string"
    ? (source.rpcId as SessionRequestId)
    : undefined;
}

export function applyInboxSpliceToReceipt(
  receipt: SubmissionReceipt | undefined,
  event: Extract<SessionEventLike, { type: "agent/inbox/spliced" }>,
): { kind: "unchanged" } | { kind: "canceled" } | { kind: "updated"; receipt: SubmissionReceipt } {
  const { target, start, removedCount = 0, inserted, outcome } = event.data;
  if (receipt?.target !== target || receipt.index === null || receipt.seq >= event.seq)
    return { kind: "unchanged" };
  const removed = receipt.index >= start && receipt.index < start + removedCount;
  if (removed && outcome === "canceled") return { kind: "canceled" };
  return {
    kind: "updated",
    receipt: {
      ...receipt,
      seq: event.seq,
      index: removed
        ? null
        : receipt.index < start
          ? receipt.index
          : receipt.index + inserted.length - removedCount,
    },
  };
}
