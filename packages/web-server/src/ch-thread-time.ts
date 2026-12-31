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

export function effectiveThreadShowInSidebar(
  row: {
    readonly id: string;
    readonly showInSidebar?: boolean | undefined;
    readonly scheduleRef?: unknown;
  },
  visibility?: {
    readonly hiddenIds: ReadonlySet<string>;
    readonly visibleIds: ReadonlySet<string>;
  },
): boolean | undefined {
  if (visibility?.hiddenIds.has(row.id)) return false;
  if (row.showInSidebar === false && visibility?.visibleIds.has(row.id) && !row.scheduleRef) {
    return undefined;
  }
  return row.showInSidebar;
}

export function preserveThreadShowInSidebar<
  T extends {
    readonly id: string;
    readonly showInSidebar?: boolean | undefined;
    readonly scheduleRef?: unknown;
  },
>(
  thread: T,
  previous: {
    readonly id: string;
    readonly showInSidebar?: boolean | undefined;
    readonly scheduleRef?: unknown;
  },
  visibility?: {
    readonly hiddenIds: ReadonlySet<string>;
    readonly visibleIds: ReadonlySet<string>;
  },
): T {
  if (thread.showInSidebar !== undefined) return thread;
  const inherited = effectiveThreadShowInSidebar(previous, visibility);
  return inherited !== undefined ? { ...thread, showInSidebar: inherited } : thread;
}

export const threadSidebar = {
  effective: effectiveThreadShowInSidebar,
  preserve: preserveThreadShowInSidebar,
} as const;

/** Build `sessionListMetadata` carrying recency plus optional `showInSidebar` and `scheduleRef`. */
export function threadListMeta(
  row: {
    readonly id?: string;
    readonly workspaceKind?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly projectPath?: string | null | undefined;
    updatedAt: number;
    recencyAt?: number | null | undefined;
    showInSidebar?: unknown;
    scheduleRef?: unknown;
  },
  blank: boolean,
  remoteHostId?: string,
  visibility?: {
    readonly hiddenIds: ReadonlySet<string>;
    readonly visibleIds: ReadonlySet<string>;
  },
): Record<string, unknown> {
  const result: Record<string, unknown> = { blank, lastPromptAt: threadRecencyMs(row) };
  if (row.workspaceKind === "projectless" && !row.projectId) result.projectless = true;
  else if (row.projectPath !== undefined) result.projectPath = row.projectPath;
  const effectiveShow =
    typeof row.id === "string" && visibility !== undefined
      ? effectiveThreadShowInSidebar(
          {
            id: row.id,
            showInSidebar: typeof row.showInSidebar === "boolean" ? row.showInSidebar : undefined,
            scheduleRef: row.scheduleRef,
          },
          visibility,
        )
      : typeof row.showInSidebar === "boolean"
        ? row.showInSidebar
        : undefined;
  if (typeof effectiveShow === "boolean") result.showInSidebar = effectiveShow;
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
