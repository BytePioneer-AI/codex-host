import path from "node:path";

import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  type ExternalHarnessId,
  type JsonObject,
} from "@codexhost/protocol-core";

import { formatDelegationModel } from "./delegation-model-argument.js";
import type { DelegationThreadListItem } from "./delegation-types.js";

/**
 * What a workspace `thread list` row adds for coordinators checking dispatched work: Model and
 * Thinking for every row, and the Turn count and current Turn start only while the Thread runs,
 * because counting a native Codex Thread's Turns reads its whole history.
 */
export type ThreadListDetails = Pick<
  DelegationThreadListItem,
  "model" | "thinking" | "turnCount" | "turnStartedAt"
>;

/** `--cwd-prefix`: the directory itself or any workspace below it. */
export function withinCwdPrefix(cwd: string | undefined, prefix: string): boolean {
  if (cwd === undefined) return false;
  const relative = path.relative(prefix, cwd);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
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
  return {
    turnCount: turnIds.size,
    ...(active?.startedAtMs !== undefined
      ? { turnStartedAt: new Date(active.startedAtMs).toISOString() }
      : {}),
  };
}

/** Native Codex Turns newest first and without Items, so only their count and start are read. */
export async function officialTurnDetails(
  listTurns: (params: JsonObject) => Promise<JsonObject>,
): Promise<ThreadListDetails> {
  let turnCount = 0;
  let startedAt: unknown;
  let cursor: string | null = null;
  do {
    const response = await listTurns({
      limit: 100,
      sortDirection: "desc",
      itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    });
    const page = response.result as { data?: unknown; nextCursor?: unknown } | undefined;
    if (!page || !Array.isArray(page.data)) throw new Error("Official thread/turns/list failed");
    if (turnCount === 0) startedAt = (page.data[0] as JsonObject | undefined)?.startedAt;
    turnCount += page.data.length;
    cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
  } while (cursor);
  return {
    turnCount,
    ...(typeof startedAt === "number"
      ? { turnStartedAt: new Date(startedAt * 1000).toISOString() }
      : {}),
  };
}
