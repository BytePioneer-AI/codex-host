const REMOTE_SCHEDULE_PREFIX = "remote:";

export function remoteScheduleId(hostId: string, scheduleId: string): string {
  return (
    REMOTE_SCHEDULE_PREFIX + Buffer.from(JSON.stringify([hostId, scheduleId])).toString("base64url")
  );
}

/** Conversation activity for Web list ordering and labels; metadata writes keep their own clock. */
export function threadRecencyMs(thread: {
  updatedAt: number;
  recencyAt?: number | null | undefined;
}): number {
  return (thread.recencyAt ?? thread.updatedAt) * 1000;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build `sessionListMetadata` carrying recency plus optional `showInSidebar` and `scheduleRef`. */
export function threadListMeta(
  row: {
    updatedAt: number;
    recencyAt?: number | null | undefined;
    showInSidebar?: unknown;
    scheduleRef?: unknown;
  },
  blank: boolean,
  remoteHostId?: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = { blank, lastPromptAt: threadRecencyMs(row) };
  if (typeof row.showInSidebar === "boolean") result.showInSidebar = row.showInSidebar;
  if (
    row.scheduleRef &&
    typeof row.scheduleRef === "object" &&
    typeof (row.scheduleRef as { scheduleId?: unknown }).scheduleId === "string"
  ) {
    const ref = row.scheduleRef as { scheduleId: string; runId: string; runNumber: number };
    result.scheduleRef = remoteHostId
      ? { ...ref, scheduleId: remoteScheduleId(remoteHostId, ref.scheduleId) }
      : ref;
  }
  return result;
}
