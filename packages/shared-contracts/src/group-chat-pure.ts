export {
  isEscapedAt as isEscapedGroupMention,
  maskGroupMentionLinks,
} from "./group-mention-links.js";

export const GROUP_CONTEXT_MAX_BYTES = 16_384;
export const GROUP_SINGLE_MESSAGE_MAX_BYTES = 4_096;
export const GROUP_MEMORY_BYTES_PER_KB = 1_024;
export const GROUP_MEMORY_MIN_BYTES = GROUP_MEMORY_BYTES_PER_KB;
export const GROUP_MEMORY_MAX_BYTES = 4 * GROUP_MEMORY_BYTES_PER_KB;
export const GROUP_MEMORY_HARD_MAX_BYTES = 256 * GROUP_MEMORY_BYTES_PER_KB;
export const GROUP_MEMORY_MIN_KB = 1;
export const GROUP_MEMORY_DEFAULT_KB = 4;
export const GROUP_MEMORY_MAX_KB = 256;
export const GROUP_NO_REPLY_MARKER = "[[NO_REPLY]]";
export const DEFAULT_GROUP_MAX_AGENT_HOPS = 10;
export const LEGACY_MAX_GROUP_AGENT_HOPS = 20;
export const MAX_GROUP_AGENT_HOPS = 200;
export const GROUP_NOTICE_MAX_LENGTH = 2_000;
const MAX_FORMER_THREAD_IDS_PER_SEAT = 32;
export const GROUP_ATTACHMENT_ID_MAX_LENGTH = 256;
export const GROUP_ATTACHMENT_FILE_ID_PREFIX = "web-file:";
export const GROUP_ATTACHMENT_FILE_ID_HASH_LENGTH = 64;
export const GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH =
  GROUP_ATTACHMENT_ID_MAX_LENGTH -
  GROUP_ATTACHMENT_FILE_ID_PREFIX.length -
  GROUP_ATTACHMENT_FILE_ID_HASH_LENGTH -
  1;
export const GROUP_ATTACHMENT_RPC_MAX_BYTES = 10 * 1024 * 1024;
export const GROUP_MESSAGE_MAX_ATTACHMENTS = 12;
export const GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH =
  Math.ceil(GROUP_ATTACHMENT_RPC_MAX_BYTES / 3) * 4;
export const GROUP_ATTACHMENT_IMAGE_MAX_PIXELS = 64_000_000;
export const GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

/** Only completed native outputs. Never follow paths or collect input images or tool previews. */
export function groupGeneratedImageReply(
  items: readonly unknown[],
  validate: (data: string) => void,
): {
  generatedImages: string[];
  replyItems: readonly unknown[];
} {
  const results = new Set<string>();
  const latestInput = items.findLastIndex(
    (item) => !!item && typeof item === "object" && "type" in item && item.type === "userMessage",
  );
  const replyItems = items.slice(latestInput + 1);
  for (const item of replyItems) {
    if (!item || typeof item !== "object" || !("type" in item) || item.type !== "imageGeneration")
      continue;
    if (!("status" in item) || item.status !== "completed" || ("failure" in item && item.failure))
      continue;
    if (!("result" in item) || typeof item.result !== "string") continue;
    const data = item.result.replace(/^data:image\/(?:png|jpeg|webp|gif);base64,/u, "");
    if (!data || data.length > GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH || data.length % 4) continue;
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) continue;
    if (results.has(data)) continue;
    try {
      validate(data);
    } catch {
      // A rejected candidate must neither consume a slot nor select a new reply boundary.
      continue;
    }
    results.add(data);
    if (results.size === GROUP_MESSAGE_MAX_ATTACHMENTS) break;
  }
  // After validating the entire turn, pair images only with text and silence in their own input.
  // Preserve the normal text-only fallback when there is no new image.
  return { generatedImages: [...results], replyItems: results.size ? replyItems : items };
}

export const BUILTIN_GROUP_AVATAR_OTTER_IDS = [
  "otter-core-dev",
  "otter-design-studio",
  "otter-architecture",
  "otter-release-ops",
  "otter-research",
  "otter-brainstorm",
  "otter-oncall-patrol",
  "otter-qa-debug",
  "otter-team-lounge",
] as const;

export const BUILTIN_GROUP_AVATAR_STUDIO_IDS = [
  "studio-core-dev",
  "studio-design-studio",
  "studio-architecture",
  "studio-release-ops",
  "studio-research",
  "studio-brainstorm",
  "studio-oncall-patrol",
  "studio-qa-debug",
  "studio-team-lounge",
] as const;

export const BUILTIN_GROUP_AVATAR_IDS = [
  ...BUILTIN_GROUP_AVATAR_OTTER_IDS,
  ...BUILTIN_GROUP_AVATAR_STUDIO_IDS,
] as const;

export const GROUP_AVATAR_FILENAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/u;

export type BuiltinGroupAvatarId = (typeof BUILTIN_GROUP_AVATAR_IDS)[number];
export type BuiltinGroupAvatar = `builtin:${BuiltinGroupAvatarId}`;
export type CustomGroupAvatar = `custom:${string}`;
export type GroupRoomAvatar = "mosaic" | "stack" | BuiltinGroupAvatar | CustomGroupAvatar;

const BUILTIN_GROUP_AVATAR_ID_SET: ReadonlySet<string> = new Set(BUILTIN_GROUP_AVATAR_IDS);

export function isBuiltinGroupAvatarId(value: string): value is BuiltinGroupAvatarId {
  return BUILTIN_GROUP_AVATAR_ID_SET.has(value);
}

export function isCustomGroupAvatar(value: unknown): value is CustomGroupAvatar {
  return (
    typeof value === "string" &&
    value.startsWith("custom:") &&
    GROUP_AVATAR_FILENAME_PATTERN.test(value.slice("custom:".length))
  );
}

export function isGroupRoomAvatar(value: unknown): value is GroupRoomAvatar {
  if (value === "mosaic" || value === "stack") return true;
  if (isCustomGroupAvatar(value)) return true;
  return (
    typeof value === "string" &&
    value.startsWith("builtin:") &&
    isBuiltinGroupAvatarId(value.slice("builtin:".length))
  );
}

/** Resolve an optional or unrecognized room avatar into a valid display mode (`"mosaic"` by default). */
export function resolveGroupRoomAvatar(avatar: string | null | undefined): GroupRoomAvatar {
  return isGroupRoomAvatar(avatar) ? avatar : "mosaic";
}

export function normalizeGroupFormerThreadIds<T extends string>(ids: readonly T[]): T[] {
  const recent = new Set<T>();
  for (let i = ids.length - 1; i >= 0 && recent.size < MAX_FORMER_THREAD_IDS_PER_SEAT; i--) {
    recent.add(ids[i]!);
  }
  return [...recent].reverse();
}

export function formerThreadIdsAfterRebind<T extends string>(
  member: {
    readonly threadId: T;
    readonly formerThreadIds?: readonly T[] | undefined;
  },
  targetThreadId: string,
): T[] {
  return normalizeGroupFormerThreadIds(
    [...(member.formerThreadIds ?? []), member.threadId].filter((id) => id !== targetThreadId),
  );
}

export const GROUPS_LIST_METHOD = "codexhost/groups/list";
export const GROUPS_GET_METHOD = "codexhost/groups/get";
export const GROUPS_CREATE_METHOD = "codexhost/groups/create";
export const GROUPS_UPDATE_METHOD = "codexhost/groups/update";
export const GROUPS_STOP_METHOD = "codexhost/groups/stop";
export const GROUPS_STEER_WAKE_METHOD = "codexhost/groups/wake/steer";
export const GROUPS_CANCEL_WAKE_METHOD = "codexhost/groups/wake/cancel";
export const GROUPS_DELETE_METHOD = "codexhost/groups/delete";
export const GROUPS_ADD_MEMBER_METHOD = "codexhost/groups/member/add";
export const GROUPS_UPDATE_MEMBER_METHOD = "codexhost/groups/member/update";
export const GROUPS_REMOVE_MEMBER_METHOD = "codexhost/groups/member/remove";
export const GROUPS_REBIND_MEMBER_METHOD = "codexhost/groups/member/rebind";
export const GROUPS_RESET_MEMBER_METHOD = "codexhost/groups/member/reset";
export const GROUPS_RESET_MEMBERS_METHOD = "codexhost/groups/members/reset";
export const GROUPS_POST_MESSAGE_METHOD = "codexhost/groups/message/post";
export const GROUPS_READ_MESSAGES_METHOD = "codexhost/groups/messages/read";
export const GROUPS_READ_MEMORY_METHOD = "codexhost/groups/memory/read";
export const GROUPS_UPDATE_MEMORY_METHOD = "codexhost/groups/memory/update";
export const GROUPS_INSPECT_CWD_METHOD = "codexhost/groups/cwd/inspect";
export const GROUPS_INSPECT_MEMBER_CONFIG_METHOD = "codexhost/groups/member/config/inspect";
export const GROUPS_UPDATE_MEMBER_CONFIG_METHOD = "codexhost/groups/member/config/update";
export const GROUPS_INSPECT_USAGE_METHOD = "codexhost/groups/usage/inspect";
export const GROUPS_COMPACT_MEMBER_METHOD = "codexhost/groups/member/compact";
export const GROUPS_CREATE_MEMBER_THREAD_METHOD = "codexhost/groups/member/thread/create";
export const GROUPS_UPLOAD_ATTACHMENT_METHOD = "codexhost/groups/attachment/upload";
export const GROUPS_READ_ATTACHMENT_IMAGE_METHOD = "codexhost/groups/attachment/readImage";
export const GROUPS_OPEN_LOCAL_FILE_METHOD = "codexhost/groups/file/open";
export const GROUPS_LIST_INTERACTIONS_METHOD = "codexhost/groups/interactions/list";
export const GROUPS_RESPOND_INTERACTION_METHOD = "codexhost/groups/interactions/respond";
export const GROUP_RECORD_INTERACTION_ANSWER_METHOD = "codexhost/groups/interactions/record-answer";
export const GROUPS_CHANGED_EVENT = "codexhost/groups/changed";

export const GROUPS_RPC_METHODS = [
  GROUPS_LIST_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_CREATE_MEMBER_THREAD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
] as const;

export type GroupsRpcMethod = (typeof GROUPS_RPC_METHODS)[number];

/**
 * Canonical per-member thread identity key combining Host and Thread IDs so threads
 * on different machines that share the same raw `threadId` never collide.
 */
export function groupMemberThreadKey(hostId: string | undefined, threadId: string): string {
  return hostId !== undefined && hostId.length > 0 ? `${hostId}\0${threadId}` : threadId;
}

/**
 * Extra user inputs make a reply private unless the room delivered those exact inputs to
 * this Turn. A group-looking prefix alone is not evidence of their origin.
 */
export function hasPrivateGroupInput(
  items: readonly unknown[],
  groupSteers: readonly string[] = [],
  hasInitialInput = false,
  identify: (text: string) => string = (text) => text,
): boolean {
  let index = 0;
  for (const item of items) {
    if (!item || typeof item !== "object" || !("type" in item) || item.type !== "userMessage")
      continue;
    if (!hasInitialInput) {
      hasInitialInput = true;
      continue;
    }
    const content = "content" in item ? item.content : "input" in item ? item.input : undefined;
    if (
      !Array.isArray(content) ||
      index >= groupSteers.length ||
      content[0]?.type !== "text" ||
      typeof content[0].text !== "string" ||
      identify(content[0].text) !== groupSteers[index++] ||
      content.slice(1).some((part) => part?.type !== "localImage" && part?.type !== "image")
    )
      return true;
  }
  return false;
}

/** True when a group member's native Thread is hosted on a remote Peer rather than the room's Host. */
export function isRemoteGroupMember(
  member: { readonly hostId?: string | undefined; readonly remote?: unknown } | undefined,
): boolean {
  return member !== undefined && (member.hostId !== undefined || member.remote !== undefined);
}

/** True when a room message is visible to the given member (public messages are visible to all). */
export function isGroupMessageVisibleToMember(
  message: { readonly visibleToMemberIds?: readonly string[] | undefined },
  memberId: string | undefined,
): boolean {
  if (message.visibleToMemberIds === undefined) return true;
  return memberId !== undefined && message.visibleToMemberIds.includes(memberId);
}

let cachedUtf8Encoder: TextEncoder | null | undefined;
export function groupUtf8ByteLength(text: string): number {
  if (cachedUtf8Encoder === undefined) {
    cachedUtf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  }
  if (cachedUtf8Encoder !== null) {
    return cachedUtf8Encoder.encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const GROUP_ATTACHMENT_MAX_NAME_BYTES = 160;
const GROUP_ATTACHMENT_MAX_EXTENSION_BYTES = 32;
const GROUP_ATTACHMENT_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export interface SanitizeGroupAttachmentFilenameOptions {
  readonly maxEncodedLength?: number | undefined;
}

function truncateGroupAttachmentName(
  value: string,
  maxBytes: number,
  maxEncodedLength?: number,
): string {
  let result = "";
  let bytes = 0;
  let encodedLength = 0;
  for (const char of value) {
    const charBytes = groupUtf8ByteLength(char);
    const charEncodedLength = maxEncodedLength !== undefined ? encodeURIComponent(char).length : 0;
    if (bytes + charBytes > maxBytes) break;
    if (maxEncodedLength !== undefined && encodedLength + charEncodedLength > maxEncodedLength) {
      break;
    }
    result += char;
    bytes += charBytes;
    encodedLength += charEncodedLength;
  }
  return result;
}

function trimGroupAttachmentName(value: string): string {
  return value.trim().replace(/[.\s]+$/u, "");
}

function fitsGroupAttachmentBudget(
  value: string,
  maxBytes: number,
  maxEncodedLength?: number,
): boolean {
  if (groupUtf8ByteLength(value) > maxBytes) return false;
  if (maxEncodedLength !== undefined && encodeURIComponent(value).length > maxEncodedLength) {
    return false;
  }
  return true;
}

function fitGroupAttachmentName(clean: string, limit: number, maxEncodedLength?: number): string {
  if (fitsGroupAttachmentBudget(clean, limit, maxEncodedLength)) return clean;
  const extension = /\.[^. ]+$/u.exec(clean)?.[0] ?? "";
  const kept =
    groupUtf8ByteLength(extension) <= GROUP_ATTACHMENT_MAX_EXTENSION_BYTES &&
    (maxEncodedLength === undefined ||
      encodeURIComponent(extension).length <= maxEncodedLength - "attachment".length)
      ? extension
      : "";
  const stem = trimGroupAttachmentName(
    truncateGroupAttachmentName(
      clean.slice(0, clean.length - kept.length),
      limit - groupUtf8ByteLength(kept),
      maxEncodedLength !== undefined
        ? maxEncodedLength - encodeURIComponent(kept).length
        : undefined,
    ),
  );
  if (stem) return `${stem}${kept}`;
  return kept
    ? `attachment${kept}`
    : trimGroupAttachmentName(truncateGroupAttachmentName(clean, limit, maxEncodedLength));
}

/**
 * Sanitize an uploaded attachment filename so it is safe across POSIX and Windows filesystems
 * and idempotent with `WebFiles` storage (`sanitizeGroupAttachmentFilename(n) === n`).
 */
export function sanitizeGroupAttachmentFilename(
  name = "attachment",
  options?: SanitizeGroupAttachmentFilenameOptions,
): string {
  const maxEncodedLength = options?.maxEncodedLength;
  const clean = trimGroupAttachmentName(
    name
      .toWellFormed()
      .normalize("NFC")
      .replace(/[\\/<>:"|?*\u0000-\u001f\u007f]/gu, "_"),
  );
  let result = fitGroupAttachmentName(clean, GROUP_ATTACHMENT_MAX_NAME_BYTES, maxEncodedLength);
  if (GROUP_ATTACHMENT_RESERVED_NAME.test(result)) {
    result = `_${fitGroupAttachmentName(
      result,
      GROUP_ATTACHMENT_MAX_NAME_BYTES - 1,
      maxEncodedLength !== undefined ? maxEncodedLength - 1 : undefined,
    )}`;
  }
  return result || "attachment";
}

/** Build the canonical `web-file:<sha256>/<encodedName>` attachment identifier. */
export function buildGroupFileAttachmentId(hash: string, filename: string): string {
  return `${GROUP_ATTACHMENT_FILE_ID_PREFIX}${hash}/${encodeURIComponent(filename.toWellFormed())}`;
}

/** True when an Agent explicitly emits the protocol silence marker and nothing else. */
export function isGroupNoReply(text: string): boolean {
  let candidate = text.trim();
  if (!candidate) return false;
  // Unwrap a single fenced code block (e.g. ```\n[[NO_REPLY]]\n``` or ```text\n[[NO_REPLY]]\n```).
  const fenced = /^(`{3,}|~{3,})[^\n]*\r?\n([\s\S]*?)\r?\n\1$/u.exec(candidate);
  if (fenced) {
    candidate = (fenced[2] ?? "").trim();
  }
  // Unwrap matching lightweight formatting wrappers (backticks, quotes, bold/italic).
  for (let pass = 0; pass < 3; pass++) {
    const prev = candidate;
    if (candidate.startsWith("**") && candidate.endsWith("**") && candidate.length > 4) {
      candidate = candidate.slice(2, -2).trim();
    } else if (candidate.startsWith("__") && candidate.endsWith("__") && candidate.length > 4) {
      candidate = candidate.slice(2, -2).trim();
    } else if (
      candidate.length > 2 &&
      ((candidate.startsWith("`") && candidate.endsWith("`")) ||
        (candidate.startsWith('"') && candidate.endsWith('"')) ||
        (candidate.startsWith("'") && candidate.endsWith("'")) ||
        (candidate.startsWith("*") && candidate.endsWith("*")) ||
        (candidate.startsWith("_") && candidate.endsWith("_")))
    ) {
      candidate = candidate.slice(1, -1).trim();
    }
    if (candidate === prev) break;
  }
  candidate = candidate.replace(/[.。!！]+$/u, "").trim();
  return candidate === GROUP_NO_REPLY_MARKER;
}

const GROUP_NO_REPLY_DIRECTIVE_PATTERN =
  /(?:^|[\s([{"'`*_:;,\-—（【「『“‘：；，、])\[\[NO_REPLY\]\](?:$|[\s)\]}"'`*_.,!?;:。！？；：，、）】」』”’])/u;

/**
 * True when Agent prose (outside Markdown code) includes the standalone `[[NO_REPLY]]` marker,
 * signaling that the reply must not trigger downstream agent relays even if short prose accompanied it.
 */
export function hasGroupNoReplyDirective(text: string): boolean {
  if (isGroupNoReply(text)) return true;
  const prose = maskGroupMentionCode(text);
  return GROUP_NO_REPLY_DIRECTIVE_PATTERN.test(prose);
}

/** Resolve a room's effective shared memory byte limit (defaults to `GROUP_MEMORY_MAX_BYTES`). */
export function resolveGroupMemoryMaxBytes(
  room?: { readonly memoryMaxBytes?: number | undefined } | null,
): number {
  return room?.memoryMaxBytes ?? GROUP_MEMORY_MAX_BYTES;
}

/** Resolve a room's effective relay hop limit (`0` = unlimited, `1..200` = finite cap). */
export function resolveGroupMaxAgentHops(room: {
  readonly maxAgentHops: number;
  readonly relayHopLimit?: number | undefined;
}): number {
  return room.relayHopLimit ?? room.maxAgentHops;
}

export const GROUP_MEMBER_MENTION_SCHEME = "group-member://";
export const GROUP_MEMBER_MENTION_ALL_TARGET = "all";

const GROUP_MEMBER_MENTION_LINK_PATTERN =
  /\[@([^\]\n]+)\]\(group-member:\/\/([A-Za-z0-9._:%-]+)\)/gu;

function sanitizeGroupMentionLabel(label: string): string {
  const cleaned = label
    .trim()
    .replace(/^@+/u, "")
    .replace(/[[\]()\n\r]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "member";
}

function encodeGroupMentionTarget(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) throw new Error("Group mention target must not be empty");
  return encodeURIComponent(trimmed).replace(/%3A/giu, ":");
}

function decodeGroupMentionTarget(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Format an internal group mention carrier `[@displayName](group-member://<target>)`
 * shared by the composer, Host mention parser, Agent roster, and message renderers.
 */
export function formatGroupMemberMentionLink(label: string, target: string): string {
  return `[@${sanitizeGroupMentionLabel(label)}](${GROUP_MEMBER_MENTION_SCHEME}${encodeGroupMentionTarget(target)})`;
}

export type GroupMentionSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "mention";
      readonly label: string;
      readonly target: string;
      readonly raw: string;
    };

/** Split plain text into prose runs and structured `group-member://` mentions. */
export function splitGroupMentionSegments(text: string): GroupMentionSegment[] {
  const segments: GroupMentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(GROUP_MEMBER_MENTION_LINK_PATTERN)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const label = match[1]?.trim() ?? "";
    const decoded = match[2] ? decodeGroupMentionTarget(match[2]) : null;
    if (!label || decoded === null) continue;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    segments.push({ kind: "mention", label, target: decoded, raw });
    cursor = start + raw.length;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}| {0,3}\t)/u.test(line);
}

/** Mask CommonMark fenced, indented, and inline code while preserving exact character offsets. */
export function maskGroupMentionCode(content: string): string {
  const lines = content.split("\n");
  let fence: { run: string; quotes: number } | undefined;
  let inParagraph = false;
  let prevQuotes = 0;
  const proseLines: string[] = [];

  for (const line of lines) {
    let body = line;
    let quotes = 0;
    while (/^ {0,3}>[ \t]?/u.test(body)) {
      body = body.replace(/^ {0,3}>[ \t]?/u, "");
      quotes++;
    }
    const blank = body.trim().length === 0;
    if (fence && quotes < fence.quotes && !blank) fence = undefined;
    if (quotes !== prevQuotes && isIndentedCodeLine(body)) inParagraph = false;
    prevQuotes = quotes;

    const marker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})([^\r]*)\r?$/u.exec(body);
    const run = marker?.[1];
    const rest = marker?.[2] ?? "";
    if (fence) {
      if (run && run[0] === fence.run[0] && run.length >= fence.run.length && !rest.trim()) {
        fence = undefined;
        inParagraph = false;
      }
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (blank) {
      inParagraph = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (!inParagraph && isIndentedCodeLine(body)) {
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (run && (run[0] === "~" || !rest.includes("`"))) {
      fence = { run, quotes };
      inParagraph = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }

    inParagraph = true;
    proseLines.push(body.padStart(line.length, " "));
  }

  return proseLines
    .join("\n")
    .split(/(\n\s*\n)/u)
    .map((paragraph) => {
      const runs = [...paragraph.matchAll(/`+/gu)];
      const nextByLength = new Map<number, number>();
      const closing: (number | undefined)[] = [];
      for (let i = runs.length - 1; i >= 0; i--) {
        const length = runs[i]![0].length;
        closing[i] = nextByLength.get(length);
        nextByLength.set(length, i);
      }
      let output = "";
      let cursor = 0;
      for (let i = 0; i < runs.length; i++) {
        const start = runs[i]!.index;
        const end = closing[i];
        if (end === undefined) continue;
        let escapes = 0;
        while (paragraph[start - escapes - 1] === "\\") escapes++;
        if (escapes % 2) continue;
        const endOffset = runs[end]!.index + runs[end]![0].length;
        // A non-whitespace gap prevents multi-word mentions from matching across inline code.
        output += paragraph.slice(cursor, start) + "\0".repeat(endOffset - start);
        cursor = endOffset;
        i = end;
      }
      return output + paragraph.slice(cursor);
    })
    .join("");
}

/** Replace internal `group-member://` carriers with readable `@label` text for excerpts/previews. */
export function stripGroupMentionLinks(text: string): string {
  return text.replace(
    GROUP_MEMBER_MENTION_LINK_PATTERN,
    (full, label: string, rawTarget: string) =>
      label.trim() && decodeGroupMentionTarget(rawTarget) !== null ? `@${label.trim()}` : full,
  );
}

export interface ParsedGroupContextEntry {
  readonly seq?: number;
  readonly from: string;
  readonly senderType?: "user" | "agent" | "system";
  readonly private?: boolean;
  readonly scheduled?: boolean;
  readonly scheduleName?: string;
  readonly content: string;
}

export interface ParsedGroupContextMessage {
  readonly roomTitle: string;
  readonly roomId?: string;
  readonly you?: string;
  readonly messages: readonly ParsedGroupContextEntry[];
  readonly hasOmittedEarlier: boolean;
}

function unescapeGroupXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#(\d+));/gu, (full, entity: string, digits?: string) => {
    if (digits !== undefined) return String.fromCharCode(Number(digits));
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      default:
        return full;
    }
  });
}

function readXmlAttribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "u").exec(attrs);
  return match?.[1] === undefined ? undefined : unescapeGroupXml(match[1]);
}

function stripLeadingRoleEnvelopeForGroup(text: string): string {
  if (!text.startsWith("<codexhost_role ")) return text;
  const openEnd = text.indexOf(">", "<codexhost_role ".length);
  if (openEnd === -1) return text;
  const closeTag = "</codexhost_role>";
  let searchFrom = openEnd + 1;
  while (searchFrom <= text.length) {
    const closeIndex = text.indexOf(closeTag, searchFrom);
    if (closeIndex === -1) return text;
    const rest = text.slice(closeIndex + closeTag.length).trimStart();
    if (rest.startsWith("<codexhost_group ") && !rest.includes(closeTag)) return rest;
    searchFrom = closeIndex + closeTag.length;
  }
  return text;
}

/**
 * Parse a `<codexhost_group ...>...</codexhost_group>` wake envelope sent to a member Thread
 * into display-ready structured data, supporting both slim and legacy envelopes.
 */
export function parseGroupContextMessage(text: string): ParsedGroupContextMessage | null {
  const trimmed = stripLeadingRoleEnvelopeForGroup(text.trim());
  if (!trimmed.startsWith("<codexhost_group ") || !trimmed.endsWith("</codexhost_group>")) {
    return null;
  }
  const openMatch = /^<codexhost_group(\s[^>]*)>/u.exec(trimmed);
  if (!openMatch?.[1]) return null;
  const openAttrs = openMatch[1];
  const roomTitle = readXmlAttribute(openAttrs, "room");
  if (roomTitle === undefined) return null;
  const roomId = readXmlAttribute(openAttrs, "room_id");
  const you = readXmlAttribute(openAttrs, "you");

  const messagesOpen = trimmed.indexOf("<messages>");
  const messagesClose = trimmed.lastIndexOf("</messages>");
  if (messagesOpen < 0 || messagesClose < messagesOpen) return null;

  const inner = trimmed.slice(messagesOpen + "<messages>".length, messagesClose);
  const messages: ParsedGroupContextEntry[] = [];
  const msgPattern = /<msg(\s[^>]*)>([\s\S]*?)<\/msg>/gu;
  for (const match of inner.matchAll(msgPattern)) {
    const attrs = match[1] ?? "";
    const rawContent = match[2] ?? "";
    const from = readXmlAttribute(attrs, "from") ?? "user";
    const seqRaw = readXmlAttribute(attrs, "seq");
    const seq = seqRaw !== undefined && /^\d+$/u.test(seqRaw) ? Number(seqRaw) : undefined;
    const senderTypeRaw = readXmlAttribute(attrs, "sender_type");
    const senderType =
      senderTypeRaw === "user" || senderTypeRaw === "agent" || senderTypeRaw === "system"
        ? senderTypeRaw
        : from === "user"
          ? "user"
          : "agent";
    const isPrivate = readXmlAttribute(attrs, "private") === "true";
    const isScheduled = readXmlAttribute(attrs, "scheduled") === "true";
    const scheduleName = readXmlAttribute(attrs, "schedule_name");
    messages.push({
      ...(seq === undefined ? {} : { seq }),
      from,
      senderType,
      ...(isPrivate ? { private: true } : {}),
      ...(isScheduled ? { scheduled: true } : {}),
      ...(scheduleName !== undefined ? { scheduleName } : {}),
      content: unescapeGroupXml(rawContent),
    });
  }

  return {
    roomTitle,
    ...(roomId === undefined ? {} : { roomId }),
    ...(you === undefined ? {} : { you }),
    messages,
    hasOmittedEarlier: trimmed.slice(0, messagesOpen).includes("Earlier messages ("),
  };
}
