import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  isEscapedGroupMention,
  maskGroupMentionCode,
  maskGroupMentionLinks,
  splitGroupMentionSegments,
} from "@codexhost/shared-contracts/group-chat";
import type {
  GroupMember,
  GroupRoom,
  GroupUnmentionedPolicy,
  GroupsUpdateParams,
} from "@codexhost/shared-contracts";

export interface ComposerMentionSpan {
  readonly start: number;
  readonly end: number;
  readonly token: string;
  readonly label: string;
  readonly target: string;
}

export interface MentionDraft {
  readonly text: string;
  readonly spans: readonly ComposerMentionSpan[];
}

type ReplyTargetRoom = Pick<
  GroupRoom,
  "members" | "unmentionedPolicy" | "unmentionedMemberId" | "lastSpeakerMemberId"
>;

export type ReplyPolicyPatch = Pick<
  GroupsUpdateParams,
  "unmentionedPolicy" | "unmentionedMemberId"
>;

export type ReplyPolicySelectionId = `policy:${GroupUnmentionedPolicy}` | `member:${string}`;

export interface PendingReplyPolicy {
  readonly id: ReplyPolicySelectionId;
  readonly patch: ReplyPolicyPatch;
}

export interface RoomLeaderQueueState {
  /** Optimistic leader choice while a save is in-flight/queued (`null` = off, `undefined` = idle). */
  readonly pendingLeaderId: string | null | undefined;
  /** Error from the room's latest settled request, retained until cleared or superseded. */
  readonly error: unknown;
}

export interface LatestLeaderQueue {
  select(
    roomId: string,
    leaderMemberId: string | null,
    savedLeaderMemberId: string | null,
    apply: (leaderMemberId: string | null) => Promise<void>,
  ): void;
  clearError(roomId: string): void;
  clearRoom(roomId: string): void;
}

export interface LatestPolicyQueue {
  select(
    id: string,
    savedId: ReplyPolicySelectionId,
    apply: (patch: ReplyPolicyPatch) => Promise<void>,
  ): void;
  reset(): void;
}

export interface AutoReplyMentionMarker {
  readonly target: string;
  readonly token: string;
}

export type GroupReplyTargetResolution =
  | {
      readonly kind: "all" | "members";
      readonly source: "explicit" | "reply" | "default";
      readonly members: readonly GroupMember[];
    }
  | {
      readonly kind: "none";
      readonly source: "explicit" | "default";
      readonly members: readonly [];
      readonly reason?:
        | "no_last_speaker"
        | "no_active_members"
        | "muted_mention"
        | "removed_mention"
        | "muted_default_member"
        | "no_default_member";
    };

export function resolveReplyPolicySelectionId(
  room: Pick<GroupRoom, "unmentionedPolicy" | "unmentionedMemberId">,
): ReplyPolicySelectionId {
  return room.unmentionedMemberId !== undefined
    ? `member:${room.unmentionedMemberId}`
    : `policy:${room.unmentionedPolicy}`;
}

export function parseReplyPolicySelectionId(id: string): PendingReplyPolicy | null {
  if (id.startsWith("member:")) {
    const memberId = id.slice("member:".length);
    if (!memberId) return null;
    return {
      id: `member:${memberId}`,
      patch: { unmentionedPolicy: "none", unmentionedMemberId: memberId },
    };
  }
  if (id === "policy:none" || id === "policy:last_speaker" || id === "policy:all") {
    const policy = id.slice("policy:".length) as GroupUnmentionedPolicy;
    return { id, patch: { unmentionedPolicy: policy } };
  }
  return null;
}

export function applyPendingReplyPolicy<T extends ReplyTargetRoom>(
  room: T,
  pending: PendingReplyPolicy | null,
): T {
  if (pending === null) return room;
  const nextMemberId =
    pending.patch.unmentionedMemberId === null ? undefined : pending.patch.unmentionedMemberId;
  if (nextMemberId !== undefined) {
    return { ...room, unmentionedPolicy: "none", unmentionedMemberId: nextMemberId };
  }
  const { unmentionedMemberId: _cleared, ...rest } = room;
  return { ...rest, unmentionedPolicy: pending.patch.unmentionedPolicy ?? "none" } as T;
}

/**
 * Serialize default-reply policy updates while keeping optimistic UI pinned to the latest user choice.
 * Fast A -> B -> A clicks while B is still in-flight enqueue A instead of skipping it against stale props.
 */
export function createLatestPolicyQueue(options: {
  readonly onPendingChange: (pending: PendingReplyPolicy | null) => void;
  readonly onError: (error: unknown) => void;
}): LatestPolicyQueue {
  let resetEpoch = 0;
  let latestSeq = 0;
  let pending: (PendingReplyPolicy & { readonly seq: number }) | null = null;
  let queued: (PendingReplyPolicy & { readonly seq: number }) | null = null;
  let inFlight = false;
  let currentApply: ((patch: ReplyPolicyPatch) => Promise<void>) | null = null;

  const drain = async (
    initial: PendingReplyPolicy & { readonly seq: number },
    epoch: number,
  ): Promise<void> => {
    inFlight = true;
    let active: (PendingReplyPolicy & { readonly seq: number }) | null = initial;
    try {
      while (active !== null && epoch === resetEpoch) {
        const item = active;
        active = null;
        const apply = currentApply;
        try {
          if (apply !== null) await apply(item.patch);
        } catch (error: unknown) {
          if (epoch !== resetEpoch) return;
          if (latestSeq === item.seq) {
            pending = null;
            options.onPendingChange(null);
            options.onError(error);
          }
        }
        if (epoch !== resetEpoch) return;
        if (queued !== null) {
          active = queued;
          queued = null;
        } else if (latestSeq === item.seq && pending?.seq === item.seq) {
          pending = null;
          options.onPendingChange(null);
        }
      }
    } finally {
      if (epoch === resetEpoch) inFlight = false;
    }
  };

  return {
    select(id, savedId, apply) {
      const parsed = parseReplyPolicySelectionId(id);
      if (parsed === null) return;
      const effectiveId = pending?.id ?? savedId;
      if (parsed.id === effectiveId) return;
      const next = { ...parsed, seq: ++latestSeq };
      pending = next;
      currentApply = apply;
      options.onPendingChange(parsed);
      if (inFlight) {
        queued = next;
        return;
      }
      void drain(next, resetEpoch);
    },
    reset() {
      resetEpoch += 1;
      latestSeq += 1;
      pending = null;
      queued = null;
      inFlight = false;
      currentApply = null;
      options.onPendingChange(null);
    },
  };
}

/**
 * Serialize leader-mode updates per room for a persistent owner (such as `GroupStore`) so in-flight
 * and queued saves keep strict ordering across room switches and page unmounts/remounts. Each room
 * also retains its latest settled error until a new selection, successful retry, or room removal.
 */
export function createLatestLeaderQueue(options: {
  readonly onStateChange: (roomId: string, state: RoomLeaderQueueState) => void;
}): LatestLeaderQueue {
  interface QueuedLeaderUpdate {
    readonly leaderMemberId: string | null;
    readonly seq: number;
    readonly apply: (leaderMemberId: string | null) => Promise<void>;
  }

  interface RoomQueueEntry {
    latestSeq: number;
    pending: { readonly leaderMemberId: string | null; readonly seq: number } | null;
    queued: QueuedLeaderUpdate | null;
    error: unknown;
    inFlight: boolean;
    cleared: boolean;
  }

  const rooms = new Map<string, RoomQueueEntry>();

  const emit = (roomId: string, entry: RoomQueueEntry): void => {
    options.onStateChange(roomId, {
      pendingLeaderId: entry.pending !== null ? entry.pending.leaderMemberId : undefined,
      error: entry.error,
    });
  };

  const cleanupIfIdle = (roomId: string, entry: RoomQueueEntry): void => {
    if (
      !entry.inFlight &&
      entry.pending === null &&
      entry.queued === null &&
      entry.error === null &&
      rooms.get(roomId) === entry
    ) {
      rooms.delete(roomId);
    }
  };

  const getOrCreate = (roomId: string): RoomQueueEntry => {
    let entry = rooms.get(roomId);
    if (entry === undefined) {
      entry = {
        latestSeq: 0,
        pending: null,
        queued: null,
        error: null,
        inFlight: false,
        cleared: false,
      };
      rooms.set(roomId, entry);
    }
    return entry;
  };

  const drain = async (
    roomId: string,
    entry: RoomQueueEntry,
    initial: QueuedLeaderUpdate,
  ): Promise<void> => {
    entry.inFlight = true;
    let active: QueuedLeaderUpdate | null = initial;
    try {
      while (active !== null && !entry.cleared && rooms.get(roomId) === entry) {
        const item = active;
        active = null;
        try {
          await item.apply(item.leaderMemberId);
          if (entry.cleared || rooms.get(roomId) !== entry) return;
          if (entry.queued !== null) {
            active = entry.queued;
            entry.queued = null;
          } else if (entry.latestSeq === item.seq && entry.pending?.seq === item.seq) {
            entry.pending = null;
            entry.error = null;
            emit(roomId, entry);
          }
        } catch (error: unknown) {
          if (entry.cleared || rooms.get(roomId) !== entry) return;
          if (entry.queued !== null) {
            active = entry.queued;
            entry.queued = null;
          } else if (entry.latestSeq === item.seq) {
            entry.pending = null;
            entry.error = error ?? new Error(String(error));
            emit(roomId, entry);
          }
        }
      }
    } finally {
      entry.inFlight = false;
      cleanupIfIdle(roomId, entry);
    }
  };

  return {
    select(roomId, leaderMemberId, savedLeaderMemberId, apply) {
      const entry = getOrCreate(roomId);
      const effective = entry.pending !== null ? entry.pending.leaderMemberId : savedLeaderMemberId;
      if (leaderMemberId === effective) {
        if (entry.error !== null) {
          entry.error = null;
          emit(roomId, entry);
          cleanupIfIdle(roomId, entry);
        }
        return;
      }
      const next: QueuedLeaderUpdate = { leaderMemberId, seq: ++entry.latestSeq, apply };
      entry.pending = { leaderMemberId, seq: next.seq };
      entry.error = null;
      emit(roomId, entry);
      if (entry.inFlight) {
        entry.queued = next;
        return;
      }
      void drain(roomId, entry, next);
    },
    clearError(roomId) {
      const entry = rooms.get(roomId);
      if (entry === undefined || entry.error === null) return;
      entry.error = null;
      emit(roomId, entry);
      cleanupIfIdle(roomId, entry);
    },
    clearRoom(roomId) {
      const entry = rooms.get(roomId);
      if (entry === undefined) return;
      entry.cleared = true;
      entry.pending = null;
      entry.queued = null;
      entry.error = null;
      rooms.delete(roomId);
      emit(roomId, entry);
    },
  };
}

export function reconcileMentionSpans(
  prevText: string,
  nextText: string,
  spans: readonly ComposerMentionSpan[],
): ComposerMentionSpan[] {
  if (spans.length === 0) return [];
  if (prevText === nextText) return [...spans];
  let prefixLen = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefixLen < minLen && prevText[prefixLen] === nextText[prefixLen]) prefixLen++;
  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    prevText[prevText.length - 1 - suffixLen] === nextText[nextText.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }
  const prevEditEnd = prevText.length - suffixLen;
  const delta = nextText.length - prevText.length;
  const nextSpans: ComposerMentionSpan[] = [];
  for (const span of spans) {
    if (span.end <= prefixLen) {
      if (nextText.slice(span.start, span.end) === span.token) nextSpans.push(span);
    } else if (span.start >= prevEditEnd) {
      const start = span.start + delta;
      const end = span.end + delta;
      if (nextText.slice(start, end) === span.token) nextSpans.push({ ...span, start, end });
    }
  }
  return nextSpans;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_/-]/u.test(char);
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}| {0,3}\t)/u.test(line);
}

function serializeSpans(draft: MentionDraft): string {
  const sorted = [...draft.spans].sort((a, b) => a.start - b.start);
  const prose =
    sorted.length > 0 ? maskGroupMentionLinks(maskGroupMentionCode(draft.text)) : draft.text;
  let output = "";
  let cursor = 0;
  for (const span of sorted) {
    if (span.start < cursor || prose.slice(span.start, span.end) !== span.token) continue;
    output += draft.text.slice(cursor, span.start);
    output += formatGroupMemberMentionLink(span.label, span.target);
    cursor = span.end;
  }
  return output + draft.text.slice(cursor);
}

/** Serialize structured spans and hand-typed prose mentions as Host-readable mention links. */
export function serializeMentionDraft(
  draft: MentionDraft,
  members: readonly GroupMember[],
): string {
  const content = serializeSpans(draft).trimEnd();
  const firstLine = content.replace(/^(?:[ \t]*\r?\n)+/u, "");
  // Trimming the first line's indentation would turn a code example into prose.
  const message = isIndentedCodeLine(firstLine) ? firstLine : firstLine.trimStart();
  if (!message.includes("@")) return message;

  const targets = new Map<string, string>();
  const tokens: string[] = [];
  const register = (token: string, target: string): void => {
    const label = token.trim().replace(/^@+/u, "");
    const key = label.toLowerCase();
    if (!label || targets.has(key)) return;
    targets.set(key, target);
    tokens.push(label);
  };
  register(GROUP_MEMBER_MENTION_ALL_TARGET, GROUP_MEMBER_MENTION_ALL_TARGET);
  register("所有人", GROUP_MEMBER_MENTION_ALL_TARGET);
  for (const status of ["active", "muted"] as const) {
    const candidates = members.filter((member) => member.status === status);
    for (const member of candidates) register(member.displayName, member.memberId);
    for (const member of candidates) register(member.handle, member.memberId);
  }
  tokens.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_+./@-])@(!?)(${tokens.map(escapeRegex).join("|")})`,
    "giu",
  );

  let output = "";
  let cursor = 0;
  let offset = 0;
  for (const segment of splitGroupMentionSegments(maskGroupMentionCode(message))) {
    if (segment.kind === "mention") {
      offset += segment.raw.length;
      continue;
    }
    for (const match of maskGroupMentionLinks(segment.text).matchAll(pattern)) {
      const steer = match[1] === "!";
      if (steer && isEscapedGroupMention(segment.text, match.index)) continue;
      const label = match[2]!;
      const end = match.index + match[0].length;
      const nextChar = segment.text[end];
      if (
        isAsciiWordChar(label.at(-1)) &&
        (isAsciiWordChar(nextChar) ||
          (nextChar === "." && /[\p{L}\p{N}]/u.test(segment.text[end + 1] ?? "")))
      ) {
        continue;
      }
      const target = targets.get(label.toLowerCase());
      if (target === undefined || (steer && target === GROUP_MEMBER_MENTION_ALL_TARGET)) continue;
      output += message.slice(cursor, offset + match.index);
      output += formatGroupMemberMentionLink((steer ? "!" : "") + label, target);
      cursor = offset + end;
    }
    offset += segment.text.length;
  }
  return output + message.slice(cursor);
}

/** Explicit same-turn corrections bypass the unsent queue, even if all targets are busy. */
export function hasGroupSteerMention(content: string): boolean {
  return splitGroupMentionSegments(maskGroupMentionCode(content)).some(
    (segment) =>
      segment.kind === "mention" &&
      segment.label.startsWith("!") &&
      segment.target !== GROUP_MEMBER_MENTION_ALL_TARGET,
  );
}

/** True when the draft already explicitly mentions `targetId` (span or hand-typed prose). */
export function draftExplicitlyMentionsMember(
  draft: MentionDraft,
  members: readonly GroupMember[],
  targetId: string,
): boolean {
  if (draft.spans.some((span) => span.target === targetId)) return true;
  if (!draft.text.includes("@")) return false;
  const serialized = serializeMentionDraft(draft, members);
  for (const segment of splitGroupMentionSegments(maskGroupMentionCode(serialized))) {
    if (segment.kind === "mention" && segment.target === targetId) return true;
  }
  return false;
}

function stripLeadingAutoReplyMention(
  draft: MentionDraft,
  marker: AutoReplyMentionMarker | null,
): MentionDraft {
  if (marker === null || draft.spans.length === 0) return draft;
  const first = draft.spans[0]!;
  if (
    first.start !== 0 ||
    first.target !== marker.target ||
    first.token !== marker.token ||
    draft.text.slice(0, first.end) !== first.token
  ) {
    return draft;
  }
  const removeEnd = draft.text[first.end] === " " ? first.end + 1 : first.end;
  const nextText = draft.text.slice(removeEnd);
  const nextSpans: ComposerMentionSpan[] = [];
  for (let i = 1; i < draft.spans.length; i += 1) {
    const span = draft.spans[i]!;
    if (span.start < removeEnd) continue;
    nextSpans.push({
      ...span,
      start: span.start - removeEnd,
      end: span.end - removeEnd,
    });
  }
  return { text: nextText, spans: nextSpans };
}

/**
 * Update the composer draft when the user clicks Reply on a message:
 * - Replaces any previous untouched auto-inserted leading `@member ` instead of stacking `@B @A `.
 * - Only auto-prepends when `targetMember` is an active member.
 * - Skips inserting a duplicate when the draft already mentions that member (span or hand-typed).
 */
export function applyAutoReplyMentionDraft(input: {
  readonly draft: MentionDraft;
  readonly members: readonly GroupMember[];
  readonly targetMember: Pick<GroupMember, "memberId" | "displayName" | "status"> | null;
  readonly prevAutoMention: AutoReplyMentionMarker | null;
}): {
  readonly draft: MentionDraft;
  readonly nextAutoMention: AutoReplyMentionMarker | null;
} {
  const { draft, members, targetMember, prevAutoMention } = input;
  const base = stripLeadingAutoReplyMention(draft, prevAutoMention);
  if (targetMember === null || targetMember.status !== "active") {
    return { draft: base, nextAutoMention: null };
  }
  const cleanLabel = targetMember.displayName.trim().replace(/^@+/u, "");
  if (!cleanLabel) {
    return { draft: base, nextAutoMention: null };
  }
  if (draftExplicitlyMentionsMember(base, members, targetMember.memberId)) {
    return { draft: base, nextAutoMention: null };
  }
  const token = `@${cleanLabel}`;
  const inserted = `${token} `;
  const nextText = `${inserted}${base.text}`;
  const shiftedSpans: ComposerMentionSpan[] = [
    {
      start: 0,
      end: token.length,
      token,
      label: cleanLabel,
      target: targetMember.memberId,
    },
    ...base.spans.map((span) => ({
      ...span,
      start: span.start + inserted.length,
      end: span.end + inserted.length,
    })),
  ];
  return {
    draft: { text: nextText, spans: shiftedSpans },
    nextAutoMention: { target: targetMember.memberId, token },
  };
}

/** Resolve the live indicator from the same serialized content that will be posted to the Host. */
export function deriveGroupComposerReplyTarget({
  room,
  content,
  replyToMemberId,
}: {
  readonly room: ReplyTargetRoom;
  readonly content: string;
  readonly replyToMemberId?: string | undefined;
}): GroupReplyTargetResolution {
  const activeMembers = room.members.filter((member) => member.status === "active");
  const addressed = new Set<string>();
  let explicitAddressed = false;
  let hasMutedMention = false;
  let hasRemovedMention = false;
  if (content.includes("@")) {
    const membersById = new Map<string, GroupMember>();
    const membersByHandle = new Map<string, GroupMember>();
    for (const member of room.members) {
      if (member.status === "removed") continue;
      membersById.set(member.memberId, member);
      membersByHandle.set(member.handle.trim().toLowerCase(), member);
    }
    for (const member of room.members) {
      if (member.status !== "removed") continue;
      if (!membersById.has(member.memberId)) membersById.set(member.memberId, member);
      const handleKey = member.handle.trim().toLowerCase();
      if (!membersByHandle.has(handleKey)) membersByHandle.set(handleKey, member);
    }
    for (const segment of splitGroupMentionSegments(maskGroupMentionCode(content))) {
      if (segment.kind !== "mention") continue;
      const lower = segment.target.toLowerCase();
      if (lower === GROUP_MEMBER_MENTION_ALL_TARGET) {
        return activeMembers.length > 0
          ? { kind: "all", source: "explicit", members: activeMembers }
          : { kind: "none", source: "explicit", members: [], reason: "no_active_members" };
      }
      explicitAddressed = true;
      const member = membersById.get(segment.target) ?? membersByHandle.get(lower);
      if (member === undefined || member.status === "removed") {
        hasRemovedMention = true;
      } else if (member.status === "muted") {
        hasMutedMention = true;
      } else {
        addressed.add(member.memberId);
      }
    }
  }
  if (explicitAddressed) {
    const members = activeMembers.filter((member) => addressed.has(member.memberId));
    return members.length > 0
      ? { kind: "members", source: "explicit", members }
      : {
          kind: "none",
          source: "explicit",
          members: [],
          reason: hasRemovedMention && !hasMutedMention ? "removed_mention" : "muted_mention",
        };
  }
  if (replyToMemberId !== undefined) {
    const replyMember = activeMembers.find((member) => member.memberId === replyToMemberId);
    if (replyMember !== undefined) {
      return { kind: "members", source: "reply", members: [replyMember] };
    }
  }
  if (room.unmentionedMemberId !== undefined) {
    const member = room.members.find((member) => member.memberId === room.unmentionedMemberId);
    if (member?.status === "active") {
      return { kind: "members", source: "default", members: [member] };
    }
    return {
      kind: "none",
      source: "default",
      members: [],
      reason: member?.status === "muted" ? "muted_default_member" : "no_default_member",
    };
  }
  if (room.unmentionedPolicy === "all") {
    return activeMembers.length > 0
      ? { kind: "all", source: "default", members: activeMembers }
      : { kind: "none", source: "default", members: [], reason: "no_active_members" };
  }
  if (room.unmentionedPolicy === "last_speaker") {
    const speaker = activeMembers.find((member) => member.memberId === room.lastSpeakerMemberId);
    return speaker !== undefined
      ? { kind: "members", source: "default", members: [speaker] }
      : { kind: "none", source: "default", members: [], reason: "no_last_speaker" };
  }
  return { kind: "none", source: "default", members: [] };
}

/** True when the message explicitly @mentions or replies to at least one active member and never @all. */
export function isValidPrivateReplyTarget(reply: GroupReplyTargetResolution): boolean {
  return (
    (reply.source === "explicit" || reply.source === "reply") &&
    reply.kind === "members" &&
    reply.members.length > 0
  );
}
