import type { ChThread, ChTurn } from "./ch-thread-types.ts";
import type { ChThreadView } from "./ch-thread-view.ts";

const REMOTE_SCHEDULE_PREFIX = "remote:";
const MAX_DATE_SECONDS = 8.64e12;

export function remoteScheduleId(hostId: string, scheduleId: string): string {
  return (
    REMOTE_SCHEDULE_PREFIX + Buffer.from(JSON.stringify([hostId, scheduleId])).toString("base64url")
  );
}

type ThreadTimes = Pick<
  ChThread,
  "updatedAt" | "recencyAt" | "codexhostLastStartedAt" | "codexhostLastCompletedAt"
>;

function seconds(value: unknown): number {
  return typeof value === "number" && value >= 0 && value <= MAX_DATE_SECONDS ? value : -1;
}

/** Only inspect Turns already loaded by history. Catalog refreshes reuse the two scalars. */
function retainThreadActivity(
  row: ChThread,
  previous?: ChThread,
  turns?: readonly ChTurn[],
  loaded?: ChThread,
): ChThread {
  let start = Math.max(
    seconds(row.codexhostLastStartedAt),
    seconds(previous?.codexhostLastStartedAt),
    seconds(loaded?.codexhostLastStartedAt),
  );
  let end = Math.max(
    seconds(row.codexhostLastCompletedAt),
    seconds(previous?.codexhostLastCompletedAt),
    seconds(loaded?.codexhostLastCompletedAt),
  );
  for (const turn of turns ?? []) {
    const started = seconds(turn.startedAt);
    if (turn.codexhostTurnOutcome?.status === "unknown") continue;
    if (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted") {
      const completed = seconds(turn.completedAt);
      if (completed >= 0 && completed < started) continue;
      end = Math.max(end, completed);
    } else if (turn.status !== "inProgress" && turn.status !== "running") continue;
    start = Math.max(start, started);
  }
  // Native recency can reveal the next prompt before its Turn arrives. External Harnesses
  // also rewrite recency during background sync, so their real boundaries take precedence.
  const latest = Math.max(start, end);
  const prompt = seconds(row.recencyAt);
  if (latest >= 0 && row.modelProvider !== "codexhost" && prompt > latest) start = prompt;
  if (start >= 0) row.codexhostLastStartedAt = start;
  else if (row.codexhostLastStartedAt !== undefined) delete row.codexhostLastStartedAt;
  if (end >= 0) row.codexhostLastCompletedAt = end;
  else if (row.codexhostLastCompletedAt !== undefined) delete row.codexhostLastCompletedAt;
  return row;
}

/** Keep the catalog and the sequenced projection in sync without replacing history's blank flag. */
function syncActivity(row: ChThread, previous?: ChThread, view?: ChThreadView): ChThread {
  retainThreadActivity(row, previous, undefined, view?.thread);
  if (!view) return row;
  const { codexhostLastStartedAt: start, codexhostLastCompletedAt: end } = row;
  if (start === undefined && end === undefined) return row;
  if (start !== undefined) view.thread.codexhostLastStartedAt = start;
  if (end !== undefined) view.thread.codexhostLastCompletedAt = end;
  const metadata = view.log.projections.sessionListMetadata;
  if (!isRecord(metadata)) return row;
  const times = threadListTimes(row);
  if (
    metadata.lastStartedAt !== times.lastStartedAt ||
    metadata.lastCompletedAt !== times.lastCompletedAt
  )
    view.log.setProjection("sessionListMetadata", { ...metadata, ...times });
  return row;
}

/** Conversation activity for Web list ordering and labels; metadata writes keep their own clock. */
export function threadRecencyMs(thread: ThreadTimes): number {
  const latest = Math.max(
    seconds(thread.codexhostLastStartedAt),
    seconds(thread.codexhostLastCompletedAt),
  );
  const fallback = seconds(thread.recencyAt);
  if (latest >= 0) return latest * 1000;
  return (fallback >= 0 ? fallback : Math.max(0, seconds(thread.updatedAt))) * 1000;
}

function threadListTimes(row: ThreadTimes) {
  const start = seconds(row.codexhostLastStartedAt);
  const end = seconds(row.codexhostLastCompletedAt);
  return {
    lastPromptAt: threadRecencyMs(row),
    ...(start >= 0 ? { lastStartedAt: start * 1000 } : {}),
    ...(end >= 0 ? { lastCompletedAt: end * 1000 } : {}),
  };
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
  retainActivity: retainThreadActivity,
  syncActivity,
  times: threadListTimes,
} as const;

/** Build `sessionListMetadata` carrying recency plus optional `showInSidebar` and `scheduleRef`. */
export function threadListMeta(
  row: ThreadTimes & {
    readonly id?: string;
    readonly workspaceKind?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly projectPath?: string | null | undefined;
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
  const result: Record<string, unknown> = { blank, ...threadListTimes(row) };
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
