import {
  GROUP_CONTEXT_MAX_BYTES,
  formatGroupMemberMentionLink,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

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
  return `<![CDATA[Earlier messages (seq 1..${seq}) omitted; run "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from 1 --to ${seq} --format text to inspect, or "$CODEXHOST_CLI_PATH" thread read <threadId> for a member's execution details.]]>\n`;
}

function header(
  room: GroupRoom,
  self: Pick<GroupMember, "handle" | "displayName"> & { memberId?: string },
  includeRules: boolean,
  includeRoster: boolean,
): string {
  let result = `<codexhost_group${attribute("room", room.title)}${attribute("you", `@${self.displayName}`)}>\n`;
  if (includeRules) {
    result +=
      "Public group chat: reply publicly without leaking private Thread history or tool traces; to ask a teammate to reply, include their exact mention token from <roster>.\n";
  }
  if (!includeRoster) return result;
  result += `<roster version="${room.rosterVersion}">\n`;
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const mention = formatGroupMemberMentionLink(member.displayName, member.handle);
    result +=
      `<member${attribute("mention", mention)}${attribute("displayName", member.displayName)}` +
      `${member.note === undefined ? "" : attribute("note", member.note)}${attribute("harnessId", member.harnessId)}` +
      `${attribute("threadId", member.threadId)}${attribute("status", member.status)}` +
      `${member.memberId === self.memberId ? ' self="true"' : ""}/>\n`;
  }
  return `${result}</roster>\n`;
}

// Leave room for an omission index and the XML envelope even with a full roster.
export function groupRosterFits(room: GroupRoom): boolean {
  const activeMembers = room.members.filter((member) => member.status !== "removed");
  const candidates: Array<Pick<GroupMember, "handle" | "displayName"> & { memberId?: string }> =
    activeMembers.length > 0 ? activeMembers : [{ handle: "member", displayName: "member" }];
  let maxHeaderBytes = 0;
  for (const self of candidates) {
    const headerBytes = bytes(header(room, self, true, true));
    if (headerBytes > maxHeaderBytes) maxHeaderBytes = headerBytes;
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
): { context: string; imagePaths: string[] } {
  const isFirstWake = member.lastRosterVersion === 0;
  const rosterChanged = member.lastRosterVersion !== room.rosterVersion;
  const prefix = header(room, member, isFirstWake, rosterChanged);
  const available = GROUP_CONTEXT_MAX_BYTES - bytes(prefix) - bytes("<messages>\n") - bytes(suffix);
  const unread = messages.filter(
    (msg) =>
      msg.seq > member.lastDeliveredSeq &&
      msg.senderThreadId !== member.threadId &&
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
  return { context, imagePaths };
}

export function packGroupContext(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
): string {
  return packGroupContextWithImages(room, member, messages).context;
}
