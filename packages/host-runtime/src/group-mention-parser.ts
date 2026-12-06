import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  maskGroupMentionCode,
  splitGroupMentionSegments,
  type GroupMember,
} from "@codexhost/shared-contracts";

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

function findMarkdownLinkRanges(
  text: string,
): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const openBrackets: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      openBrackets.length = 0;
      continue;
    }
    if (ch === "[" && !isEscapedAt(text, i)) {
      openBrackets.push(i);
      continue;
    }
    if (ch === "]" && !isEscapedAt(text, i) && openBrackets.length > 0) {
      const start = openBrackets.pop()!;
      if (i <= start + 1 || text[i + 1] !== "(") continue;
      let depth = 1;
      let closeParen = -1;
      for (let j = i + 2; j < text.length; j++) {
        const inner = text[j];
        if (inner === "\n") break;
        if (inner === "(" && !isEscapedAt(text, j)) {
          depth += 1;
        } else if (inner === ")" && !isEscapedAt(text, j)) {
          depth -= 1;
          if (depth === 0) {
            closeParen = j;
            break;
          }
        }
      }
      if (closeParen > i + 2) {
        ranges.push({ start, end: closeParen + 1 });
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
    `(?<![A-Za-z0-9_+./@＠-])[@＠](${tokenList.map((token) => escapeRegex(token)).join("|")})`,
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
      const matched = match[1]!;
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
      output += formatGroupMemberMentionLink(target.displayName, target.memberId);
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
}): { memberIds: string[]; mentionAll: boolean; addressed: boolean } {
  const prose = maskGroupMentionCode(input.content);
  let mentionAll = false;
  let explicitAddressed = false;

  const nonRemoved = input.members.filter((member) => member.status !== "removed");
  const addressedIds = new Set<string>();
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
      if (input.senderType === "user") mentionAll = true;
      continue;
    }
    const id = byMemberId.get(target) ?? byHandle.get(lower);
    if (id !== undefined) {
      addressedIds.add(id);
      explicitAddressed = true;
    } else if (input.senderType === "user") {
      explicitAddressed = true;
    }
  }

  return {
    mentionAll,
    addressed: mentionAll || explicitAddressed,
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
