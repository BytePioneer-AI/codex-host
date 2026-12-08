import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  GROUP_SINGLE_MESSAGE_MAX_BYTES,
  maskGroupMentionCode,
  resolveGroupContextScope,
  stripGroupMentionLinks,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

export interface GroupMemberActivity {
  readonly memberId: string;
  readonly state: "working" | "blocked" | "queued";
}

export interface GroupContextMemory {
  readonly version: number;
  readonly content: string;
}

export interface PackGroupContextOptions {
  readonly memory?: GroupContextMemory | undefined;
  readonly includeMemory?: boolean | undefined;
  readonly forceRules?: boolean | undefined;
  readonly activities?: readonly GroupMemberActivity[] | undefined;
  readonly supersededBySelfSeq?: number | undefined;
  readonly replyTargetsBySeq?: ReadonlyMap<number, GroupMessage> | undefined;
}

export interface IsolatedGroupMessageClassification {
  readonly directUnread: readonly GroupMessage[];
  readonly attachedParents: readonly GroupMessage[];
  readonly visibleMessages: readonly GroupMessage[];
  readonly bypassUnread: readonly GroupMessage[];
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu, "\ufffd");
const attribute = (name: string, value: string) =>
  ` ${name}="${escape(value).replace(/\r|\n|\t/gu, (c) => `&#${c.charCodeAt(0)};`)}"`;
const suffix = "</messages>\n</codexhost_group>";

function omission(room: GroupRoom, seq: number | string): string {
  return `<![CDATA[Earlier messages (seq 1..${seq}) omitted; run "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from 1 --to ${seq} --format text to inspect.]]>\n`;
}

const LEADER_MODE_OFF_SENTENCE =
  "Leader mode is now off: you may @mention any teammate freely again.";

function leaderRuleSentence(
  room: GroupRoom,
  self: Pick<GroupMember, "displayName"> & {
    memberId?: string;
    lastRosterVersion?: number;
  },
): string {
  if (room.leaderMemberId === undefined) {
    const lastRosterVersion = self.lastRosterVersion ?? 0;
    if (
      room.leaderClearedRosterVersion !== undefined &&
      lastRosterVersion > 0 &&
      lastRosterVersion < room.leaderClearedRosterVersion
    ) {
      return LEADER_MODE_OFF_SENTENCE;
    }
    return "";
  }
  const leader = room.members.find(
    (member) => member.memberId === room.leaderMemberId && member.status !== "removed",
  );
  if (!leader) return "";
  const isolated = resolveGroupContextScope(room) === "isolated";
  if (self.memberId !== undefined && self.memberId === leader.memberId) {
    if (isolated) {
      return (
        `Leader mode (isolated context): you are the group leader. Non-leader teammates only see messages addressed or replied to them and shared room memory—write self-contained task briefs (do not rely on teammates seeing user messages sent only to you), and prefer separate group post calls when dispatching unrelated modules. ` +
        `<other_activity> shows compact summaries of side-conversations.`
      );
    }
    return (
      `Leader mode: you are the group leader. Break down tasks, @mention teammates only when needed, ` +
      `and synthesize results for the user.`
    );
  }
  if (leader.status === "muted") {
    if (isolated) {
      return (
        `Leader mode (isolated context): ${leader.displayName} is the group leader (muted). ` +
        `You only see messages directed to you and shared room memory. Report concisely (outcome, changed paths, cross-module impacts, blockers; write long details to files) without @mentioning teammates; @mentioning the leader will not wake them while muted.`
      );
    }
    return (
      `Leader mode: ${leader.displayName} is the group leader (muted). ` +
      `Report concisely without @mentioning teammates; @mentioning the leader will not wake them while muted.`
    );
  }
  if (isolated) {
    return (
      `Leader mode (isolated context): ${leader.displayName} is the group leader. ` +
      `You only see messages directed to you and shared room memory. Focus on your assigned task, keep reports concise (outcome, changed paths, cross-module impacts, blockers; write long details to files), and only @mention @${leader.displayName}—do not @mention other teammates.`
    );
  }
  return (
    `Leader mode: ${leader.displayName} is the group leader. Focus on your assigned task and report concisely; ` +
    `only @mention @${leader.displayName} if follow-up coordination is needed—do not @mention other teammates.`
  );
}

function rulesBlock(
  room: GroupRoom,
  self: Pick<GroupMember, "displayName"> & {
    memberId?: string;
    lastRosterVersion?: number;
  },
): string {
  const leaderRule = leaderRuleSentence(room, self);
  return (
    `Public group chat: reply directly to the group. Write plain @Name (no backticks) ONLY when they must act next; drop @ when quoting, thanking, or reporting. ` +
    `Eligible teammates you @mention in one message can run in parallel (subject to busy queueing, blocked state, and the relay budget). For ordered steps, only @mention who acts now. ` +
    `<activity> is a wake-time snapshot: avoid @mentioning blocked teammates, but still @mention working/queued ones for concrete handoffs (Host queues it). ` +
    `${leaderRule ? `${escape(leaderRule)} ` : ""}` +
    `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent. ` +
    `Keep group replies concise: put long reports or large diffs in workspace files or shared room memory and post only a short summary with paths. ` +
    `Shared room memory: run "$CODEXHOST_CLI_PATH" group memory read|update ${room.roomId} to sync durable decisions, goals, or handoff state across all harnesses (keep concise). ` +
    `For recurring checks or background monitoring, use a non-blocking/daemon schedule and finish this turn so new group messages stay unblocked; background wake replies automatically post back to this group (output only ${GROUP_NO_REPLY_MARKER} to stay silent, or use "$CODEXHOST_CLI_PATH" group post ${room.roomId} --message "..." for mid-turn updates or targeting a specific room).\n`
  );
}

function activityBlock(
  room: GroupRoom,
  selfMemberId: string | undefined,
  activities: readonly GroupMemberActivity[] | undefined,
): string {
  if (!activities?.length) return "";
  const byId = new Map(
    room.members.filter((m) => m.status !== "removed").map((m) => [m.memberId, m.displayName]),
  );
  const items: string[] = [];
  for (const entry of activities) {
    if (entry.memberId === selfMemberId) continue;
    const name = byId.get(entry.memberId);
    if (!name) continue;
    items.push(`${name} (${entry.state})`);
  }
  if (!items.length) return "";
  return `<activity>${escape(`busy: ${items.join(", ")}`)}</activity>\n`;
}

function memoryBlock(
  room: GroupRoom,
  memory: GroupContextMemory | undefined,
  includeMemory: boolean,
  maxBytes: number,
): string {
  if (!includeMemory || !memory) return "";
  const trimmed = memory.content.trim();
  if (!trimmed) {
    if (memory.version <= 0) return "";
    const cleared = `<memory version="${memory.version}" cleared="true"/>\n`;
    return bytes(cleared) <= maxBytes ? cleared : "";
  }
  const open = `<memory version="${memory.version}">\n`;
  const close = "\n</memory>\n";
  const full = `${open}${escape(trimmed)}${close}`;
  if (bytes(full) <= maxBytes) return full;
  const truncation = `\n… [truncated; run "$CODEXHOST_CLI_PATH" group memory read ${room.roomId} --format text]`;
  let budget = maxBytes - bytes(open) - bytes(close) - bytes(truncation);
  if (budget <= 0) return "";
  let excerpt = "";
  for (const point of trimmed) {
    const escaped = escape(point);
    budget -= bytes(escaped);
    if (budget < 0) break;
    excerpt += escaped;
  }
  return `${open}${excerpt}${truncation}${close}`;
}

function header(
  room: GroupRoom,
  self: Pick<GroupMember, "displayName"> & {
    memberId?: string;
    lastRosterVersion?: number;
  },
  includeRules: boolean,
  includeRoster: boolean,
  activities?: readonly GroupMemberActivity[],
): string {
  let result = `<codexhost_group${attribute("room", room.title)}${attribute("you", self.displayName)}>\n`;
  if (includeRules) {
    result += rulesBlock(room, self);
  }
  result += activityBlock(room, self.memberId, activities);
  if (!includeRoster) return result;
  result += "<roster>\n";
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const note = member.note?.trim();
    result +=
      `<member${attribute("name", member.displayName)}` +
      `${note ? attribute("note", member.note!) : ""}` +
      `${room.leaderMemberId === member.memberId ? ' leader="true"' : ""}` +
      `${member.status === "muted" ? ' muted="true"' : ""}/>\n`;
  }
  result += "</roster>\n";
  if (!includeRules) {
    const leaderRule = leaderRuleSentence(room, self);
    if (leaderRule) {
      result += `<leader_mode>${escape(leaderRule)}</leader_mode>\n`;
    }
  }
  return result;
}

// Leave room for an omission index and the XML envelope even with a full roster.
export function groupRosterFits(room: GroupRoom): boolean {
  const activeMembers = room.members.filter((member) => member.status !== "removed");
  const candidates: Array<
    Pick<GroupMember, "displayName"> & { memberId?: string; lastRosterVersion?: number }
  > = activeMembers.length > 0 ? activeMembers : [{ displayName: "member" }];
  let maxHeaderBytes = 0;
  for (const self of candidates) {
    const withRules = bytes(header(room, self, true, true));
    const withoutRules = bytes(header(room, self, false, true));
    const candidateMax = Math.max(withRules, withoutRules);
    if (candidateMax > maxHeaderBytes) maxHeaderBytes = candidateMax;
  }
  return (
    maxHeaderBytes + bytes(omission(room, Number.MAX_SAFE_INTEGER)) + bytes(suffix) + 512 <=
    GROUP_CONTEXT_MAX_BYTES
  );
}

const MAX_TRUNCATED_FROM_BYTES = 128;

function messageParts(message: GroupMessage, fromOverride?: string, includeReplyTo = false) {
  const from = fromOverride ?? (message.senderName || message.senderHandle || "user");
  const replyAttr =
    includeReplyTo && message.replyToSeq !== undefined ? ` reply_to="${message.replyToSeq}"` : "";
  return [
    `<msg seq="${message.seq}"${attribute("from", from)} sender_type="${message.senderType}"${replyAttr}>`,
    "</msg>\n",
  ] as const;
}

function truncateAttributeValue(value: string, maxEscapedBytes: number): string {
  if (maxEscapedBytes <= 0) return "";
  let budget = maxEscapedBytes;
  let out = "";
  for (const point of value) {
    const encoded = escape(point).replace(/\r|\n|\t/gu, (c) => `&#${c.charCodeAt(0)};`);
    budget -= bytes(encoded);
    if (budget < 0) break;
    out += point;
  }
  return out;
}

function perMessageTruncationSuffix(room: GroupRoom, seq: number, hasAttachments = false): string {
  const format = hasAttachments ? "json" : "text";
  return `\n… [truncated; run "$CODEXHOST_CLI_PATH" group read ${escape(room.roomId)} --from ${seq} --to ${seq} --format ${format}]`;
}

function formatAttachmentLines(message: GroupMessage): string[] {
  const lines: string[] = [];
  for (const attachment of message.attachments ?? []) {
    lines.push(
      attachment.kind === "image"
        ? `[image: ${attachment.name} path="${attachment.path}"]`
        : `[file: ${attachment.name} path="${attachment.path}" bytes="${attachment.bytes}"]`,
    );
  }
  return lines;
}

function formatMessageBody(message: GroupMessage): string {
  const parts: string[] = [];
  if (message.content) parts.push(message.content);
  parts.push(...formatAttachmentLines(message));
  return parts.join("\n");
}

function resolveTruncatedMessageEnvelope(
  msg: GroupMessage,
  maxBytes: number,
  reservedBytes: number,
  includeReplyTo = false,
): { readonly open: string; readonly close: string; readonly budget: number } | null {
  let [open, close] = messageParts(msg, undefined, includeReplyTo);
  let budget = maxBytes - bytes(open) - bytes(close) - reservedBytes;
  if (budget < 0) {
    const rawFrom = msg.senderName || msg.senderHandle || "user";
    const clippedFrom = `${truncateAttributeValue(rawFrom, MAX_TRUNCATED_FROM_BYTES)}…`;
    [open, close] = messageParts(msg, clippedFrom, includeReplyTo);
    budget = maxBytes - bytes(open) - bytes(close) - reservedBytes;
  }
  if (budget < 0) {
    [open, close] = messageParts(msg, "…", includeReplyTo);
    budget = maxBytes - bytes(open) - bytes(close) - reservedBytes;
  }
  return budget >= 0 ? { open, close, budget } : null;
}

const MIN_HEAD_TAIL_TEXT_BUDGET_BYTES = 512;
const MAX_TRUNCATED_TAIL_BYTES = 768;
const MIN_HEAD_BUDGET_WITH_EXCERPT_BYTES = 64;
const MIDDLE_OMISSION_MARKER = "\n…\n";
const MENTION_LINK_PATTERN = /\[@[^\]\n]+\]\(group-member:\/\/([A-Za-z0-9._:%-]+)\)/gu;

function truncateEscapedWithLength(
  text: string,
  maxBytes: number,
): { readonly escaped: string; readonly consumedChars: number } {
  if (maxBytes <= 0) return { escaped: "", consumedChars: 0 };
  let budget = maxBytes;
  let excerpt = "";
  let consumedChars = 0;
  for (const point of text) {
    const escaped = escape(point);
    budget -= bytes(escaped);
    if (budget < 0) break;
    excerpt += escaped;
    consumedChars += point.length;
  }
  return { escaped: excerpt, consumedChars };
}

interface MentionSpan {
  readonly start: number;
  readonly end: number;
  readonly target: string;
}

function collectMentionSpans(text: string): MentionSpan[] {
  const spans: MentionSpan[] = [];
  // Mask fenced, indented, and inline code while preserving exact character offsets so code
  // examples never masquerade as live handoff mentions.
  for (const match of maskGroupMentionCode(text).matchAll(MENTION_LINK_PATTERN)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    spans.push({ start, end, target: match[1] ?? "" });
  }
  return spans;
}

function findMentionLinkEndCovering(
  spans: readonly MentionSpan[],
  index: number,
): number | undefined {
  for (const span of spans) {
    if (span.start < index && index < span.end) return span.end;
    if (span.start >= index) break;
  }
  return undefined;
}

function sliceTailWithinBudget(
  text: string,
  tailBudget: number,
  mentionSpans: readonly MentionSpan[],
): { readonly startOffset: number; readonly rawTail: string } | null {
  const points = Array.from(text);
  let remainingTail = tailBudget;
  let tailStartPoint = points.length;
  for (let i = points.length - 1; i >= 0; i--) {
    const escapedPointBytes = bytes(escape(points[i]!));
    if (escapedPointBytes > remainingTail) break;
    remainingTail -= escapedPointBytes;
    tailStartPoint = i;
  }
  if (tailStartPoint <= 0 || tailStartPoint >= points.length) return null;

  let cutOffset = points.slice(0, tailStartPoint).join("").length;
  const splitLinkEnd = findMentionLinkEndCovering(mentionSpans, cutOffset);
  if (splitLinkEnd !== undefined && splitLinkEnd < text.length) {
    cutOffset = splitLinkEnd;
  }

  let rawTail = text.slice(cutOffset);
  const firstNewline = rawTail.indexOf("\n");
  if (firstNewline >= 0 && firstNewline <= Math.floor(rawTail.length / 3)) {
    const afterNewline = rawTail.slice(firstNewline + 1);
    if (afterNewline.trim().length > 0) {
      cutOffset += firstNewline + 1;
      rawTail = afterNewline;
    }
  }

  const trimmedTail = rawTail.replace(/^\s+/u, "");
  if (!trimmedTail) return null;
  const startOffset = cutOffset + (rawTail.length - trimmedTail.length);
  return { startOffset, rawTail: trimmedTail };
}

function truncateTextPreservingMention(
  text: string,
  maxBytes: number,
  truncation: string,
  selfMemberId?: string,
): string {
  const plainHead = truncateEscapedWithLength(text, maxBytes);
  if (maxBytes < MIN_HEAD_TAIL_TEXT_BUDGET_BYTES) {
    return `${plainHead.escaped}${truncation}`;
  }
  const mentionSpans = collectMentionSpans(text);
  let latestOmittedSelf: MentionSpan | undefined;
  let latestOmittedAny: MentionSpan | undefined;
  let latestVisibleSelf: MentionSpan | undefined;
  for (const span of mentionSpans) {
    if (span.end > plainHead.consumedChars) {
      latestOmittedAny = span;
      if (selfMemberId && span.target === selfMemberId) {
        latestOmittedSelf = span;
      }
    } else if (selfMemberId && span.target === selfMemberId) {
      latestVisibleSelf = span;
    }
  }
  const omittedMention = latestOmittedSelf ?? latestOmittedAny;
  if (omittedMention === undefined) {
    return `${plainHead.escaped}${truncation}`;
  }

  const middleBytes = bytes(MIDDLE_OMISSION_MARKER);
  const maxExcerptBudget = maxBytes - middleBytes - MIN_HEAD_BUDGET_WITH_EXCERPT_BYTES;
  if (maxExcerptBudget <= 0) {
    return `${plainHead.escaped}${truncation}`;
  }
  const mentionLinkBytes = bytes(escape(text.slice(omittedMention.start, omittedMention.end)));
  if (mentionLinkBytes > maxExcerptBudget) {
    return `${plainHead.escaped}${truncation}`;
  }
  const defaultTailBudget = Math.min(
    MAX_TRUNCATED_TAIL_BYTES,
    Math.floor((maxBytes - middleBytes) / 2),
  );
  const tailBudget = Math.min(
    maxExcerptBudget,
    Math.max(defaultTailBudget, Math.min(MAX_TRUNCATED_TAIL_BYTES, mentionLinkBytes)),
  );
  if (tailBudget < mentionLinkBytes) {
    return `${plainHead.escaped}${truncation}`;
  }

  let excerptStart = 0;
  let excerptEnd = 0;
  let escapedExcerpt = "";
  const naturalTail = sliceTailWithinBudget(text, tailBudget, mentionSpans);
  if (naturalTail && naturalTail.startOffset <= omittedMention.start) {
    excerptStart = naturalTail.startOffset;
    excerptEnd = text.length;
    escapedExcerpt = escape(naturalTail.rawTail);
  } else {
    const lineStart = text.lastIndexOf("\n", omittedMention.start);
    const nextNewline = text.indexOf("\n", omittedMention.end);
    const lineEnd = nextNewline >= 0 ? nextNewline : text.length;
    let preferredStart = omittedMention.start;
    if (lineStart >= 0) {
      const rawPrefix = text.slice(lineStart + 1, omittedMention.start);
      const trimmedPrefix = rawPrefix.replace(/^\s+/u, "");
      const leadingWs = rawPrefix.length - trimmedPrefix.length;
      const prefixStart = lineStart + 1 + leadingWs;
      const wholeLineBytes = bytes(escape(text.slice(prefixStart, lineEnd)));
      const mentionToLineEndBytes = bytes(escape(text.slice(omittedMention.start, lineEnd)));
      const prefixBytes = bytes(escape(trimmedPrefix));
      const keepPrefix =
        wholeLineBytes <= tailBudget ||
        (mentionToLineEndBytes > tailBudget &&
          prefixBytes <= Math.floor(tailBudget / 4) &&
          prefixBytes + mentionLinkBytes + 128 <= tailBudget);
      if (keepPrefix) {
        preferredStart = prefixStart;
      }
    }
    const candidate = text.slice(preferredStart);
    const fitted = truncateEscapedWithLength(candidate, tailBudget);
    excerptStart = preferredStart;
    excerptEnd = preferredStart + fitted.consumedChars;
    escapedExcerpt = fitted.escaped;
  }

  // Only replace the plain head if the selected mention link fits completely inside the excerpt.
  if (!escapedExcerpt || excerptStart <= 0 || excerptEnd < omittedMention.end) {
    return `${plainHead.escaped}${truncation}`;
  }
  const headBudget = maxBytes - middleBytes - bytes(escapedExcerpt);
  if (headBudget <= 0) {
    return `${plainHead.escaped}${truncation}`;
  }
  const head = truncateEscapedWithLength(text.slice(0, excerptStart), headBudget);
  // Never drop an already-visible mention of the waking member just to pull in someone else's mention.
  if (
    latestOmittedSelf === undefined &&
    latestVisibleSelf !== undefined &&
    latestVisibleSelf.end > head.consumedChars &&
    !(latestVisibleSelf.start >= excerptStart && latestVisibleSelf.end <= excerptEnd)
  ) {
    return `${plainHead.escaped}${truncation}`;
  }
  return `${head.escaped}${MIDDLE_OMISSION_MARKER}${escapedExcerpt}${truncation}`;
}

function serializeTruncatedMessageForBudget(
  msg: GroupMessage,
  maxBytes: number,
  truncation: string,
  selfMemberId?: string,
  includeReplyTo = false,
): string | null {
  const envelope = resolveTruncatedMessageEnvelope(
    msg,
    maxBytes,
    bytes(truncation),
    includeReplyTo,
  );
  if (envelope === null) return null;
  const attachmentLines = formatAttachmentLines(msg);
  if (attachmentLines.length > 0) {
    const hasText = msg.content.length > 0;
    const keptAttachments: string[] = [];
    let attachmentBytes = 0;
    for (const line of attachmentLines) {
      const escapedLine = escape(line);
      const separatorBytes = keptAttachments.length > 0 || hasText ? 1 : 0;
      const needed = separatorBytes + bytes(escapedLine);
      if (attachmentBytes + needed > envelope.budget) break;
      keptAttachments.push(escapedLine);
      attachmentBytes += needed;
    }
    if (keptAttachments.length > 0) {
      if (hasText) {
        const attachmentTail = `\n${keptAttachments.join("\n")}`;
        const textBudget = envelope.budget - bytes(attachmentTail);
        const body = truncateTextPreservingMention(
          msg.content,
          textBudget,
          truncation,
          selfMemberId,
        );
        return `${envelope.open}${body}${attachmentTail}${envelope.close}`;
      }
      return `${envelope.open}${keptAttachments.join("\n")}${truncation}${envelope.close}`;
    }
  }
  const body = truncateTextPreservingMention(
    formatMessageBody(msg),
    envelope.budget,
    truncation,
    selfMemberId,
  );
  return `${envelope.open}${body}${envelope.close}`;
}

function serializeMessageWithinBudget(
  room: GroupRoom,
  msg: GroupMessage,
  maxBytes: number,
  selfMemberId?: string,
  includeReplyTo = false,
): { readonly serialized: string; readonly truncated: boolean } | null {
  const body = formatMessageBody(msg);
  const [open, close] = messageParts(msg, undefined, includeReplyTo);
  const full = `${open}${escape(body)}${close}`;
  if (bytes(full) <= maxBytes) {
    return { serialized: full, truncated: false };
  }
  const hasAttachments = (msg.attachments?.length ?? 0) > 0;
  const preferredTruncation = perMessageTruncationSuffix(room, msg.seq, hasAttachments);
  const withPreferred = serializeTruncatedMessageForBudget(
    msg,
    maxBytes,
    preferredTruncation,
    selfMemberId,
    includeReplyTo,
  );
  if (withPreferred !== null) {
    return { serialized: withPreferred, truncated: true };
  }
  const withCompactNewline = serializeTruncatedMessageForBudget(
    msg,
    maxBytes,
    "\n… [truncated]",
    selfMemberId,
    includeReplyTo,
  );
  if (withCompactNewline !== null) {
    return { serialized: withCompactNewline, truncated: true };
  }
  const withCompact = serializeTruncatedMessageForBudget(
    msg,
    maxBytes,
    "… [truncated]",
    selfMemberId,
    includeReplyTo,
  );
  if (withCompact !== null) {
    return { serialized: withCompact, truncated: true };
  }
  return null;
}

function serializeUnreadMessage(
  room: GroupRoom,
  msg: GroupMessage,
  selfMemberId?: string,
  includeReplyTo = false,
): { readonly serialized: string; readonly truncated: boolean } {
  const fitted = serializeMessageWithinBudget(
    room,
    msg,
    GROUP_SINGLE_MESSAGE_MAX_BYTES,
    selfMemberId,
    includeReplyTo,
  );
  if (fitted !== null) return fitted;
  const [fallbackOpen, fallbackClose] = messageParts(msg, "…", includeReplyTo);
  return {
    serialized: `${fallbackOpen}… [truncated]${fallbackClose}`,
    truncated: true,
  };
}

const MAX_GROUP_TURN_IMAGES = 8;
const MIN_MESSAGES_BUDGET_BYTES = 512;
const OTHER_ACTIVITY_MAX_BYTES = 1024;
const MAX_OTHER_ACTIVITY_RUNS = 8;
const OTHER_ACTIVITY_PREVIEW_CHARS = 40;

function isSelfGroupMessage(
  msg: GroupMessage,
  member: Pick<GroupMember, "memberId" | "threadId">,
): boolean {
  return msg.senderThreadId === member.threadId || msg.senderMemberId === member.memberId;
}

function unreadNonSystemMessages(
  member: Pick<GroupMember, "memberId" | "threadId" | "lastDeliveredSeq">,
  messages: readonly GroupMessage[],
): GroupMessage[] {
  return messages
    .filter(
      (msg) =>
        msg.seq > member.lastDeliveredSeq &&
        !isSelfGroupMessage(msg, member) &&
        msg.senderType !== "system",
    )
    .sort((a, b) => a.seq - b.seq);
}

/**
 * True when an unread non-self/non-system message routes directly to `member` in isolated mode
 * without needing parent-lookup for `replyToSeq`. Shared by `#drain()` and `classifyIsolatedGroupMessages`.
 */
export function isDirectIsolatedGroupMessageWithoutReplyLookup(
  room: GroupRoom,
  member: GroupMember,
  msg: GroupMessage,
): boolean {
  const isLeader = room.leaderMemberId !== undefined && member.memberId === room.leaderMemberId;
  const mentionedSelf = msg.mentionedMemberIds.includes(member.memberId) || msg.mentionAll === true;
  const unmentionedUserHit =
    msg.senderType === "user" &&
    msg.mentionedMemberIds.length === 0 &&
    msg.mentionAll !== true &&
    (msg.routedMemberIds !== undefined
      ? msg.routedMemberIds.includes(member.memberId)
      : room.unmentionedPolicy === "all" ||
        (room.unmentionedPolicy === "none" && room.unmentionedMemberId === member.memberId) ||
        (room.unmentionedPolicy === "last_speaker" &&
          room.lastSpeakerMemberId === member.memberId));
  const unmentionedWorkerHandbackToLeader =
    isLeader &&
    msg.senderType === "agent" &&
    msg.mentionedMemberIds.length === 0 &&
    msg.mentionAll !== true &&
    msg.hopCount > 0;

  return mentionedSelf || unmentionedUserHit || unmentionedWorkerHandbackToLeader;
}

function resolveIsolatedReplyParent(
  msg: GroupMessage,
  resolvedTargets: ReadonlyMap<number, GroupMessage>,
): GroupMessage | undefined {
  if (msg.replyToSeq === undefined || msg.replyToSeq >= msg.seq) return undefined;
  const parent = resolvedTargets.get(msg.replyToSeq);
  if (parent === undefined || parent.seq >= msg.seq || parent.senderType === "system") {
    return undefined;
  }
  return parent;
}

/**
 * Partition unread messages for isolated context mode using the exact visibility predicate shared
 * between `#drain()` and `packGroupContextWithImages()`.
 */
export function classifyIsolatedGroupMessages(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  replyTargetsBySeq?: ReadonlyMap<number, GroupMessage>,
): IsolatedGroupMessageClassification {
  const resolvedTargets = new Map<number, GroupMessage>();
  for (const msg of messages) {
    resolvedTargets.set(msg.seq, msg);
  }
  if (replyTargetsBySeq) {
    for (const [seq, msg] of replyTargetsBySeq) {
      resolvedTargets.set(seq, msg);
    }
  }
  const unread = unreadNonSystemMessages(member, messages);
  const directUnread: GroupMessage[] = [];
  const directSeqs = new Set<number>();

  for (const msg of unread) {
    const directWithoutReply = isDirectIsolatedGroupMessageWithoutReplyLookup(room, member, msg);
    const replyTarget = resolveIsolatedReplyParent(msg, resolvedTargets);
    const repliesToSelf = replyTarget !== undefined && isSelfGroupMessage(replyTarget, member);

    if (directWithoutReply || repliesToSelf) {
      directUnread.push(msg);
      directSeqs.add(msg.seq);
    }
  }

  const attachedParentBySeq = new Map<number, GroupMessage>();
  for (const msg of directUnread) {
    const parent = resolveIsolatedReplyParent(msg, resolvedTargets);
    if (parent === undefined || directSeqs.has(parent.seq) || isSelfGroupMessage(parent, member)) {
      continue;
    }
    attachedParentBySeq.set(parent.seq, parent);
  }
  const attachedParents = [...attachedParentBySeq.values()].sort((a, b) => a.seq - b.seq);
  const visibleMessages = [...directUnread, ...attachedParents].sort((a, b) => a.seq - b.seq);
  const isLeader = room.leaderMemberId !== undefined && member.memberId === room.leaderMemberId;
  const bypassUnread = isLeader
    ? unread.filter((msg) => !directSeqs.has(msg.seq) && !attachedParentBySeq.has(msg.seq))
    : [];

  return {
    directUnread,
    attachedParents,
    visibleMessages,
    bypassUnread,
  };
}

function messageSenderLabel(msg: GroupMessage): string {
  return msg.senderName || msg.senderHandle || (msg.senderType === "user" ? "user" : "agent");
}

function formatOtherActivityPreview(msg: GroupMessage): string {
  const stripped = stripGroupMentionLinks(msg.content).replace(/\s+/gu, " ").trim();
  const base =
    stripped.length > 0
      ? stripped
      : msg.attachments?.length
        ? `[${msg.attachments[0]!.kind}: ${msg.attachments[0]!.name}]`
        : "";
  const chars = Array.from(base);
  if (chars.length <= OTHER_ACTIVITY_PREVIEW_CHARS) return base;
  return `${chars
    .slice(0, OTHER_ACTIVITY_PREVIEW_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

function formatOtherActivityParticipants(room: GroupRoom, run: readonly GroupMessage[]): string {
  const memberNames = new Map(room.members.map((m) => [m.memberId, m.displayName]));
  const participants: string[] = [];
  const seen = new Set<string>();
  const push = (label: string) => {
    const trimmed = label.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    participants.push(trimmed);
  };
  for (const msg of run) {
    push(messageSenderLabel(msg));
    const targetIds =
      msg.mentionedMemberIds.length > 0 ? msg.mentionedMemberIds : (msg.routedMemberIds ?? []);
    for (const targetId of targetIds) {
      const name = memberNames.get(targetId);
      if (name) push(name);
    }
    if (msg.mentionAll) push("all");
  }
  if (participants.length === 2) return participants.join(" ↔ ");
  if (participants.length <= 4) return participants.join(", ");
  return `${participants.slice(0, 4).join(", ")} +${participants.length - 4}`;
}

function otherActivityBlock(
  room: GroupRoom,
  unreadOrdered: readonly GroupMessage[],
  bypassUnread: readonly GroupMessage[],
  maxBytes: number,
): string {
  if (bypassUnread.length === 0 || maxBytes <= 0) return "";
  const bypassSeqs = new Set(bypassUnread.map((m) => m.seq));
  const runs: GroupMessage[][] = [];
  let current: GroupMessage[] | null = null;
  for (const msg of unreadOrdered) {
    if (bypassSeqs.has(msg.seq)) {
      if (current === null) current = [];
      current.push(msg);
    } else if (current !== null) {
      runs.push(current);
      current = null;
    }
  }
  if (current !== null) runs.push(current);
  if (runs.length === 0) return "";

  const candidateRuns = runs.slice(-MAX_OTHER_ACTIVITY_RUNS);
  const formattedLines = candidateRuns.map((run) => {
    const first = run[0]!;
    const latest = run[run.length - 1]!;
    const participants = formatOtherActivityParticipants(room, run);
    const preview = formatOtherActivityPreview(latest);
    if (run.length === 1) {
      return `seq ${first.seq}: ${participants} (1 msg; "${preview}")`;
    }
    return `seq ${first.seq}-${latest.seq}: ${participants} (${run.length} msgs; latest by ${messageSenderLabel(latest)}: "${preview}")`;
  });
  const footer = `Use "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from <start> --to <end> --format text to inspect full text only if cross-module sync is needed.`;

  for (let start = 0; start < formattedLines.length; start += 1) {
    const body = [...formattedLines.slice(start), footer].map((line) => escape(line)).join("\n");
    const block = `<other_activity>\n${body}\n</other_activity>\n`;
    if (bytes(block) <= maxBytes) return block;
  }
  return "";
}

export function packGroupContextWithImages(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  options?: PackGroupContextOptions,
): {
  context: string;
  imagePaths: string[];
  memoryDelivered: boolean;
  packedMessageCount: number;
  unreadMessageCount: number;
} {
  const isFirstWake = member.lastRosterVersion === 0;
  const includeRules = isFirstWake || options?.forceRules === true;
  const rosterChanged = member.lastRosterVersion !== room.rosterVersion;
  const envelopeOverhead = bytes("<messages>\n") + bytes(suffix);
  const omissionOverhead = bytes(omission(room, Number.MAX_SAFE_INTEGER));
  const basePrefixWithoutActivity = header(room, member, includeRules, rosterChanged);
  const basePrefixWithActivity = options?.activities?.length
    ? header(room, member, includeRules, rosterChanged, options.activities)
    : basePrefixWithoutActivity;
  const basePrefix =
    bytes(basePrefixWithActivity) +
      envelopeOverhead +
      omissionOverhead +
      MIN_MESSAGES_BUDGET_BYTES <=
    GROUP_CONTEXT_MAX_BYTES
      ? basePrefixWithActivity
      : basePrefixWithoutActivity;
  const rawSupersededNote =
    options?.supersededBySelfSeq !== undefined
      ? `<note>${escape(`These messages arrived before your latest reply (seq ${options.supersededBySelfSeq}). If your reply already covers them, output only ${GROUP_NO_REPLY_MARKER}.`)}</note>\n`
      : "";
  const supersededNote =
    rawSupersededNote.length > 0 &&
    bytes(basePrefix) +
      bytes(rawSupersededNote) +
      envelopeOverhead +
      omissionOverhead +
      MIN_MESSAGES_BUDGET_BYTES <=
      GROUP_CONTEXT_MAX_BYTES
      ? rawSupersededNote
      : "";
  const includeMemory =
    options?.includeMemory ??
    (options?.memory !== undefined &&
      (isFirstWake || member.lastMemoryVersion !== room.memoryVersion));
  const maxMemoryBudget = Math.max(
    0,
    GROUP_CONTEXT_MAX_BYTES -
      bytes(basePrefix) -
      bytes(supersededNote) -
      envelopeOverhead -
      omissionOverhead -
      MIN_MESSAGES_BUDGET_BYTES,
  );
  const memorySection = memoryBlock(room, options?.memory, includeMemory, maxMemoryBudget);
  const memoryExpected =
    includeMemory &&
    options?.memory !== undefined &&
    (options.memory.content.trim().length > 0 || options.memory.version > 0);
  const memoryDelivered = !memoryExpected || memorySection.length > 0;
  const isIsolated = resolveGroupContextScope(room) === "isolated";
  const unreadOrdered = unreadNonSystemMessages(member, messages);
  const isolatedClassification = isIsolated
    ? classifyIsolatedGroupMessages(room, member, messages, options?.replyTargetsBySeq)
    : null;
  const messagesToPack = isolatedClassification
    ? isolatedClassification.visibleMessages
    : unreadOrdered;
  const unreadMessageCount = isolatedClassification
    ? isolatedClassification.directUnread.length
    : unreadOrdered.length;
  const maxOtherActivityBudget = Math.min(
    OTHER_ACTIVITY_MAX_BYTES,
    Math.max(
      0,
      GROUP_CONTEXT_MAX_BYTES -
        bytes(basePrefix) -
        bytes(memorySection) -
        bytes(supersededNote) -
        envelopeOverhead -
        omissionOverhead -
        MIN_MESSAGES_BUDGET_BYTES,
    ),
  );
  const otherActivitySection =
    isolatedClassification && isolatedClassification.bypassUnread.length > 0
      ? otherActivityBlock(
          room,
          unreadOrdered,
          isolatedClassification.bypassUnread,
          maxOtherActivityBudget,
        )
      : "";
  const prefix = `${basePrefix}${memorySection}${supersededNote}${otherActivitySection}`;
  const available = GROUP_CONTEXT_MAX_BYTES - bytes(prefix) - envelopeOverhead;
  const packed: string[] = [];
  const packedMessages: GroupMessage[] = [];
  let remaining = available;
  let omittedThrough = 0;
  for (let index = messagesToPack.length - 1; index >= 0; index--) {
    const msg = messagesToPack[index]!;
    const { serialized } = serializeUnreadMessage(room, msg, member.memberId, isIsolated);
    const needed =
      bytes(serialized) + (index > 0 ? bytes(omission(room, messagesToPack[index - 1]!.seq)) : 0);
    if (needed <= remaining) {
      packed.push(serialized);
      packedMessages.push(msg);
      remaining -= bytes(serialized);
      continue;
    }
    omittedThrough = msg.seq;
    if (!packed.length) {
      const fallbackBudget = remaining - bytes(omission(room, msg.seq));
      const fallbackFitted = serializeMessageWithinBudget(
        room,
        msg,
        fallbackBudget,
        member.memberId,
        isIsolated,
      );
      if (fallbackFitted !== null) {
        packed.push(fallbackFitted.serialized);
        packedMessages.push(msg);
      }
    }
    break;
  }
  const context = `${prefix}${omittedThrough ? omission(room, omittedThrough) : ""}<messages>\n${packed.reverse().join("")}${suffix}`;
  if (bytes(context) > GROUP_CONTEXT_MAX_BYTES)
    throw new Error("Group roster exceeds the context budget");

  const imageSet = new Set<string>();
  const imagePaths: string[] = [];
  for (const msg of packedMessages) {
    const messagePaths: string[] = [];
    for (const attachment of msg.attachments ?? []) {
      if (attachment.kind !== "image" || imageSet.has(attachment.path)) continue;
      imageSet.add(attachment.path);
      messagePaths.push(attachment.path);
      if (imageSet.size >= MAX_GROUP_TURN_IMAGES) break;
    }
    imagePaths.unshift(...messagePaths);
    if (imagePaths.length >= MAX_GROUP_TURN_IMAGES) break;
  }
  return {
    context,
    imagePaths,
    memoryDelivered,
    packedMessageCount: packedMessages.length,
    unreadMessageCount,
  };
}

export function packGroupContext(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  options?: PackGroupContextOptions,
): string {
  return packGroupContextWithImages(room, member, messages, options).context;
}
