import type { GroupMember } from "@codexhost/shared-contracts";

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

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_/-]/u.test(char);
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

  // Resolve @displayName (primary), @handle (fallback only when no displayName claims the same
  // lowercase token), and human @all / @所有人 in a single longest-token-first pass so full
  // display names like "@All Hands" never split into a broadcast "@All" prefix.
  const tokenToMember = new Map<string, string>();
  const tokenList: string[] = [];
  const registerToken = (token: string, memberId?: string): void => {
    const key = token.toLowerCase();
    if (tokenToMember.has(key)) return;
    if (memberId !== undefined) tokenToMember.set(key, memberId);
    tokenList.push(token);
  };

  for (const member of nonRemoved) {
    const trimmedName = member.displayName.trim();
    if (trimmedName.length > 0 && trimmedName.toLowerCase() !== "all" && trimmedName !== "所有人") {
      registerToken(trimmedName, member.memberId);
    }
  }
  for (const member of nonRemoved) {
    const handle = member.handle.trim();
    if (handle.length > 0 && handle.toLowerCase() !== "all") {
      registerToken(handle, member.memberId);
    }
  }
  const broadcastTokens = new Set<string>();
  if (input.senderType === "user") {
    for (const token of ["all", "所有人"]) {
      broadcastTokens.add(token);
      tokenList.push(token);
    }
  }

  tokenList.sort((a, b) => b.length - a.length);

  if (tokenList.length > 0) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_+./@-])@(${tokenList.map((token) => escapeRegex(token)).join("|")})`,
      "giu",
    );
    for (const match of prose.matchAll(pattern)) {
      const matched = match[1];
      if (!matched) continue;
      const endIndex = (match.index ?? 0) + match[0].length;
      const lastChar = matched.at(-1);
      const nextChar = prose[endIndex];
      const nextNextChar = prose[endIndex + 1];
      // Prevent partial ASCII identifier or domain/email suffix matches like @lead2 or @lead.com.
      if (
        isAsciiWordChar(lastChar) &&
        (isAsciiWordChar(nextChar) ||
          (nextChar === "." && /[\p{L}\p{N}]/u.test(nextNextChar ?? "")))
      ) {
        continue;
      }
      const key = matched.toLowerCase();
      if (broadcastTokens.has(key)) {
        mentionAll = true;
        continue;
      }
      const id = tokenToMember.get(key);
      if (id !== undefined) addressedIds.add(id);
    }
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
