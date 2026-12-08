/** Pure live delegation state derivation shared by GroupLiveStack and GroupDelegationGroup. */
import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { GroupLiveMemberEntry } from "./live-observer.ts";

export interface QueuedDelegationTask {
  readonly dispatchId: string;
  readonly member: GroupMember | undefined;
  readonly name: string;
  readonly taskSummary?: string | undefined;
}

export interface LiveDelegationAssignments {
  /** Currently executing dispatchId per active (in liveEntries) member. */
  readonly runningDispatchIdByMember: ReadonlyMap<string, string>;
  /** Queued dispatchIds strictly following the running dispatch for each active member. */
  readonly queuedDispatchIdsByMember: ReadonlyMap<string, ReadonlySet<string>>;
  /** Ordered queued tasks across currently active members (empty whenever liveEntries is empty). */
  readonly queuedTasks: readonly QueuedDelegationTask[];
  /** Member IDs that currently have an active (running) background dispatch. */
  readonly activeDispatchMemberIds: ReadonlySet<string>;
}

export interface WorkbenchLiveProjection {
  readonly backgroundWorkerEntries: readonly GroupLiveMemberEntry[];
  readonly foregroundEntries: readonly GroupLiveMemberEntry[];
  readonly hiddenLeadWaitingEntry: GroupLiveMemberEntry | undefined;
  readonly queuedTasks: readonly QueuedDelegationTask[];
  readonly recentlyReportedNames: readonly string[];
  readonly showWorkbenchTicker: boolean;
}

const TASK_TIMESTAMP_TOLERANCE_MS = 5_000;

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isMemberSystemBarrier(
  msg: GroupMessage,
  member: GroupMember | undefined,
  memberId: string,
): boolean {
  if (msg.senderType !== "system") return false;
  if (msg.targetMemberIds && msg.targetMemberIds.length > 0) {
    return msg.targetMemberIds.includes(memberId);
  }
  const content = msg.content.trim();
  const isResetNotice = content.includes("context reset (fresh session started)");
  const isFailureNotice = content.includes("failed to reply");
  if (isResetNotice || isFailureNotice) {
    const displayName = member?.displayName.trim();
    if (!displayName) return false;
    return content.startsWith(`${displayName} `);
  }
  // Room-wide breaker / stop system notices terminate all seats' in-flight rounds;
  // ordinary user `--notice` system posts do not terminate active/queued work.
  return (
    content.includes("Automatic relay reached") ||
    content.includes("auto-relay") ||
    content.includes("relay paused") ||
    content.includes("hop limit") ||
    content.includes("wake limit")
  );
}

function selectActiveBatchForMember(
  member: GroupMember | undefined,
  memberId: string,
  unreportedDispatches: readonly GroupMessage[],
  messages: readonly GroupMessage[],
  leaderMemberId: string | undefined,
  dispatchSeqById: ReadonlyMap<string, number>,
): {
  readonly running: GroupMessage;
  readonly queued: readonly GroupMessage[];
} | null {
  if (unreportedDispatches.length === 0) return null;

  // Any dispatch predating a completed FIFO dispatch's own dispatchSeq, this member's own latest
  // public reply, or a newer direct non-dispatch public message targeting this member belongs to
  // an earlier round. Do NOT cut at a report's own seq, because queued dispatches for this member
  // were appended before that report arrived.
  let latestCompletedDispatchSeq = 0;
  let latestMemberPublicSeq = 0;
  let latestDirectPublicSeq = 0;
  for (const msg of messages) {
    if (msg.senderMemberId === memberId) {
      if (msg.channel === "internal" && msg.kind === "report") {
        const completedSeq =
          (msg.dispatchId ? dispatchSeqById.get(msg.dispatchId) : undefined) ?? msg.replyToSeq;
        if (completedSeq !== undefined && completedSeq > latestCompletedDispatchSeq) {
          latestCompletedDispatchSeq = completedSeq;
        }
      } else if (msg.channel !== "internal" && msg.seq > latestMemberPublicSeq) {
        latestMemberPublicSeq = msg.seq;
      }
    }
    if (
      msg.channel !== "internal" &&
      msg.senderType !== "system" &&
      !(msg.kind === "dispatch" && Boolean(msg.dispatchId)) &&
      (msg.targetMemberIds?.includes(memberId) || msg.mentionedMemberIds.includes(memberId)) &&
      msg.seq > latestDirectPublicSeq
    ) {
      latestDirectPublicSeq = msg.seq;
    }
  }
  const latestHardCutoffSeq = Math.max(
    latestCompletedDispatchSeq,
    latestMemberPublicSeq,
    latestDirectPublicSeq,
  );
  let candidates = unreportedDispatches.filter((msg) => msg.seq > latestHardCutoffSeq);
  if (candidates.length === 0) return null;

  // Cut away dispatches stranded before a later system barrier targeting this member (context
  // reset, failure, or room-wide breaker) or a Lead public summary message wrapping an earlier round.
  if (candidates.length > 1) {
    const newestCandidateSeq = candidates[candidates.length - 1]!.seq;
    let latestRoundBarrierSeq = 0;
    for (const msg of messages) {
      if (msg.seq >= newestCandidateSeq) break;
      const isSystemBarrier = isMemberSystemBarrier(msg, member, memberId);
      const isLeadPublicWrap =
        leaderMemberId !== undefined &&
        msg.channel !== "internal" &&
        msg.senderMemberId === leaderMemberId;
      if ((isSystemBarrier || isLeadPublicWrap) && msg.seq > latestRoundBarrierSeq) {
        latestRoundBarrierSeq = msg.seq;
      }
    }
    if (latestRoundBarrierSeq > 0) {
      const postBarrier = candidates.filter((msg) => msg.seq > latestRoundBarrierSeq);
      if (postBarrier.length > 0) {
        candidates = postBarrier;
      }
    }
  }

  let headIndex = 0;
  const currentTask = member?.currentTask?.trim();
  const currentTaskAtMs = parseIsoMs(member?.currentTaskAt);

  if (currentTask) {
    const matchedIndices: number[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (candidates[i]!.taskSummary?.trim() === currentTask) {
        matchedIndices.push(i);
      }
    }
    if (matchedIndices.length === 1) {
      headIndex = matchedIndices[0]!;
    } else if (matchedIndices.length > 1) {
      if (currentTaskAtMs !== undefined) {
        let bestIdx = matchedIndices[matchedIndices.length - 1]!;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const idx of matchedIndices) {
          const msgMs = parseIsoMs(candidates[idx]!.createdAt);
          if (msgMs === undefined) continue;
          const dist = Math.abs(msgMs - currentTaskAtMs);
          if (dist <= bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
        }
        headIndex = bestIdx;
      } else {
        headIndex = matchedIndices[matchedIndices.length - 1]!;
      }
    } else if (currentTaskAtMs !== undefined) {
      const idx = candidates.findIndex((msg) => {
        const msgMs = parseIsoMs(msg.createdAt);
        return msgMs !== undefined && msgMs >= currentTaskAtMs - TASK_TIMESTAMP_TOLERANCE_MS;
      });
      if (idx < 0) return null;
      headIndex = idx;
    }
  } else if (currentTaskAtMs !== undefined) {
    const idx = candidates.findIndex((msg) => {
      const msgMs = parseIsoMs(msg.createdAt);
      return msgMs !== undefined && msgMs >= currentTaskAtMs - TASK_TIMESTAMP_TOLERANCE_MS;
    });
    if (idx < 0) return null;
    headIndex = idx;
  }

  return {
    running: candidates[headIndex]!,
    queued: candidates.slice(headIndex + 1),
  };
}

/**
 * Derive which unreported internal dispatches are genuinely running or queued right now.
 * Idle members (not in `liveMemberIds`) never produce running or queued entries so stopped,
 * failed, or muted historical dispatches stay archived instead of pinning live UI or timers.
 */
export function deriveLiveDelegationAssignments(
  room: Pick<GroupRoom, "members" | "leaderMemberId" | "relayPaused">,
  messages: readonly GroupMessage[],
  liveMemberIds: ReadonlySet<string>,
): LiveDelegationAssignments {
  const runningDispatchIdByMember = new Map<string, string>();
  const queuedDispatchIdsByMember = new Map<string, Set<string>>();
  const queuedTasks: QueuedDelegationTask[] = [];
  const activeDispatchMemberIds = new Set<string>();

  if (liveMemberIds.size === 0 || messages.length === 0) {
    return {
      runningDispatchIdByMember,
      queuedDispatchIdsByMember,
      queuedTasks,
      activeDispatchMemberIds,
    };
  }

  const memberById = new Map(room.members.map((member) => [member.memberId, member]));
  const reportedIds = new Set<string>();
  const dispatchSeqById = new Map<string, number>();
  for (const msg of messages) {
    if (msg.channel === "internal" && msg.dispatchId) {
      if (msg.kind === "report") reportedIds.add(msg.dispatchId);
      else if (msg.kind === "dispatch") dispatchSeqById.set(msg.dispatchId, msg.seq);
    }
  }

  const unreportedByMember = new Map<string, GroupMessage[]>();
  for (const msg of messages) {
    if (msg.channel !== "internal" || msg.kind !== "dispatch" || !msg.dispatchId) continue;
    if (reportedIds.has(msg.dispatchId)) continue;
    const tid = msg.targetMemberIds?.[0] ?? msg.mentionedMemberIds[0];
    if (!tid || !liveMemberIds.has(tid)) continue;
    const list = unreportedByMember.get(tid);
    if (list) list.push(msg);
    else unreportedByMember.set(tid, [msg]);
  }

  for (const [memberId, unreported] of unreportedByMember) {
    const member = memberById.get(memberId);
    const batch = selectActiveBatchForMember(
      member,
      memberId,
      unreported,
      messages,
      room.leaderMemberId,
      dispatchSeqById,
    );
    if (!batch || !batch.running.dispatchId) continue;
    runningDispatchIdByMember.set(memberId, batch.running.dispatchId);
    activeDispatchMemberIds.add(memberId);
    if (batch.queued.length > 0) {
      const queuedSet = new Set<string>();
      for (const msg of batch.queued) {
        if (!msg.dispatchId) continue;
        queuedSet.add(msg.dispatchId);
        queuedTasks.push({
          dispatchId: msg.dispatchId,
          member,
          name: member?.displayName ?? memberId,
          taskSummary: msg.taskSummary,
        });
      }
      if (queuedSet.size > 0) {
        queuedDispatchIdsByMember.set(memberId, queuedSet);
      }
    }
  }

  return {
    runningDispatchIdByMember,
    queuedDispatchIdsByMember,
    queuedTasks,
    activeDispatchMemberIds,
  };
}

/**
 * Partition live member entries into background worker ticker vs foreground stream for Workbench mode.
 * Guarantees `showWorkbenchTicker === false` whenever `liveEntries` is empty.
 */
export function computeWorkbenchLiveProjection(
  room: Pick<GroupRoom, "members" | "leaderMemberId" | "relayPaused"> | undefined,
  messages: readonly GroupMessage[] | undefined,
  liveEntries: readonly GroupLiveMemberEntry[],
  collapseBackgroundWorkers: boolean,
): WorkbenchLiveProjection {
  if (!collapseBackgroundWorkers || !room || liveEntries.length === 0) {
    return {
      backgroundWorkerEntries: [],
      foregroundEntries: liveEntries,
      hiddenLeadWaitingEntry: undefined,
      queuedTasks: [],
      recentlyReportedNames: [],
      showWorkbenchTicker: false,
    };
  }

  const allMessages = messages ?? [];
  const memberById = new Map(room.members.map((member) => [member.memberId, member]));
  const liveMemberIds = new Set(liveEntries.map((entry) => entry.member.memberId));
  const assignments = deriveLiveDelegationAssignments(room, allMessages, liveMemberIds);

  const recentlyReportedNames: string[] = [];
  const seenReported = new Set<string>();
  for (let i = allMessages.length - 1; i >= 0; i -= 1) {
    const msg = allMessages[i]!;
    if (msg.channel !== "internal") break;
    if (msg.kind === "report" && msg.senderMemberId) {
      const name = memberById.get(msg.senderMemberId)?.displayName ?? msg.senderName ?? "";
      if (name && !seenReported.has(name)) {
        seenReported.add(name);
        recentlyReportedNames.unshift(name);
      }
    }
  }

  const leaderMemberId = room.leaderMemberId;
  const backgroundWorkerEntries: GroupLiveMemberEntry[] = [];
  const foregroundEntries: GroupLiveMemberEntry[] = [];
  let hiddenLeadWaitingEntry: GroupLiveMemberEntry | undefined;

  for (const entry of liveEntries) {
    if (entry.activity.phase === "needs-you") {
      foregroundEntries.push(entry);
      continue;
    }
    const isWorkerWithBgDispatch =
      entry.member.memberId !== leaderMemberId &&
      assignments.activeDispatchMemberIds.has(entry.member.memberId);
    if (isWorkerWithBgDispatch) {
      backgroundWorkerEntries.push(entry);
    } else {
      foregroundEntries.push(entry);
    }
  }

  if (
    backgroundWorkerEntries.length > 0 ||
    assignments.queuedTasks.length > 0 ||
    recentlyReportedNames.length > 0
  ) {
    const leadIdx = foregroundEntries.findIndex(
      (entry) =>
        entry.member.memberId === leaderMemberId &&
        entry.activity.phase !== "needs-you" &&
        !(entry.activity.phase === "streaming" && Boolean(entry.activity.streamingText)),
    );
    if (leadIdx >= 0) {
      hiddenLeadWaitingEntry = foregroundEntries.splice(leadIdx, 1)[0];
    }
  }

  const showWorkbenchTicker =
    backgroundWorkerEntries.length > 0 ||
    assignments.queuedTasks.length > 0 ||
    hiddenLeadWaitingEntry !== undefined;

  return {
    backgroundWorkerEntries,
    foregroundEntries,
    hiddenLeadWaitingEntry,
    queuedTasks: assignments.queuedTasks,
    recentlyReportedNames,
    showWorkbenchTicker,
  };
}
