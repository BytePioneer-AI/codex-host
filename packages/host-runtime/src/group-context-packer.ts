import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  GROUP_SINGLE_MESSAGE_MAX_BYTES,
  RESPONSE_ANNOTATIONS_REQUEST_HEADER,
  composeAnnotatedMessage,
  formatResponseAnnotations,
  groupMemberThreadKey,
  isGroupMessageVisibleToMember,
  maskGroupMentionCode,
  parseAnnotatedMessage,
  splitAnnotatedMessage,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts";
import {
  buildGroupUnreadFile,
  UNDELIVERED_NOTE_MAX_BYTES,
  UNREAD_FILE_NOTE_MAX_BYTES,
  undeliveredUnreadNote,
  type GroupUnreadFile,
} from "./group-unread-file.js";
import { formatGroupUiCardsRule } from "./ui-cards-prompt.js";
import { decisionState, hasDecisionLeader } from "./group-decisions.js";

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
  readonly failureAlert?: { handle: string; triggerSeq: number; noticeSeq: number } | undefined;
  readonly supersededBySelfSeq?: number | undefined;
  readonly sidebarBrowserPrompt?: string | undefined;
  readonly artifactsPrompt?: string | undefined;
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

function isLightweight(room: GroupRoom): boolean {
  return (
    room.lightweightMode === true &&
    room.leaderMemberId !== undefined &&
    room.members.some((m) => m.memberId === room.leaderMemberId && m.status !== "removed")
  );
}

/** Whether this member's context is limited to the messages routed to it. */
export function receivesOnlyRoutedMessages(
  room: GroupRoom,
  member: { memberId?: string | undefined },
): boolean {
  return isLightweight(room) && room.leaderMemberId !== member.memberId;
}

/**
 * Whether a message reaches this member's context. Recipients are read from the message rather than
 * recomputed, so later routing changes neither reassign nor drop what was already posted.
 */
export function isRoutedToGroupMember(
  room: GroupRoom,
  member: Pick<GroupMember, "memberId">,
  msg: GroupMessage,
): boolean {
  return (
    !receivesOnlyRoutedMessages(room, member) ||
    msg.recipientMemberIds === undefined ||
    msg.recipientMemberIds.includes(member.memberId) ||
    msg.mentionAll === true ||
    msg.mentionedMemberIds.includes(member.memberId) ||
    msg.visibleToMemberIds?.includes(member.memberId) === true ||
    // Not delivered to the model, but the Host uses it to detect replies that already cover a wake.
    msg.senderMemberId === member.memberId
  );
}

function leaderRuleSentence(
  room: GroupRoom,
  self: Pick<GroupMember, "displayName"> & {
    memberId?: string | undefined;
    hostId?: string | undefined;
    lastRosterVersion?: number | undefined;
  },
  includeOptionalHints = true,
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
  if (self.memberId !== undefined && self.memberId === leader.memberId) {
    // Only a locally hosted leader can run this against the room; a remote member's CLI would
    // reach its own Host, which does not hold the seat. Dynamic names are escaped below instead
    // of escaping the whole sentence, so the CLI path keeps its shell quotes.
    const resetHint =
      includeOptionalHints && self.hostId === undefined
        ? ` You may reset an idle teammate session between topics using "$CODEXHOST_CLI_PATH" group member reset ${room.roomId} --member @Name, where Name is the teammate's roster name (quote names with spaces).`
        : "";
    return (
      `Leader mode: you are the group leader. Break down tasks, @mention teammates only when needed, ` +
      `and synthesize results for the user.${resetHint}`
    );
  }
  const routedOnly =
    includeOptionalHints && receivesOnlyRoutedMessages(room, self)
      ? ` You only receive messages addressed to you${
          self.hostId === undefined
            ? `; run "$CODEXHOST_CLI_PATH" group read ${room.roomId} if you need the rest of the room`
            : ""
        }.`
      : "";
  if (leader.status === "muted") {
    return (
      `Leader mode: ${escape(leader.displayName)} is the group leader (muted). ` +
      `Report concisely without @mentioning teammates; @mentioning the leader will not wake them while muted.${routedOnly}`
    );
  }
  return (
    `Leader mode: ${escape(leader.displayName)} is the group leader. Focus on your assigned task and report concisely; ` +
    `only @mention @${escape(leader.displayName)} if follow-up coordination is needed—do not @mention other teammates.${routedOnly}`
  );
}

function rulesBlock(
  room: GroupRoom,
  self: Pick<GroupMember, "displayName"> & {
    memberId?: string | undefined;
    hostId?: string | undefined;
    lastRosterVersion?: number | undefined;
  },
  includeOptionalHints = true,
  sidebarBrowserPrompt?: string | undefined,
  artifactsPrompt?: string | undefined,
): string {
  const leaderRule = leaderRuleSentence(room, self, includeOptionalHints);
  if (self.hostId !== undefined) {
    return (
      `Public cross-host group chat: reply directly in your response to post back to the group. Write plain @Name (no backticks) ONLY when they must act next; drop @ when quoting, thanking, or reporting. ` +
      `Eligible teammates you @mention in one message can run in parallel (subject to busy queueing, blocked state, and the relay budget). For ordered steps, only @mention who acts now. Use @!Name for urgent same-turn corrections. ` +
      `<activity> is a wake-time snapshot: avoid @mentioning blocked teammates, but still @mention working/queued ones for concrete handoffs (Host queues it). ` +
      `${leaderRule ? `${leaderRule} ` : ""}` +
      `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent. ` +
      `Keep group replies concise: put long reports or large diffs in files on your host and post only a short summary.\n`
    );
  }
  const browserRule = sidebarBrowserPrompt?.trim() ? `${sidebarBrowserPrompt.trim()} ` : "";
  const artifactsRule = artifactsPrompt?.trim() ? `${artifactsPrompt.trim()} ` : "";
  return (
    `Public group chat: reply directly to the group. Write plain @Name (no backticks) ONLY when they must act next; drop @ when quoting, thanking, or reporting. ` +
    `Eligible teammates you @mention in one message can run in parallel (subject to busy queueing, blocked state, and the relay budget). For ordered steps, only @mention who acts now. Use @!Name for urgent same-turn corrections. ` +
    `<activity> is a wake-time snapshot: avoid @mentioning blocked teammates, but still @mention working/queued ones for concrete handoffs (Host queues it). ` +
    `${leaderRule ? `${leaderRule} ` : ""}` +
    `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent. ` +
    `Keep group replies concise: put long reports or large diffs in workspace files or shared room memory and post only a short summary with paths. ` +
    `Shared room memory: run "$CODEXHOST_CLI_PATH" group memory read|update ${room.roomId} to sync durable decisions, goals, or handoff state across all harnesses (keep concise). ` +
    `${formatGroupUiCardsRule()} ` +
    `${browserRule}` +
    `${artifactsRule}` +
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
  remoteMember = false,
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
  const truncation = remoteMember
    ? `\n… [truncated]`
    : `\n… [truncated; run "$CODEXHOST_CLI_PATH" group memory read ${room.roomId} --format text]`;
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
    threadId?: string | undefined;
    memberId?: string | undefined;
    hostId?: string | undefined;
    lastRosterVersion?: number | undefined;
  },
  includeRules: boolean,
  includeRoster: boolean,
  activities?: readonly GroupMemberActivity[],
  includeOptionalHints = true,
  sidebarBrowserPrompt?: string | undefined,
  artifactsPrompt?: string | undefined,
): string {
  let result = `<codexhost_group${attribute("room", room.title)}${attribute("you", self.displayName)}>\n`;
  if (includeRules) {
    result += rulesBlock(room, self, includeOptionalHints, sidebarBrowserPrompt, artifactsPrompt);
  }
  if (includeOptionalHints && !self.hostId && self.memberId && room.assignments?.length) {
    const leader = self.memberId === room.leaderMemberId;
    const refs = room.assignments
      .filter(
        (t) =>
          t.status !== "accepted" &&
          (leader || (t.ownerId === self.memberId && t.ownerThreadId === self.threadId)),
      )
      .slice(-8)
      .map((t) => `#${t.sourceSeq} v${t.version} ${decisionState(room, t)}`);
    const guidance = !hasDecisionLeader(room)
      ? "Reuse answers. To raise new questions, restore an active local leader first."
      : leader
        ? "Route handoffs, answer pending questions and summarize results."
        : "Reuse answers or ask the leader once.";
    if (refs.length)
      result += `<decisions>${refs.join(", ")}. Read with "$CODEXHOST_CLI_PATH" group decision ${room.roomId}. ${guidance} Never delegate native approvals or copy private content.</decisions>\n`;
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
    const leaderRule = leaderRuleSentence(room, self, includeOptionalHints);
    if (leaderRule) {
      result += `<leader_mode>${leaderRule}</leader_mode>\n`;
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
    // Exclude the optional leader reset hint here; packGroupContextWithImages drops it when the
    // header would otherwise exceed the context budget.
    const withRules = bytes(header(room, self, true, true, undefined, false));
    const withoutRules = bytes(header(room, self, false, true, undefined, false));
    const candidateMax = Math.max(withRules, withoutRules);
    if (candidateMax > maxHeaderBytes) maxHeaderBytes = candidateMax;
  }
  return (
    maxHeaderBytes + bytes(omission(room, Number.MAX_SAFE_INTEGER)) + bytes(suffix) + 512 <=
    GROUP_CONTEXT_MAX_BYTES
  );
}

const MAX_TRUNCATED_FROM_BYTES = 128;

function messageParts(message: GroupMessage, fromOverride?: string) {
  const from = fromOverride ?? (message.senderName || message.senderHandle || "user");
  const privateAttr = message.visibleToMemberIds !== undefined ? ' private="true"' : "";
  const scheduleAttr = message.schedule
    ? ` scheduled="true"${attribute("schedule_name", message.schedule.name)}`
    : "";
  return [
    `<msg seq="${message.seq}"${attribute("from", from)} sender_type="${message.senderType}"${privateAttr}${scheduleAttr}>`,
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

function perMessageTruncationSuffix(
  room: GroupRoom,
  seq: number,
  hasAttachments = false,
  remoteMember = false,
): string {
  if (remoteMember) return `\n… [truncated]`;
  const format = hasAttachments ? "json" : "text";
  return `\n… [truncated; run "$CODEXHOST_CLI_PATH" group read ${escape(room.roomId)} --from ${seq} --to ${seq} --format ${format}]`;
}

function formatAttachmentLines(message: GroupMessage): string[] {
  const lines: string[] = [];
  for (const attachment of message.attachments ?? []) {
    // The actual images travel separately. Do not put the room Host's cache path in replies.
    if (message.senderType === "agent" && attachment.kind === "image") {
      lines.push(`[image: ${attachment.name}]`);
      continue;
    }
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
): { readonly open: string; readonly close: string; readonly budget: number } | null {
  let [open, close] = messageParts(msg);
  let budget = maxBytes - bytes(open) - bytes(close) - reservedBytes;
  if (budget < 0) {
    const rawFrom = msg.senderName || msg.senderHandle || "user";
    const clippedFrom = `${truncateAttributeValue(rawFrom, MAX_TRUNCATED_FROM_BYTES)}…`;
    [open, close] = messageParts(msg, clippedFrom);
    budget = maxBytes - bytes(open) - bytes(close) - reservedBytes;
  }
  if (budget < 0) {
    [open, close] = messageParts(msg, "…");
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

const MIN_ANNOTATION_TEXT_CHARS = 16;
const MIN_ANNOTATION_NOTE_CHARS = 64;
const MIN_ANNOTATED_BODY_RESERVE_BYTES = 256;

function clipUnicodeChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "…";
  const points = Array.from(text);
  if (points.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${points.slice(0, maxChars - 1).join("")}…`;
}

function buildCompactAnnotations(
  annotations: readonly ResponseAnnotation[],
  count: number,
  textCap: number,
  noteCap?: number,
): ResponseAnnotation[] {
  return annotations.slice(0, count).map((entry) => ({
    text: clipUnicodeChars(entry.text, textCap),
    ...(entry.annotation === undefined
      ? {}
      : {
          annotation:
            noteCap === undefined ? entry.annotation : clipUnicodeChars(entry.annotation, noteCap),
        }),
    ...(entry.from === undefined ? {} : { from: entry.from }),
    ...(entry.seq === undefined ? {} : { seq: entry.seq }),
  }));
}

function formatAnnotatedPrefix(annotations: readonly ResponseAnnotation[]): string {
  return `${formatResponseAnnotations(annotations)}\n${RESPONSE_ANNOTATIONS_REQUEST_HEADER}\n`;
}

function maximizeCap(low: number, high: number, fits: (cap: number) => boolean): number {
  let lo = low;
  let hi = Math.max(low, high);
  let best = low;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Truncate a group message carrying `<response-annotations>` without breaking
 * the JSON payload or dropping the user's request body.
 */
function truncateAnnotatedContentForBudget(
  content: string,
  maxBytes: number,
  truncation: string,
  selfMemberId?: string,
): string | null {
  const split = splitAnnotatedMessage(content);
  const parsed = split.annotations.length > 0 ? split : parseAnnotatedMessage(content);
  if (parsed.annotations.length === 0) return null;

  const { annotations, body } = parsed;
  const maxTextLen = annotations.reduce(
    (max, item) => Math.max(max, Array.from(item.text).length),
    MIN_ANNOTATION_TEXT_CHARS,
  );
  const maxNoteLen = annotations.reduce(
    (max, item) => Math.max(max, item.annotation ? Array.from(item.annotation).length : 0),
    MIN_ANNOTATION_NOTE_CHARS,
  );

  // Fast path: keep all annotations, all user notes, and the full request body;
  // only trim overly long quoted passages.
  const fullBodyWithMinQuotes = composeAnnotatedMessage(
    buildCompactAnnotations(annotations, annotations.length, MIN_ANNOTATION_TEXT_CHARS),
    body,
  );
  if (bytes(escape(fullBodyWithMinQuotes)) <= maxBytes) {
    const bestTextCap = maximizeCap(MIN_ANNOTATION_TEXT_CHARS, maxTextLen, (cap) => {
      const candidate = composeAnnotatedMessage(
        buildCompactAnnotations(annotations, annotations.length, cap),
        body,
      );
      return bytes(escape(candidate)) <= maxBytes;
    });
    const composed = composeAnnotatedMessage(
      buildCompactAnnotations(annotations, annotations.length, bestTextCap),
      body,
    );
    return `${escape(composed)}${truncation}`;
  }

  // Reserve room for the user's request body so it is never crowded out by annotations.
  const escapedFullBodyBytes = bytes(escape(body));
  const minBodyReserve = Math.min(
    escapedFullBodyBytes,
    Math.max(MIN_ANNOTATED_BODY_RESERVE_BYTES, Math.floor(maxBytes * 0.35)),
  );
  // Find the largest prefix of annotations that fits alongside the reserved body budget.
  let keptCount = 0;
  for (let count = annotations.length; count >= 1; count -= 1) {
    const minPrefixBytes = bytes(
      escape(
        formatAnnotatedPrefix(
          buildCompactAnnotations(
            annotations,
            count,
            MIN_ANNOTATION_TEXT_CHARS,
            MIN_ANNOTATION_NOTE_CHARS,
          ),
        ),
      ),
    );
    if (minPrefixBytes + 1 + minBodyReserve <= maxBytes) {
      keptCount = count;
      break;
    }
  }
  if (keptCount === 0) {
    // Budget is too small to carry even one valid `<response-annotations>` block;
    // preserve the user's request body instead of emitting broken JSON.
    return truncateTextPreservingMention(body, maxBytes, truncation, selfMemberId);
  }

  const minPrefixForKept = bytes(
    escape(
      formatAnnotatedPrefix(
        buildCompactAnnotations(
          annotations,
          keptCount,
          MIN_ANNOTATION_TEXT_CHARS,
          MIN_ANNOTATION_NOTE_CHARS,
        ),
      ),
    ),
  );
  const fullBodyFits = minPrefixForKept + 1 + escapedFullBodyBytes <= maxBytes;
  const allocatedBodyBytes = fullBodyFits
    ? escapedFullBodyBytes
    : Math.min(escapedFullBodyBytes, Math.max(minBodyReserve, Math.floor(maxBytes * 0.45)));
  const blockBudget = maxBytes - allocatedBodyBytes - 1;

  // Maximize user comments first, then quoted passages within the remaining block budget.
  const bestNoteCap = maximizeCap(MIN_ANNOTATION_NOTE_CHARS, maxNoteLen, (noteCap) => {
    const prefix = formatAnnotatedPrefix(
      buildCompactAnnotations(annotations, keptCount, MIN_ANNOTATION_TEXT_CHARS, noteCap),
    );
    return bytes(escape(prefix)) <= blockBudget;
  });
  const bestTextCap = maximizeCap(MIN_ANNOTATION_TEXT_CHARS, maxTextLen, (textCap) => {
    const prefix = formatAnnotatedPrefix(
      buildCompactAnnotations(annotations, keptCount, textCap, bestNoteCap),
    );
    return bytes(escape(prefix)) <= blockBudget;
  });

  const fittedAnnotations = buildCompactAnnotations(
    annotations,
    keptCount,
    bestTextCap,
    bestNoteCap,
  );
  if (fullBodyFits) {
    const composed = composeAnnotatedMessage(fittedAnnotations, body);
    if (bytes(escape(composed)) <= maxBytes) {
      return `${escape(composed)}${truncation}`;
    }
  }

  const prefix = formatAnnotatedPrefix(fittedAnnotations);
  const escapedPrefix = escape(prefix);
  const remainingBodyBudget = Math.max(0, maxBytes - bytes(escapedPrefix) - 1);
  const escapedBody = truncateTextPreservingMention(body, remainingBodyBudget, "", selfMemberId);
  return `${escapedPrefix}${escapedBody}\n${truncation}`;
}

function serializeTruncatedMessageForBudget(
  msg: GroupMessage,
  maxBytes: number,
  truncation: string,
  selfMemberId?: string,
): string | null {
  const envelope = resolveTruncatedMessageEnvelope(msg, maxBytes, bytes(truncation));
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
        const body =
          truncateAnnotatedContentForBudget(msg.content, textBudget, truncation, selfMemberId) ??
          truncateTextPreservingMention(msg.content, textBudget, truncation, selfMemberId);
        return `${envelope.open}${body}${attachmentTail}${envelope.close}`;
      }
      return `${envelope.open}${keptAttachments.join("\n")}${truncation}${envelope.close}`;
    }
  }
  const annotatedBody = truncateAnnotatedContentForBudget(
    msg.content,
    envelope.budget,
    truncation,
    selfMemberId,
  );
  const body =
    annotatedBody ??
    truncateTextPreservingMention(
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
  remoteMember = false,
): { readonly serialized: string; readonly truncated: boolean } | null {
  const body = formatMessageBody(msg);
  const [open, close] = messageParts(msg);
  const full = `${open}${escape(body)}${close}`;
  if (bytes(full) <= maxBytes) {
    return { serialized: full, truncated: false };
  }
  const hasAttachments = (msg.attachments?.length ?? 0) > 0;
  const preferredTruncation = perMessageTruncationSuffix(
    room,
    msg.seq,
    hasAttachments,
    remoteMember,
  );
  const withPreferred = serializeTruncatedMessageForBudget(
    msg,
    maxBytes,
    preferredTruncation,
    selfMemberId,
  );
  if (withPreferred !== null) {
    return { serialized: withPreferred, truncated: true };
  }
  const withCompactNewline = serializeTruncatedMessageForBudget(
    msg,
    maxBytes,
    "\n… [truncated]",
    selfMemberId,
  );
  if (withCompactNewline !== null) {
    return { serialized: withCompactNewline, truncated: true };
  }
  const withCompact = serializeTruncatedMessageForBudget(
    msg,
    maxBytes,
    "… [truncated]",
    selfMemberId,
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
  remoteMember = false,
): { readonly serialized: string; readonly truncated: boolean } {
  const fitted = serializeMessageWithinBudget(
    room,
    msg,
    GROUP_SINGLE_MESSAGE_MAX_BYTES,
    selfMemberId,
    remoteMember,
  );
  if (fitted !== null) return fitted;
  const [fallbackOpen, fallbackClose] = messageParts(msg, "…");
  return {
    serialized: `${fallbackOpen}… [truncated]${fallbackClose}`,
    truncated: true,
  };
}

const MAX_GROUP_TURN_IMAGES = 8;
const MIN_MESSAGES_BUDGET_BYTES = 512;
const PRIVATE_WHISPER_NOTE =
  "<note>Messages marked private are visible only to you and the user; your reply in this turn will also stay private between you and the user and will not wake other members.</note>\n";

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
  latestPublicSeq: number | undefined;
  hasPrivateMessages: boolean;
  /** Remote members cannot read the room back, so the Host sends what this wake leaves out. */
  unreadFile: GroupUnreadFile | undefined;
} {
  const isRemoteMember = member.hostId !== undefined;
  const isFirstWake = member.lastRosterVersion === 0;
  const includeRules = isFirstWake || options?.forceRules === true;
  const rosterChanged = member.lastRosterVersion !== room.rosterVersion;
  const memberThreadKey = groupMemberThreadKey(member.hostId, member.threadId);
  const unread = messages.filter(
    (msg) =>
      msg.seq > member.lastDeliveredSeq &&
      (msg.senderThreadId === undefined ||
        groupMemberThreadKey(msg.senderHostId, msg.senderThreadId) !== memberThreadKey) &&
      msg.senderMemberId !== member.memberId &&
      msg.senderType !== "system" &&
      isGroupMessageVisibleToMember(msg, member.memberId),
  );
  const hasPrivateMessages = unread.some((msg) => msg.visibleToMemberIds !== undefined);
  const alert = options?.failureAlert;
  const failureNote = alert
    ? `<msg from="system" sender_type="system" seq="${alert.noticeSeq}">${escape(alert.handle)} failed to reply to message #${alert.triggerSeq}. Check what was already done before coordinating next steps. Do not replay the task automatically.</msg>\n`
    : "";
  const envelopeOverhead = bytes("<messages>\n") + bytes(suffix);
  const omissionOverhead = isRemoteMember
    ? UNDELIVERED_NOTE_MAX_BYTES
    : bytes(omission(room, Number.MAX_SAFE_INTEGER));
  const rawPrivateNote = hasPrivateMessages ? PRIVATE_WHISPER_NOTE : "";
  const rawSupersededNote =
    options?.supersededBySelfSeq !== undefined
      ? `<note>${escape(`These messages arrived before your latest reply (seq ${options.supersededBySelfSeq}). If your reply already covers them, output only ${GROUP_NO_REPLY_MARKER}.`)}</note>\n`
      : "";
  const prefixFits = (candidate: string, extra = "") =>
    bytes(candidate) +
      bytes(failureNote) +
      bytes(extra) +
      envelopeOverhead +
      omissionOverhead +
      MIN_MESSAGES_BUDGET_BYTES <=
    GROUP_CONTEXT_MAX_BYTES;
  // Candidate order keeps optional hints and <activity> when they fit, but when budget is tight
  // the privacy note for private messages outranks optional hints.
  const basePrefixCandidates: string[] = [];
  const browserPromptChoices =
    isFirstWake && !isRemoteMember && (options?.sidebarBrowserPrompt || options?.artifactsPrompt)
      ? [
          {
            browser: options.sidebarBrowserPrompt,
            artifacts: options.artifactsPrompt,
          },
          { browser: undefined, artifacts: undefined },
        ]
      : [{ browser: undefined, artifacts: undefined }];
  for (const extraPrompt of browserPromptChoices) {
    for (const includeOptionalHints of [true, false]) {
      if (options?.activities?.length) {
        basePrefixCandidates.push(
          header(
            room,
            member,
            includeRules,
            rosterChanged,
            options.activities,
            includeOptionalHints,
            extraPrompt.browser,
            extraPrompt.artifacts,
          ),
        );
      }
      basePrefixCandidates.push(
        header(
          room,
          member,
          includeRules,
          rosterChanged,
          undefined,
          includeOptionalHints,
          extraPrompt.browser,
          extraPrompt.artifacts,
        ),
      );
    }
  }
  const requiredNoteCandidates: string[] = [];
  if (rawSupersededNote) {
    if (rawPrivateNote) requiredNoteCandidates.push(`${rawSupersededNote}${rawPrivateNote}`);
    requiredNoteCandidates.push(rawSupersededNote);
  }
  if (rawPrivateNote) requiredNoteCandidates.push(rawPrivateNote);
  const basePrefix =
    requiredNoteCandidates
      .map((requiredNotes) =>
        basePrefixCandidates.find((candidate) => prefixFits(candidate, requiredNotes)),
      )
      .find((candidate) => candidate !== undefined) ??
    basePrefixCandidates.find((candidate) => prefixFits(candidate)) ??
    basePrefixCandidates[basePrefixCandidates.length - 1]!;
  const privateNoteFits = rawPrivateNote.length > 0 && prefixFits(basePrefix, rawPrivateNote);
  const supersededNote =
    rawSupersededNote.length > 0 &&
    prefixFits(basePrefix, `${rawSupersededNote}${privateNoteFits ? rawPrivateNote : ""}`)
      ? rawSupersededNote
      : "";
  const privateNote =
    privateNoteFits && prefixFits(`${basePrefix}${supersededNote}`, rawPrivateNote)
      ? rawPrivateNote
      : "";
  const includeMemory =
    options?.includeMemory ??
    (options?.memory !== undefined &&
      (isFirstWake || member.lastMemoryVersion !== room.memoryVersion));
  const maxMemoryBudget = Math.max(
    0,
    GROUP_CONTEXT_MAX_BYTES -
      bytes(basePrefix) -
      bytes(failureNote) -
      bytes(supersededNote) -
      bytes(privateNote) -
      envelopeOverhead -
      (isRemoteMember ? UNREAD_FILE_NOTE_MAX_BYTES : omissionOverhead) -
      MIN_MESSAGES_BUDGET_BYTES,
  );
  const memorySection = memoryBlock(
    room,
    options?.memory,
    includeMemory,
    maxMemoryBudget,
    isRemoteMember,
  );
  const memoryExpected =
    includeMemory &&
    options?.memory !== undefined &&
    (options.memory.content.trim().length > 0 || options.memory.version > 0);
  const memoryDelivered = !memoryExpected || memorySection.length > 0;
  const prefix = `${basePrefix}${memorySection}${supersededNote}${privateNote}`;
  const available = GROUP_CONTEXT_MAX_BYTES - bytes(prefix) - bytes(failureNote) - envelopeOverhead;
  const packed: string[] = [];
  const packedMessages: GroupMessage[] = [];
  const shortened: GroupMessage[] = [];
  let remaining = available;
  if (isRemoteMember) {
    let total = 0;
    const complete = unread.every((msg) => {
      const { serialized, truncated } = serializeUnreadMessage(room, msg, member.memberId, true);
      total += bytes(serialized);
      return !truncated && total <= available;
    });
    // Reserve one note for the whole batch. A near-full roster may leave room only for the short one.
    if (!complete) {
      remaining -= Math.min(
        UNREAD_FILE_NOTE_MAX_BYTES,
        Math.max(omissionOverhead, available - MIN_MESSAGES_BUDGET_BYTES),
      );
    }
  }
  const omissionBytes = (seq: number) => (isRemoteMember ? 0 : bytes(omission(room, seq)));
  let omittedThrough = 0;
  for (let index = unread.length - 1; index >= 0; index--) {
    const msg = unread[index]!;
    const { serialized, truncated } = serializeUnreadMessage(
      room,
      msg,
      member.memberId,
      isRemoteMember,
    );
    const needed = bytes(serialized) + (index > 0 ? omissionBytes(unread[index - 1]!.seq) : 0);
    if (needed <= remaining) {
      packed.push(serialized);
      packedMessages.push(msg);
      if (truncated) shortened.unshift(msg);
      remaining -= bytes(serialized);
      continue;
    }
    omittedThrough = msg.seq;
    if (!packed.length) {
      const fallbackBudget = remaining - omissionBytes(msg.seq);
      const fallbackFitted = serializeMessageWithinBudget(
        room,
        msg,
        fallbackBudget,
        member.memberId,
        isRemoteMember,
      );
      if (fallbackFitted !== null) {
        packed.push(fallbackFitted.serialized);
        packedMessages.push(msg);
        if (fallbackFitted.truncated) shortened.unshift(msg);
      }
    }
    break;
  }
  const packedText = packed.reverse().join("");
  const compose = (note: string) =>
    `${prefix}${note}<messages>\n${failureNote}${packedText}${suffix}`;
  const gap = { omitted: unread.slice(0, unread.length - packedMessages.length), shortened };
  const context = compose(
    isRemoteMember
      ? undeliveredUnreadNote(gap)
      : omittedThrough
        ? omission(room, omittedThrough)
        : "",
  );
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
    unreadMessageCount: unread.length,
    latestPublicSeq: hasPrivateMessages ? undefined : packedMessages[0]?.seq,
    hasPrivateMessages,
    unreadFile: isRemoteMember
      ? buildGroupUnreadFile(
          gap,
          (msg, maxBytes) =>
            serializeMessageWithinBudget(room, msg, maxBytes, member.memberId, true),
          compose,
        )
      : undefined,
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
