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

const DELEGATION_FOOTER_PREFIX = "[codexhost delegation] The user mentioned ";
const DELEGATION_FOOTER_BRIDGE =
  ". Use the codexhost-delegation skill to delegate this request to ";

const LOCAL_ONLY_FOOTER_TAILS: readonly {
  readonly suffix: string;
  readonly plural: boolean;
}[] = [
  {
    suffix:
      "that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
    plural: false,
  },
  {
    suffix:
      "each mentioned Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
    plural: true,
  },
  {
    suffix:
      "that Harness with `codexhost delegate start --harness <id>`, instead of doing the task yourself.",
    plural: false,
  },
  {
    suffix:
      "each mentioned Harness with `codexhost delegate start --harness <id>`, instead of doing the task yourself.",
    plural: true,
  },
];

const GENERAL_FOOTER_SINGULAR_PREFIX =
  "that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
const GENERAL_FOOTER_PLURAL_PREFIX =
  "each mentioned target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
const ROLE_TARGETS_CLAUSE_RE =
  /^ For Role targets, run (`delegate start --role [a-z0-9][a-z0-9-]{0,63}`(?:, `delegate start --role [a-z0-9][a-z0-9-]{0,63}`)*), respecting the user's requested order and dependencies\./u;
const REMOTE_WITH_HARNESS_CLAUSE =
  " For remote targets with a Harness, run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).";
const REMOTE_HOST_ONLY_CLAUSE =
  " For remote targets without a specified Harness, inspect available Harnesses with `harness list --host <hostId>` to choose an appropriate Harness, then run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).";
const LOCAL_TARGETS_CLAUSE = " For local targets, run `delegate start --harness <id>`.";

const ROLE_COMMAND_PREFIX_LENGTH = "`delegate start --role ".length;

interface FooterExpectation {
  readonly plural: boolean;
  readonly roleSlugs: readonly string[];
  readonly hasRemoteWithHarness: boolean;
  readonly hasRemoteHostOnly: boolean;
  readonly hasLocal: boolean;
}

function parseDelegationFooterTail(tail: string): FooterExpectation | null {
  for (const entry of LOCAL_ONLY_FOOTER_TAILS) {
    if (tail === entry.suffix) {
      return {
        plural: entry.plural,
        roleSlugs: [],
        hasRemoteWithHarness: false,
        hasRemoteHostOnly: false,
        hasLocal: true,
      };
    }
  }

  let plural: boolean;
  let rest: string;
  if (tail.startsWith(GENERAL_FOOTER_SINGULAR_PREFIX)) {
    plural = false;
    rest = tail.slice(GENERAL_FOOTER_SINGULAR_PREFIX.length);
  } else if (tail.startsWith(GENERAL_FOOTER_PLURAL_PREFIX)) {
    plural = true;
    rest = tail.slice(GENERAL_FOOTER_PLURAL_PREFIX.length);
  } else {
    return null;
  }

  let roleSlugs: string[] = [];
  const roleMatch = ROLE_TARGETS_CLAUSE_RE.exec(rest);
  if (roleMatch?.[1]) {
    roleSlugs = roleMatch[1]
      .split(", ")
      .map((command) => command.slice(ROLE_COMMAND_PREFIX_LENGTH, -1));
    rest = rest.slice(roleMatch[0].length);
  }

  let hasRemoteWithHarness = false;
  if (rest.startsWith(REMOTE_WITH_HARNESS_CLAUSE)) {
    hasRemoteWithHarness = true;
    rest = rest.slice(REMOTE_WITH_HARNESS_CLAUSE.length);
  }

  let hasRemoteHostOnly = false;
  if (rest.startsWith(REMOTE_HOST_ONLY_CLAUSE)) {
    hasRemoteHostOnly = true;
    rest = rest.slice(REMOTE_HOST_ONLY_CLAUSE.length);
  }

  let hasLocal = false;
  if (rest.startsWith(LOCAL_TARGETS_CLAUSE)) {
    hasLocal = true;
    rest = rest.slice(LOCAL_TARGETS_CLAUSE.length);
  }

  if (rest.length !== 0) return null;
  if (roleSlugs.length === 0 && !hasRemoteWithHarness && !hasRemoteHostOnly) return null;
  return { plural, roleSlugs, hasRemoteWithHarness, hasRemoteHostOnly, hasLocal };
}

type TargetCandidate =
  | {
      readonly kind: "local" | "remoteWithHarness" | "remoteHostOnly";
      readonly label: string;
      readonly end: number;
    }
  | {
      readonly kind: "role";
      readonly label: string;
      readonly end: number;
      readonly hasDescription: boolean;
    };

function matchTargetAt(
  targetsText: string,
  pos: number,
  expectation: FooterExpectation,
  roleIndex: number,
): TargetCandidate | null {
  if (targetsText[pos] !== "@") return null;
  let best: TargetCandidate | null = null;
  const consider = (candidate: TargetCandidate): void => {
    if (candidate.label.trim().length === 0) return;
    if (!best || candidate.label.length < best.label.length) best = candidate;
  };

  if (expectation.hasLocal) {
    const localRe = /@([^\r\n]+?) \(Harness `[a-z0-9][a-z0-9-]*`\)/uy;
    localRe.lastIndex = pos;
    const match = localRe.exec(targetsText);
    if (match?.[1]) {
      consider({ kind: "local", label: match[1], end: localRe.lastIndex });
    }
  }

  if (expectation.hasRemoteWithHarness) {
    const remoteHarnessRe =
      /@([^\r\n]+?) \(remote Host `remote-peer:[a-zA-Z0-9_-]{1,64}`, Harness `[a-z0-9][a-z0-9-]*`\)/uy;
    remoteHarnessRe.lastIndex = pos;
    const match = remoteHarnessRe.exec(targetsText);
    if (match?.[1]) {
      consider({ kind: "remoteWithHarness", label: match[1], end: remoteHarnessRe.lastIndex });
    }
  }

  if (expectation.hasRemoteHostOnly) {
    const remoteHostOnlyRe =
      /@([^\r\n]+?) \(remote Host `remote-peer:[a-zA-Z0-9_-]{1,64}`, Harness unspecified\)/uy;
    remoteHostOnlyRe.lastIndex = pos;
    const match = remoteHostOnlyRe.exec(targetsText);
    if (match?.[1]) {
      consider({ kind: "remoteHostOnly", label: match[1], end: remoteHostOnlyRe.lastIndex });
    }
  }

  const expectedRoleSlug = expectation.roleSlugs[roleIndex];
  if (expectedRoleSlug !== undefined) {
    const roleRe = /@([^\r\n]+?) \(Role `([a-z0-9][a-z0-9-]{0,63})`(: |\))/uy;
    roleRe.lastIndex = pos;
    const match = roleRe.exec(targetsText);
    if (match?.[1] && match[2] === expectedRoleSlug) {
      consider({
        kind: "role",
        label: match[1],
        end: roleRe.lastIndex,
        hasDescription: match[3] === ": ",
      });
    }
  }

  return best;
}

function matchesDelegationTargets(
  targetsText: string,
  request: string,
  expectation: FooterExpectation,
): boolean {
  const failed = new Set<string>();
  const matchesAll = (roleIndex: number, seenBits: number, targetCount: number): boolean => {
    const seenRemoteWithHarness = (seenBits & 1) !== 0;
    const seenRemoteHostOnly = (seenBits & 2) !== 0;
    const seenLocal = (seenBits & 4) !== 0;
    return (
      roleIndex === expectation.roleSlugs.length &&
      seenRemoteWithHarness === expectation.hasRemoteWithHarness &&
      seenRemoteHostOnly === expectation.hasRemoteHostOnly &&
      seenLocal === expectation.hasLocal &&
      targetCount > 0 &&
      targetCount > 1 === expectation.plural
    );
  };

  const parseFrom = (
    pos: number,
    roleIndex: number,
    seenBits: number,
    targetCount: number,
  ): boolean => {
    const key = `${String(pos)}:${String(roleIndex)}:${String(seenBits)}:${String(Math.min(targetCount, 2))}`;
    if (failed.has(key)) return false;

    const candidate = matchTargetAt(targetsText, pos, expectation, roleIndex);
    if (!candidate || !request.includes(`@${candidate.label}`)) {
      failed.add(key);
      return false;
    }

    const nextRoleIndex = candidate.kind === "role" ? roleIndex + 1 : roleIndex;
    const nextSeenBits =
      candidate.kind === "remoteWithHarness"
        ? seenBits | 1
        : candidate.kind === "remoteHostOnly"
          ? seenBits | 2
          : candidate.kind === "local"
            ? seenBits | 4
            : seenBits;
    const nextCount = targetCount + 1;

    if (candidate.kind === "role" && candidate.hasDescription) {
      const descStart = candidate.end;
      if (
        targetsText.endsWith(")") &&
        descStart < targetsText.length - 1 &&
        matchesAll(nextRoleIndex, nextSeenBits, nextCount)
      ) {
        return true;
      }
      let closeIdx = targetsText.indexOf("), @", descStart + 1);
      while (closeIdx !== -1) {
        if (parseFrom(closeIdx + 3, nextRoleIndex, nextSeenBits, nextCount)) return true;
        closeIdx = targetsText.indexOf("), @", closeIdx + 1);
      }
      failed.add(key);
      return false;
    }

    if (candidate.end === targetsText.length) {
      if (matchesAll(nextRoleIndex, nextSeenBits, nextCount)) return true;
      failed.add(key);
      return false;
    }
    if (
      targetsText.startsWith(", @", candidate.end) &&
      parseFrom(candidate.end + 2, nextRoleIndex, nextSeenBits, nextCount)
    ) {
      return true;
    }
    failed.add(key);
    return false;
  };

  return parseFrom(0, 0, 0, 0);
}

/**
 * Strip the Host-appended trailing `[codexhost delegation] ...` instruction
 * paragraph for display, copy, edit, and export surfaces. Returns `text`
 * untouched unless the trailing paragraph exactly matches a generated
 * delegation instruction and every mentioned `@Label` appears in the request.
 */
export function stripDelegationInstructionFooter(text: string): string {
  const footerStart = text.lastIndexOf(DELEGATION_FOOTER_PREFIX);
  if (footerStart < 2) return text;
  let separator = -1;
  if (text.slice(footerStart - 2, footerStart) === "\n\n") {
    separator = footerStart - 2;
  } else if (footerStart >= 4 && text.slice(footerStart - 4, footerStart) === "\r\n\r\n") {
    separator = footerStart - 4;
  }
  if (separator < 0) return text;

  const footer = text.slice(footerStart);
  if (footer.includes("\n") || footer.includes("\r")) return text;

  const bridgeIndex = footer.lastIndexOf(DELEGATION_FOOTER_BRIDGE);
  if (bridgeIndex <= DELEGATION_FOOTER_PREFIX.length) return text;

  const targetsText = footer.slice(DELEGATION_FOOTER_PREFIX.length, bridgeIndex);
  const tail = footer.slice(bridgeIndex + DELEGATION_FOOTER_BRIDGE.length);
  const expectation = parseDelegationFooterTail(tail);
  if (!expectation) return text;

  const request = text.slice(0, separator);
  if (!matchesDelegationTargets(targetsText, request, expectation)) return text;
  return request;
}

/**
 * Harness command carrier. Selecting a command in the `#` menu inserts it as a
 * native agent mention chip instead of literal `/command` text, which would
 * open Desktop's own `/` menu. The Host restores it to a leading
 * invocation before native input routing or External Harness command matching.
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

/**
 * Move the first command carrier to the front as `/command` or `$skill`, keeping
 * the rest of the text as its arguments. Other command carriers are dropped. Text
 * without a carrier is returned unchanged.
 */
export function restoreHarnessCommandMentions(text: string): string {
  const references = harnessCommandReferences(text);
  const first = references[0];
  if (!first) return text;
  let rest = "";
  let cursor = 0;
  for (const reference of references) {
    let beforeStart = reference.start;
    while (
      beforeStart > cursor &&
      (text[beforeStart - 1] === " " || text[beforeStart - 1] === "\t")
    ) {
      beforeStart--;
    }
    let afterEnd = reference.end;
    while (afterEnd < text.length && (text[afterEnd] === " " || text[afterEnd] === "\t")) {
      afterEnd++;
    }
    rest += text.slice(cursor, beforeStart);
    // Normalize only the separator left by this chip, not argument whitespace.
    if (beforeStart < reference.start || afterEnd > reference.end) rest += " ";
    cursor = afterEnd;
  }
  rest += text.slice(cursor);
  const argumentsText = rest.trim();
  return argumentsText ? `${first.invocation} ${argumentsText}` : first.invocation;
}
