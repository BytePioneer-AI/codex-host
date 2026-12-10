import { z } from "zod";
import { remotePeerHostIdSchema } from "./remote-peers.js";

export const THREAD_WATCH_ALL_MEMBER_STATES = [
  "pending",
  "running",
  "verifying",
  "completed",
  "failed",
  "interrupted",
  "needsInput",
  "timedOut",
  "unreadable",
  "notFound",
  "cancelled",
] as const;
export const THREAD_WATCH_ALL_SETTLE_REASONS = [
  "allCompleted",
  "memberFailed",
  "memberInterrupted",
  "memberNeedsInput",
  "memberTimedOut",
  "memberUnreadable",
  "memberNotFound",
  "memberCancelled",
  "watchTimedOut",
] as const;

export const threadWatchAllMemberSchema = z
  .object({
    threadId: z.string().regex(/^[^\s()<>"?#/]+$/u),
    hostId: remotePeerHostIdSchema.optional(),
    label: z.string().min(1),
    state: z.enum(THREAD_WATCH_ALL_MEMBER_STATES),
    lastObservedAt: z.iso.datetime().nullable(),
    turnId: z.string().min(1).optional(),
    interactionId: z.string().min(1).optional(),
    note: z.string().optional(),
  })
  .refine((m) => m.state !== "needsInput" || Boolean(m.turnId && m.interactionId));
export type ThreadMemberObservation = z.infer<typeof threadWatchAllMemberSchema>;
export type ThreadWatchAllSettleReason = (typeof THREAD_WATCH_ALL_SETTLE_REASONS)[number];

export interface ThreadWatchAllNotice {
  watchSetId: string;
  reason: ThreadWatchAllSettleReason;
  completedCount: number;
  members: ThreadMemberObservation[];
}

const prefix = "[codexhost thread watch-all]";
function safeLabel(label: string, fallback: string): string {
  return label.replace(/[\[\]\r\n]/gu, " ").trim() || fallback;
}

export function formatThreadWatchAllNotice(notice: ThreadWatchAllNotice): string {
  const lines = notice.members.map(({ threadId, hostId, label, state, ...observation }) => {
    const query = hostId ? `?hostId=${encodeURIComponent(hostId)}` : "";
    return `- [${safeLabel(label, threadId)}](thread://${threadId}${query}): ${state} ${JSON.stringify(observation)}`;
  });
  return [
    `${prefix} watchSetId=${notice.watchSetId} reason=${notice.reason} completed=${notice.completedCount}/${lines.length}`,
    ...lines,
  ].join("\n");
}

export function parseThreadWatchAllNotice(text: string): ThreadWatchAllNotice | undefined {
  const [header = "", ...lines] = text.trim().split(/\r?\n/u);
  const match =
    /^\[codexhost thread watch-all\] watchSetId=([\w-]+) reason=(\w+) completed=(\d+)\/(\d+)$/u.exec(
      header,
    );
  if (!match || lines.length === 0 || lines.length > 64 || lines.length !== Number(match[4]))
    return undefined;
  const reason = z.enum(THREAD_WATCH_ALL_SETTLE_REASONS).safeParse(match[2]);
  if (!reason.success) return undefined;
  const members: ThreadMemberObservation[] = [];
  const targets = new Set<string>();
  try {
    for (const line of lines) {
      const row =
        /^- \[([^\]\[\n]+)\]\(thread:\/\/([^\s()<>"?#/]+)(?:\?hostId=([^&#()\s]+))?\): (\w+) (\{.*\})$/u.exec(
          line,
        );
      if (!row) return undefined;
      const [, label, threadId, rawHost, state, raw] = row;
      const metadata = JSON.parse(raw!);
      if (
        !metadata ||
        Object.keys(metadata).some(
          (k) => !["lastObservedAt", "turnId", "interactionId", "note"].includes(k),
        )
      )
        return undefined;
      const member = threadWatchAllMemberSchema.parse({
        ...metadata,
        threadId,
        label,
        state,
        ...(rawHost ? { hostId: decodeURIComponent(rawHost) } : {}),
      });
      const key = JSON.stringify([member.hostId ?? "local", member.threadId]);
      if (targets.has(key)) return undefined;
      targets.add(key);
      members.push(member);
    }
  } catch {
    return undefined;
  }
  const completedCount = members.filter((m) => m.state === "completed").length;
  if (
    completedCount !== Number(match[3]) ||
    (reason.data === "allCompleted") !== (completedCount === members.length)
  )
    return undefined;
  if (
    reason.data.startsWith("member") &&
    !members.some((m) => reason.data.toLowerCase() === "member" + m.state.toLowerCase())
  )
    return undefined;
  return { watchSetId: match[1]!, reason: reason.data, completedCount, members };
}
