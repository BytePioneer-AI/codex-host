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
import { isValidHarnessThinkingOptionId } from "./thinking-id-pure.js";
import { ROLE_SLUG_PATTERN } from "./roles-pure.js";

export const ROLE_DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost-role/";
export const DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost.";
export const REMOTE_DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost-remote/";
/** The current Agent operates a paired computer's desktop itself; no Harness runs there. */
export const COMPUTER_USE_MENTION_PATH_PREFIX = "subagent://codexhost-computer/";
/** Carriers the Host rewrites into a model-facing footer before a Turn starts. */
export const HOST_MENTION_PATH_PREFIXES: readonly string[] = [
  DELEGATION_MENTION_PATH_PREFIX,
  REMOTE_DELEGATION_MENTION_PATH_PREFIX,
  ROLE_DELEGATION_MENTION_PATH_PREFIX,
  COMPUTER_USE_MENTION_PATH_PREFIX,
];

const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
const DELEGATION_HOST_ID_PATTERN = /^(?:local|remote-peer:[a-zA-Z0-9_-]{1,64})$/u;
const DELEGATION_MODEL_MAX_LENGTH = 512;
const DELEGATION_MODEL_INVALID_RE = /[\u0000-\u001f\u007f\uD800-\uDFFF]/u;
const MENTION_LINK_PATTERN =
  /\[@([^\]\n]+)\]\((<)?(?:subagent:\/\/codexhost\.([a-z0-9][a-z0-9-]*)(?:\/m\/([A-Za-z0-9._~%-]+))?(?:\/t\/([A-Za-z0-9._~%-]+))?|subagent:\/\/codexhost-remote\/([A-Za-z0-9_%-]+)(?:\/([a-z0-9][a-z0-9-]*)(?:\/m\/([A-Za-z0-9._~%-]+))?(?:\/t\/([A-Za-z0-9._~%-]+))?)?|subagent:\/\/codexhost-role\/([a-z0-9][a-z0-9-]{0,63})|subagent:\/\/codexhost-computer\/([A-Za-z0-9_%-]+))(>)?\)/gu;

export interface DelegationMentionPathOptions {
  /** Explicit Model Ref string passed to `--model` (e.g. `claude-opus-4-6`, `gpt-5.4~fast`). */
  model?: string;
  /** Explicit Thinking Option ID passed to `--thinking` (e.g. `high`, `xhigh`). */
  thinking?: string;
}

export interface DelegationMention extends DelegationMentionPathOptions {
  /** Target Harness ID; omitted for host-only remote delegation mentions. */
  harnessId?: string;
  /** Target remote Host ID (`remote-peer:<peerId>` or `local` before peer translation); omitted for current-host mentions. */
  hostId?: string;
  roleSlug?: string;
  /** With `hostId`: the current Agent drives that computer's desktop instead of delegating. */
  computerUse?: true;
  label: string;
}

export function isValidDelegationModel(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= DELEGATION_MODEL_MAX_LENGTH &&
    value.trim().length > 0 &&
    !DELEGATION_MODEL_INVALID_RE.test(value)
  );
}

export const isValidDelegationThinking = isValidHarnessThinkingOptionId;

/** Pure browser-safe Model Ref formatter (`id`, `id~fast`, or `id~ultrafast`) matching CLI `--model`. */
export function formatDelegationModelRef(ref: {
  readonly id: string;
  readonly serviceTier?: "priority" | "ultrafast" | undefined;
}): string {
  const formatted =
    ref.serviceTier === "priority"
      ? `${ref.id}~fast`
      : ref.serviceTier === "ultrafast"
        ? `${ref.id}~ultrafast`
        : ref.id;
  if (!isValidDelegationModel(formatted)) {
    throw new Error(`Invalid delegation mention Model: ${formatted}`);
  }
  return formatted;
}

function encodeMentionPathSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function delegationMentionOptionsSuffix(options?: DelegationMentionPathOptions): string {
  if (!options) return "";
  let suffix = "";
  if (options.model !== undefined) {
    if (!isValidDelegationModel(options.model)) {
      throw new Error(`Invalid delegation mention Model: ${options.model}`);
    }
    suffix += `/m/${encodeMentionPathSegment(options.model)}`;
  }
  if (options.thinking !== undefined) {
    if (!isValidDelegationThinking(options.thinking)) {
      throw new Error(`Invalid delegation mention Thinking: ${options.thinking}`);
    }
    suffix += `/t/${encodeMentionPathSegment(options.thinking)}`;
  }
  return suffix;
}

function decodeMentionOptions(
  rawModel: string | undefined,
  rawThinking: string | undefined,
): DelegationMentionPathOptions | null {
  let model: string | undefined;
  let thinking: string | undefined;
  if (rawModel !== undefined) {
    try {
      model = decodeURIComponent(rawModel);
    } catch {
      return null;
    }
    if (!isValidDelegationModel(model)) return null;
  }
  if (rawThinking !== undefined) {
    try {
      thinking = decodeURIComponent(rawThinking);
    } catch {
      return null;
    }
    if (!isValidDelegationThinking(thinking)) return null;
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
  };
}

export function roleDelegationMentionPath(roleSlug: string): string {
  if (!ROLE_SLUG_PATTERN.test(roleSlug)) {
    throw new Error(`Invalid delegation mention Role slug: ${roleSlug}`);
  }
  return `${ROLE_DELEGATION_MENTION_PATH_PREFIX}${roleSlug}`;
}

export function delegationMentionPath(
  harnessId: string,
  options?: DelegationMentionPathOptions,
): string {
  if (!HARNESS_ID_PATTERN.test(harnessId)) {
    throw new Error(`Invalid delegation mention Harness id: ${harnessId}`);
  }
  return `${DELEGATION_MENTION_PATH_PREFIX}${harnessId}${delegationMentionOptionsSuffix(options)}`;
}

export function remoteDelegationMentionPath(
  hostId: string,
  harnessId?: string,
  options?: DelegationMentionPathOptions,
): string {
  if (!DELEGATION_HOST_ID_PATTERN.test(hostId)) {
    throw new Error(`Invalid delegation mention Host id: ${hostId}`);
  }
  if (harnessId === undefined) {
    if (options?.model !== undefined || options?.thinking !== undefined) {
      throw new Error("Delegation mention model/thinking requires harnessId");
    }
    return `${REMOTE_DELEGATION_MENTION_PATH_PREFIX}${encodeURIComponent(hostId)}`;
  }
  if (!HARNESS_ID_PATTERN.test(harnessId)) {
    throw new Error(`Invalid delegation mention Harness id: ${harnessId}`);
  }
  const encodedHost = encodeURIComponent(hostId);
  return `${REMOTE_DELEGATION_MENTION_PATH_PREFIX}${encodedHost}/${harnessId}${delegationMentionOptionsSuffix(options)}`;
}

export function computerUseMentionPath(hostId: string): string {
  if (!DELEGATION_HOST_ID_PATTERN.test(hostId) || hostId === "local") {
    throw new Error(`Invalid computer use mention Host id: ${hostId}`);
  }
  return `${COMPUTER_USE_MENTION_PATH_PREFIX}${encodeURIComponent(hostId)}`;
}

export function sanitizeDelegationMentionLabel(label: string): string {
  const cleaned = label
    .replace(/[[\]()\n\r]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "agent";
}

/**
 * Disambiguate colliding sanitized display labels within one Harness catalog by
 * appending the Model Ref only to colliding entries, so multiple configurations
 * of the same Harness keep unique `@Label` chips that round-trip cleanly on edit.
 */
export function disambiguateDelegationModelLabels<
  T extends { readonly label: string; readonly ref: string },
>(models: readonly T[]): T[] {
  const counts = new Map<string, number>();
  for (const model of models) {
    const key = sanitizeDelegationMentionLabel(model.label);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const hasCollision = [...counts.values()].some((count) => count > 1);
  if (!hasCollision) return [...models];
  const withRef = models.map((model) => {
    const key = sanitizeDelegationMentionLabel(model.label);
    if ((counts.get(key) ?? 0) <= 1) return model;
    return { ...model, label: `${model.label} · ${model.ref}` };
  });
  // Pre-reserve unique post-ref labels so ordinal fallbacks never collide with
  // a non-colliding entry's existing display label (e.g. a label literally ending in `#2`).
  const postCounts = new Map<string, number>();
  for (const model of withRef) {
    const key = sanitizeDelegationMentionLabel(model.label);
    postCounts.set(key, (postCounts.get(key) ?? 0) + 1);
  }
  const used = new Set<string>();
  for (const [key, count] of postCounts) {
    if (count === 1) used.add(key);
  }
  const nextOrdinal = new Map<string, number>();
  return withRef.map((model) => {
    const key = sanitizeDelegationMentionLabel(model.label);
    if ((postCounts.get(key) ?? 0) === 1) return model;
    if (!used.has(key)) {
      used.add(key);
      nextOrdinal.set(key, 2);
      return model;
    }
    let ordinal = nextOrdinal.get(key) ?? 2;
    let candidate = `${model.label} #${ordinal}`;
    let candidateKey = sanitizeDelegationMentionLabel(candidate);
    while (used.has(candidateKey)) {
      ordinal += 1;
      candidate = `${model.label} #${ordinal}`;
      candidateKey = sanitizeDelegationMentionLabel(candidate);
    }
    nextOrdinal.set(key, ordinal + 1);
    used.add(candidateKey);
    return { ...model, label: candidate };
  });
}

const CONFIG_SUFFIX_PATTERN = /^(?:\/m\/([A-Za-z0-9._~%-]+))?(?:\/t\/([A-Za-z0-9._~%-]+))?$/u;

/** Validate an optional `/m/<encModel>` and/or `/t/<encThinking>` carrier suffix. */
export function isValidDelegationMentionConfigSuffix(suffix: string): boolean {
  if (suffix === "") return true;
  const match = CONFIG_SUFFIX_PATTERN.exec(suffix);
  if (!match) return false;
  return decodeMentionOptions(match[1], match[2]) !== null;
}

/** Markdown carrier Desktop restores into a native agent mention chip. */
export function formatDelegationMentionLink(mention: DelegationMention): string {
  let path: string;
  if (mention.computerUse === true) {
    if (mention.hostId === undefined) throw new Error("Computer use mentions require hostId");
    path = computerUseMentionPath(mention.hostId);
  } else if (mention.roleSlug !== undefined) {
    if (mention.model !== undefined || mention.thinking !== undefined) {
      throw new Error("Role delegation mentions cannot override model or thinking");
    }
    path = roleDelegationMentionPath(mention.roleSlug);
  } else if (mention.hostId !== undefined) {
    path = remoteDelegationMentionPath(mention.hostId, mention.harnessId, mention);
  } else if (mention.harnessId !== undefined) {
    path = delegationMentionPath(mention.harnessId, mention);
  } else {
    throw new Error("Delegation mention requires harnessId, hostId, or roleSlug");
  }
  return `[@${sanitizeDelegationMentionLabel(mention.label)}](${path})`;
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

export const EXPLICIT_DELEGATION_CONFIG_GUIDANCE =
  "For targets with an explicit Model or Thinking, pass the exact `--model <model>` and/or `--thinking <thinking>` flags directly without running `harness inspect` first; if `delegate start` returns `INVALID_ARGUMENT`, report the error verbatim and do not silently fall back to another model or default configuration.";

const MODEL_TARGET_MARKER = ", Model ";
const THINKING_TARGET_MARKER = ", Thinking ";

// Host-generated spans use a longer fence than any backtick run in the ID.
function parseConfigCodeSpan(
  text: string,
  start: number,
): { value: string; endPos: number } | null {
  let contentStart = start;
  while (text[contentStart] === "`") contentStart++;
  if (contentStart === start) return null;
  const fence = text.slice(start, contentStart);
  const end = text.indexOf(fence, contentStart);
  if (end < 0 || text[end + fence.length] === "`") return null;
  let value = text.slice(contentStart, end);
  // CommonMark removes one space at each end unless the entire span is spaces.
  if (value.startsWith(" ") && value.endsWith(" ") && /[^ ]/u.test(value)) {
    value = value.slice(1, -1);
  }
  return { value, endPos: end + fence.length };
}

function parseOptionalFooterModelThinking(
  text: string,
  afterHarnessTick: number,
): { readonly model?: string; readonly thinking?: string; readonly endPos: number } | null {
  let cursor = afterHarnessTick;
  let model: string | undefined;
  let thinking: string | undefined;
  if (text.startsWith(MODEL_TARGET_MARKER, cursor)) {
    const span = parseConfigCodeSpan(text, cursor + MODEL_TARGET_MARKER.length);
    if (!span || !isValidDelegationModel(span.value)) return null;
    model = span.value;
    cursor = span.endPos;
  }
  if (text.startsWith(THINKING_TARGET_MARKER, cursor)) {
    const span = parseConfigCodeSpan(text, cursor + THINKING_TARGET_MARKER.length);
    if (!span || !isValidDelegationThinking(span.value)) return null;
    thinking = span.value;
    cursor = span.endPos;
  }
  if (text[cursor] !== ")") return null;
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    endPos: cursor + 1,
  };
}

function hasValidTargetHeaderAt(text: string, pos: number): boolean {
  if (text[pos] !== "@") return false;
  const marker = findNextTargetMarker(text, pos + 1);
  if (marker === null || marker.index === pos + 1) return false;
  const label = text.slice(pos + 1, marker.index);
  if (label !== label.trim() || INVALID_FOOTER_LABEL_RE.test(label)) return false;
  if (marker.kind === "harness") {
    const idStart = marker.index + HARNESS_TARGET_MARKER.length;
    const idEnd = text.indexOf("`", idStart);
    if (idEnd < 0 || !HARNESS_ID_PATTERN.test(text.slice(idStart, idEnd))) return false;
    const suffix = parseOptionalFooterModelThinking(text, idEnd + 1);
    if (suffix === null) return false;
    const nextPos = suffix.endPos;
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
    const hEnd = text.indexOf("`", afterHost + 1);
    if (hEnd < 0 || !HARNESS_ID_PATTERN.test(text.slice(afterHost + 1, hEnd))) return false;
    const suffix = parseOptionalFooterModelThinking(text, hEnd + 1);
    if (suffix === null) return false;
    const nextPos = suffix.endPos;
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
      const idEnd = targetsText.indexOf("`", idStart);
      if (idEnd < 0) return null;
      const harnessId = targetsText.slice(idStart, idEnd);
      if (!HARNESS_ID_PATTERN.test(harnessId)) return null;
      const suffix = parseOptionalFooterModelThinking(targetsText, idEnd + 1);
      if (suffix === null) return null;
      mentions.push({
        harnessId,
        ...(suffix.model === undefined ? {} : { model: suffix.model }),
        ...(suffix.thinking === undefined ? {} : { thinking: suffix.thinking }),
        label,
      });
      nextPos = suffix.endPos;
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
        const hEnd = targetsText.indexOf("`", hStart);
        if (hEnd < 0) return null;
        const harnessId = targetsText.slice(hStart, hEnd);
        if (!HARNESS_ID_PATTERN.test(harnessId)) return null;
        const suffix = parseOptionalFooterModelThinking(targetsText, hEnd + 1);
        if (suffix === null) return null;
        mentions.push({
          hostId,
          harnessId,
          ...(suffix.model === undefined ? {} : { model: suffix.model }),
          ...(suffix.thinking === undefined ? {} : { thinking: suffix.thinking }),
          label,
        });
        nextPos = suffix.endPos;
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
  const hasExplicitConfig = mentions.some(
    (mention) => mention.model !== undefined || mention.thinking !== undefined,
  );
  if (!hasRemote && roleCommands.length === 0) {
    const base = `${plural ? "each mentioned Harness" : "that Harness"} with \`delegate start --harness <id>\` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.`;
    return hasExplicitConfig ? `${base} ${EXPLICIT_DELEGATION_CONFIG_GUIDANCE}` : base;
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
  if (hasExplicitConfig) {
    parts.push(EXPLICIT_DELEGATION_CONFIG_GUIDANCE);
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

const COMPUTER_USE_FOOTER_MARKER = "[codexhost computer use]";
const COMPUTER_USE_FOOTER_HEAD = `${COMPUTER_USE_FOOTER_MARKER} The user mentioned `;
const COMPUTER_USE_TARGET_RE =
  /@([^\r\n[\]()\u0000-\u001f\u007f]+?) \(remote Host `(remote-peer:[a-zA-Z0-9_-]{1,64})`\)(?:, |$)/uy;

function computerUseFooterTail(plural: boolean, legacy = false): string {
  return (
    `. Operate ${plural ? "those computers' desktops" : "that computer's desktop"} yourself through the executable in CODEXHOST_CLI_PATH; do not delegate this to another Agent. ` +
    "If the computer advertises terminal or files, use `computer exec` or `computer files` first for system inspection and file work. Use `computer tools --host <hostId>` to read GUI schemas, then `computer call <tool> --host <hostId> --args '<json>'` for desktop actions. " +
    "Observe before acting (`list_windows`, then `get_window_state` or `get_desktop_state`); screenshots are saved as local files whose paths the result lists. " +
    (legacy
      ? 'If an input reports `effect: unverifiable`, read the window again and retry once with `delivery_mode: "foreground"`.'
      : 'If an input reports `effect: unverifiable`, inspect the window again. Retry once with `delivery_mode: "foreground"` only if you can confirm the action had no effect.')
  );
}

/** Model-facing instruction for computer use chips; parsed back by `parseComputerUseFooter`. */
export function computerUseMentionInstruction(mentions: readonly DelegationMention[]): string {
  const targets = mentions
    .filter((mention) => mention.computerUse === true && mention.hostId !== undefined)
    .map(
      ({ label, hostId }) =>
        `@${sanitizeDelegationMentionLabel(label)} (remote Host \`${hostId}\`)`,
    );
  return `${COMPUTER_USE_FOOTER_HEAD}${targets.join(", ")}${computerUseFooterTail(targets.length > 1)}`;
}

function parseComputerUseFooter(text: string): ParsedDelegationMentionFooter | null {
  for (const separator of ["\n\n", "\r\n\r\n"]) {
    const index = text.lastIndexOf(`${separator}${COMPUTER_USE_FOOTER_HEAD}`);
    if (index < 0) continue;
    const body = text.slice(index + separator.length + COMPUTER_USE_FOOTER_HEAD.length);
    const tailIndex = body.lastIndexOf(". Operate ");
    if (tailIndex <= 0) return null;
    const targetsText = body.slice(0, tailIndex);
    const mentions: DelegationMention[] = [];
    COMPUTER_USE_TARGET_RE.lastIndex = 0;
    while (COMPUTER_USE_TARGET_RE.lastIndex < targetsText.length) {
      const match = COMPUTER_USE_TARGET_RE.exec(targetsText);
      if (!match) return null;
      mentions.push({ hostId: match[2]!, computerUse: true, label: match[1]! });
    }
    if (mentions.length === 0) return null;
    const tail = body.slice(tailIndex);
    if (
      tail !== computerUseFooterTail(mentions.length > 1) &&
      tail !== computerUseFooterTail(mentions.length > 1, true)
    )
      return null;
    const request = text.slice(0, index);
    if (!mentions.every(({ label }) => request.includes(`@${label}`))) return null;
    return { request, mentions };
  }
  return null;
}

/** Delegation footer last, computer use footer before it; either may be absent. */
function parseHostMentionFooters(text: string): ParsedDelegationMentionFooter | null {
  const delegation = parseDelegationMentionFooter(text);
  const base = delegation?.request ?? text;
  const computer = parseComputerUseFooter(base);
  if (!delegation && !computer) return null;
  const request = computer?.request ?? base;
  const mentions = [...(computer?.mentions ?? []), ...(delegation?.mentions ?? [])];
  if (computer && delegation) {
    const ordered = matchDelegationMentions({ request, mentions }).map(({ mention }) => mention);
    return { request, mentions: [...new Set([...ordered, ...mentions])] };
  }
  return { request, mentions };
}

/**
 * Strip verified Host-appended `[codexhost delegation]` / `[codexhost computer use]` footers,
 * returning the clean user request text for plain-text surfaces (titles, Markdown export, copy).
 */
export function stripDelegationMentionFooter(text: string): string {
  return parseHostMentionFooters(text)?.request ?? text;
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
  if (!last?.includes("[codexhost delegation]") && !last?.includes(COMPUTER_USE_FOOTER_MARKER))
    return { parts };
  const text = parts.join("\n\n");
  const footer = parseHostMentionFooters(text);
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
export function stripDelegationMentions(
  text: string,
  prior: readonly DelegationMention[] = [],
): DelegationMentionRewrite {
  const computerLabels = new Map<string, string>();
  for (const mention of prior) {
    if (mention.computerUse && mention.hostId) computerLabels.set(mention.hostId, mention.label);
  }
  const usedLabels = new Set(computerLabels.values());
  const mentions: DelegationMention[] = [];
  const seen = new Set<string>();
  const rewritten = text.replace(
    MENTION_LINK_PATTERN,
    (
      fullMatch,
      label: string,
      openAngle: string | undefined,
      localHarnessId: string | undefined,
      rawLocalModel: string | undefined,
      rawLocalThinking: string | undefined,
      rawRemoteHostId: string | undefined,
      remoteHarnessId: string | undefined,
      rawRemoteModel: string | undefined,
      rawRemoteThinking: string | undefined,
      roleSlug: string | undefined,
      rawComputerHostId: string | undefined,
      closeAngle: string | undefined,
    ) => {
      if (Boolean(openAngle) !== Boolean(closeAngle)) return fullMatch;
      const trimmed = label.trim();
      if (rawComputerHostId !== undefined) {
        let hostId: string;
        try {
          hostId = decodeURIComponent(rawComputerHostId);
        } catch {
          return fullMatch;
        }
        if (!DELEGATION_HOST_ID_PATTERN.test(hostId) || hostId === "local") return fullMatch;
        let display = computerLabels.get(hostId);
        if (!display) {
          const base = sanitizeDelegationMentionLabel(trimmed);
          display = base;
          if (usedLabels.has(display)) {
            display = `${base} · ${hostId}`;
            let suffix = 2;
            while (usedLabels.has(display)) display = `${base} · ${hostId} ${suffix++}`;
          }
          computerLabels.set(hostId, display);
          usedLabels.add(display);
        }
        const key = `computer:${hostId}`;
        if (!seen.has(key)) {
          seen.add(key);
          mentions.push({ hostId, computerUse: true, label: display });
        }
        return `@${display}`;
      }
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
        const options = decodeMentionOptions(rawRemoteModel, rawRemoteThinking);
        if (options === null) return fullMatch;
        const key = `remote:${hostId}\0${remoteHarnessId ?? ""}\0${options.model ?? ""}\0${options.thinking ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          mentions.push({
            hostId,
            ...(remoteHarnessId === undefined ? {} : { harnessId: remoteHarnessId }),
            ...options,
            label: trimmed,
          });
        }
        return `@${trimmed}`;
      }
      if (localHarnessId === undefined) return fullMatch;
      const options = decodeMentionOptions(rawLocalModel, rawLocalThinking);
      if (options === null) return fullMatch;
      const key = `local:${localHarnessId}\0${options.model ?? ""}\0${options.thinking ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        mentions.push({ harnessId: localHarnessId, ...options, label: trimmed });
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
