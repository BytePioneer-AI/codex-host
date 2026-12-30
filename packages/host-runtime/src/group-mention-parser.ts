import {
  isEscapedGroupMention,
  maskGroupMentionLinks,
} from "@codexhost/shared-contracts/group-chat";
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
  // The name must end here. As part of the pattern, "@Codex 24" falls back from "Codex 2" to "Codex".
  const alternatives = tokenList.map(
    (token) => escapeRegex(token) + (isAsciiWordChar(token.at(-1)) ? "(?![A-Za-z0-9_/-])" : ""),
  );
  const pattern = new RegExp(`(?<![A-Za-z0-9_+./@＠-])[@＠](!?)(${alternatives.join("|")})`, "giu");

  let output = "";
  let cursor = 0;
  let offset = 0;
  for (const segment of splitGroupMentionSegments(maskGroupMentionCode(content))) {
    if (segment.kind === "mention") {
      offset += segment.raw.length;
      continue;
    }
    for (const match of maskGroupMentionLinks(segment.text).matchAll(pattern)) {
      const matchStart = match.index;
      const steer = match[1] === "!";
      if ((steerOnly && !steer) || (steer && isEscapedGroupMention(segment.text, matchStart)))
        continue;
      const matched = match[2]!;
      const endIndex = matchStart + match[0].length;
      const nextChar = segment.text[endIndex];
      const nextNextChar = segment.text[endIndex + 1];
      if (nextChar === "." && /[\p{L}\p{N}]/u.test(nextNextChar ?? "")) {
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
}): {
  memberIds: string[];
  inactiveMemberIds?: string[];
  mentionAll: boolean;
  addressed: boolean;
  steerMemberIds?: string[];
} {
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

  const matchingMembers = nonRemoved.filter(
    (member) =>
      member.memberId !== input.senderMemberId && (mentionAll || addressedIds.has(member.memberId)),
  );
  const memberIds = matchingMembers
    .filter((member) => member.status === "active")
    .map(({ memberId }) => memberId);
  const inactiveMemberIds = matchingMembers
    .filter((member) => member.status !== "active")
    .map(({ memberId }) => memberId);

  return {
    mentionAll,
    addressed: mentionAll || explicitAddressed,
    ...(steerIds.size > 0 ? { steerMemberIds: [...steerIds] } : {}),
    ...(inactiveMemberIds.length > 0 ? { inactiveMemberIds } : {}),
    memberIds,
  };
}

/**
 * Find structured `group-member://` targets outside Markdown code and annotation prefixes that
 * do not match any non-removed room member's ID or handle. Does not guess by display name.
 */
export function findUnknownGroupMentionTargets(
  content: string,
  members: readonly GroupMember[],
): string[] {
  const prose = maskGroupMentionCode(stripResponseAnnotationsPrefix(content));
  const byMemberId = new Set<string>();
  const byHandle = new Set<string>();
  for (const member of members) {
    if (member.status === "removed") continue;
    byMemberId.add(member.memberId);
    const handleKey = member.handle.trim().toLowerCase();
    if (handleKey.length > 0 && handleKey !== GROUP_MEMBER_MENTION_ALL_TARGET) {
      byHandle.add(handleKey);
    }
  }
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const segment of splitGroupMentionSegments(prose)) {
    if (segment.kind !== "mention") continue;
    const target = segment.target.trim();
    const lower = target.toLowerCase();
    if (lower === GROUP_MEMBER_MENTION_ALL_TARGET) continue;
    if (byMemberId.has(target) || byHandle.has(lower)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    unknown.push(target);
  }
  return unknown;
}
