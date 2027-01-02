import {
  harnessCommandReferences,
  isValidDelegationModel,
  isValidDelegationThinking,
} from "@codexhost/shared-contracts/mentions";
import { skillReferences } from "@codexhost/shared-contracts/skill-reference";
import { unquotedFilePath } from "@deepseek-ai/dsh-file-reference/grammar";
import type { Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { isKnownCodeFileName } from "./code-file-types.ts";
import type { MarkdownLinkResolver } from "./markdown/MarkdownDelegate.tsx";

const HARNESS_URI_PREFIX = "subagent://codexhost.";
const REMOTE_URI_PREFIX = "subagent://codexhost-remote/";
const REMOTE_HOST_ID_RE = /^(?:local|remote-peer:[a-zA-Z0-9_-]{1,64})$/u;
const HARNESS_ID_RE = /^[a-z0-9][a-z0-9-]*$/u;
const THREAD_ANCHOR = "](thread://";
const DSH_SESSION_ANCHOR = "](dsh-session:";

export interface UserTextRange {
  readonly start: number;
  readonly end: number;
  /** Matched source text (hover title). */
  readonly label: string;
  readonly kind: "session" | "harness" | "command" | "plain" | "skill" | "web";
  /** HTTP(S) or consumer-resolved application destination for a link, independent of its source spelling. */
  readonly href?: string;
  /** Pre-resolved display text (wire folds); derived from label when absent. */
  readonly display?: string;
}

interface RankedRange extends UserTextRange {
  readonly priority: number;
}

/** Reuse GFM URL boundaries while leaving code, images, and source formatting literal. */
function webLinkRanges(text: string, resolveLink?: MarkdownLinkResolver): RankedRange[] {
  const applicationLinks = resolveLink?.autoLinkPattern;
  // Ordinary messages rarely contain links; skip the full Markdown parse.
  // `[` keeps explicit/reference links whose scheme is written as a character
  // reference (for example `[x](http&#58;//example.com)`).
  if (
    !/https?:\/\/|www\.|\[|</iu.test(text) &&
    (applicationLinks === undefined || text.matchAll(applicationLinks).next().done)
  )
    return [];
  const ranges: RankedRange[] = [];
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: Root | RootContent): void => {
    if (node.type === "definition") {
      // CommonMark keeps the first definition when an identifier repeats.
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      return;
    }
    if ("children" in node) node.children.forEach(collectDefinitions);
  };
  const visit = (node: Root | RootContent): void => {
    if (node.type === "link" || node.type === "linkReference") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const target = node.type === "link" ? node.url : definitions.get(node.identifier);
      if (
        start !== undefined &&
        end !== undefined &&
        target !== undefined &&
        (/^https?:\/\//iu.test(target) || resolveLink?.(target) !== undefined)
      ) {
        ranges.push({
          start,
          end,
          label: text.slice(start, end),
          kind: "web",
          href: target,
          priority: 2,
        });
      }
      return;
    }
    if (node.type === "text" && applicationLinks !== undefined) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        for (const match of text.slice(start, end).matchAll(applicationLinks)) {
          const href = match[1] ?? match[0];
          if (!href) continue;
          const matchStart = start + match.index + (match[0].length - href.length);
          ranges.push({
            start: matchStart,
            end: matchStart + href.length,
            label: href,
            kind: "web",
            href,
            priority: 2,
          });
        }
      }
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  const tree = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  collectDefinitions(tree);
  visit(tree);
  return ranges;
}

function isEscaped(text: string, index: number, floor: number): boolean {
  let backslashes = 0;
  for (let pos = index - 1; pos >= floor && text[pos] === "\\"; pos--) backslashes++;
  return backslashes % 2 === 1;
}

function scanDelegationConfigSuffix(text: string, start: number): number {
  let cursor = start;
  if (text.startsWith("/m/", cursor)) {
    const modelStart = cursor + 3;
    let end = modelStart;
    while (end < text.length && /^[A-Za-z0-9._~%-]$/u.test(text[end]!)) end++;
    if (end === modelStart) return -1;
    try {
      const decoded = decodeURIComponent(text.slice(modelStart, end));
      if (!isValidDelegationModel(decoded)) return -1;
    } catch {
      return -1;
    }
    cursor = end;
  }
  if (text.startsWith("/t/", cursor)) {
    const thinkingStart = cursor + 3;
    let end = thinkingStart;
    while (end < text.length && /^[A-Za-z0-9._~%-]$/u.test(text[end]!)) end++;
    if (end === thinkingStart) return -1;
    try {
      const decoded = decodeURIComponent(text.slice(thinkingStart, end));
      if (!isValidDelegationThinking(decoded)) return -1;
    } catch {
      return -1;
    }
    cursor = end;
  }
  return cursor;
}

/**
 * Anchor-based linear scanner for explicit Harness delegation links
 * `[@Label](subagent://codexhost.<id>[/m/<enc>][/t/<enc>])` (or angle-bracketed URI).
 */
function scanHarnessMentions(text: string): RankedRange[] {
  if (!text.includes(HARNESS_URI_PREFIX)) return [];
  const results: RankedRange[] = [];
  let searchFrom = 0;
  let floor = 0;
  while (searchFrom < text.length) {
    const prefixStart = text.indexOf(HARNESS_URI_PREFIX, searchFrom);
    if (prefixStart === -1) break;
    let angleWrapped = false;
    let closeBracket = -1;
    if (prefixStart >= 2 && text[prefixStart - 1] === "(" && text[prefixStart - 2] === "]") {
      closeBracket = prefixStart - 2;
    } else if (
      prefixStart >= 3 &&
      text[prefixStart - 1] === "<" &&
      text[prefixStart - 2] === "(" &&
      text[prefixStart - 3] === "]"
    ) {
      angleWrapped = true;
      closeBracket = prefixStart - 3;
    }
    if (closeBracket < floor) {
      searchFrom = prefixStart + HARNESS_URI_PREFIX.length;
      continue;
    }
    const idStart = prefixStart + HARNESS_URI_PREFIX.length;
    let cursor = idStart;
    if (cursor < text.length && /^[a-z0-9]$/u.test(text[cursor]!)) {
      cursor++;
      while (cursor < text.length && /^[a-z0-9-]$/u.test(text[cursor]!)) cursor++;
    }
    const afterSuffix = cursor > idStart ? scanDelegationConfigSuffix(text, cursor) : -1;
    const end =
      afterSuffix !== -1
        ? angleWrapped
          ? text[afterSuffix] === ">" && text[afterSuffix + 1] === ")"
            ? afterSuffix + 2
            : -1
          : text[afterSuffix] === ")"
            ? afterSuffix + 1
            : -1
        : -1;
    if (end === -1) {
      floor = closeBracket + 1;
      searchFrom = prefixStart + HARNESS_URI_PREFIX.length;
      continue;
    }
    let start = -1;
    for (let i = closeBracket - 1; i >= floor; i--) {
      const ch = text[i]!;
      if (ch === "\n" || ch === "\r" || ch === "]") break;
      if (ch === "[" && text[i + 1] === "@") {
        start = i;
        break;
      }
    }
    if (start !== -1 && start + 2 < closeBracket) {
      const label = text.slice(start, end);
      results.push({
        start,
        end,
        label,
        kind: "harness",
        display: text.slice(start + 2, closeBracket).trim(),
        priority: 0,
      });
      floor = end;
      searchFrom = end;
    } else {
      floor = closeBracket + 1;
      searchFrom = prefixStart + HARNESS_URI_PREFIX.length;
    }
  }
  return results;
}

/**
 * Anchor-based linear scanner for explicit CH thread mentions
 * `[@Label](thread://<id>?hostId=<hostId>)`. Scanning backward from `](thread://`
 * to the previous `]` keeps worst-case time O(n) even on repeated `\[@` prefixes.
 */
function scanThreadMentions(text: string, includeHref: boolean): RankedRange[] {
  if (!text.includes(THREAD_ANCHOR)) return [];
  const results: RankedRange[] = [];
  let searchFrom = 0;
  let floor = 0;
  while (searchFrom < text.length) {
    const closeBracket = text.indexOf(THREAD_ANCHOR, searchFrom);
    if (closeBracket === -1) break;
    const nextSearch = closeBracket + THREAD_ANCHOR.length;
    if (closeBracket < floor || isEscaped(text, closeBracket, floor)) {
      searchFrom = nextSearch;
      continue;
    }
    let cursor = nextSearch;
    const idStart = cursor;
    while (cursor < text.length && !/[/?#()[\]\s<>]/u.test(text[cursor]!)) cursor++;
    if (cursor === idStart) {
      floor = closeBracket + 1;
      searchFrom = Math.max(nextSearch, cursor);
      continue;
    }
    if (text.startsWith("?hostId=", cursor)) {
      cursor += "?hostId=".length;
      const hostStart = cursor;
      while (cursor < text.length && !/[&#()[\]\s<>]/u.test(text[cursor]!)) cursor++;
      if (cursor === hostStart || text[cursor] !== ")") {
        floor = closeBracket + 1;
        searchFrom = Math.max(nextSearch, cursor);
        continue;
      }
    } else if (text[cursor] !== ")") {
      floor = closeBracket + 1;
      searchFrom = Math.max(nextSearch, cursor);
      continue;
    }
    const end = cursor + 1;
    let start = -1;
    for (let i = closeBracket - 1; i >= floor; i--) {
      const ch = text[i]!;
      if (ch === "\n" || ch === "\r") break;
      if (ch === "]" && !isEscaped(text, i, floor)) break;
      if (ch === "[" && text[i + 1] === "@" && !isEscaped(text, i, floor)) {
        start = i;
        break;
      }
    }
    if (start !== -1 && start + 2 < closeBracket) {
      const label = text.slice(start, end);
      const rawDisplay = text.slice(start + 2, closeBracket);
      const href = text.slice(closeBracket + 2, cursor);
      results.push({
        start,
        end,
        label,
        kind: "session",
        ...(includeHref ? { href } : {}),
        display: rawDisplay.replace(/\\([\\`*{}[\]()#+.!_<>|~-])/gu, "$1"),
        priority: 0,
      });
      floor = end;
      searchFrom = end;
    } else {
      floor = closeBracket + 1;
      searchFrom = nextSearch;
    }
  }
  return results;
}

/**
 * Anchor-based linear scanner for DSH session mentions `@[Label](dsh-session:<id>)`.
 * Preserves literal `[` and `@[` characters inside DSH session titles (matching
 * `formatSessionReferenceMention` / `parseSessionReferenceText`) while scanning
 * each URI payload character at most once even when `)` is missing.
 */
function scanDshSessionMentions(text: string): RankedRange[] {
  if (!text.includes(DSH_SESSION_ANCHOR)) return [];
  const results: RankedRange[] = [];
  let searchFrom = 0;
  let floor = 0;
  while (searchFrom < text.length) {
    const closeBracket = text.indexOf(DSH_SESSION_ANCHOR, searchFrom);
    if (closeBracket === -1) break;
    const nextSearch = closeBracket + DSH_SESSION_ANCHOR.length;
    if (closeBracket < floor || isEscaped(text, closeBracket, floor)) {
      searchFrom = nextSearch;
      continue;
    }
    let cursor = nextSearch;
    // Canonical DSH session payloads are base64url (`[A-Za-z0-9_-]+`); stop at
    // whitespace, brackets, parens, angle brackets, or control characters so a
    // missing `)` never rescans subsequent anchors.
    while (cursor < text.length && !/[\s()[\]<>\u0000-\u001f\u007f]/u.test(text[cursor]!)) cursor++;
    if (cursor === nextSearch || text[cursor] !== ")") {
      floor = closeBracket + 1;
      searchFrom = Math.max(nextSearch, cursor);
      continue;
    }
    const end = cursor + 1;
    // Walk backward to the leftmost `@[` on this line/segment so labels with
    // literal `[` or `@[` (e.g. `Release @[draft`) keep their full text.
    let start = -1;
    for (let i = closeBracket - 1; i >= floor; i--) {
      const ch = text[i]!;
      if (ch === "\n") break;
      if (ch === "]" && !isEscaped(text, i, floor)) break;
      if (ch === "[" && i > floor && text[i - 1] === "@") {
        start = i - 1;
      }
    }
    if (start !== -1 && start + 2 < closeBracket) {
      const label = text.slice(start, end);
      results.push({
        start,
        end,
        label,
        kind: "session",
        display: text.slice(start + 2, closeBracket).replace(/\\(.)/gu, "$1"),
        priority: 0,
      });
      floor = end;
      searchFrom = end;
    } else {
      floor = closeBracket + 1;
      searchFrom = Math.max(nextSearch, cursor);
    }
  }
  return results;
}

/**
 * Role delegation carriers `[@Label](subagent://codexhost-role/<slug>)`. The
 * label class excludes `]` and newlines, so each match is linear.
 */
const ROLE_MENTION_RE =
  /\[@([^\]\n\r]+)\]\((<)?subagent:\/\/codexhost-role\/[a-z0-9][a-z0-9-]{0,63}(>)?\)/gu;

/**
 * Anchor-based linear scanner for remote Host / remote Harness delegation links
 * `[@Label](subagent://codexhost-remote/<hostId>[/<harnessId>])`.
 */
function scanRemoteMentions(text: string): RankedRange[] {
  if (!text.includes(REMOTE_URI_PREFIX)) return [];
  const results: RankedRange[] = [];
  let searchFrom = 0;
  let floor = 0;
  while (searchFrom < text.length) {
    const prefixStart = text.indexOf(REMOTE_URI_PREFIX, searchFrom);
    if (prefixStart === -1) break;
    let angleWrapped = false;
    let closeBracket = -1;
    if (prefixStart >= 2 && text[prefixStart - 1] === "(" && text[prefixStart - 2] === "]") {
      closeBracket = prefixStart - 2;
    } else if (
      prefixStart >= 3 &&
      text[prefixStart - 1] === "<" &&
      text[prefixStart - 2] === "(" &&
      text[prefixStart - 3] === "]"
    ) {
      angleWrapped = true;
      closeBracket = prefixStart - 3;
    }
    if (closeBracket < floor) {
      searchFrom = prefixStart + REMOTE_URI_PREFIX.length;
      continue;
    }
    const hostStart = prefixStart + REMOTE_URI_PREFIX.length;
    let cursor = hostStart;
    while (cursor < text.length && /^[A-Za-z0-9_%-]$/u.test(text[cursor]!)) cursor++;
    const rawHost = text.slice(hostStart, cursor);
    let hostId: string | null = null;
    if (rawHost.length > 0) {
      try {
        const decoded = decodeURIComponent(rawHost);
        if (REMOTE_HOST_ID_RE.test(decoded)) hostId = decoded;
      } catch {
        hostId = null;
      }
    }
    let validTarget = hostId !== null;
    if (validTarget && text[cursor] === "/") {
      const harnessStart = cursor + 1;
      cursor = harnessStart;
      while (cursor < text.length && /^[a-z0-9-]$/u.test(text[cursor]!)) cursor++;
      validTarget = HARNESS_ID_RE.test(text.slice(harnessStart, cursor));
      if (validTarget) {
        const afterSuffix = scanDelegationConfigSuffix(text, cursor);
        if (afterSuffix === -1) validTarget = false;
        else cursor = afterSuffix;
      }
    }
    const end = validTarget
      ? angleWrapped
        ? text[cursor] === ">" && text[cursor + 1] === ")"
          ? cursor + 2
          : -1
        : text[cursor] === ")"
          ? cursor + 1
          : -1
      : -1;
    if (end === -1) {
      floor = closeBracket + 1;
      searchFrom = Math.max(prefixStart + REMOTE_URI_PREFIX.length, cursor);
      continue;
    }
    let start = -1;
    for (let i = closeBracket - 1; i >= floor; i--) {
      const ch = text[i]!;
      if (ch === "\n" || ch === "\r" || ch === "]") break;
      if (ch === "[" && text[i + 1] === "@") {
        start = i;
        break;
      }
    }
    if (start !== -1 && start + 2 < closeBracket) {
      const label = text.slice(start, end);
      results.push({
        start,
        end,
        label,
        kind: "harness",
        display: text.slice(start + 2, closeBracket).trim(),
        priority: 0,
      });
      floor = end;
      searchFrom = end;
    } else {
      floor = closeBracket + 1;
      searchFrom = prefixStart + REMOTE_URI_PREFIX.length;
    }
  }
  return results;
}

/** Computer use carriers `[@Label](subagent://codexhost-computer/<hostId>)`. */
const COMPUTER_MENTION_RE =
  /\[@([^\]\n\r]+)\]\((<)?subagent:\/\/codexhost-computer\/[A-Za-z0-9_%-]+(>)?\)/gu;

function scanComputerMentions(text: string): RankedRange[] {
  if (!text.includes("subagent://codexhost-computer/")) return [];
  const results: RankedRange[] = [];
  for (const match of text.matchAll(COMPUTER_MENTION_RE)) {
    if (Boolean(match[2]) !== Boolean(match[3])) continue;
    results.push({
      start: match.index,
      end: match.index + match[0].length,
      label: match[0],
      kind: "session",
      display: (match[1] ?? "").trim(),
      priority: 0,
    });
  }
  return results;
}

function scanRoleMentions(text: string): RankedRange[] {
  if (!text.includes("subagent://codexhost-role/")) return [];
  const results: RankedRange[] = [];
  for (const match of text.matchAll(ROLE_MENTION_RE)) {
    if (Boolean(match[2]) !== Boolean(match[3])) continue;
    const start = match.index;
    results.push({
      start,
      end: start + match[0].length,
      label: match[0],
      kind: "harness",
      display: (match[1] ?? "").trim(),
      priority: 0,
    });
  }
  return results;
}

/**
 * Resolve non-overlapping decoration ranges for sent user text. Explicit wire
 * carriers (skill, command, harness, thread, session) are resolved first so a
 * preceding plain `@` token cannot swallow an adjacent explicit reference;
 * plain `@` and `/` tokens are only scanned within the uncovered text slices.
 */
export function planUserTextRanges(
  text: string,
  sessionLabels: readonly string[],
  slashNames: readonly string[] = [],
  webLinks = false,
  resolveLink?: MarkdownLinkResolver,
): UserTextRange[] {
  const explicit: RankedRange[] = skillReferences(text).map((ref) => ({
    start: ref.start,
    end: ref.end,
    label: ref.text,
    kind: "skill",
    display: ref.name,
    priority: 0,
  }));
  for (const ref of harnessCommandReferences(text)) {
    explicit.push({
      start: ref.start,
      end: ref.end,
      label: ref.invocation,
      kind: "command",
      display: ref.invocation,
      priority: 0,
    });
  }
  explicit.push(
    ...scanHarnessMentions(text),
    ...scanRemoteMentions(text),
    ...scanComputerMentions(text),
    ...scanRoleMentions(text),
    ...scanThreadMentions(text, webLinks),
    ...scanDshSessionMentions(text),
    ...(webLinks ? webLinkRanges(text, resolveLink) : []),
  );
  for (const rawLabel of [...new Set(sessionLabels)].sort((a, b) => b.length - a.length)) {
    const label = `@${rawLabel}`;
    let start = text.indexOf(label);
    while (start >= 0) {
      explicit.push({ start, end: start + label.length, label, kind: "session", priority: 1 });
      start = text.indexOf(label, start + label.length);
    }
  }

  explicit.sort((a, b) => a.start - b.start || a.priority - b.priority || b.end - a.end);
  const resolvedExplicit: UserTextRange[] = [];
  let cursor = 0;
  for (const { priority: _priority, ...range } of explicit) {
    if (range.start < cursor) continue;
    resolvedExplicit.push(range);
    cursor = range.end;
  }

  const gaps: Array<{ start: number; end: number }> = [];
  let gapCursor = 0;
  for (const range of resolvedExplicit) {
    if (range.start > gapCursor) gaps.push({ start: gapCursor, end: range.start });
    gapCursor = range.end;
  }
  if (gapCursor < text.length) gaps.push({ start: gapCursor, end: text.length });

  // Scan plain `/` and `@` tokens only within slices not owned by explicit
  // references; `/` tokens stay whitespace-bounded against the full text.
  const plainRanges: UserTextRange[] = [];
  const plainTokenRe = /(^|\s)(\/[\w-]+(?=\s|$)|@"[^"\n]+"|@[^\s"]+)/gu;
  for (const gap of gaps) {
    const slice = text.slice(gap.start, gap.end);
    plainTokenRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = plainTokenRe.exec(slice)) !== null) {
      const prefix = m[1] as string;
      const tokenStart = gap.start + m.index + prefix.length;
      // When the token sits at the start of a slice immediately after an
      // explicit reference, require whitespace in the full text before it.
      if (prefix === "" && tokenStart > 0 && !/\s/u.test(text[tokenStart - 1] ?? "")) continue;
      let label = m[2] as string;
      if (label.startsWith("@") && !label.startsWith('@"')) {
        const path = unquotedFilePath(label.slice(1), isKnownCodeFileName);
        if (path === undefined) {
          continue;
        }
        label = `@${path}`;
      }
      const tokenEnd = tokenStart + label.length;
      if (label.startsWith("/")) {
        if (!slashNames.includes(label.slice(1))) continue;
        if (tokenEnd < text.length && !/\s/u.test(text[tokenEnd] ?? "")) continue;
      }
      plainRanges.push({ start: tokenStart, end: tokenEnd, label, kind: "plain" });
    }
  }

  return [...resolvedExplicit, ...plainRanges].sort((a, b) => a.start - b.start);
}
