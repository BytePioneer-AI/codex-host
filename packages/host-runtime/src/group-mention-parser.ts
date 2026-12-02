import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  splitGroupMentionSegments,
  type GroupMember,
} from "@codexhost/shared-contracts";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_/-]/u.test(char);
}

/**
 * Transform prose segments outside Markdown fenced code blocks and inline code spans,
 * preserving code and indentation byte-for-byte.
 */
function mapProseOutsideCode(content: string, transformProse: (prose: string) => string): string {
  const transformInlineCodeFree = (paragraph: string): string => {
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
      output += transformProse(paragraph.slice(cursor, start));
      const codeEnd = runs[end]!.index + runs[end]![0].length;
      output += paragraph.slice(start, codeEnd);
      cursor = codeEnd;
      i = end;
    }
    return output + transformProse(paragraph.slice(cursor));
  };

  let fence: { run: string; quotes: number } | undefined;
  const lines = content.split(/(\r?\n)/u);
  const out: string[] = [];
  let proseBuffer = "";
  const flushProse = (): void => {
    if (!proseBuffer) return;
    out.push(
      proseBuffer
        .split(/(\r?\n[ \t]*\r?\n)/u)
        .map((part, idx) => (idx % 2 === 1 ? part : transformInlineCodeFree(part)))
        .join(""),
    );
    proseBuffer = "";
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    const eol = lines[i + 1] ?? "";
    let body = line;
    let quotes = 0;
    while (/^ {0,3}>[ \t]?/u.test(body)) {
      body = body.replace(/^ {0,3}>[ \t]?/u, "");
      quotes++;
    }
    if (fence && quotes < fence.quotes && body.trim()) fence = undefined;
    const marker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/u.exec(body);
    const run = marker?.[1];
    const rest = marker?.[2] ?? "";
    if (fence) {
      flushProse();
      if (run && run[0] === fence.run[0] && run.length >= fence.run.length && !rest.trim()) {
        fence = undefined;
      }
      out.push(line + eol);
      continue;
    }
    if (run && (run[0] === "~" || !rest.includes("`"))) {
      flushProse();
      fence = { run, quotes };
      out.push(line + eol);
      continue;
    }
    proseBuffer += line + eol;
  }
  flushProse();
  return out.join("");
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
    `(?<![A-Za-z0-9_+./@-])@(${tokenList.map((token) => escapeRegex(token)).join("|")})`,
    "giu",
  );

  return mapProseOutsideCode(content, (prose) =>
    splitGroupMentionSegments(prose)
      .map((segment) => {
        if (segment.kind === "mention") return segment.raw;
        return segment.text.replace(pattern, (full, matched: string, offset: number) => {
          const endIndex = offset + full.length;
          const lastChar = matched.at(-1);
          const nextChar = segment.text[endIndex];
          const nextNextChar = segment.text[endIndex + 1];
          if (
            isAsciiWordChar(lastChar) &&
            (isAsciiWordChar(nextChar) ||
              (nextChar === "." && /[\p{L}\p{N}]/u.test(nextNextChar ?? "")))
          ) {
            return full;
          }
          const target = tokenToMember.get(matched.toLowerCase());
          if (!target || target.memberId === senderMemberId) return full;
          return formatGroupMemberMentionLink(target.displayName, target.memberId);
        });
      })
      .join(""),
  );
}

function maskCode(content: string): string {
  let fence: { run: string; quotes: number } | undefined;
  const prose = content.split(/\r?\n/u).map((line) => {
    let body = line;
    let quotes = 0;
    while (/^ {0,3}>[ \t]?/u.test(body)) {
      body = body.replace(/^ {0,3}>[ \t]?/u, "");
      quotes++;
    }
    // A fenced block nested in a quote ends when the quote ends.
    if (fence && quotes < fence.quotes && body.trim()) fence = undefined;
    const marker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/u.exec(body);
    const run = marker?.[1];
    const rest = marker?.[2] ?? "";
    if (fence) {
      if (run && run[0] === fence.run[0] && run.length >= fence.run.length && !rest.trim())
        fence = undefined;
      return "";
    }
    if (run && (run[0] === "~" || !rest.includes("`"))) {
      fence = { run, quotes };
      return "";
    }
    return body;
  });
  // CommonMark code spans close only on a backtick run of the same length.
  return prose
    .join("\n")
    .split(/\n\s*\n/u)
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
        output += `${paragraph.slice(cursor, start)} `;
        cursor = runs[end]!.index + runs[end]![0].length;
        i = end;
      }
      return output + paragraph.slice(cursor);
    })
    .join("\n\n");
}

export function parseGroupMentions(input: {
  content: string;
  senderType: "user" | "agent";
  members: readonly GroupMember[];
  senderMemberId?: string | undefined;
}): { memberIds: string[]; mentionAll: boolean; addressed: boolean } {
  const prose = maskCode(input.content);
  let mentionAll = false;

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

  for (const segment of splitGroupMentionSegments(prose)) {
    if (segment.kind !== "mention") continue;
    const target = segment.target.trim();
    const lower = target.toLowerCase();
    if (lower === GROUP_MEMBER_MENTION_ALL_TARGET) {
      if (input.senderType === "user") mentionAll = true;
      continue;
    }
    const id = byMemberId.get(target) ?? byHandle.get(lower);
    if (id !== undefined) addressedIds.add(id);
  }

  return {
    mentionAll,
    addressed: mentionAll || addressedIds.size > 0,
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
