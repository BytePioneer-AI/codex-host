import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  splitGroupMentionSegments,
  type GroupMember,
  type GroupRoom,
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

type ReplyTargetRoom = Pick<GroupRoom, "members" | "unmentionedPolicy" | "lastSpeakerMemberId">;

export type GroupReplyTargetResolution =
  | {
      readonly kind: "all" | "members";
      readonly source: "explicit" | "override" | "default";
      readonly members: readonly GroupMember[];
      readonly targetMemberIds?: readonly string[];
    }
  | {
      readonly kind: "none";
      readonly source: "explicit" | "default";
      readonly members: readonly [];
      readonly reason?: "no_last_speaker" | "no_active_members" | "muted_mention";
      readonly targetMemberIds?: undefined;
    };

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_/-]/u.test(char);
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}| {0,3}\t)/u.test(line);
}

interface CodeBlockScan {
  readonly proseLines: string[];
  readonly openFence: { readonly run: string; readonly quotes: number } | undefined;
  readonly inIndentedCode: boolean;
  readonly endsOnIndentedBlank: boolean;
}

/** Scan Markdown fenced & indented code blocks while preserving line offsets in `proseLines`. */
function scanCodeBlocks(content: string): CodeBlockScan {
  const lines = content.split("\n");
  let fence: { run: string; quotes: number } | undefined;
  let inParagraph = false;
  let prevQuotes = 0;
  let inIndentedCode = false;
  let endsOnIndentedBlank = false;
  const proseLines: string[] = [];

  for (const line of lines) {
    let body = line;
    let quotes = 0;
    while (/^ {0,3}>[ \t]?/u.test(body)) {
      body = body.replace(/^ {0,3}>[ \t]?/u, "");
      quotes++;
    }
    const blank = body.trim().length === 0;
    endsOnIndentedBlank = false;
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
      inIndentedCode = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (blank) {
      if (!inParagraph && isIndentedCodeLine(body)) endsOnIndentedBlank = true;
      inParagraph = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (!inParagraph && isIndentedCodeLine(body)) {
      inIndentedCode = true;
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    inIndentedCode = false;
    if (run && (run[0] === "~" || !rest.includes("`"))) {
      fence = { run, quotes };
      inParagraph = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }

    inParagraph = true;
    proseLines.push(body.padStart(line.length, " "));
  }

  return { proseLines, openFence: fence, inIndentedCode, endsOnIndentedBlank };
}

/** Mask Markdown code without shifting prose offsets, so replacements preserve the original draft. */
function maskCode(content: string): string {
  const { proseLines } = scanCodeBlocks(content);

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

/**
 * Safely append a structured `@label` mention to the tail of a draft without modifying
 * existing text or spans. Closes open fenced blocks or exits indented code blocks first
 * so the appended mention stays in prose.
 */
export function appendMentionToDraftTail(
  draft: MentionDraft,
  label: string,
  target: string,
): { readonly draft: MentionDraft; readonly nextCursor: number } {
  const cleanLabel = label.trim().replace(/^@+/u, "");
  const token = `@${cleanLabel}`;
  const baseText = draft.text;

  let separator = "";
  if (baseText.length > 0) {
    const scan = scanCodeBlocks(baseText);
    if (scan.openFence !== undefined) {
      const lineBreak = baseText.endsWith("\n") ? "" : "\n";
      const quotePrefix = "> ".repeat(scan.openFence.quotes);
      const afterClose = scan.openFence.quotes > 0 ? "\n\n" : "\n";
      separator = `${lineBreak}${quotePrefix}${scan.openFence.run}${afterClose}`;
    } else if (scan.inIndentedCode || scan.endsOnIndentedBlank) {
      if (/\r?\n[ \t]*\r?\n$/u.test(baseText) && !scan.endsOnIndentedBlank) {
        separator = "";
      } else if (baseText.endsWith("\n")) {
        separator = "\n";
      } else {
        separator = "\n\n";
      }
    } else if (!/\s$/u.test(baseText)) {
      separator = " ";
    }
  }

  const tokenStart = baseText.length + separator.length;
  const nextText = `${baseText}${separator}${token} `;
  const nextSpans: ComposerMentionSpan[] = [
    ...draft.spans,
    {
      start: tokenStart,
      end: tokenStart + token.length,
      token,
      label: cleanLabel,
      target,
    },
  ];
  return {
    draft: { text: nextText, spans: nextSpans },
    nextCursor: nextText.length,
  };
}

function serializeSpans(draft: MentionDraft): string {
  const sorted = [...draft.spans].sort((a, b) => a.start - b.start);
  const prose = sorted.length > 0 ? maskCode(draft.text) : draft.text;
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

  const active = members.filter((member) => member.status === "active");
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
  for (const member of active) register(member.displayName, member.memberId);
  for (const member of active) register(member.handle, member.memberId);
  tokens.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_+./@-])@(${tokens.map(escapeRegex).join("|")})`,
    "giu",
  );

  let output = "";
  let cursor = 0;
  let offset = 0;
  for (const segment of splitGroupMentionSegments(maskCode(message))) {
    if (segment.kind === "mention") {
      offset += segment.raw.length;
      continue;
    }
    for (const match of segment.text.matchAll(pattern)) {
      const label = match[1]!;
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
      if (target === undefined) continue;
      output += message.slice(cursor, offset + match.index);
      output += formatGroupMemberMentionLink(label, target);
      cursor = offset + end;
    }
    offset += segment.text.length;
  }
  return output + message.slice(cursor);
}

/** Resolve the live indicator from the same serialized content that will be posted to the Host. */
export function deriveGroupComposerReplyTarget({
  room,
  content,
  overrideMemberId = null,
}: {
  readonly room: ReplyTargetRoom;
  readonly content: string;
  readonly overrideMemberId?: string | null;
}): GroupReplyTargetResolution {
  const activeMembers = room.members.filter((member) => member.status === "active");
  const addressed = new Set<string>();
  if (content.includes("@")) {
    const membersById = new Map<string, GroupMember>();
    const membersByHandle = new Map<string, GroupMember>();
    for (const member of room.members) {
      if (member.status === "removed") continue;
      membersById.set(member.memberId, member);
      membersByHandle.set(member.handle.trim().toLowerCase(), member);
    }
    for (const segment of splitGroupMentionSegments(maskCode(content))) {
      if (segment.kind !== "mention") continue;
      const lower = segment.target.toLowerCase();
      if (lower === GROUP_MEMBER_MENTION_ALL_TARGET) {
        return activeMembers.length > 0
          ? { kind: "all", source: "explicit", members: activeMembers }
          : { kind: "none", source: "explicit", members: [], reason: "no_active_members" };
      }
      const member = membersById.get(segment.target) ?? membersByHandle.get(lower);
      if (member !== undefined) addressed.add(member.memberId);
    }
  }
  if (addressed.size > 0) {
    const members = activeMembers.filter((member) => addressed.has(member.memberId));
    return members.length > 0
      ? { kind: "members", source: "explicit", members }
      : { kind: "none", source: "explicit", members: [], reason: "muted_mention" };
  }
  if (overrideMemberId !== null) {
    const overridden = activeMembers.find((member) => member.memberId === overrideMemberId);
    if (overridden !== undefined) {
      return {
        kind: "members",
        source: "override",
        members: [overridden],
        targetMemberIds: [overridden.memberId],
      };
    }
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
