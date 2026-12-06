import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

export interface GroupMemberActivity {
  readonly memberId: string;
  readonly state: "working" | "queued";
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
  const leaderRule = leaderRuleSentence(room, self);
  return (
    `Public group chat: reply directly to the group. Write @Name to wake a teammate. ` +
    `Everyone you @mention in one message starts immediately in parallel. For ordered steps (such as fix then review), only @mention the person who should act now, and write later teammates' names without @. ` +
    `Avoid @mentioning teammates already marked working or queued in <activity> unless strictly necessary; refer to them without @ instead. ` +
    `${leaderRule ? `${escape(leaderRule)} ` : ""}` +
    `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent. ` +
    `Shared room memory: run "$CODEXHOST_CLI_PATH" group memory read|update ${room.roomId} to sync durable decisions, goals, or handoff state across all harnesses (keep concise).\n`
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
    items.push(`@${name} (${entry.state})`);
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
  let result = `<codexhost_group${attribute("room", room.title)}${attribute("you", `@${self.displayName}`)}>\n`;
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

function messageParts(message: GroupMessage) {
  const from = message.senderName
    ? `@${message.senderName}`
    : message.senderHandle
      ? `@${message.senderHandle}`
      : "user";
  return [
    `<msg seq="${message.seq}"${attribute("from", from)} sender_type="${message.senderType}">`,
    "</msg>\n",
  ] as const;
}

const MAX_GROUP_TURN_IMAGES = 8;
const MIN_MESSAGES_BUDGET_BYTES = 512;

function formatMessageBody(message: GroupMessage): string {
  const parts: string[] = [];
  if (message.content) parts.push(message.content);
  for (const attachment of message.attachments ?? []) {
    parts.push(
      attachment.kind === "image"
        ? `[image: ${attachment.name} path="${attachment.path}"]`
        : `[file: ${attachment.name} path="${attachment.path}" bytes="${attachment.bytes}"]`,
    );
  }
  return parts.join("\n");
}

export function packGroupContextWithImages(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  options?: PackGroupContextOptions,
): { context: string; imagePaths: string[]; memoryDelivered: boolean } {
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
  const includeMemory =
    options?.includeMemory ??
    (options?.memory !== undefined &&
      (isFirstWake || member.lastMemoryVersion !== room.memoryVersion));
  const maxMemoryBudget = Math.max(
    0,
    GROUP_CONTEXT_MAX_BYTES -
      bytes(basePrefix) -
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
  const prefix = `${basePrefix}${memorySection}`;
  const available = GROUP_CONTEXT_MAX_BYTES - bytes(prefix) - envelopeOverhead;
  const unread = messages.filter(
    (msg) =>
      msg.seq > member.lastDeliveredSeq &&
      msg.senderThreadId !== member.threadId &&
      msg.senderMemberId !== member.memberId &&
      msg.senderType !== "system",
  );
  const packed: string[] = [];
  const packedMessages: GroupMessage[] = [];
  let remaining = available;
  let omittedThrough = 0;
  for (let index = unread.length - 1; index >= 0; index--) {
    const msg = unread[index]!;
    const body = formatMessageBody(msg);
    const [open, close] = messageParts(msg);
    const serialized = `${open}${escape(body)}${close}`;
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
      const truncation = "… [truncated]";
      let budget = remaining - bytes(omission(room, msg.seq)) - bytes(open + close + truncation);
      if (budget >= 0) {
        let excerpt = "";
        for (const point of body) {
          const escaped = escape(point);
          budget -= bytes(escaped);
          if (budget < 0) break;
          excerpt += escaped;
        }
        packed.push(`${open}${excerpt}${truncation}${close}`);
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
  return { context, imagePaths, memoryDelivered };
}

export function packGroupContext(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  options?: PackGroupContextOptions,
): string {
  return packGroupContextWithImages(room, member, messages, options).context;
}
