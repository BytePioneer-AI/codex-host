/**
 * Pure derivation of who a Group Chat composer draft will wake on send, keeping the
 * toolbar "Reply: <target>" trigger and outgoing `targetMemberIds` / `mentionAll`
 * routing 100% aligned with `GroupRoomHost.#publish`.
 */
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

export type GroupReplyOverride =
  | { readonly kind: "member"; readonly memberId: string }
  | { readonly kind: "all" }
  | { readonly kind: "none" };

export interface ExplicitDraftMentions {
  /** True when the draft contains an explicit `@` mention (active, all, or structured muted span). */
  readonly hasExplicit: boolean;
  /** True when `@all` / `@所有人` (or structured `group-member://all`) is present. */
  readonly mentionAll: boolean;
  /** Active members explicitly addressed in the draft (in room order, deduplicated). */
  readonly activeMembers: readonly GroupMember[];
  /** True when at least one explicit mention came from hand-typed plain text outside `draft.spans`. */
  readonly hasPlainTextMention: boolean;
}

export type GroupReplyNoneReason = "no_last_speaker" | "no_active_members" | "muted_mention";

export type GroupReplyTargetResolution =
  | {
      readonly kind: "all";
      readonly source: "explicit" | "override" | "default";
      readonly members: readonly GroupMember[];
    }
  | {
      readonly kind: "members";
      readonly source: "explicit" | "override" | "default";
      readonly members: readonly GroupMember[];
    }
  | {
      readonly kind: "none";
      readonly source: "explicit" | "override" | "default";
      readonly members: readonly [];
      readonly reason?: GroupReplyNoneReason;
    };

export type GroupReplyDefaultResolution =
  | { readonly kind: "all"; readonly source: "default"; readonly members: readonly GroupMember[] }
  | {
      readonly kind: "members";
      readonly source: "default";
      readonly members: readonly GroupMember[];
    }
  | {
      readonly kind: "none";
      readonly source: "default";
      readonly members: readonly [];
      readonly reason?: GroupReplyNoneReason;
    };

export interface GroupReplySendRouting {
  readonly targetMemberIds?: string[];
  readonly mentionAll?: boolean;
}

export interface ResolvedGroupReplyState {
  readonly effective: GroupReplyTargetResolution;
  readonly defaultTarget: GroupReplyDefaultResolution;
  readonly explicit: ExplicitDraftMentions;
  /** Effective temporary override (`null` if unset or if the targeted member is no longer active). */
  readonly activeOverride: GroupReplyOverride | null;
  /** Explicit routing fields to include in `groups/postMessage` so Host matches `effective`. */
  readonly sendRouting: GroupReplySendRouting;
}

export type ReplyTargetRoomSlice = Pick<
  GroupRoom,
  "members" | "unmentionedPolicy" | "lastSpeakerMemberId"
>;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_/-]/u.test(char);
}

interface OpenFenceState {
  readonly run: string;
  readonly quotes: number;
}

interface CodeBlockScan {
  readonly proseLines: string[];
  readonly openFence: OpenFenceState | undefined;
  readonly inIndentedCode: boolean;
  readonly endsOnIndentedBlank: boolean;
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}| {0,3}\t)/u.test(line);
}

/**
 * Scan Markdown block-level code contexts: fenced code blocks (including quote-nested fences)
 * and CommonMark indented code blocks (4+ spaces or tab at start / after blank line, never
 * interrupting a paragraph).
 *
 * Note: Host `group-mention-parser.ts` currently masks fenced and inline code only because it
 * ignores plain hand-typed human `@` tokens; masking indented code blocks here ensures plain
 * `@all`/`@name` inside indented code never emits `mentionAll: true` or `targetMemberIds`.
 */
function scanCodeBlocks(content: string): CodeBlockScan {
  let fence: OpenFenceState | undefined;
  let inParagraph = false;
  let inIndentedCode = false;
  let endsOnIndentedBlank = false;
  let prevQuotes = 0;

  const lines = content.split(/\r?\n/u);
  const proseLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let body = line;
    let quotes = 0;
    while (/^ {0,3}>[ \t]?/u.test(body)) {
      body = body.replace(/^ {0,3}>[ \t]?/u, "");
      quotes++;
    }
    const blank = body.trim().length === 0;
    endsOnIndentedBlank = false;

    if (fence && quotes < fence.quotes && !blank) {
      fence = undefined;
    }
    if (fence) {
      const closingMarker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/u.exec(body);
      const run = closingMarker?.[1];
      const rest = closingMarker?.[2] ?? "";
      if (run && run[0] === fence.run[0] && run.length >= fence.run.length && !rest.trim()) {
        fence = undefined;
        inParagraph = false;
      }
      inIndentedCode = false;
      prevQuotes = quotes;
      proseLines.push("");
      continue;
    }

    if (blank) {
      if (!inParagraph && isIndentedCodeLine(body)) {
        endsOnIndentedBlank = true;
      }
      inParagraph = false;
      prevQuotes = quotes;
      proseLines.push("");
      continue;
    }

    if (quotes !== prevQuotes && isIndentedCodeLine(body)) {
      inParagraph = false;
    }

    if (!inParagraph && isIndentedCodeLine(body)) {
      inIndentedCode = true;
      prevQuotes = quotes;
      proseLines.push("");
      continue;
    }

    inIndentedCode = false;
    const openMarker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/u.exec(body);
    const run = openMarker?.[1];
    const rest = openMarker?.[2] ?? "";
    if (run && (run[0] === "~" || !rest.includes("`"))) {
      fence = { run, quotes };
      inParagraph = false;
      prevQuotes = quotes;
      proseLines.push("");
      continue;
    }

    inParagraph = true;
    prevQuotes = quotes;
    proseLines.push(body);
  }

  return { proseLines, openFence: fence, inIndentedCode, endsOnIndentedBlank };
}

/** Mask Markdown fenced code blocks, CommonMark indented code blocks, and inline code spans. */
function maskCode(content: string): string {
  const { proseLines } = scanCodeBlocks(content);
  return proseLines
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

/**
 * Safely append a structured `@label` mention to the tail of a draft without modifying
 * existing text or spans. If the draft ends inside an unclosed fenced code block or an
 * indented code block, closes/isolates the block first so the appended mention stays in prose.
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

/** Serialize a composer draft into the outgoing message string with `group-member://` links. */
export function serializeMentionDraft(draft: MentionDraft): string {
  const sorted = [...draft.spans].sort((a, b) => a.start - b.start);
  let output = "";
  let cursor = 0;
  for (const span of sorted) {
    if (span.start < cursor || draft.text.slice(span.start, span.end) !== span.token) continue;
    output += draft.text.slice(cursor, span.start);
    output += formatGroupMemberMentionLink(span.label, span.target);
    cursor = span.end;
  }
  output += draft.text.slice(cursor);
  return output.trim();
}

const PLAIN_ALL_SENTINEL = "__group_all__";

/**
 * Parse explicit `@` mentions from both structured composer spans and hand-typed
 * `@handle` / `@displayName` / `@all` / `@所有人` tokens outside Markdown code.
 */
export function parseExplicitDraftMentions(
  draft: MentionDraft,
  members: readonly GroupMember[],
  extraAllLabels: readonly string[] = [],
): ExplicitDraftMentions {
  const serialized = serializeMentionDraft(draft);
  if (serialized.length === 0) {
    return {
      hasExplicit: false,
      mentionAll: false,
      activeMembers: [],
      hasPlainTextMention: false,
    };
  }

  const prose = maskCode(serialized);
  const nonRemoved = members.filter((member) => member.status !== "removed");
  const activeMembersList = nonRemoved.filter((member) => member.status === "active");

  const nonRemovedById = new Map<string, GroupMember>();
  const nonRemovedByHandle = new Map<string, GroupMember>();
  for (const member of nonRemoved) {
    nonRemovedById.set(member.memberId, member);
    const handleKey = member.handle.trim().toLowerCase();
    if (handleKey.length > 0 && handleKey !== GROUP_MEMBER_MENTION_ALL_TARGET) {
      nonRemovedByHandle.set(handleKey, member);
    }
  }

  // Plain hand-typed token table (active members + all aliases, longest-first).
  const plainTokenTarget = new Map<string, string>();
  const plainTokens: string[] = [];
  const registerPlainToken = (rawToken: string, target: string): void => {
    const cleaned = rawToken.trim().replace(/^@+/u, "");
    if (cleaned.length === 0) return;
    const key = cleaned.toLowerCase();
    if (plainTokenTarget.has(key)) return;
    plainTokenTarget.set(key, target);
    plainTokens.push(cleaned);
  };

  registerPlainToken(GROUP_MEMBER_MENTION_ALL_TARGET, PLAIN_ALL_SENTINEL);
  registerPlainToken("所有人", PLAIN_ALL_SENTINEL);
  for (const label of extraAllLabels) {
    registerPlainToken(label, PLAIN_ALL_SENTINEL);
  }
  for (const member of activeMembersList) {
    registerPlainToken(member.displayName, member.memberId);
  }
  for (const member of activeMembersList) {
    registerPlainToken(member.handle, member.memberId);
  }
  plainTokens.sort((a, b) => b.length - a.length);
  const plainPattern =
    plainTokens.length > 0
      ? new RegExp(
          `(?<![A-Za-z0-9_+./@-])@(${plainTokens.map((token) => escapeRegex(token)).join("|")})`,
          "giu",
        )
      : null;

  let mentionAll = false;
  let structuredAddressed = false;
  let hasPlainTextMention = false;
  const explicitActiveIds = new Set<string>();

  for (const segment of splitGroupMentionSegments(prose)) {
    if (segment.kind === "mention") {
      const target = segment.target.trim();
      const lower = target.toLowerCase();
      if (lower === GROUP_MEMBER_MENTION_ALL_TARGET) {
        mentionAll = true;
        structuredAddressed = true;
        continue;
      }
      const member = nonRemovedById.get(target) ?? nonRemovedByHandle.get(lower);
      if (member !== undefined) {
        structuredAddressed = true;
        if (member.status === "active") {
          explicitActiveIds.add(member.memberId);
        }
      }
      continue;
    }

    if (plainPattern === null) continue;
    plainPattern.lastIndex = 0;
    for (const match of segment.text.matchAll(plainPattern)) {
      const matched = match[1];
      if (!matched) continue;
      const startIndex = match.index ?? 0;
      const endIndex = startIndex + match[0].length;
      const lastChar = matched.at(-1);
      const nextChar = segment.text[endIndex];
      const nextNextChar = segment.text[endIndex + 1];
      if (
        isAsciiWordChar(lastChar) &&
        (isAsciiWordChar(nextChar) ||
          (nextChar === "." && /[\p{L}\p{N}]/u.test(nextNextChar ?? "")))
      ) {
        continue;
      }
      const target = plainTokenTarget.get(matched.toLowerCase());
      if (target === undefined) continue;
      hasPlainTextMention = true;
      if (target === PLAIN_ALL_SENTINEL) {
        mentionAll = true;
      } else {
        explicitActiveIds.add(target);
      }
    }
  }

  const hasExplicit = mentionAll || explicitActiveIds.size > 0 || structuredAddressed;
  const resolvedActiveMembers = mentionAll
    ? activeMembersList
    : activeMembersList.filter((member) => explicitActiveIds.has(member.memberId));

  return {
    hasExplicit,
    mentionAll,
    activeMembers: resolvedActiveMembers,
    hasPlainTextMention,
  };
}

function resolveDefaultTarget(room: ReplyTargetRoomSlice): GroupReplyDefaultResolution {
  const activeMembers = room.members.filter((member) => member.status === "active");
  if (room.unmentionedPolicy === "all") {
    if (activeMembers.length > 0) {
      return { kind: "all", source: "default", members: activeMembers };
    }
    return { kind: "none", source: "default", members: [], reason: "no_active_members" };
  }
  if (room.unmentionedPolicy === "last_speaker") {
    const speaker =
      room.lastSpeakerMemberId !== undefined
        ? activeMembers.find((member) => member.memberId === room.lastSpeakerMemberId)
        : undefined;
    if (speaker !== undefined) {
      return { kind: "members", source: "default", members: [speaker] };
    }
    return { kind: "none", source: "default", members: [], reason: "no_last_speaker" };
  }
  return { kind: "none", source: "default", members: [] };
}

/**
 * Derive both the displayed reply target and the outgoing routing payload for a Group Chat message.
 * Precedence: explicit `@` in draft > single-message temporary override > room default policy.
 */
export function resolveGroupReplyTarget(input: {
  readonly room: ReplyTargetRoomSlice;
  readonly draft: MentionDraft;
  readonly override: GroupReplyOverride | null;
  readonly extraAllLabels?: readonly string[];
}): ResolvedGroupReplyState {
  const { room, draft, override, extraAllLabels } = input;
  const activeMembers = room.members.filter((member) => member.status === "active");
  const activeById = new Map(activeMembers.map((member) => [member.memberId, member]));
  const defaultTarget = resolveDefaultTarget(room);
  const explicit = parseExplicitDraftMentions(draft, room.members, extraAllLabels);

  const activeOverride: GroupReplyOverride | null =
    override === null
      ? null
      : override.kind === "member"
        ? activeById.has(override.memberId)
          ? override
          : null
        : override;

  // 1. Explicit @ in draft takes top precedence.
  if (explicit.hasExplicit) {
    if (explicit.mentionAll) {
      if (activeMembers.length > 0) {
        return {
          effective: { kind: "all", source: "explicit", members: activeMembers },
          defaultTarget,
          explicit,
          activeOverride,
          sendRouting: explicit.hasPlainTextMention ? { mentionAll: true } : {},
        };
      }
      return {
        effective: {
          kind: "none",
          source: "explicit",
          members: [],
          reason: "no_active_members",
        },
        defaultTarget,
        explicit,
        activeOverride,
        sendRouting: explicit.hasPlainTextMention ? { mentionAll: true } : {},
      };
    }

    if (explicit.activeMembers.length > 0) {
      return {
        effective: { kind: "members", source: "explicit", members: explicit.activeMembers },
        defaultTarget,
        explicit,
        activeOverride,
        sendRouting: explicit.hasPlainTextMention
          ? { targetMemberIds: explicit.activeMembers.map((member) => member.memberId) }
          : {},
      };
    }

    // Structured mention of muted member(s): Host sees `parsed.addressed = true` and wakes nobody.
    return {
      effective: {
        kind: "none",
        source: "explicit",
        members: [],
        reason: "muted_mention",
      },
      defaultTarget,
      explicit,
      activeOverride,
      sendRouting: {},
    };
  }

  // 2. Temporary single-message override (when valid).
  if (activeOverride !== null) {
    if (activeOverride.kind === "member") {
      const target = activeById.get(activeOverride.memberId)!;
      return {
        effective: { kind: "members", source: "override", members: [target] },
        defaultTarget,
        explicit,
        activeOverride,
        sendRouting: { targetMemberIds: [target.memberId] },
      };
    }
    if (activeOverride.kind === "all") {
      if (activeMembers.length > 0) {
        return {
          effective: { kind: "all", source: "override", members: activeMembers },
          defaultTarget,
          explicit,
          activeOverride,
          sendRouting: { mentionAll: true },
        };
      }
      return {
        effective: {
          kind: "none",
          source: "override",
          members: [],
          reason: "no_active_members",
        },
        defaultTarget,
        explicit,
        activeOverride,
        sendRouting: { mentionAll: true },
      };
    }
    return {
      effective: { kind: "none", source: "override", members: [] },
      defaultTarget,
      explicit,
      activeOverride,
      sendRouting: { targetMemberIds: [] },
    };
  }

  // 3. Follow room default policy.
  return {
    effective: defaultTarget,
    defaultTarget,
    explicit,
    activeOverride: null,
    sendRouting: {},
  };
}
