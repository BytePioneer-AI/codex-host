/**
 * Delegation mention carrier shared by the Renderer `#` picker and the Host.
 *
 * The Renderer inserts Codex Desktop's native `agentMention` node, which
 * Desktop serializes into the prompt as a Markdown link. `subagent://` is the
 * scheme Desktop already restores and renders as an agent chip; the
 * `codexhost.` prefix keeps these targets apart from native custom agent
 * roles. The Host must rewrite every carrier before the prompt reaches a
 * Harness, so the raw link never leaks into a model turn.
 */
import { ROLE_SLUG_PATTERN } from "./roles-pure.js";

export const ROLE_DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost-role/";
export const DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost.";
export const REMOTE_DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost-remote/";

const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
const DELEGATION_HOST_ID_PATTERN = /^(?:local|remote-peer:[a-zA-Z0-9_-]{1,64})$/u;
const MENTION_LINK_PATTERN =
  /\[@([^\]\n]+)\]\((<)?(?:subagent:\/\/codexhost\.([a-z0-9][a-z0-9-]*)|subagent:\/\/codexhost-remote\/([A-Za-z0-9_%-]+)(?:\/([a-z0-9][a-z0-9-]*))?|subagent:\/\/codexhost-role\/([a-z0-9][a-z0-9-]{0,63}))(>)?\)/gu;

export interface DelegationMention {
  /** Target Harness ID; omitted for host-only remote delegation mentions. */
  harnessId?: string;
  /** Target remote Host ID (`remote-peer:<peerId>` or `local` before peer translation); omitted for current-host mentions. */
  hostId?: string;
  roleSlug?: string;
  label: string;
}

export function roleDelegationMentionPath(roleSlug: string): string {
  if (!ROLE_SLUG_PATTERN.test(roleSlug)) {
    throw new Error(`Invalid delegation mention Role slug: ${roleSlug}`);
  }
  return `${ROLE_DELEGATION_MENTION_PATH_PREFIX}${roleSlug}`;
}

export function delegationMentionPath(harnessId: string): string {
  if (!HARNESS_ID_PATTERN.test(harnessId)) {
    throw new Error(`Invalid delegation mention Harness id: ${harnessId}`);
  }
  return `${DELEGATION_MENTION_PATH_PREFIX}${harnessId}`;
}

export function remoteDelegationMentionPath(hostId: string, harnessId?: string): string {
  if (!DELEGATION_HOST_ID_PATTERN.test(hostId)) {
    throw new Error(`Invalid delegation mention Host id: ${hostId}`);
  }
  if (harnessId !== undefined && !HARNESS_ID_PATTERN.test(harnessId)) {
    throw new Error(`Invalid delegation mention Harness id: ${harnessId}`);
  }
  const encodedHost = encodeURIComponent(hostId);
  return harnessId === undefined
    ? `${REMOTE_DELEGATION_MENTION_PATH_PREFIX}${encodedHost}`
    : `${REMOTE_DELEGATION_MENTION_PATH_PREFIX}${encodedHost}/${harnessId}`;
}

function sanitizeLabel(label: string): string {
  const cleaned = label
    .replace(/[[\]()\n\r]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "agent";
}

/** Markdown carrier Desktop restores into a native agent mention chip. */
export function formatDelegationMentionLink(mention: DelegationMention): string {
  let path: string;
  if (mention.roleSlug !== undefined) path = roleDelegationMentionPath(mention.roleSlug);
  else if (mention.hostId !== undefined)
    path = remoteDelegationMentionPath(mention.hostId, mention.harnessId);
  else if (mention.harnessId !== undefined) path = delegationMentionPath(mention.harnessId);
  else throw new Error("Delegation mention requires harnessId, hostId, or roleSlug");
  return `[@${sanitizeLabel(mention.label)}](${path})`;
}

export interface DelegationMentionRewrite {
  text: string;
  mentions: DelegationMention[];
}

export interface ParsedDelegationMentionFooter {
  /** User-authored request text with the Host-appended `[codexhost delegation]` footer removed. */
  readonly request: string;
  /** Structured delegation targets recovered from the footer, in first-seen order. */
  readonly mentions: readonly DelegationMention[];
}

const DELEGATION_FOOTER_LF_PREFIX = "\n\n[codexhost delegation] The user mentioned ";
const DELEGATION_FOOTER_CRLF_PREFIX = "\r\n\r\n[codexhost delegation] The user mentioned ";
const DELEGATION_FOOTER_BODY_ANCHOR =
  ". Use the codexhost-delegation skill to delegate this request to ";
const HARNESS_TARGET_MARKER = " (Harness `";
const REMOTE_TARGET_MARKER = " (remote Host `";
const ROLE_TARGET_MARKER = " (Role `";
const INVALID_FOOTER_LABEL_RE = /[\r\n[\]()\u0000-\u001f\u007f]/u;

type TargetMarkerKind = "harness" | "remote" | "role";

function findNextTargetMarker(
  text: string,
  from: number,
): { readonly kind: TargetMarkerKind; readonly index: number } | null {
  let best: { kind: TargetMarkerKind; index: number } | null = null;
  const check = (kind: TargetMarkerKind, marker: string): void => {
    const index = text.indexOf(marker, from);
    if (index >= 0 && (best === null || index < best.index)) {
      best = { kind, index };
    }
  };
  check("harness", HARNESS_TARGET_MARKER);
  check("remote", REMOTE_TARGET_MARKER);
  check("role", ROLE_TARGET_MARKER);
  return best;
}

function hasValidTargetHeaderAt(text: string, pos: number): boolean {
  if (text[pos] !== "@") return false;
  const marker = findNextTargetMarker(text, pos + 1);
  if (marker === null || marker.index === pos + 1) return false;
  const label = text.slice(pos + 1, marker.index);
  if (label !== label.trim() || INVALID_FOOTER_LABEL_RE.test(label)) return false;
  if (marker.kind === "harness") {
    const idStart = marker.index + HARNESS_TARGET_MARKER.length;
    const idEnd = text.indexOf("`)", idStart);
    if (idEnd < 0 || !HARNESS_ID_PATTERN.test(text.slice(idStart, idEnd))) return false;
    const nextPos = idEnd + 2;
    return nextPos === text.length || text.startsWith(", @", nextPos);
  }
  if (marker.kind === "remote") {
    const hostStart = marker.index + REMOTE_TARGET_MARKER.length;
    const hostEnd = text.indexOf("`, Harness ", hostStart);
    if (hostEnd < 0) return false;
    const hostId = text.slice(hostStart, hostEnd);
    if (!DELEGATION_HOST_ID_PATTERN.test(hostId) || hostId === "local") return false;
    const afterHost = hostEnd + "`, Harness ".length;
    if (text.startsWith("unspecified)", afterHost)) {
      const nextPos = afterHost + "unspecified)".length;
      return nextPos === text.length || text.startsWith(", @", nextPos);
    }
    if (text[afterHost] !== "`") return false;
    const hEnd = text.indexOf("`)", afterHost + 1);
    if (hEnd < 0 || !HARNESS_ID_PATTERN.test(text.slice(afterHost + 1, hEnd))) return false;
    const nextPos = hEnd + 2;
    return nextPos === text.length || text.startsWith(", @", nextPos);
  }
  const slugStart = marker.index + ROLE_TARGET_MARKER.length;
  const slugEnd = text.indexOf("`", slugStart);
  if (slugEnd < 0 || !ROLE_SLUG_PATTERN.test(text.slice(slugStart, slugEnd))) return false;
  return text[slugEnd + 1] === ")" || text.startsWith(": ", slugEnd + 1);
}

function parseDelegationTargets(targetsText: string): DelegationMention[] | null {
  if (!targetsText || /[\r\n]/u.test(targetsText)) return null;
  const mentions: DelegationMention[] = [];
  let pos = 0;
  while (pos < targetsText.length) {
    if (targetsText[pos] !== "@") return null;
    const marker = findNextTargetMarker(targetsText, pos + 1);
    if (marker === null || marker.index === pos + 1) return null;
    const label = targetsText.slice(pos + 1, marker.index);
    if (label !== label.trim() || INVALID_FOOTER_LABEL_RE.test(label)) return null;
    let nextPos: number;
    if (marker.kind === "harness") {
      const idStart = marker.index + HARNESS_TARGET_MARKER.length;
      const idEnd = targetsText.indexOf("`)", idStart);
      if (idEnd < 0) return null;
      const harnessId = targetsText.slice(idStart, idEnd);
      if (!HARNESS_ID_PATTERN.test(harnessId)) return null;
      mentions.push({ harnessId, label });
      nextPos = idEnd + 2;
    } else if (marker.kind === "remote") {
      const hostStart = marker.index + REMOTE_TARGET_MARKER.length;
      const hostEnd = targetsText.indexOf("`, Harness ", hostStart);
      if (hostEnd < 0) return null;
      const hostId = targetsText.slice(hostStart, hostEnd);
      if (!DELEGATION_HOST_ID_PATTERN.test(hostId) || hostId === "local") return null;
      const afterHost = hostEnd + "`, Harness ".length;
      if (targetsText.startsWith("unspecified)", afterHost)) {
        mentions.push({ hostId, label });
        nextPos = afterHost + "unspecified)".length;
      } else if (targetsText[afterHost] === "`") {
        const hStart = afterHost + 1;
        const hEnd = targetsText.indexOf("`)", hStart);
        if (hEnd < 0) return null;
        const harnessId = targetsText.slice(hStart, hEnd);
        if (!HARNESS_ID_PATTERN.test(harnessId)) return null;
        mentions.push({ hostId, harnessId, label });
        nextPos = hEnd + 2;
      } else {
        return null;
      }
    } else {
      const slugStart = marker.index + ROLE_TARGET_MARKER.length;
      const slugEnd = targetsText.indexOf("`", slugStart);
      if (slugEnd < 0) return null;
      const roleSlug = targetsText.slice(slugStart, slugEnd);
      if (!ROLE_SLUG_PATTERN.test(roleSlug)) return null;
      if (targetsText[slugEnd + 1] === ")") {
        mentions.push({ roleSlug, label });
        nextPos = slugEnd + 2;
      } else if (targetsText.startsWith(": ", slugEnd + 1)) {
        const descStart = slugEnd + 3;
        let closeParen = -1;
        let searchFrom = descStart;
        while (searchFrom < targetsText.length) {
          const candidate = targetsText.indexOf("), @", searchFrom);
          if (candidate < 0) break;
          if (hasValidTargetHeaderAt(targetsText, candidate + 3)) {
            closeParen = candidate;
            break;
          }
          searchFrom = candidate + 1;
        }
        if (closeParen < 0) {
          if (!targetsText.endsWith(")")) return null;
          closeParen = targetsText.length - 1;
        }
        if (closeParen <= descStart) return null;
        mentions.push({ roleSlug, label });
        nextPos = closeParen + 1;
      } else {
        return null;
      }
    }
    if (nextPos === targetsText.length) break;
    if (!targetsText.startsWith(", ", nextPos)) return null;
    pos = nextPos + 2;
  }
  return mentions.length > 0 ? mentions : null;
}

function isRemoteDelegationTarget(mention: DelegationMention): boolean {
  return mention.hostId !== undefined && mention.hostId !== "local";
}

function expectedDelegationFooterTail(mentions: readonly DelegationMention[]): string {
  const plural = mentions.length > 1;
  const roleCommands = mentions.flatMap(({ roleSlug }) =>
    roleSlug === undefined ? [] : [`\`delegate start --role ${roleSlug}\``],
  );
  const hasRemote = mentions.some(isRemoteDelegationTarget);
  if (!hasRemote && roleCommands.length === 0) {
    return `${plural ? "each mentioned Harness" : "that Harness"} with \`delegate start --harness <id>\` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.`;
  }
  const hasRemoteWithHarness = mentions.some(
    (mention) => isRemoteDelegationTarget(mention) && mention.harnessId !== undefined,
  );
  const hasRemoteHostOnly = mentions.some(
    (mention) => isRemoteDelegationTarget(mention) && mention.harnessId === undefined,
  );
  const hasLocal = mentions.some(
    (mention) => !isRemoteDelegationTarget(mention) && mention.harnessId !== undefined,
  );
  const parts = [
    `${plural ? "each mentioned target" : "that target"} through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.`,
  ];
  if (roleCommands.length > 0) {
    parts.push(
      `For Role targets, run ${roleCommands.join(", ")}, respecting the user's requested order and dependencies.`,
    );
  }
  if (hasRemoteWithHarness) {
    parts.push(
      "For remote targets with a Harness, run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).",
    );
  }
  if (hasRemoteHostOnly) {
    parts.push(
      "For remote targets without a specified Harness, inspect available Harnesses with `harness list --host <hostId>` to choose an appropriate Harness, then run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).",
    );
  }
  if (hasLocal) {
    parts.push("For local targets, run `delegate start --harness <id>`.");
  }
  return parts.join(" ");
}

/**
 * Recognize a complete Host-appended `[codexhost delegation]` instruction footer
 * (local Harness, Role, remote Host, remote Host + Harness, or mixed targets)
 * and verify that every described `@Label` appears in the preceding request.
 * Returns `null` for partial, malformed, or quoted prose so user text is never
 * silently truncated.
 */
export function parseDelegationMentionFooter(text: string): ParsedDelegationMentionFooter | null {
  const lfIndex = text.lastIndexOf(DELEGATION_FOOTER_LF_PREFIX);
  const crlfIndex = text.lastIndexOf(DELEGATION_FOOTER_CRLF_PREFIX);
  let separator: number;
  let targetsStart: number;
  if (lfIndex >= crlfIndex && lfIndex >= 0) {
    separator = lfIndex;
    targetsStart = lfIndex + DELEGATION_FOOTER_LF_PREFIX.length;
  } else if (crlfIndex >= 0) {
    separator = crlfIndex;
    targetsStart = crlfIndex + DELEGATION_FOOTER_CRLF_PREFIX.length;
  } else {
    return null;
  }
  const footerRest = text.slice(targetsStart);
  const anchorIndex = footerRest.lastIndexOf(DELEGATION_FOOTER_BODY_ANCHOR);
  if (anchorIndex <= 0) return null;
  const targetsText = footerRest.slice(0, anchorIndex);
  const actualTail = footerRest.slice(anchorIndex + DELEGATION_FOOTER_BODY_ANCHOR.length);
  const mentions = parseDelegationTargets(targetsText);
  if (mentions === null) return null;
  if (actualTail !== expectedDelegationFooterTail(mentions)) return null;
  const request = text.slice(0, separator);
  if (!mentions.every(({ label }) => request.includes(`@${label}`))) return null;
  return { request, mentions };
}

/**
 * Strip a verified Host-appended `[codexhost delegation]` footer, returning the
 * clean user request text for plain-text surfaces (titles, Markdown export, copy).
 */
export function stripDelegationMentionFooter(text: string): string {
  return parseDelegationMentionFooter(text)?.request ?? text;
}

interface DelegationMatch {
  start: number;
  end: number;
  mention: DelegationMention;
}

/** Resolve the longest label first, using the same boundaries for recovery and display. */
export function delegationMentionMatcher(
  request: string,
  mentions: readonly DelegationMention[],
): (at: number) => DelegationMention | undefined {
  const candidates = [...mentions].sort((a, b) => b.label.length - a.label.length);
  return (at) => {
    // Never infer a target from email, a longer identifier, a path, or a Markdown link.
    if (request[at] !== "@" || /[A-Za-z0-9_\\/]/u.test(request[at - 1] ?? "")) return undefined;
    const mention = candidates.find(({ label }) => request.startsWith(label, at + 1));
    if (!mention) return undefined;
    const end = at + 1 + mention.label.length;
    if (
      (request[at - 1] === "[" && request.startsWith("](", end)) ||
      (/[A-Za-z0-9]$/u.test(mention.label) && /[A-Za-z0-9_-]/u.test(request[end] ?? "")) ||
      /^[\\/]|^\.[\p{L}\p{N}_]/u.test(request.slice(end, end + 3))
    )
      return undefined;
    return mention;
  };
}

function matchDelegationMentions({
  request,
  mentions,
}: ParsedDelegationMentionFooter): DelegationMatch[] {
  const mentionAt = delegationMentionMatcher(request, mentions);
  const matches: DelegationMatch[] = [];
  for (let at = request.indexOf("@"); at >= 0; at = request.indexOf("@", at + 1)) {
    const mention = mentionAt(at);
    if (!mention) continue;
    const end = at + 1 + mention.label.length;
    matches.push({ start: at, end, mention });
    at = end - 1;
  }
  return matches;
}

/** A queue or read-only message may have had its shared footer removed on the server. */
export function unresolvedDelegationLabels(content: readonly unknown[]): readonly string[] {
  for (const block of content) {
    const part = block as { type?: unknown; unresolvedDelegationLabels?: unknown } | null;
    if (part?.type !== "text") continue;
    const labels = part.unresolvedDelegationLabels;
    if (
      Array.isArray(labels) &&
      labels.every((label) => typeof label === "string" && label.length > 0)
    )
      return labels;
  }
  return [];
}

interface DelegationDisplay {
  readonly parts: readonly string[];
  readonly unresolvedDelegationLabels?: readonly string[];
}

/** Host deduplicates targets by identity, so repeated labels cannot be round-tripped safely. */
function restoreDelegationParts(
  parts: readonly string[],
  editing: boolean,
): DelegationDisplay | null {
  const last = parts.at(-1);
  if (!last?.includes("[codexhost delegation]")) return { parts };
  const text = parts.join("\n\n");
  const footer = parseDelegationMentionFooter(text);
  if (!footer) return { parts };
  const { request, mentions } = footer;
  const matches = matchDelegationMentions(footer);
  const complete =
    matches.length === mentions.length &&
    matches.every(({ mention }, i) => mention === mentions[i]);
  if (editing && !complete) return null;

  let offset = 0;
  let next = 0;
  const result = parts.map((part) => {
    let cursor = offset;
    const end = Math.min(request.length, offset + part.length);
    offset += part.length + 2;
    let output = "";
    if (complete) {
      while (next < matches.length && matches[next]!.start < end) {
        const match = matches[next++]!;
        output += request.slice(cursor, match.start) + formatDelegationMentionLink(match.mention);
        cursor = match.end;
      }
    }
    return output + request.slice(cursor, end);
  });
  if (editing) {
    const roundTrip = stripDelegationMentions(result[0] ?? "");
    if (roundTrip.text !== request || roundTrip.mentions.length !== mentions.length) return null;
  }
  return complete
    ? { parts: result }
    : {
        parts: result,
        unresolvedDelegationLabels: [...new Set(mentions.map(({ label }) => label))],
      };
}

/** A single footer can cover several blocks. Retain unresolved labels for file-chip projection. */
export function projectDelegationMentionParts(parts: readonly string[]): DelegationDisplay {
  return restoreDelegationParts(parts, false) ?? { parts };
}

export function restoreDelegationMentionParts(parts: readonly string[]): readonly string[] {
  return projectDelegationMentionParts(parts).parts;
}

export function restoreDelegationMentionCarriers(text: string): string {
  return restoreDelegationMentionParts([text])[0] ?? text;
}

/** A display fallback is not executable input. Refuse edits that would silently drop targets. */
export function restoreDelegationMentionCarriersForEdit(text: string): string | null {
  return restoreDelegationParts([text], true)?.parts[0] ?? null;
}

/**
 * Replace each carrier link with its readable `@Label` form. Returns the
 * mentioned targets in first-seen order, without duplicates.
 */
export function stripDelegationMentions(text: string): DelegationMentionRewrite {
  const mentions: DelegationMention[] = [];
  const seen = new Set<string>();
  const rewritten = text.replace(
    MENTION_LINK_PATTERN,
    (
      fullMatch,
      label: string,
      openAngle: string | undefined,
      localHarnessId: string | undefined,
      rawRemoteHostId: string | undefined,
      remoteHarnessId: string | undefined,
      roleSlug: string | undefined,
      closeAngle: string | undefined,
    ) => {
      if (Boolean(openAngle) !== Boolean(closeAngle)) return fullMatch;
      const trimmed = label.trim();
      if (roleSlug !== undefined) {
        const key = `role:${roleSlug}`;
        if (!seen.has(key)) {
          seen.add(key);
          mentions.push({ roleSlug, label: trimmed });
        }
        return `@${trimmed}`;
      }
      if (rawRemoteHostId !== undefined) {
        let hostId: string;
        try {
          hostId = decodeURIComponent(rawRemoteHostId);
        } catch {
          return fullMatch;
        }
        if (!DELEGATION_HOST_ID_PATTERN.test(hostId)) return fullMatch;
        const key = `remote:${hostId}:${remoteHarnessId ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          mentions.push({
            hostId,
            ...(remoteHarnessId === undefined ? {} : { harnessId: remoteHarnessId }),
            label: trimmed,
          });
        }
        return `@${trimmed}`;
      }
      if (localHarnessId === undefined) return fullMatch;
      const key = `local:${localHarnessId}`;
      if (!seen.has(key)) {
        seen.add(key);
        mentions.push({ harnessId: localHarnessId, label: trimmed });
      }
      return `@${trimmed}`;
    },
  );
  return { text: rewritten, mentions };
}

/**
 * Harness command carrier. Selecting a command in the `#` menu inserts it as a
 * native agent mention chip instead of literal `/command` text, which would
 * open Desktop's own `/` menu. The Host restores `$skill` carriers in place and
 * moves `/command` carriers to a leading invocation before native input routing
 * or External Harness command matching.
 */
export const HARNESS_COMMAND_MENTION_PATH_PREFIX = "subagent://codexhost-command.";

export interface HarnessCommandReference {
  start: number;
  end: number;
  invocation: string;
  label: string;
  text: string;
}

export function harnessCommandMentionPath(invocation: string): string {
  const name = invocation.trim().replace(/^\//u, "");
  if (!name || /\s/u.test(name)) throw new Error(`Invalid Harness command: ${invocation}`);
  return `${HARNESS_COMMAND_MENTION_PATH_PREFIX}${encodeURIComponent(name).replace(
    /[()]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )}`;
}

function parseCommandReferenceAt(
  text: string,
  start: number,
  closeBracket: number,
): HarnessCommandReference | null {
  const rawLabel = text.slice(start + 2, closeBracket);
  if (!rawLabel || /[\r\n[\]]/u.test(rawLabel)) return null;
  if (text[closeBracket + 1] !== "(") return null;
  const uriStart = closeBracket + 2;
  const angleWrapped = text[uriStart] === "<";
  const prefixStart = angleWrapped ? uriStart + 1 : uriStart;
  if (!text.startsWith(HARNESS_COMMAND_MENTION_PATH_PREFIX, prefixStart)) return null;
  const encodedStart = prefixStart + HARNESS_COMMAND_MENTION_PATH_PREFIX.length;
  let cursor = encodedStart;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === undefined || ch === ")" || ch === ">" || ch === "(" || ch === "<" || /\s/u.test(ch))
      break;
    cursor++;
  }
  let end: number;
  if (angleWrapped) {
    if (text[cursor] !== ">" || text[cursor + 1] !== ")") return null;
    end = cursor + 2;
  } else {
    if (text[cursor] !== ")") return null;
    end = cursor + 1;
  }
  const encoded = text.slice(encodedStart, cursor);
  if (!encoded) return null;
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (!name || name.startsWith("/") || /\s/u.test(name) || /[\u0000-\u001f\u007f]/u.test(name)) {
    return null;
  }
  const invocation = name.startsWith("$") ? name : `/${name}`;
  return {
    start,
    end,
    invocation,
    label: rawLabel.trim(),
    text: text.slice(start, end),
  };
}

/**
 * Extract validated Harness command carriers in linear time. Shared by both
 * display projection and submission restoration so syntax rules never diverge.
 */
export function harnessCommandReferences(text: string): HarnessCommandReference[] {
  const references: HarnessCommandReference[] = [];
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf("[@", pos);
    if (start === -1) break;
    const closeBracket = text.indexOf("]", start + 2);
    if (closeBracket === -1) break;
    const nested = text.lastIndexOf("[@", closeBracket - 1);
    if (nested > start) {
      pos = nested;
      continue;
    }
    const reference = parseCommandReferenceAt(text, start, closeBracket);
    if (reference) {
      references.push(reference);
      pos = reference.end;
    } else {
      pos = closeBracket + 1;
    }
  }
  return references;
}

function restoreHarnessSkillMentions(text: string): string {
  const references = harnessCommandReferences(text).filter((reference) =>
    reference.invocation.startsWith("$"),
  );
  if (!references.length) return text;
  let restored = "";
  let cursor = 0;
  for (const reference of references) {
    restored += text.slice(cursor, reference.start) + reference.invocation;
    cursor = reference.end;
  }
  return restored + text.slice(cursor);
}

/**
 * Restore every native Skill carrier (`$skill`) in place. Move the first
 * remaining command carrier to the front as `/command`, keeping the rest of the
 * text as its arguments. Other command carriers are dropped. Text without a
 * carrier is returned unchanged.
 */
export function restoreHarnessCommandMentions(text: string): string {
  const restoredSkills = restoreHarnessSkillMentions(text);
  const references = harnessCommandReferences(restoredSkills);
  const first = references[0];
  if (!first) return restoredSkills;
  let rest = "";
  let cursor = 0;
  for (const reference of references) {
    let beforeStart = reference.start;
    while (
      beforeStart > cursor &&
      (restoredSkills[beforeStart - 1] === " " || restoredSkills[beforeStart - 1] === "\t")
    ) {
      beforeStart--;
    }
    let afterEnd = reference.end;
    while (
      afterEnd < restoredSkills.length &&
      (restoredSkills[afterEnd] === " " || restoredSkills[afterEnd] === "\t")
    ) {
      afterEnd++;
    }
    rest += restoredSkills.slice(cursor, beforeStart);
    // Normalize only the separator left by this chip, not argument whitespace.
    if (beforeStart < reference.start || afterEnd > reference.end) rest += " ";
    cursor = afterEnd;
  }
  rest += restoredSkills.slice(cursor);
  const argumentsText = rest.trim();
  return argumentsText ? `${first.invocation} ${argumentsText}` : first.invocation;
}
