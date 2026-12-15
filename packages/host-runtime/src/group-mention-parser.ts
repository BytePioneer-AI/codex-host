import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  maskGroupMentionCode,
  parseAnnotatedMessage,
  splitAnnotatedMessage,
  splitGroupMentionSegments,
  type GroupMember,
} from "@codexhost/shared-contracts";

function stripResponseAnnotationsPrefix(content: string): string {
  const split = splitAnnotatedMessage(content);
  if (split.annotations.length > 0) return split.body;
  const parsed = parseAnnotatedMessage(content);
  if (parsed.annotations.length > 0) return parsed.body;
  return content;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_/-]/u.test(char);
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function scanInlineLinkCloseParen(text: string, openParenIndex: number): number {
  let j = openParenIndex + 1;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
  if (j >= text.length || text[j] === "\n") return -1;
  if (text[j] === ")") return j;

  // 1. Link destination: either `<...>` (angle-bracketed) or bare destination with balanced parens.
  if (text[j] === "<") {
    j += 1;
    let closedAngle = false;
    while (j < text.length) {
      const ch = text[j];
      if (ch === "\n") return -1;
      if (ch === "<" && !isEscapedAt(text, j)) return -1;
      if (ch === ">" && !isEscapedAt(text, j)) {
        j += 1;
        closedAngle = true;
        break;
      }
      j += 1;
    }
    if (!closedAngle) return -1;
  } else {
    let parenDepth = 0;
    const destStart = j;
    while (j < text.length) {
      const ch = text[j];
      if (ch === "\n") return -1;
      if (ch === " " || ch === "\t") {
        if (parenDepth !== 0) return -1;
        break;
      }
      if (ch === "(" && !isEscapedAt(text, j)) {
        parenDepth += 1;
      } else if (ch === ")" && !isEscapedAt(text, j)) {
        if (parenDepth === 0) return j > destStart ? j : -1;
        parenDepth -= 1;
      }
      j += 1;
    }
    if (j === destStart || parenDepth !== 0) return -1;
  }

  // 2. Optional whitespace + optional CommonMark link title ("...", '...', or (...)) + closing ')'.
  const spaceStart = j;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
  if (j >= text.length || text[j] === "\n") return -1;
  if (text[j] === ")") return j;

  const hadSpace = j > spaceStart;
  const openTitle = text[j];
  if (!hadSpace || (openTitle !== '"' && openTitle !== "'" && openTitle !== "(")) return -1;
  const closeTitle = openTitle === "(" ? ")" : openTitle;
  j += 1;
  let closedTitle = false;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\n") return -1;
    if (openTitle === "(" && ch === "(" && !isEscapedAt(text, j)) return -1;
    if (ch === closeTitle && !isEscapedAt(text, j)) {
      j += 1;
      closedTitle = true;
      break;
    }
    j += 1;
  }
  if (!closedTitle) return -1;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
  return j < text.length && text[j] === ")" ? j : -1;
}

function findMarkdownLinkRanges(
  text: string,
): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const openBrackets: Array<{
    readonly index: number;
    readonly isImage: boolean;
    active: boolean;
  }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      openBrackets.length = 0;
      continue;
    }
    if (ch === "[" && !isEscapedAt(text, i)) {
      const isImage = i > 0 && text[i - 1] === "!" && !isEscapedAt(text, i - 1);
      openBrackets.push({ index: i, isImage, active: true });
      continue;
    }
    if (ch === "]" && !isEscapedAt(text, i) && openBrackets.length > 0) {
      const opener = openBrackets.pop()!;
      if (!opener.active || text[i + 1] !== "(") continue;
      const closeParen = scanInlineLinkCloseParen(text, i + 1);
      if (closeParen >= i + 2) {
        ranges.push({
          start: opener.isImage ? opener.index - 1 : opener.index,
          end: closeParen + 1,
        });
        // CommonMark 0.31.2 §6.3 forbids links inside links: once a real non-image link closes,
        // deactivate any enclosing non-image bracket openers so prose before the inner link stays active.
        if (!opener.isImage) {
          for (const outer of openBrackets) {
            if (!outer.isImage) outer.active = false;
          }
        }
        i = closeParen;
      }
    }
  }
  return ranges;
}

/**
 * Promote plain `@displayName` / `@handle` mentions in Agent prose (outside Markdown code and
 * existing `group-member://` carriers) into canonical `[@displayName](group-member://<memberId>)`
 * links so Agent replies reliably wake teammates and render as mention chips.
 */
export function canonicalizeAgentGroupMentions(
  content: string,
  members: readonly GroupMember[],
  senderMemberId?: string,
  steerOnly = false,
): string {
  const nonRemoved = members.filter((member) => member.status !== "removed");
  const tokenToMember = new Map<string, GroupMember>();
  const tokenList: string[] = [];
  const registerToken = (token: string, member: GroupMember): void => {
    const key = token.toLowerCase();
    if (tokenToMember.has(key)) return;
    tokenToMember.set(key, member);
    tokenList.push(token);
  };

  for (const member of nonRemoved) {
    const trimmedName = member.displayName.trim();
    if (
      trimmedName.length > 0 &&
      trimmedName.toLowerCase() !== GROUP_MEMBER_MENTION_ALL_TARGET &&
      trimmedName !== "所有人"
    ) {
      registerToken(trimmedName, member);
    }
  }
  for (const member of nonRemoved) {
    const handle = member.handle.trim();
    if (handle.length > 0 && handle.toLowerCase() !== GROUP_MEMBER_MENTION_ALL_TARGET) {
      registerToken(handle, member);
    }
  }
  if (tokenList.length === 0) return content;

  tokenList.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_+./@＠-])[@＠](!?)(${tokenList.map((token) => escapeRegex(token)).join("|")})`,
    "giu",
  );

  let output = "";
  let cursor = 0;
  let offset = 0;
  for (const segment of splitGroupMentionSegments(maskGroupMentionCode(content))) {
    if (segment.kind === "mention") {
      offset += segment.raw.length;
      continue;
    }
    const markdownLinks = findMarkdownLinkRanges(segment.text);
    for (const match of segment.text.matchAll(pattern)) {
      const matchStart = match.index;
      if (markdownLinks.some((range) => matchStart >= range.start && matchStart < range.end)) {
        continue;
      }
      const steer = match[1] === "!";
      if ((steerOnly && !steer) || (steer && isEscapedAt(segment.text, matchStart))) continue;
      const matched = match[2]!;
      const endIndex = matchStart + match[0].length;
      const lastChar = matched.at(-1);
      const nextChar = segment.text[endIndex];
      const nextNextChar = segment.text[endIndex + 1];
      if (
        (nextChar === "." && /[\p{L}\p{N}]/u.test(nextNextChar ?? "")) ||
        (isAsciiWordChar(lastChar) && isAsciiWordChar(nextChar))
      ) {
        continue;
      }
      const target = tokenToMember.get(matched.toLowerCase());
      if (!target || target.memberId === senderMemberId) continue;
      output += content.slice(cursor, offset + matchStart);
      output += formatGroupMemberMentionLink(
        (steer ? "!" : "") + target.displayName,
        target.memberId,
      );
      cursor = offset + endIndex;
    }
    offset += segment.text.length;
  }
  return output + content.slice(cursor);
}

export function parseGroupMentions(input: {
  content: string;
  senderType: "user" | "agent";
  members: readonly GroupMember[];
  senderMemberId?: string | undefined;
}): { memberIds: string[]; mentionAll: boolean; addressed: boolean; steerMemberIds?: string[] } {
  const prose = maskGroupMentionCode(stripResponseAnnotationsPrefix(input.content));
  let mentionAll = false;
  let explicitAddressed = false;

  const nonRemoved = input.members.filter((member) => member.status !== "removed");
  const addressedIds = new Set<string>();
  const steerIds = new Set<string>();
  const byMemberId = new Map<string, string>();
  const byHandle = new Map<string, string>();

  for (const member of nonRemoved) {
    byMemberId.set(member.memberId, member.memberId);
    const handleKey = member.handle.trim().toLowerCase();
    if (handleKey.length > 0 && handleKey !== GROUP_MEMBER_MENTION_ALL_TARGET) {
      byHandle.set(handleKey, member.memberId);
    }
  }
  for (const member of input.members) {
    if (member.status !== "removed") continue;
    if (!byMemberId.has(member.memberId)) byMemberId.set(member.memberId, member.memberId);
    const handleKey = member.handle.trim().toLowerCase();
    if (
      handleKey.length > 0 &&
      handleKey !== GROUP_MEMBER_MENTION_ALL_TARGET &&
      !byHandle.has(handleKey)
    ) {
      byHandle.set(handleKey, member.memberId);
    }
  }

  for (const segment of splitGroupMentionSegments(prose)) {
    if (segment.kind !== "mention") continue;
    const target = segment.target.trim();
    const lower = target.toLowerCase();
    if (lower === GROUP_MEMBER_MENTION_ALL_TARGET) {
      if (input.senderType === "user" && !segment.label.startsWith("!")) mentionAll = true;
      continue;
    }
    const id = byMemberId.get(target) ?? byHandle.get(lower);
    if (id !== undefined) {
      addressedIds.add(id);
      if (segment.label.startsWith("!")) steerIds.add(id);
      explicitAddressed = true;
    } else if (input.senderType === "user") {
      explicitAddressed = true;
    }
  }

  return {
    mentionAll,
    addressed: mentionAll || explicitAddressed,
    ...(steerIds.size > 0 ? { steerMemberIds: [...steerIds] } : {}),
    memberIds: nonRemoved
      .filter(
        (member) =>
          member.status === "active" &&
          member.memberId !== input.senderMemberId &&
          (mentionAll || addressedIds.has(member.memberId)),
      )
      .map(({ memberId }) => memberId),
  };
}
