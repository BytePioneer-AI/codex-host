import type { Readable } from "node:stream";
import {
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupMemoryItemIdSchema,
  groupMemoryItemKindSchema,
  groupMemoryItemStatusSchema,
  groupMemoryPromotionSkillScopeSchema,
  groupMemoryPromotionTargetSchema,
  groupMemoryReinforceSignalSchema,
  groupRoomIdSchema,
  groupsMemoryConsolidateParamsSchema,
  groupsMemoryConsolidateResultSchema,
  groupsMemoryHistoryParamsSchema,
  groupsMemoryHistoryResultSchema,
  groupsMemoryItemAddParamsSchema,
  groupsMemoryItemAddResultSchema,
  groupsMemoryItemGetParamsSchema,
  groupsMemoryItemGetResultSchema,
  groupsMemoryItemReinforceParamsSchema,
  groupsMemoryItemReinforceResultSchema,
  groupsMemoryItemTransitionParamsSchema,
  groupsMemoryItemTransitionResultSchema,
  groupsMemoryItemsListParamsSchema,
  groupsMemoryItemsListResultSchema,
  groupsMemoryPromoteApplyParamsSchema,
  groupsMemoryPromoteApplyResultSchema,
  groupsMemoryPromotePlanParamsSchema,
  groupsMemoryPromotePlanResultSchema,
  groupsMemoryRollbackParamsSchema,
  groupsMemoryRollbackResultSchema,
  groupsReflectParamsSchema,
  groupsReflectResultSchema,
  roleSlugSchema,
  type GroupMemoryScoredItem,
  type GroupsMemoryConsolidateResult,
  type GroupsMemoryHistoryResult,
  type GroupsMemoryItemGetResult,
  type GroupsMemoryItemsListResult,
  type GroupsMemoryPromoteApplyResult,
  type GroupsMemoryPromotePlanResult,
  type GroupsMemoryRollbackResult,
  type GroupsReflectResult,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError } from "./delegation-types.js";

export const GROUP_CLI_MEMORY_ITEMS_LIST = "/v1/group/memory/items/list";
export const GROUP_CLI_MEMORY_ITEM_GET = "/v1/group/memory/items/get";
export const GROUP_CLI_MEMORY_ITEM_ADD = "/v1/group/memory/items/add";
export const GROUP_CLI_MEMORY_ITEM_REINFORCE = "/v1/group/memory/items/reinforce";
export const GROUP_CLI_MEMORY_ITEM_TRANSITION = "/v1/group/memory/items/transition";
export const GROUP_CLI_MEMORY_CONSOLIDATE = "/v1/group/memory/consolidate";
export const GROUP_CLI_MEMORY_HISTORY = "/v1/group/memory/history";
export const GROUP_CLI_MEMORY_ROLLBACK = "/v1/group/memory/rollback";
export const GROUP_CLI_REFLECT = "/v1/group/reflect";
export const GROUP_CLI_MEMORY_PROMOTE_PLAN = "/v1/group/memory/promote/plan";
export const GROUP_CLI_MEMORY_PROMOTE_APPLY = "/v1/group/memory/promote/apply";

export const GROUP_CLI_MEMORY_READ_ROUTES = [
  GROUP_CLI_MEMORY_ITEMS_LIST,
  GROUP_CLI_MEMORY_ITEM_GET,
  GROUP_CLI_MEMORY_HISTORY,
] as const;

export const GROUP_CLI_MEMORY_EXTENDED_ROUTES = [
  GROUP_CLI_MEMORY_ITEMS_LIST,
  GROUP_CLI_MEMORY_ITEM_GET,
  GROUP_CLI_MEMORY_ITEM_ADD,
  GROUP_CLI_MEMORY_ITEM_REINFORCE,
  GROUP_CLI_MEMORY_ITEM_TRANSITION,
  GROUP_CLI_MEMORY_CONSOLIDATE,
  GROUP_CLI_MEMORY_HISTORY,
  GROUP_CLI_MEMORY_ROLLBACK,
  GROUP_CLI_REFLECT,
  GROUP_CLI_MEMORY_PROMOTE_PLAN,
  GROUP_CLI_MEMORY_PROMOTE_APPLY,
] as const;

export const GROUP_MEMORY_EXTENDED_SUBCOMMANDS = new Set([
  "list",
  "get",
  "add",
  "reinforce",
  "supersede",
  "archive",
  "restore",
  "pin",
  "unpin",
  "edit",
  "consolidate",
  "history",
  "rollback",
  "promote-plan",
  "promote-apply",
]);

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

function parseFormat(options: ReadonlyMap<string, string>): "json" | "compact" | "text" {
  const format = options.get("--format") ?? "json";
  if (format !== "json" && format !== "compact" && format !== "text") {
    throw invalid("--format must be json, compact or text");
  }
  return format;
}

function assertAllowedOptions(
  options: ReadonlyMap<string, string>,
  allowed: ReadonlySet<string>,
): void {
  for (const option of options.keys()) {
    if (option !== "--format" && !allowed.has(option)) {
      throw invalid(`Unknown option '${option}'`);
    }
  }
}

function renderOutput(format: "json" | "compact" | "text", output: unknown, text: string): string {
  return `${format === "text" ? text : JSON.stringify(output, null, format === "json" ? 2 : 0)}\n`;
}

function parseBoolOption(options: ReadonlyMap<string, string>, name: string): boolean | undefined {
  const raw = options.get(name);
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw invalid(`${name} must be true or false`);
}

function parseNonNegInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(num) || num < 0) {
    throw invalid(`${name} must be a non-negative integer`);
  }
  return num;
}

function parsePosInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(num) || num < 1) {
    throw invalid(`${name} must be a positive integer`);
  }
  return num;
}

function splitCsv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : undefined;
}

function parseItemIdsCsv(raw: string | undefined, name: string): string[] | undefined {
  const parts = splitCsv(raw);
  if (!parts) return undefined;
  return parts.map((part) => {
    const parsed = groupMemoryItemIdSchema.safeParse(part.toUpperCase());
    if (!parsed.success) throw invalid(`${name} contains invalid item ID '${part}'`);
    return parsed.data;
  });
}

function parseSourceSeqsCsv(raw: string | undefined): number[] | undefined {
  const parts = splitCsv(raw);
  if (!parts) return undefined;
  return parts.map((part) => {
    const num = parsePosInt(part, "--source-seq");
    if (num === undefined) throw invalid(`--source-seq contains invalid value '${part}'`);
    return num;
  });
}

function parsePromotionTarget(raw: string | undefined) {
  if (!raw) throw invalid("--target is required (project_doc, skill, or role)");
  const normalized = raw.trim().toLowerCase().replaceAll("-", "_");
  const parsed = groupMemoryPromotionTargetSchema.safeParse(normalized);
  if (!parsed.success) throw invalid("--target must be project_doc, skill, or role");
  return parsed.data;
}

function formatScoredLine(scored: GroupMemoryScoredItem): string {
  const { item } = scored;
  const net = item.helpfulCount - item.harmfulCount;
  const netStr = net >= 0 ? `+${net}` : String(net);
  const flags: string[] = [];
  if (item.flaggedHarmful) flags.push("harmful-flag");
  if (scored.decayed) flags.push("decayed");
  if (scored.promotionCandidate) flags.push("promote-candidate");
  const flagSuffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
  return `[${item.id}] (${item.kind}, ${item.status}, score=${scored.salience}, net=${netStr}${flagSuffix}) ${item.summary}`;
}

function formatItemsList(result: GroupsMemoryItemsListResult): string {
  const header = `roomId: ${result.roomId}\nmemoryVersion: ${result.memoryVersion}\nlastConsolidatedSeq: ${result.lastConsolidatedSeq} (unconsolidated=${result.unconsolidatedMessages})\ntotalItems: ${result.totalCount}\n---`;
  if (result.items.length === 0) return `${header}\n(no matching items)`;
  return `${header}\n${result.items.map(formatScoredLine).join("\n")}`;
}

function formatItemGet(result: GroupsMemoryItemGetResult): string {
  const { item } = result.scored;
  const lines = [
    formatScoredLine(result.scored),
    `author: ${item.authorType}${item.authorName ? ` (${item.authorName})` : ""}`,
    `helpful: ${item.helpfulCount}, harmful: ${item.harmfulCount}`,
    ...(item.tags.length > 0 ? [`tags: ${item.tags.join(", ")}`] : []),
    ...(item.sourceSeqs?.length ? [`sourceSeqs: ${item.sourceSeqs.join(", ")}`] : []),
    ...(item.relatedIds?.length ? [`relatedIds: ${item.relatedIds.join(", ")}`] : []),
    ...(item.supersedes?.length ? [`supersedes: ${item.supersedes.join(", ")}`] : []),
    ...(item.supersededBy ? [`supersededBy: ${item.supersededBy}`] : []),
    ...(item.promotedTo?.length
      ? [`promotedTo: ${item.promotedTo.map((p) => `${p.target}:${p.ref}`).join(", ")}`]
      : []),
    ...(item.detail ? ["---", item.detail] : []),
    ...(result.relatedItems.length > 0
      ? [
          "---",
          "Related:",
          ...result.relatedItems.map((rel) => `- [${rel.id}] (${rel.status}) ${rel.summary}`),
        ]
      : []),
  ];
  return lines.join("\n");
}

function formatConsolidate(result: GroupsMemoryConsolidateResult): string {
  const archived =
    result.archivedIds.length > 0 ? `, archived=${result.archivedIds.join(",")}` : "";
  const promote =
    result.promotionCandidateIds.length > 0
      ? `, promotionCandidates=${result.promotionCandidateIds.join(",")}`
      : "";
  return `Consolidated ${result.room.roomId} through seq ${result.lastConsolidatedSeq} (memoryVersion=${result.memoryVersion}${archived}${promote})`;
}

function formatHistory(result: GroupsMemoryHistoryResult): string {
  const header = `roomId: ${result.roomId}\nmemoryVersion: ${result.memoryVersion}\n---`;
  if (result.entries.length === 0) return `${header}\n(no history snapshots)`;
  return `${header}\n${result.entries
    .map(
      (entry) =>
        `v${entry.version} [${entry.action}] (${entry.actorType}${entry.actorName ? `:${entry.actorName}` : ""}, ${entry.createdAt}) ${entry.summary}`,
    )
    .join("\n")}`;
}

function formatRollback(result: GroupsMemoryRollbackResult): string {
  return `Rolled back ${result.room.roomId} to snapshot v${result.restoredFromVersion} -> memoryVersion=${result.memoryVersion} (activeItems=${result.activeItemCount})`;
}

function formatReflect(result: GroupsReflectResult): string {
  return `Queued reflection for ${result.room.roomId} with ${result.curatorDisplayName} (seq ${result.fromSeq}..${result.toSeq}, messages=${result.messageCount}, activeItems=${result.activeItemCount}, flaggedHarmful=${result.flaggedHarmfulCount}, promotionCandidates=${result.promotionCandidateCount})`;
}

const SHELL_BARE_SAFE = /^[A-Za-z0-9_./:-]+$/u;
const SHELL_SINGLE_QUOTE_SAFE = /^[A-Za-z0-9_./:,#@+=\- ]+$/u;

/**
 * Quotes a CLI argument safely for copy-paste in POSIX shells and PowerShell.
 * Returns `null` when a value contains shell metacharacters, quotes, or control characters
 * that cannot be guaranteed expansion-free across shells, prompting structured output instead.
 */
function safeShellConfirmArg(value: string): string | null {
  if (SHELL_BARE_SAFE.test(value)) return value;
  if (SHELL_SINGLE_QUOTE_SAFE.test(value)) return `'${value}'`;
  return null;
}

function formatPromotePlan(
  result: GroupsMemoryPromotePlanResult,
  options: {
    doc?: string | undefined;
    skillSlug?: string | undefined;
    scope?: string | undefined;
    roleSlug?: string | undefined;
    section?: string | undefined;
  },
): string {
  const optionEntries: Array<[string, string]> = [];
  if (options.doc !== undefined) optionEntries.push(["--doc", options.doc]);
  if (options.skillSlug !== undefined) optionEntries.push(["--skill-slug", options.skillSlug]);
  if (options.scope !== undefined) optionEntries.push(["--scope", options.scope]);
  if (options.roleSlug !== undefined) optionEntries.push(["--role-slug", options.roleSlug]);
  if (options.section !== undefined) optionEntries.push(["--section", options.section]);

  const quotedOptions: string[] = [];
  let canRenderSingleLineCommand = true;
  for (const [flag, rawValue] of optionEntries) {
    const quoted = safeShellConfirmArg(rawValue);
    if (quoted === null) {
      canRenderSingleLineCommand = false;
      break;
    }
    quotedOptions.push(flag, quoted);
  }

  const confirmationLines = canRenderSingleLineCommand
    ? [
        `Human confirmation command: ${[
          "codexhost",
          "group",
          "memory",
          "promote-apply",
          result.roomId,
          result.itemId,
          "--target",
          result.target,
          ...quotedOptions,
          "--confirm-hash",
          result.planHash,
        ].join(" ")}`,
      ]
    : [
        "Human confirmation parameters (structured because values contain shell-special characters):",
        `  roomId: ${result.roomId}`,
        `  itemId: ${result.itemId}`,
        `  target: ${result.target}`,
        ...optionEntries.map(
          ([flag, rawValue]) => `  ${flag.slice(2)}: ${JSON.stringify(rawValue)}`,
        ),
        `  confirmHash: ${result.planHash}`,
      ];

  return [
    `target: ${result.target} (${result.targetRef})`,
    `path: ${result.targetPath}${result.exists ? "" : " (new file)"}`,
    `alreadyPromoted: ${result.alreadyPromoted}`,
    `planHash: ${result.planHash}`,
    "---",
    result.diff.trimEnd() || "(no diff)",
    "---",
    ...confirmationLines,
  ].join("\n");
}

function formatPromoteApply(result: GroupsMemoryPromoteApplyResult): string {
  return `Promoted ${result.itemId} to ${result.target} (${result.targetRef}) at ${result.targetPath} (memoryVersion=${result.memoryVersion}, planHash=${result.planHash})`;
}

export async function runGroupReflectCli(input: {
  arguments: string[];
  callerThreadId: string | undefined;
  request(route: string, body: Record<string, unknown>): Promise<unknown>;
}): Promise<string> {
  const { positionals, options } = parseDelegationArguments(input.arguments);
  const roomId = groupRoomIdSchema.safeParse(positionals[0]);
  if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
  const format = parseFormat(options);
  assertAllowedOptions(options, new Set(["--member", "--from", "--focus"]));
  const rawMember = options.get("--member");
  let memberTarget: { memberId: string } | { memberHandle: string } | Record<string, never> = {};
  if (rawMember !== undefined) {
    if (rawMember.startsWith("@")) {
      const handle = groupMemberHandleSchema.safeParse(rawMember.slice(1).toLowerCase());
      if (!handle.success) throw invalid("--member requires @handle or member UUID");
      memberTarget = { memberHandle: handle.data };
    } else {
      const id = groupMemberIdSchema.safeParse(rawMember);
      if (!id.success) throw invalid("--member requires @handle or member UUID");
      memberTarget = { memberId: id.data };
    }
  }
  const fromSeq = parsePosInt(options.get("--from"), "--from");
  const focus = options.get("--focus");
  const payload = groupsReflectParamsSchema.safeParse({
    roomId: roomId.data,
    ...memberTarget,
    ...(fromSeq !== undefined ? { fromSeq } : {}),
    ...(focus !== undefined ? { focus } : {}),
  });
  if (!payload.success) {
    throw invalid(payload.error.issues[0]?.message ?? "Invalid group reflect parameters");
  }
  const result = groupsReflectResultSchema.parse(
    await input.request(GROUP_CLI_REFLECT, {
      ...payload.data,
      ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
    }),
  );
  return renderOutput(format, result, formatReflect(result));
}

export async function runGroupMemoryExtendedCli(input: {
  subcommand: string;
  arguments: string[];
  stdin: (Readable & { isTTY?: boolean }) | undefined;
  callerThreadId: string | undefined;
  request(route: string, body: Record<string, unknown>): Promise<unknown>;
}): Promise<string> {
  const { subcommand } = input;
  const { positionals, options } = parseDelegationArguments(input.arguments);
  const format = parseFormat(options);
  const caller = input.callerThreadId ? { callerThreadId: input.callerThreadId } : {};

  if (subcommand === "list") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    assertAllowedOptions(
      options,
      new Set(["--kind", "--status", "--include-inactive", "--promotion-candidates"]),
    );
    const rawKind = options.get("--kind");
    const kind = rawKind !== undefined ? groupMemoryItemKindSchema.safeParse(rawKind) : undefined;
    if (kind && !kind.success) throw invalid("Invalid --kind");
    const rawStatus = options.get("--status");
    const status =
      rawStatus !== undefined ? groupMemoryItemStatusSchema.safeParse(rawStatus) : undefined;
    if (status && !status.success) throw invalid("Invalid --status");
    const includeInactive = parseBoolOption(options, "--include-inactive");
    const promotionCandidatesOnly = parseBoolOption(options, "--promotion-candidates");
    const params = groupsMemoryItemsListParamsSchema.parse({
      roomId: roomId.data,
      ...(kind ? { kind: kind.data } : {}),
      ...(status ? { status: status.data } : {}),
      ...(includeInactive !== undefined ? { includeInactive } : {}),
      ...(promotionCandidatesOnly !== undefined ? { promotionCandidatesOnly } : {}),
    });
    const result = groupsMemoryItemsListResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_ITEMS_LIST, { ...params, ...caller }),
    );
    return renderOutput(format, result, formatItemsList(result));
  }

  if (subcommand === "get") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    const itemId = groupMemoryItemIdSchema.safeParse(positionals[1]?.toUpperCase());
    if (positionals.length !== 2 || !roomId.success || !itemId.success) {
      throw invalid("Provide <roomId> and <itemId>");
    }
    assertAllowedOptions(options, new Set());
    const params = groupsMemoryItemGetParamsSchema.parse({
      roomId: roomId.data,
      itemId: itemId.data,
    });
    const result = groupsMemoryItemGetResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_ITEM_GET, { ...params, ...caller }),
    );
    return renderOutput(format, result, formatItemGet(result));
  }

  if (subcommand === "add") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    assertAllowedOptions(
      options,
      new Set([
        "--kind",
        "--summary",
        "--detail",
        "--detail-file",
        "--tags",
        "--source-seq",
        "--related",
        "--supersedes",
        "--pin",
      ]),
    );
    const kind = groupMemoryItemKindSchema.safeParse(options.get("--kind"));
    if (!kind.success) {
      throw invalid("--kind must be one of rule, decision, correction, error, pattern, state");
    }
    const summary = options.get("--summary");
    if (!summary?.trim()) throw invalid("--summary is required");
    const detail = await resolveCliTextInput(options, "--detail", input.stdin);
    const tags = splitCsv(options.get("--tags"));
    const sourceSeqs = parseSourceSeqsCsv(options.get("--source-seq"));
    const relatedIds = parseItemIdsCsv(options.get("--related"), "--related");
    const supersedes = parseItemIdsCsv(options.get("--supersedes"), "--supersedes");
    const pin = parseBoolOption(options, "--pin");
    const parsed = groupsMemoryItemAddParamsSchema.safeParse({
      roomId: roomId.data,
      kind: kind.data,
      summary,
      ...(detail !== undefined ? { detail } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(sourceSeqs !== undefined ? { sourceSeqs } : {}),
      ...(relatedIds !== undefined ? { relatedIds } : {}),
      ...(supersedes !== undefined ? { supersedes } : {}),
      ...(pin !== undefined ? { pin } : {}),
    });
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory add parameters");
    }
    const result = groupsMemoryItemAddResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_ITEM_ADD, { ...parsed.data, ...caller }),
    );
    return renderOutput(
      format,
      result,
      `Added ${formatScoredLine(result.scored)} (memoryVersion=${result.memoryVersion})`,
    );
  }

  if (subcommand === "reinforce") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    const itemId = groupMemoryItemIdSchema.safeParse(positionals[1]?.toUpperCase());
    if (positionals.length !== 2 || !roomId.success || !itemId.success) {
      throw invalid("Provide <roomId> and <itemId>");
    }
    assertAllowedOptions(options, new Set(["--signal", "--note"]));
    const signal = groupMemoryReinforceSignalSchema.safeParse(options.get("--signal"));
    if (!signal.success) throw invalid("--signal must be helpful or harmful");
    const note = options.get("--note");
    const parsed = groupsMemoryItemReinforceParamsSchema.safeParse({
      roomId: roomId.data,
      itemId: itemId.data,
      signal: signal.data,
      ...(note !== undefined ? { note } : {}),
    });
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory reinforce parameters");
    }
    const result = groupsMemoryItemReinforceResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_ITEM_REINFORCE, { ...parsed.data, ...caller }),
    );
    return renderOutput(
      format,
      result,
      `Reinforced ${formatScoredLine(result.scored)} (memoryVersion=${result.memoryVersion})`,
    );
  }

  if (
    subcommand === "supersede" ||
    subcommand === "archive" ||
    subcommand === "restore" ||
    subcommand === "pin" ||
    subcommand === "unpin" ||
    subcommand === "edit"
  ) {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    const itemId = groupMemoryItemIdSchema.safeParse(positionals[1]?.toUpperCase());
    if (positionals.length !== 2 || !roomId.success || !itemId.success) {
      throw invalid("Provide <roomId> and <itemId>");
    }
    const action = subcommand === "edit" ? "update" : subcommand;
    const allowed =
      subcommand === "supersede"
        ? new Set(["--by", "--note"])
        : subcommand === "edit"
          ? new Set(["--summary", "--detail", "--detail-file", "--tags", "--note"])
          : new Set(["--note"]);
    assertAllowedOptions(options, allowed);
    const rawBy = options.get("--by");
    const supersededById =
      rawBy !== undefined ? groupMemoryItemIdSchema.safeParse(rawBy.toUpperCase()) : undefined;
    if (supersededById && !supersededById.success) throw invalid("--by requires a valid item ID");
    const detail =
      subcommand === "edit"
        ? await resolveCliTextInput(options, "--detail", input.stdin)
        : undefined;
    const summary = options.get("--summary");
    const tags =
      subcommand === "edit" && options.has("--tags")
        ? (splitCsv(options.get("--tags")) ?? [])
        : undefined;
    const note = options.get("--note");
    const parsed = groupsMemoryItemTransitionParamsSchema.safeParse({
      roomId: roomId.data,
      itemId: itemId.data,
      action,
      ...(supersededById ? { supersededById: supersededById.data } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    if (!parsed.success) {
      throw invalid(
        parsed.error.issues[0]?.message ?? `Invalid group memory ${subcommand} parameters`,
      );
    }
    const result = groupsMemoryItemTransitionResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_ITEM_TRANSITION, { ...parsed.data, ...caller }),
    );
    return renderOutput(
      format,
      result,
      `Updated ${formatScoredLine(result.scored)} (memoryVersion=${result.memoryVersion})`,
    );
  }

  if (subcommand === "consolidate") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    assertAllowedOptions(options, new Set(["--through-seq", "--archive", "--note"]));
    const throughSeq = parseNonNegInt(options.get("--through-seq"), "--through-seq");
    const archiveIds = parseItemIdsCsv(options.get("--archive"), "--archive");
    const note = options.get("--note");
    const parsed = groupsMemoryConsolidateParamsSchema.safeParse({
      roomId: roomId.data,
      ...(throughSeq !== undefined ? { throughSeq } : {}),
      ...(archiveIds !== undefined ? { archiveIds } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid consolidate parameters");
    }
    const result = groupsMemoryConsolidateResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_CONSOLIDATE, { ...parsed.data, ...caller }),
    );
    return renderOutput(format, result, formatConsolidate(result));
  }

  if (subcommand === "history") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    assertAllowedOptions(options, new Set(["--limit"]));
    const limit = parsePosInt(options.get("--limit"), "--limit");
    const parsed = groupsMemoryHistoryParamsSchema.safeParse({
      roomId: roomId.data,
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid history parameters");
    }
    const result = groupsMemoryHistoryResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_HISTORY, { ...parsed.data, ...caller }),
    );
    return renderOutput(format, result, formatHistory(result));
  }

  if (subcommand === "rollback") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    assertAllowedOptions(options, new Set(["--version", "--steps"]));
    const targetVersion = parseNonNegInt(options.get("--version"), "--version");
    const steps = parsePosInt(options.get("--steps"), "--steps");
    const parsed = groupsMemoryRollbackParamsSchema.safeParse({
      roomId: roomId.data,
      ...(targetVersion !== undefined ? { targetVersion } : {}),
      ...(steps !== undefined ? { steps } : {}),
    });
    if (!parsed.success) {
      throw invalid(
        parsed.error.issues[0]?.message ?? "Provide exactly one of --version or --steps",
      );
    }
    const result = groupsMemoryRollbackResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_ROLLBACK, { ...parsed.data, ...caller }),
    );
    return renderOutput(format, result, formatRollback(result));
  }

  if (subcommand === "promote-plan" || subcommand === "promote-apply") {
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    const itemId = groupMemoryItemIdSchema.safeParse(positionals[1]?.toUpperCase());
    if (positionals.length !== 2 || !roomId.success || !itemId.success) {
      throw invalid("Provide <roomId> and <itemId>");
    }
    const allowed = new Set([
      "--target",
      "--doc",
      "--skill-slug",
      "--scope",
      "--role-slug",
      "--section",
      ...(subcommand === "promote-apply" ? ["--confirm-hash"] : []),
    ]);
    assertAllowedOptions(options, allowed);
    const target = parsePromotionTarget(options.get("--target"));
    const doc = options.get("--doc");
    const skillSlug = options.get("--skill-slug");
    const rawScope = options.get("--scope");
    const scope =
      rawScope !== undefined ? groupMemoryPromotionSkillScopeSchema.safeParse(rawScope) : undefined;
    if (scope && !scope.success) throw invalid("--scope must be project or global");
    const rawRole = options.get("--role-slug");
    const roleSlug = rawRole !== undefined ? roleSlugSchema.safeParse(rawRole) : undefined;
    if (roleSlug && !roleSlug.success) throw invalid("--role-slug must be a valid Role slug");
    const section = options.get("--section");

    const basePayload = {
      roomId: roomId.data,
      itemId: itemId.data,
      target,
      ...(doc !== undefined ? { doc } : {}),
      ...(skillSlug !== undefined ? { skillSlug } : {}),
      ...(scope ? { scope: scope.data } : {}),
      ...(roleSlug ? { roleSlug: roleSlug.data } : {}),
      ...(section !== undefined ? { section } : {}),
    };

    if (subcommand === "promote-plan") {
      const parsed = groupsMemoryPromotePlanParamsSchema.safeParse(basePayload);
      if (!parsed.success) {
        throw invalid(parsed.error.issues[0]?.message ?? "Invalid promote-plan parameters");
      }
      const result = groupsMemoryPromotePlanResultSchema.parse(
        await input.request(GROUP_CLI_MEMORY_PROMOTE_PLAN, { ...parsed.data, ...caller }),
      );
      return renderOutput(
        format,
        result,
        formatPromotePlan(result, {
          doc: parsed.data.doc,
          skillSlug: parsed.data.skillSlug,
          scope: parsed.data.scope,
          roleSlug: parsed.data.roleSlug,
          section: parsed.data.section,
        }),
      );
    }

    const confirmHash = options.get("--confirm-hash");
    const parsed = groupsMemoryPromoteApplyParamsSchema.safeParse({
      ...basePayload,
      confirmHash,
    });
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid promote-apply parameters");
    }
    const result = groupsMemoryPromoteApplyResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_PROMOTE_APPLY, { ...parsed.data, ...caller }),
    );
    return renderOutput(format, result, formatPromoteApply(result));
  }

  throw invalid(`Unknown group memory subcommand '${subcommand}'`);
}
