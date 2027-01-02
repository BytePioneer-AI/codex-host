import {
  computerUseMentionInstruction,
  EXPLICIT_DELEGATION_CONFIG_GUIDANCE,
  ROLE_DELEGATION_MENTION_PATH_PREFIX,
  stripDelegationMentions,
  type DelegationMention,
} from "@codexhost/shared-contracts";
import type { JsonObject, JsonValue } from "@codexhost/protocol-core";

import { DELEGATION_SKILL_NAME } from "./delegation-skill.js";

/** Native Codex `skill` UserInput pointing at the managed delegation Skill. */
export interface DelegationSkillReference {
  name: string;
  path: string;
}

/** Parsed `thread://<id>` reference extracted from a Turn's input array. */
export interface ThreadReferenceTarget {
  threadId: string;
  hostId?: string;
}

/**
 * Match either an explicit Markdown link target (`](thread://...)` / `](<thread://...>)`,
 * preserved verbatim) or a bare `thread://` URI in prose (where trailing sentence punctuation
 * is trimmed before parsing).
 */
const THREAD_TEXT_REFERENCE_RE =
  /\]\((?:<(thread:\/\/[^\s<>]+)>|(thread:\/\/[^\s<>()]+))\)|(?<![\w:/])(thread:\/\/[^\s<>()[\]`"'，。！？；：、（）【】「」『』《》“”‘’]+)/gu;

function parseThreadReferenceUri(uri: string): ThreadReferenceTarget | null {
  const match = /^thread:\/\/([^/?#]+)(?:\?hostId=([^&#]+))?$/u.exec(uri);
  if (!match?.[1]) return null;
  let threadId: string;
  try {
    threadId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!threadId || /[\u0000-\u001f\u007f/]/u.test(threadId)) return null;
  if (match[2] === undefined) return { threadId };
  let hostId: string;
  try {
    hostId = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  if (!hostId.trim() || /[\u0000-\u001f\u007f]/u.test(hostId)) return null;
  return { threadId, hostId };
}

function isRemoteTarget(mention: DelegationMention): boolean {
  return mention.hostId !== undefined && mention.hostId !== "local";
}

export type RoleDescriptionResolver = (slug: string) => string | undefined;

export async function roleDescriptionResolver(
  texts: readonly string[],
  getRole: (slug: string) => Promise<{ description: string } | null>,
): Promise<RoleDescriptionResolver | undefined> {
  const carriers = texts.filter((text) => text.includes(ROLE_DELEGATION_MENTION_PATH_PREFIX));
  if (carriers.length === 0) return undefined;
  const slugs = new Set(
    carriers.flatMap((text) =>
      stripDelegationMentions(text).mentions.flatMap(({ roleSlug }) =>
        roleSlug ? [roleSlug] : [],
      ),
    ),
  );
  const descriptions = new Map(
    await Promise.all(
      [...slugs].map(async (slug) => [slug, (await getRole(slug))?.description] as const),
    ),
  );
  return (slug) => descriptions.get(slug);
}

function mentionKey(mention: DelegationMention): string {
  if (mention.computerUse === true) return `computer:${mention.hostId ?? ""}`;
  if (mention.roleSlug !== undefined) return `role:${mention.roleSlug}`;
  const host = isRemoteTarget(mention) ? mention.hostId : "";
  return `${host ?? ""}\0${mention.harnessId ?? ""}\0${mention.model ?? ""}\0${mention.thinking ?? ""}`;
}

function configCodeSpan(value: string): string {
  let width = 1;
  for (const run of value.matchAll(/`+/gu)) {
    width = Math.max(width, run[0].length + 1);
  }
  const fence = "`".repeat(width);
  // Separate edge backticks from the fence and compensate for CommonMark §6.1 space removal.
  const pad =
    value.startsWith("`") || value.endsWith("`") || (value.startsWith(" ") && value.endsWith(" "));
  return fence + (pad ? ` ${value} ` : value) + fence;
}

function formatExplicitConfigSuffix(model?: string, thinking?: string): string {
  let suffix = "";
  if (model !== undefined) suffix += `, Model ${configCodeSpan(model)}`;
  if (thinking !== undefined) suffix += `, Thinking ${configCodeSpan(thinking)}`;
  return suffix;
}

function describeTargets(
  mentions: readonly DelegationMention[],
  describeRole?: RoleDescriptionResolver,
): string {
  return mentions
    .map(({ hostId, harnessId, label, roleSlug, model, thinking }) => {
      if (roleSlug !== undefined) {
        const description = describeRole?.(roleSlug)?.replace(/\s+/gu, " ").trim();
        return `@${label} (Role \`${roleSlug}\`${description ? `: ${description}` : ""})`;
      }
      const configSuffix = formatExplicitConfigSuffix(model, thinking);
      if (hostId !== undefined && hostId !== "local") {
        return harnessId !== undefined
          ? `@${label} (remote Host \`${hostId}\`, Harness \`${harnessId}\`${configSuffix})`
          : `@${label} (remote Host \`${hostId}\`, Harness unspecified)`;
      }
      return `@${label} (Harness \`${harnessId ?? ""}\`${configSuffix})`;
    })
    .join(", ");
}

/**
 * Explicit, model-facing delegation request derived from `#` / `@` mention chips.
 * The target Host and/or Harness is resolved by the Host, so the model does not guess it.
 */
export function delegationMentionInstruction(
  mentions: readonly DelegationMention[],
  describeRole?: RoleDescriptionResolver,
): string {
  const plural = mentions.length > 1;
  const roleCommands = mentions.flatMap(({ roleSlug }) =>
    roleSlug === undefined ? [] : [`\`delegate start --role ${roleSlug}\``],
  );
  const hasRemote = mentions.some(isRemoteTarget);
  const hasExplicitConfig = mentions.some(
    (mention) => mention.model !== undefined || mention.thinking !== undefined,
  );
  if (!hasRemote && roleCommands.length === 0) {
    const parts = [
      `[codexhost delegation] The user mentioned ${describeTargets(mentions)}.`,
      `Use the ${DELEGATION_SKILL_NAME} skill to delegate this request to ${plural ? "each mentioned Harness" : "that Harness"}`,
      "with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
    ];
    if (hasExplicitConfig) parts.push(EXPLICIT_DELEGATION_CONFIG_GUIDANCE);
    return parts.join(" ");
  }
  const hasRemoteWithHarness = mentions.some((m) => isRemoteTarget(m) && m.harnessId !== undefined);
  const hasRemoteHostOnly = mentions.some((m) => isRemoteTarget(m) && m.harnessId === undefined);
  const hasLocal = mentions.some((m) => !isRemoteTarget(m) && m.harnessId !== undefined);
  const parts = [
    `[codexhost delegation] The user mentioned ${describeTargets(mentions, describeRole)}.`,
    `Use the ${DELEGATION_SKILL_NAME} skill to delegate this request to ${plural ? "each mentioned target" : "that target"} through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.`,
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

/** Computer use instruction first, delegation instruction last, so each footer parses back. */
function appendInstruction(
  text: string,
  mentions: readonly DelegationMention[],
  describeRole?: RoleDescriptionResolver,
): string {
  const computer = mentions.filter((m) => m.computerUse === true);
  const delegation = mentions.filter((m) => m.computerUse !== true);
  let result = text;
  for (const instruction of [
    computer.length > 0 ? computerUseMentionInstruction(computer) : undefined,
    delegation.length > 0 ? delegationMentionInstruction(delegation, describeRole) : undefined,
  ]) {
    if (instruction === undefined) continue;
    result = result.trim().length === 0 ? instruction : `${result}\n\n${instruction}`;
  }
  return result;
}

function filterActionableMentions(mentions: readonly DelegationMention[]): DelegationMention[] {
  return mentions.filter(
    (m) => isRemoteTarget(m) || m.harnessId !== undefined || m.roleSlug !== undefined,
  );
}

/** External Harness Turns carry plain text only. */
export function rewriteDelegationMentionText(
  text: string,
  describeRole?: RoleDescriptionResolver,
): string {
  const { text: stripped, mentions } = stripDelegationMentions(text);
  const actionable = filterActionableMentions(mentions);
  return actionable.length === 0 ? text : appendInstruction(stripped, actionable, describeRole);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDelegationSkill(input: readonly JsonValue[], skill: DelegationSkillReference): boolean {
  return input.some((item) => isRecord(item) && item.type === "skill" && item.name === skill.name);
}

/**
 * Extract `thread://<id>` (and optional `?hostId=...`) references from `text`
 * and `mention` items in first-seen order without modifying the input.
 */
export function extractThreadReferencesFromInput(
  input: readonly JsonValue[],
): ThreadReferenceTarget[] {
  const references: ThreadReferenceTarget[] = [];
  const seen = new Set<string>();
  const recordTarget = (target: ThreadReferenceTarget | null): void => {
    if (!target) return;
    const key = `${target.hostId ?? ""}::${target.threadId}`;
    if (seen.has(key)) return;
    seen.add(key);
    references.push(target);
  };
  for (const item of input) {
    if (!isRecord(item)) continue;
    if (
      item.type === "mention" &&
      typeof item.path === "string" &&
      item.path.startsWith("thread://")
    ) {
      recordTarget(parseThreadReferenceUri(item.path));
      continue;
    }
    if (item.type === "text" && typeof item.text === "string" && item.text.includes("thread://")) {
      for (const match of item.text.matchAll(THREAD_TEXT_REFERENCE_RE)) {
        const markdownUri = match[1] ?? match[2];
        const uri = markdownUri ?? match[3]?.replace(/[.,;:!?]+$/u, "");
        if (uri) recordTarget(parseThreadReferenceUri(uri));
      }
    }
  }
  return references;
}

/**
 * Attach the managed delegation Skill to a native Codex input array while
 * preserving every existing item verbatim. Returns null when the Skill is
 * unavailable or already attached.
 */
export function attachDelegationSkillInput(
  input: readonly JsonValue[],
  skill: DelegationSkillReference | null,
): JsonValue[] | null {
  if (!skill || hasDelegationSkill(input, skill)) return null;
  return [...input, { type: "skill", name: skill.name, path: skill.path }];
}

/**
 * Rewrite a native Codex `turn/start` / `turn/steer` input array. Returns null
 * when no delegation mention is present so the original frame is forwarded
 * untouched. When the managed Skill is available it is attached as a native
 * `skill` input item so Codex loads it deterministically.
 */
export function rewriteDelegationMentionInput(
  input: readonly JsonValue[],
  skill: DelegationSkillReference | null,
  describeRole?: RoleDescriptionResolver,
): JsonValue[] | null {
  const mentions: DelegationMention[] = [];
  const seen = new Set<string>();
  let lastTextIndex = -1;
  const rewritten = input.map((item, index): JsonValue => {
    if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string") return item;
    lastTextIndex = index;
    const result = stripDelegationMentions(item.text, mentions);
    const actionable = filterActionableMentions(result.mentions);
    for (const mention of actionable) {
      const key = mentionKey(mention);
      if (seen.has(key)) continue;
      seen.add(key);
      mentions.push(mention);
    }
    return actionable.length === 0 ? item : ({ ...item, text: result.text } as JsonObject);
  });
  if (mentions.length === 0) return null;

  const target = rewritten[lastTextIndex];
  if (isRecord(target) && typeof target.text === "string") {
    rewritten[lastTextIndex] = {
      ...target,
      text: appendInstruction(target.text, mentions, describeRole),
    } as JsonObject;
  }
  const delegates = mentions.some((m) => m.computerUse !== true);
  if (delegates && skill && !hasDelegationSkill(rewritten, skill)) {
    rewritten.push({ type: "skill", name: skill.name, path: skill.path });
  }
  return rewritten;
}
