import type { HostItem, HostItemOutcome } from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/shared-contracts";

/**
 * Desktop's compaction wire Item has no status; snapshot clients need its own
 * outcome and result summary even while the containing Turn continues.
 */
export function applyCompactionSnapshotState(
  item: JsonObject,
  compaction: Extract<HostItem, { type: "contextCompaction" }>,
  outcome: HostItemOutcome | null,
  fallbackStatus: "inProgress" | "completed" | "failed",
): void {
  if (compaction.compactionResult !== undefined)
    item.compactionResult = compaction.compactionResult;
  item.status = outcome?.status === "cancelled" ? "interrupted" : fallbackStatus;
  if (outcome?.status === "failed") item.error = { message: outcome.error.message };
  if (outcome?.status === "cancelled" && outcome.reason) item.error = { message: outcome.reason };
}
