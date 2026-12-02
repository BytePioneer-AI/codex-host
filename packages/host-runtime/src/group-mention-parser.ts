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
  if (input.senderType === "user") {
    for (const _ of prose.matchAll(
      /(?<![A-Za-z0-9_+./@-])@(?:all|所有人)(?![A-Za-z0-9_/@-]|\.[A-Za-z0-9])/giu,
    )) {
      mentionAll = true;
      break;
    }
  }

  const nonRemoved = input.members.filter((member) => member.status !== "removed");
  const addressedIds = new Set<string>();

  // Match members by @displayName (Unicode/Chinese/spaces) and @handle (compat), longest token first.
  const candidates: Array<{ token: string; memberId: string }> = [];
  for (const member of nonRemoved) {
    const trimmedName = member.displayName.trim();
    if (trimmedName.length > 0 && trimmedName.toLowerCase() !== "all" && trimmedName !== "所有人") {
      candidates.push({ token: trimmedName, memberId: member.memberId });
    }
    if (member.handle !== trimmedName.toLowerCase()) {
      candidates.push({ token: member.handle, memberId: member.memberId });
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length);

  if (candidates.length > 0) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_+./@-])@(${candidates.map((c) => escapeRegex(c.token)).join("|")})`,
      "giu",
    );
    const byLowerToken = new Map<string, string[]>();
    for (const candidate of candidates) {
      const key = candidate.token.toLowerCase();
      const list = byLowerToken.get(key) ?? [];
      if (!list.includes(candidate.memberId)) list.push(candidate.memberId);
      byLowerToken.set(key, list);
    }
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
      for (const id of byLowerToken.get(matched.toLowerCase()) ?? []) {
        addressedIds.add(id);
      }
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
