import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  GROUP_SINGLE_MESSAGE_MAX_BYTES,
  resolveGroupRoomMode,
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
  readonly onlySeq?: number | undefined;
  readonly dispatchId?: string | undefined;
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

function truncateEscaped(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let budget = maxBytes;
  let excerpt = "";
  for (const point of text) {
    const escaped = escape(point);
    budget -= bytes(escaped);
    if (budget < 0) break;
    excerpt += escaped;
  }
  return excerpt;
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
  if (self.memberId !== undefined && self.memberId === leader.memberId) {
    return (
      `Leader mode: you are the group leader. Break down tasks, @mention teammates only when needed, ` +
      `and synthesize results for the user.`
    );
  }
  if (leader.status === "muted") {
    return (
      `Leader mode: ${leader.displayName} is the group leader (muted). ` +
      `Report concisely without @mentioning teammates; @mentioning the leader will not wake them while muted.`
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
  if (resolveGroupRoomMode(room) === "workbench") {
    const leader =
      room.leaderMemberId !== undefined
        ? room.members.find(
            (member) => member.memberId === room.leaderMemberId && member.status !== "removed",
          )
        : undefined;
    const isSelfLeader =
      leader !== undefined && self.memberId !== undefined && self.memberId === leader.memberId;
    if (isSelfLeader || leader === undefined) {
      return (
        `Isolated Workbench (Lead-Worker mode): you are the Lead coordinator. Your direct replies go straight to the user in the main conversation. ` +
        `NEVER delegate tasks by writing @mentions in your direct reply or echoing internal dispatch instructions to the user. ` +
        `To assign work to teammates in the background without flooding the main chat or polluting contexts, ALWAYS run the CLI: ` +
        `for a single task, run "$CODEXHOST_CLI_PATH" group dispatch ${room.roomId} --to @<handle> --wait --message "<self-contained task>" ` +
        `(defaults to a fresh isolated context for the teammate; add --keep-context only to continue their prior subtask); ` +
        `for multiple parallel or sequential tasks, run multiple group dispatch calls without --wait (tasks to the same teammate queue automatically in FIFO order), ` +
        `then run "$CODEXHOST_CLI_PATH" group wait ${room.roomId} --all to collect all completed teammate replies at once, ` +
        `or run group status ${room.roomId} to inspect live states and queues. ` +
        `After collecting teammate results (via dispatch --wait, wait --all, or background report messages), synthesize and report the final consolidated summary directly to the user. ` +
        `If a teammate stops in a blocked state waiting for human approval or input, briefly inform the user which teammate needs attention. ` +
        `Keep reports concise with outcomes and file paths; store durable decisions in workspace files or shared room memory (group memory read|update|add). ` +
        `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent.\n`
      );
    }
    return (
      `Isolated Workbench (Worker mode): you operate in a dedicated, noise-free background context and only receive tasks directly assigned to you—never unrelated chat. ` +
      `Focus strictly on your <current_task> and assigned message. ` +
      `Your reply is delivered privately in the background back to the Lead (${escape(leader.displayName)}) for synthesis—do NOT @mention teammates or add conversational filler. ` +
      `Keep your reply concise with clear findings, outcome, and changed file paths; put long artifacts in workspace files or shared room memory (group memory read|update|add). ` +
      `If no new action or substantive output is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent.\n`
    );
  }
  const leaderRule = leaderRuleSentence(room, self);
  return (
    `Public group chat: reply directly to the group. Write @Name ONLY when you need that teammate to act next. ` +
    `Do NOT put @ before names when quoting, thanking, reporting status, or naming later teammates—use plain names without @. ` +
    `Eligible teammates you @mention in one message can run in parallel (subject to busy queueing, blocked state, and the relay budget). For ordered steps (such as fix then review), only @mention the person who should act now. ` +
    `Avoid @mentioning teammates marked working, blocked, or queued in <activity>; refer to them without @ instead. ` +
    `${leaderRule ? `${escape(leaderRule)} ` : ""}` +
    `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent. ` +
    `Keep group replies concise: put long reports or large diffs in workspace files or shared room memory and post only a short summary with paths. ` +
    `Shared room memory: run "$CODEXHOST_CLI_PATH" group memory read|update ${room.roomId} to sync durable decisions, goals, or handoff state across all harnesses (keep concise). ` +
    `For recurring checks or background monitoring, use a non-blocking/daemon schedule and finish this turn so new group messages stay unblocked; background wake replies automatically post back to this group (output only ${GROUP_NO_REPLY_MARKER} to stay silent, or use "$CODEXHOST_CLI_PATH" group post ${room.roomId} --message "..." for mid-turn updates or targeting a specific room).\n`
  );
}

function currentTaskBlock(
  member: Pick<GroupMember, "currentTask">,
  maxBytes: number,
  dispatchId?: string,
): string {
  const task = member.currentTask?.trim();
  if (!task) return "";
  const open = `<current_task${dispatchId ? attribute("dispatch_id", dispatchId) : ""}>`;
  const close = "</current_task>\n";
  const full = `${open}${escape(task)}${close}`;
  if (bytes(full) <= maxBytes) return full;
  const budget = maxBytes - bytes(open) - bytes(close) - bytes("…");
  if (budget <= 0) return "";
  return `${open}${truncateEscaped(task, budget)}…${close}`;
}

/** In workbench mode, a member only receives messages explicitly targeted to it (or broadcast via @all). */
export function isWorkbenchMessageDirectedToMember(
  msg: Pick<GroupMessage, "mentionAll" | "mentionedMemberIds" | "targetMemberIds">,
  memberId: string,
): boolean {
  if (msg.mentionAll === true) return true;
  if (msg.targetMemberIds?.includes(memberId)) return true;
  return msg.mentionedMemberIds.includes(memberId);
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
  const roomMode = resolveGroupRoomMode(room);
  let result = `<codexhost_group${roomMode === "workbench" ? ' mode="workbench"' : ""}${attribute("room", room.title)}${attribute("you", self.displayName)}>\n`;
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
      `${roomMode === "workbench" ? attribute("handle", member.handle) : ""}` +
      `${note ? attribute("note", member.note!) : ""}` +
      `${roomMode === "workbench" && member.worktree?.branch ? attribute("branch", member.worktree.branch) : ""}` +
      `${room.leaderMemberId === member.memberId ? ' leader="true"' : ""}` +
      `${member.status === "muted" ? ' muted="true"' : ""}/>\n`;
  }
  result += "</roster>\n";
  if (!includeRules && roomMode !== "workbench") {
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

function messageParts(message: GroupMessage, fromOverride?: string) {
  const from = fromOverride ?? (message.senderName || message.senderHandle || "user");
  const kindAttr =
    message.kind === "dispatch" || message.kind === "report" ? ` kind="${message.kind}"` : "";
  const dispatchAttr = message.dispatchId ? attribute("dispatch_id", message.dispatchId) : "";
  return [
    `<msg seq="${message.seq}"${attribute("from", from)} sender_type="${message.senderType}"${kindAttr}${dispatchAttr}>`,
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

function serializeTruncatedMessageForBudget(
  msg: GroupMessage,
  maxBytes: number,
  truncation: string,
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
        return `${envelope.open}${truncateEscaped(msg.content, textBudget)}${truncation}${attachmentTail}${envelope.close}`;
      }
      return `${envelope.open}${keptAttachments.join("\n")}${truncation}${envelope.close}`;
    }
  }
  return `${envelope.open}${truncateEscaped(formatMessageBody(msg), envelope.budget)}${truncation}${envelope.close}`;
}

function serializeMessageWithinBudget(
  room: GroupRoom,
  msg: GroupMessage,
  maxBytes: number,
): { readonly serialized: string; readonly truncated: boolean } | null {
  const body = formatMessageBody(msg);
  const [open, close] = messageParts(msg);
  const full = `${open}${escape(body)}${close}`;
  if (bytes(full) <= maxBytes) {
    return { serialized: full, truncated: false };
  }
  const hasAttachments = (msg.attachments?.length ?? 0) > 0;
  const preferredTruncation = perMessageTruncationSuffix(room, msg.seq, hasAttachments);
  const withPreferred = serializeTruncatedMessageForBudget(msg, maxBytes, preferredTruncation);
  if (withPreferred !== null) {
    return { serialized: withPreferred, truncated: true };
  }
  const withCompactNewline = serializeTruncatedMessageForBudget(msg, maxBytes, "\n… [truncated]");
  if (withCompactNewline !== null) {
    return { serialized: withCompactNewline, truncated: true };
  }
  const withCompact = serializeTruncatedMessageForBudget(msg, maxBytes, "… [truncated]");
  if (withCompact !== null) {
    return { serialized: withCompact, truncated: true };
  }
  return null;
}

function serializeUnreadMessage(
  room: GroupRoom,
  msg: GroupMessage,
): { readonly serialized: string; readonly truncated: boolean } {
  const fitted = serializeMessageWithinBudget(room, msg, GROUP_SINGLE_MESSAGE_MAX_BYTES);
  if (fitted !== null) return fitted;
  const [fallbackOpen, fallbackClose] = messageParts(msg, "…");
  return {
    serialized: `${fallbackOpen}… [truncated]${fallbackClose}`,
    truncated: true,
  };
}

const MAX_GROUP_TURN_IMAGES = 8;
const MIN_MESSAGES_BUDGET_BYTES = 512;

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
  const rosterChanged = member.lastRosterVersion !== room.rosterVersion;
  const isWorkbench = resolveGroupRoomMode(room) === "workbench";
  const workbenchLeaderChanged =
    isWorkbench &&
    !isFirstWake &&
    room.leaderChangedRosterVersion !== undefined &&
    member.lastRosterVersion < room.leaderChangedRosterVersion;
  const includeRules = isFirstWake || options?.forceRules === true || workbenchLeaderChanged;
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
  const taskBudget = Math.max(
    0,
    GROUP_CONTEXT_MAX_BYTES -
      bytes(basePrefix) -
      envelopeOverhead -
      omissionOverhead -
      MIN_MESSAGES_BUDGET_BYTES,
  );
  const currentTaskSection = isWorkbench
    ? currentTaskBlock(member, taskBudget, options?.dispatchId)
    : "";
  const rawSupersededNote =
    options?.supersededBySelfSeq !== undefined
      ? `<note>${escape(`These messages arrived before your latest reply (seq ${options.supersededBySelfSeq}). If your reply already covers them, output only ${GROUP_NO_REPLY_MARKER}.`)}</note>\n`
      : "";
  const supersededNote =
    rawSupersededNote.length > 0 &&
    bytes(basePrefix) +
      bytes(currentTaskSection) +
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
      bytes(currentTaskSection) -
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
  const prefix = `${basePrefix}${currentTaskSection}${memorySection}${supersededNote}`;
  const available = GROUP_CONTEXT_MAX_BYTES - bytes(prefix) - envelopeOverhead;
  const unread =
    options?.onlySeq !== undefined
      ? messages.filter((msg) => msg.seq === options.onlySeq)
      : messages.filter(
          (msg) =>
            msg.seq > member.lastDeliveredSeq &&
            msg.senderThreadId !== member.threadId &&
            msg.senderMemberId !== member.memberId &&
            msg.senderType !== "system" &&
            !(msg.kind === "dispatch" && Boolean(msg.dispatchId)) &&
            (!isWorkbench || isWorkbenchMessageDirectedToMember(msg, member.memberId)),
        );
  const packed: string[] = [];
  const packedMessages: GroupMessage[] = [];
  let remaining = available;
  let omittedThrough = 0;
  for (let index = unread.length - 1; index >= 0; index--) {
    const msg = unread[index]!;
    const { serialized } = serializeUnreadMessage(room, msg);
    const needed =
      bytes(serialized) + (index > 0 ? bytes(omission(room, unread[index - 1]!.seq)) : 0);
    if (needed <= remaining) {
      packed.push(serialized);
      packedMessages.push(msg);
      remaining -= bytes(serialized);
      continue;
    }
    omittedThrough = msg.seq;
    if (!packed.length) {
      const fallbackBudget = remaining - bytes(omission(room, msg.seq));
      const fallbackFitted = serializeMessageWithinBudget(room, msg, fallbackBudget);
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
    unreadMessageCount: unread.length,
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
