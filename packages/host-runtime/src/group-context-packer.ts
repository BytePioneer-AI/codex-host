import {
  GROUP_BOARD_RECENT_DONE_LIMIT,
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
} from "@codexhost/shared-contracts";

export interface GroupMemberActivity {
  readonly memberId: string;
  readonly state: "working" | "queued";
}

export interface GroupContextMemory {
  readonly version: number;
  readonly content: string;
}

export interface GroupContextBoard {
  readonly version: number;
  readonly tasks: readonly GroupTask[];
}

export interface PackGroupContextOptions {
  readonly memory?: GroupContextMemory | undefined;
  readonly includeMemory?: boolean | undefined;
  readonly board?: GroupContextBoard | undefined;
  readonly includeBoard?: boolean | undefined;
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

function rulesBlock(room: GroupRoom): string {
  return (
    `Public group chat: reply directly to the group. Write @Name to wake a teammate. ` +
    `Everyone you @mention in one message starts immediately in parallel. For ordered steps (such as fix then review), only @mention the person who should act now, and write later teammates' names without @. ` +
    `Avoid @mentioning teammates already marked working or queued in <activity> unless strictly necessary; refer to them without @ instead. ` +
    `If no new action or substantive reply is needed from you, output only ${GROUP_NO_REPLY_MARKER} to stay silent. ` +
    `Shared room memory: run "$CODEXHOST_CLI_PATH" group memory read|update ${room.roomId} to sync durable decisions, goals, or handoff state across all harnesses (keep concise, never store secrets). ` +
    `Shared task board: run "$CODEXHOST_CLI_PATH" group task list|add|update ${room.roomId} to track ownership (who assigned to whom), blockers/human-assistance needed, brief completion outcomes, and optional detail summaries or file/media artifacts.\n`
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

function formatTaskActor(
  type: "user" | "agent" | undefined,
  memberId: string | undefined,
  memberNames: ReadonlyMap<string, string>,
): string | undefined {
  if (type === "user") return "user";
  if (memberId !== undefined) {
    const name = memberNames.get(memberId);
    return name ? `@${name}` : memberId;
  }
  return undefined;
}

function compareDescIso(a: string | undefined, b: string | undefined): number {
  const ta = a ? Date.parse(a) : 0;
  const tb = b ? Date.parse(b) : 0;
  return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
}

function boardBlock(
  room: GroupRoom,
  board: GroupContextBoard | undefined,
  includeBoard: boolean,
  maxBytes: number,
): string {
  if (!includeBoard || !board) return "";
  if (board.tasks.length === 0) {
    if (board.version <= 0) return "";
    const empty = `<board version="${board.version}" empty="true"/>\n`;
    return bytes(empty) <= maxBytes ? empty : "";
  }

  const memberNames = new Map(room.members.map((m) => [m.memberId, m.displayName]));
  const blocked = board.tasks
    .filter((t) => t.status === "blocked")
    .sort(
      (a, b) =>
        Number(b.needsHuman) - Number(a.needsHuman) || compareDescIso(a.updatedAt, b.updatedAt),
    );
  const inProgress = board.tasks
    .filter((t) => t.status === "in_progress")
    .sort((a, b) => compareDescIso(a.updatedAt, b.updatedAt));
  const todo = board.tasks.filter((t) => t.status === "todo").sort((a, b) => a.shortId - b.shortId);
  const doneAll = board.tasks
    .filter((t) => t.status === "done")
    .sort((a, b) => compareDescIso(a.completedAt ?? a.updatedAt, b.completedAt ?? b.updatedAt));
  const cancelledCount = board.tasks.filter((t) => t.status === "cancelled").length;
  const recentDone = doneAll.slice(0, GROUP_BOARD_RECENT_DONE_LIMIT);
  const hiddenDoneCount = Math.max(0, doneAll.length - recentDone.length);

  const summaryParts = [
    `blocked=${blocked.length}`,
    `in_progress=${inProgress.length}`,
    `todo=${todo.length}`,
    `done=${doneAll.length}`,
  ];
  if (cancelledCount > 0) summaryParts.push(`cancelled=${cancelledCount}`);
  const summaryLine = `summary: ${summaryParts.join(", ")}`;

  const formatLine = (task: GroupTask): string => {
    const statusTag =
      task.status === "blocked" && task.needsHuman
        ? "blocked|needs_human"
        : task.needsHuman
          ? `${task.status}|needs_human`
          : task.status;
    const assignee =
      task.assigneeMemberId !== undefined
        ? `@${memberNames.get(task.assigneeMemberId) ?? task.assigneeMemberId}`
        : "unassigned";
    const assigner = formatTaskActor(task.assignedByType, task.assignedByMemberId, memberNames);
    const ownerPart = assigner ? `${assignee} <- ${assigner}` : assignee;
    const note = task.progressNote?.trim().replace(/\s+/gu, " ");
    const seqPart = task.sourceMessageSeq !== undefined ? ` [msg #${task.sourceMessageSeq}]` : "";
    const metaTags: string[] = [];
    if (task.detail?.trim()) metaTags.push("detail");
    if (task.artifacts?.length) {
      metaTags.push(
        `${task.artifacts.length} ${task.artifacts.length === 1 ? "artifact" : "artifacts"}`,
      );
    }
    const metaPart = metaTags.length > 0 ? ` [${metaTags.join(", ")}]` : "";
    const title = task.title.trim().replace(/\s+/gu, " ");
    return `#${task.shortId} [${statusTag}] ${ownerPart}: ${title}${note ? ` — ${note}` : ""}${seqPart}${metaPart}`;
  };

  const lines: string[] = [summaryLine];
  for (const task of [...blocked, ...inProgress, ...todo, ...recentDone]) {
    lines.push(formatLine(task));
  }
  if (hiddenDoneCount > 0) {
    lines.push(`(${hiddenDoneCount} earlier done tasks omitted)`);
  }

  const open = `<board version="${board.version}">\n`;
  const close = "\n</board>\n";
  const fullBody = lines.map((line) => escape(line)).join("\n");
  const full = `${open}${fullBody}${close}`;
  if (bytes(full) <= maxBytes) return full;

  const truncation = `\n… [truncated; run "$CODEXHOST_CLI_PATH" group task list ${room.roomId} --format text]`;
  const budget = maxBytes - bytes(open) - bytes(close) - bytes(truncation);
  if (budget <= 0) return "";
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const escapedLine = escape(line);
    const addition = (kept.length > 0 ? 1 : 0) + bytes(escapedLine);
    if (used + addition > budget) break;
    kept.push(escapedLine);
    used += addition;
  }
  if (kept.length === 0) return "";
  return `${open}${kept.join("\n")}${truncation}${close}`;
}

function minBoardBlockBytes(room: GroupRoom, board: GroupContextBoard): number {
  if (board.tasks.length === 0) {
    return board.version > 0 ? bytes(`<board version="${board.version}" empty="true"/>\n`) : 0;
  }
  const open = `<board version="${board.version}">\n`;
  const close = "\n</board>\n";
  let blockedCount = 0;
  let inProgressCount = 0;
  let todoCount = 0;
  let doneCount = 0;
  let cancelledCount = 0;
  for (const task of board.tasks) {
    if (task.status === "blocked") blockedCount += 1;
    else if (task.status === "in_progress") inProgressCount += 1;
    else if (task.status === "todo") todoCount += 1;
    else if (task.status === "done") doneCount += 1;
    else cancelledCount += 1;
  }
  const summaryParts = [
    `blocked=${blockedCount}`,
    `in_progress=${inProgressCount}`,
    `todo=${todoCount}`,
    `done=${doneCount}`,
  ];
  if (cancelledCount > 0) summaryParts.push(`cancelled=${cancelledCount}`);
  const summaryLine = escape(`summary: ${summaryParts.join(", ")}`);
  const truncation = `\n… [truncated; run "$CODEXHOST_CLI_PATH" group task list ${room.roomId} --format text]`;
  return bytes(`${open}${summaryLine}${truncation}${close}`);
}

function header(
  room: GroupRoom,
  self: Pick<GroupMember, "displayName"> & { memberId?: string },
  includeRules: boolean,
  includeRoster: boolean,
  activities?: readonly GroupMemberActivity[],
): string {
  let result = `<codexhost_group${attribute("room", room.title)}${attribute("you", `@${self.displayName}`)}>\n`;
  if (includeRules) {
    result += rulesBlock(room);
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
      `${member.status === "muted" ? ' muted="true"' : ""}/>\n`;
  }
  return `${result}</roster>\n`;
}

// Leave room for an omission index and the XML envelope even with a full roster.
export function groupRosterFits(room: GroupRoom): boolean {
  const activeMembers = room.members.filter((member) => member.status !== "removed");
  const candidates: Array<Pick<GroupMember, "displayName"> & { memberId?: string }> =
    activeMembers.length > 0 ? activeMembers : [{ displayName: "member" }];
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
): { context: string; imagePaths: string[]; memoryDelivered: boolean; boardDelivered: boolean } {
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
  const includeBoard =
    options?.includeBoard ??
    (options?.board !== undefined &&
      (isFirstWake || member.lastBoardVersion !== room.boardVersion));
  const maxMetaBudget = Math.max(
    0,
    GROUP_CONTEXT_MAX_BYTES -
      bytes(basePrefix) -
      envelopeOverhead -
      omissionOverhead -
      MIN_MESSAGES_BUDGET_BYTES,
  );
  const memoryExpected =
    includeMemory &&
    options?.memory !== undefined &&
    (options.memory.content.trim().length > 0 || options.memory.version > 0);
  const boardExpected =
    includeBoard &&
    options?.board !== undefined &&
    (options.board.tasks.length > 0 || options.board.version > 0);
  const boardReserve =
    memoryExpected && boardExpected && options?.board !== undefined
      ? Math.min(minBoardBlockBytes(room, options.board), Math.floor(maxMetaBudget / 2))
      : 0;
  const maxMemoryBudget = Math.max(0, maxMetaBudget - boardReserve);
  const memorySection = memoryBlock(room, options?.memory, includeMemory, maxMemoryBudget);
  const memoryDelivered = !memoryExpected || memorySection.length > 0;
  const maxBoardBudget = Math.max(0, maxMetaBudget - bytes(memorySection));
  const boardSection = boardBlock(room, options?.board, includeBoard, maxBoardBudget);
  const boardDelivered = !boardExpected || boardSection.length > 0;
  const prefix = `${basePrefix}${memorySection}${boardSection}`;
  const available = GROUP_CONTEXT_MAX_BYTES - bytes(prefix) - envelopeOverhead;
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
  return { context, imagePaths, memoryDelivered, boardDelivered };
}

export function packGroupContext(
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  options?: PackGroupContextOptions,
): string {
  return packGroupContextWithImages(room, member, messages, options).context;
}
