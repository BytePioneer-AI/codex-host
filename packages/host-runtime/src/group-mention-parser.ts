import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  splitGroupMentionSegments,
  type GroupMember,
} from "@codexhost/shared-contracts";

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
