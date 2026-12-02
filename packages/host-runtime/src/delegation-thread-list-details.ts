import path from "node:path";

import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  type ExternalHarnessId,
  type JsonObject,
} from "@codexhost/protocol-core";

import { formatDelegationModel } from "./delegation-model-argument.js";
import type { DelegationThreadListItem } from "./delegation-types.js";
import { withinFolder } from "./thread-catalog.js";
import { MAX_OFFICIAL_PAGE_REQUESTS } from "./thread-list-aggregator.js";

/**
 * What a workspace `thread list` row adds for coordinators checking dispatched work: Model and
 * Thinking for every row, and the Turn count and current Turn start only while the Thread runs,
 * because counting a native Codex Thread's Turns reads its whole history.
 */
export type ThreadListDetails = Pick<
  DelegationThreadListItem,
  "model" | "thinking" | "turnCount" | "turnStartedAt"
>;

function isoTimestamp(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** `--cwd-prefix`: the directory itself or any workspace below it. */
export function withinCwdPrefix(cwd: string | undefined, prefix: string): boolean {
  if (!cwd || !path.isAbsolute(cwd) || !prefix || !path.isAbsolute(prefix)) return false;
  return withinFolder(prefix, cwd);
}

/** Native Codex reports the selection on its list rows. */
export function officialSelectionDetails(entry: JsonObject): ThreadListDetails {
  return {
    ...(typeof entry.model === "string" && entry.model ? { model: entry.model } : {}),
    ...(typeof entry.reasoningEffort === "string" && entry.reasoningEffort
      ? { thinking: entry.reasoningEffort }
      : {}),
  };
}

/** An External Thread's selection, in the same IDs `delegate start` accepts and reports. */
export function externalSelectionDetails(
  harnessId: string,
  transportModelId: string,
): ThreadListDetails {
  const selection = decodeExternalTransportSelection(
    harnessId as ExternalHarnessId,
    transportModelId,
  );
  return {
    ...(selection?.model ? { model: formatDelegationModel(selection.model) } : {}),
    ...(selection?.thinkingOptionId ? { thinking: selection.thinkingOptionId } : {}),
  };
}

/** Recorded and failed Turns, plus the running one when it is not recorded yet. */
export function externalTurnDetails(
  record: StoredThreadRecordV1,
  active: { turnId: string; startedAtMs?: number } | undefined,
): ThreadListDetails {
  const turnIds = new Set<string>([
    ...record.turnMappings.map(({ hostTurnId }) => hostTurnId),
    ...(record.failedTurns ?? []).map(({ hostTurnId }) => hostTurnId),
  ]);
  if (active) turnIds.add(active.turnId);
  const turnStartedAt =
    active?.startedAtMs !== undefined ? isoTimestamp(active.startedAtMs) : undefined;
  return {
    turnCount: turnIds.size,
    ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
  };
}

/** Native Codex Turns newest first and without Items, so only their count and start are read. */
export async function officialTurnDetails(
  listTurns: (params: JsonObject) => Promise<JsonObject>,
): Promise<ThreadListDetails> {
  let turnCount = 0;
  let latestTurn: JsonObject | undefined;
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (let pages = 0; pages < MAX_OFFICIAL_PAGE_REQUESTS; pages += 1) {
    const response = await listTurns({
      limit: 100,
      sortDirection: "desc",
      itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    });
    if ("error" in response && response.error !== undefined) {
      const error = response.error as { message?: unknown } | null;
      throw new Error(
        typeof error?.message === "string" ? error.message : "Official thread/turns/list failed",
      );
    }
    const page = response.result as { data?: unknown; nextCursor?: unknown } | undefined;
    if (!page || !Array.isArray(page.data)) throw new Error("Official thread/turns/list failed");
    if (latestTurn === undefined && page.data.length > 0) {
      latestTurn = page.data[0] as JsonObject | undefined;
    }
    turnCount += page.data.length;
    if (page.nextCursor === null || page.nextCursor === undefined) {
      const turnStartedAt =
        latestTurn?.status === "inProgress" && typeof latestTurn.startedAt === "number"
          ? isoTimestamp(latestTurn.startedAt * 1_000)
          : undefined;
      return {
        turnCount,
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
      };
    }
    if (
      typeof page.nextCursor !== "string" ||
      page.nextCursor.length === 0 ||
      seen.has(page.nextCursor)
    ) {
      throw new Error("Official thread/turns/list pagination did not advance");
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error("Official thread/turns/list pagination exceeded its request bound");
}
