import type { Readable } from "node:stream";
import {
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  groupCliListParamsSchema,
  groupCliListResultSchema,
  groupCliRebindMemberParamsSchema,
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupRoomIdSchema,
  groupsMemoryConsolidateParamsSchema,
  groupsMemoryHistoryParamsSchema,
  groupsMemoryItemAddParamsSchema,
  groupsMemoryItemGetParamsSchema,
  groupsMemoryItemReinforceParamsSchema,
  groupsMemoryItemTransitionParamsSchema,
  groupsMemoryItemsListParamsSchema,
  groupsMemoryPromoteApplyParamsSchema,
  groupsMemoryPromotePlanParamsSchema,
  groupsMemoryRollbackParamsSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  groupsRebindMemberResultSchema,
  groupsReflectParamsSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateMemoryResultSchema,
  groupUtf8ByteLength,
  hostThreadIdSchema,
  type GroupCliListEntry,
  type GroupMessage,
  type GroupsReadMemoryResult,
  type GroupsRebindMemberResult,
  type GroupsUpdateMemoryResult,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments, parseDelegationTurnRange } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import {
  GROUP_CLI_MEMORY_CONSOLIDATE,
  GROUP_CLI_MEMORY_HISTORY,
  GROUP_CLI_MEMORY_ITEM_ADD,
  GROUP_CLI_MEMORY_ITEM_GET,
  GROUP_CLI_MEMORY_ITEM_REINFORCE,
  GROUP_CLI_MEMORY_ITEM_TRANSITION,
  GROUP_CLI_MEMORY_ITEMS_LIST,
  GROUP_CLI_MEMORY_PROMOTE_APPLY,
  GROUP_CLI_MEMORY_PROMOTE_PLAN,
  GROUP_CLI_MEMORY_ROLLBACK,
  GROUP_CLI_REFLECT,
  GROUP_MEMORY_EXTENDED_SUBCOMMANDS,
  runGroupMemoryExtendedCli,
  runGroupReflectCli,
} from "./group-memory-cli.js";
import type { GroupRoomHost } from "./group-room-host.js";

export {
  GROUP_CLI_MEMORY_CONSOLIDATE,
  GROUP_CLI_MEMORY_EXTENDED_ROUTES,
  GROUP_CLI_MEMORY_HISTORY,
  GROUP_CLI_MEMORY_ITEM_ADD,
  GROUP_CLI_MEMORY_ITEM_GET,
  GROUP_CLI_MEMORY_ITEM_REINFORCE,
  GROUP_CLI_MEMORY_ITEM_TRANSITION,
  GROUP_CLI_MEMORY_ITEMS_LIST,
  GROUP_CLI_MEMORY_PROMOTE_APPLY,
  GROUP_CLI_MEMORY_PROMOTE_PLAN,
  GROUP_CLI_MEMORY_READ_ROUTES,
  GROUP_CLI_MEMORY_ROLLBACK,
  GROUP_CLI_REFLECT,
} from "./group-memory-cli.js";

export const GROUP_CLI_LIST = "/v1/group/list";
export const GROUP_CLI_READ = "/v1/group/read";
export const GROUP_CLI_POST = "/v1/group/post";
export const GROUP_CLI_MEMBER_REBIND = "/v1/group/member/rebind";
export const GROUP_CLI_MEMORY_READ = "/v1/group/memory/read";
export const GROUP_CLI_MEMORY_UPDATE = "/v1/group/memory/update";
export type GroupCliApi = Pick<
  GroupRoomHost,
  | "listForThread"
  | "read"
  | "readMemoryFromCli"
  | "updateMemoryFromCli"
  | "listMemoryItemsFromCli"
  | "getMemoryItemFromCli"
  | "addMemoryItemFromCli"
  | "reinforceMemoryItemFromCli"
  | "transitionMemoryItemFromCli"
  | "consolidateMemoryFromCli"
  | "readMemoryHistoryFromCli"
  | "rollbackMemoryFromCli"
  | "planMemoryPromotionFromCli"
  | "applyMemoryPromotionFromCli"
  | "reflectFromCli"
  | "postFromCli"
  | "rebindMemberFromCli"
> & {
  activeNativeThreadIds(): readonly string[];
};

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

function normalizeGroupThreadId(raw: string): HostThreadId {
  const prefix = "codex://threads/";
  const normalized = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  if (!normalized || normalized.includes("/") || normalized.includes("?")) {
    throw invalid("Thread identifier is invalid");
  }
  const parsed = hostThreadIdSchema.safeParse(normalized);
  if (!parsed.success) throw invalid("Thread identifier is invalid");
  return parsed.data;
}

function resolveAgentThreadId(
  api: Pick<GroupCliApi, "activeNativeThreadIds">,
  auth: Extract<DelegationCallerAuthContext, { kind: "agent" }>,
  callerThreadId: unknown,
  action: "list" | "post" | "memoryRead" | "memoryUpdate",
): string {
  let threadId = auth.boundThreadId;
  if (!threadId && typeof callerThreadId === "string") {
    const activeNative = api.activeNativeThreadIds();
    if (activeNative.length > 1) {
      throw new DelegationControlError(
        "FORBIDDEN",
        action === "post"
          ? "Multiple native Codex Threads are active; reply normally in your turn instead of calling group post"
          : action === "list"
            ? "Multiple native Codex Threads are active; group list requires an unambiguous Thread identity"
            : "Multiple native Codex Threads are active; group memory requires an unambiguous Thread identity",
      );
    }
    if (activeNative.length === 1 && activeNative[0] === callerThreadId) {
      threadId = callerThreadId;
    }
  }
  if (!threadId) {
    throw new DelegationControlError(
      "FORBIDDEN",
      action === "post"
        ? "Group posting from a managed session requires an active Thread identity"
        : action === "list"
          ? "Group listing from a managed session requires an active Thread identity"
          : "Group memory access from a managed session requires an active Thread identity",
    );
  }
  return threadId;
}

export function routeGroupCliRequest(
  api: GroupCliApi | undefined,
  route: string,
  body: Record<string, unknown>,
  auth?: DelegationCallerAuthContext,
) {
  if (!api)
    throw new DelegationControlError("UNSUPPORTED", "Group Rooms are unavailable on this Host");
  if (route === GROUP_CLI_LIST) {
    const { callerThreadId, ...list } = body;
    const parsed = groupCliListParamsSchema.safeParse(list);
    if (!parsed.success) throw invalid("Invalid group list parameters");
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "list") : undefined;
    return api.listForThread(parsed.data.threadId, agentThreadId);
  }
  if (route === GROUP_CLI_READ) {
    const parsed = groupsReadMessagesParamsSchema.safeParse(body);
    if (!parsed.success) throw invalid("Invalid group read parameters");
    return api.read(parsed.data);
  }
  if (route === GROUP_CLI_MEMBER_REBIND) {
    if (auth?.kind === "agent") {
      throw new DelegationControlError("FORBIDDEN", "Group members cannot rebind room seats");
    }
    const parsed = groupCliRebindMemberParamsSchema.safeParse(body);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member rebind parameters");
    }
    return api.rebindMemberFromCli(parsed.data);
  }
  if (route === GROUP_CLI_MEMORY_READ) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsReadMemoryParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory read parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryRead")
        : undefined;
    return api.readMemoryFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_UPDATE) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsUpdateMemoryParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory update parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.updateMemoryFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_ITEMS_LIST) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryItemsListParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory list parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryRead")
        : undefined;
    return api.listMemoryItemsFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_ITEM_GET) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryItemGetParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory get parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryRead")
        : undefined;
    return api.getMemoryItemFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_ITEM_ADD) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryItemAddParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory add parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.addMemoryItemFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_ITEM_REINFORCE) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryItemReinforceParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory reinforce parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.reinforceMemoryItemFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_ITEM_TRANSITION) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryItemTransitionParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(
        parsed.error.issues[0]?.message ?? "Invalid group memory transition parameters",
      );
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.transitionMemoryItemFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_CONSOLIDATE) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryConsolidateParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(
        parsed.error.issues[0]?.message ?? "Invalid group memory consolidate parameters",
      );
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.consolidateMemoryFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_HISTORY) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryHistoryParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory history parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryRead")
        : undefined;
    return api.readMemoryHistoryFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_ROLLBACK) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryRollbackParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group memory rollback parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.rollbackMemoryFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_PROMOTE_PLAN) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsMemoryPromotePlanParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(
        parsed.error.issues[0]?.message ?? "Invalid group memory promote-plan parameters",
      );
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryRead")
        : undefined;
    return api.planMemoryPromotionFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMORY_PROMOTE_APPLY) {
    if (auth?.kind === "agent") {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Group members cannot apply promotions directly; present the diff preview from promote-plan for human confirmation",
      );
    }
    const { callerThreadId: _ignored, ...params } = body;
    const parsed = groupsMemoryPromoteApplyParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(
        parsed.error.issues[0]?.message ?? "Invalid group memory promote-apply parameters",
      );
    }
    return api.applyMemoryPromotionFromCli(parsed.data);
  }
  if (route === GROUP_CLI_REFLECT) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsReflectParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group reflect parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memoryUpdate")
        : undefined;
    return api.reflectFromCli(parsed.data, agentThreadId);
  }
  if (route !== GROUP_CLI_POST) {
    throw invalid("Unknown group route");
  }
  const { handles = [], callerThreadId, ...post } = body;
  if (auth?.kind === "agent" && post.notice === true) {
    throw new DelegationControlError("FORBIDDEN", "Group members cannot post system notices");
  }
  const parsed = groupsPostMessageParamsSchema.safeParse(post);
  if (
    !parsed.success ||
    !Array.isArray(handles) ||
    !handles.every((handle): handle is string => groupMemberHandleSchema.safeParse(handle).success)
  ) {
    throw invalid(
      !parsed.success
        ? (parsed.error.issues[0]?.message ?? "Invalid group post parameters")
        : "Invalid group post parameters",
    );
  }
  if (parsed.data.notice === true && handles.length > 0) {
    throw invalid("--notice cannot be combined with --to");
  }
  const threadId =
    auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "post") : undefined;
  return api.postFromCli(parsed.data, handles, threadId);
}

function formatMessage(message: GroupMessage): string {
  const sender = message.senderHandle ? `@${message.senderHandle}` : message.senderType;
  return `[${message.seq}] ${sender} (${message.senderType}): ${message.content}`;
}

function formatRoomEntry(entry: GroupCliListEntry): string {
  const base = `${entry.roomId} ${entry.title} (members=${entry.memberCount}, updatedAt=${entry.updatedAt})`;
  if (!entry.member) return base;
  const role = entry.member.roleName ? `, role=${entry.member.roleName}` : "";
  return `${base} -> @${entry.member.handle} [${entry.member.memberId}] (${entry.member.displayName}, ${entry.member.status}, ${entry.member.harnessId}${role})`;
}

function formatRebind(result: GroupsRebindMemberResult): string {
  const { member, previousThreadId, awakened, room } = result;
  return `Rebound @${member.handle} [${member.memberId}] in ${room.roomId}: ${previousThreadId} -> ${member.threadId} (${member.harnessId}, rosterVersion=${room.rosterVersion}, lastDeliveredSeq=${member.lastDeliveredSeq}, awakened=${awakened})`;
}

function formatMemoryRead(result: GroupsReadMemoryResult): string {
  const header = `roomId: ${result.roomId}\nmemoryVersion: ${result.memoryVersion}\nupdatedAt: ${result.updatedAt}\n---`;
  return result.content.trim().length > 0 ? `${header}\n${result.content}` : `${header}\n(empty)`;
}

function formatMemoryUpdate(result: GroupsUpdateMemoryResult): string {
  const byteCount = groupUtf8ByteLength(result.content);
  return `Updated memory for ${result.room.roomId} (memoryVersion=${result.memoryVersion}, bytes=${byteCount})`;
}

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

export async function runGroupCli(input: {
  command: string | undefined;
  arguments: string[];
  stdin: (Readable & { isTTY?: boolean }) | undefined;
  callerThreadId: string | undefined;
  request(route: string, body: Record<string, unknown>): Promise<unknown>;
}): Promise<string> {
  if (input.command === "list") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    if (positionals.length > 0) throw invalid("group list accepts no positional arguments");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--thread"]));
    const rawThread = options.get("--thread");
    const threadId = rawThread !== undefined ? normalizeGroupThreadId(rawThread) : undefined;
    const result = groupCliListResultSchema.parse(
      await input.request(GROUP_CLI_LIST, {
        ...(threadId !== undefined ? { threadId } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, result.rooms.map(formatRoomEntry).join("\n"));
  }

  if (input.command === "member") {
    const [subcommand, ...subArgs] = input.arguments;
    if (subcommand !== "rebind") {
      throw invalid("Use group member rebind; see group member --help");
    }
    const { positionals, options } = parseDelegationArguments(subArgs);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--member", "--thread", "--redeliver-from", "--note"]));
    const rawMember = options.get("--member");
    const rawThread = options.get("--thread");
    if (!rawMember || !rawThread) {
      throw invalid("group member rebind requires --member and --thread");
    }
    let memberTarget: { memberId: string } | { memberHandle: string };
    if (rawMember.startsWith("@")) {
      const handle = groupMemberHandleSchema.safeParse(rawMember.slice(1).toLowerCase());
      if (!handle.success) throw invalid("--member requires @handle or member UUID");
      memberTarget = { memberHandle: handle.data };
    } else {
      const id = groupMemberIdSchema.safeParse(rawMember);
      if (!id.success) throw invalid("--member requires @handle or member UUID");
      memberTarget = { memberId: id.data };
    }
    const threadId = normalizeGroupThreadId(rawThread);
    const rawRedeliver = options.get("--redeliver-from");
    let redeliverFrom: number | undefined;
    if (rawRedeliver !== undefined) {
      const value = /^[0-9]+$/u.test(rawRedeliver) ? Number(rawRedeliver) : Number.NaN;
      if (!Number.isSafeInteger(value) || value < 1) {
        throw invalid("--redeliver-from must be a positive integer");
      }
      redeliverFrom = value;
    }
    const note = options.get("--note");
    const result = groupsRebindMemberResultSchema.parse(
      await input.request(GROUP_CLI_MEMBER_REBIND, {
        roomId: roomId.data,
        ...memberTarget,
        threadId,
        ...(redeliverFrom !== undefined ? { redeliverFrom } : {}),
        ...(note !== undefined ? { note } : {}),
      }),
    );
    return renderOutput(format, result, formatRebind(result));
  }

  if (input.command === "reflect") {
    return runGroupReflectCli({
      arguments: input.arguments,
      callerThreadId: input.callerThreadId,
      request: input.request,
    });
  }

  if (input.command === "memory") {
    const [subcommand, ...subArgs] = input.arguments;
    if (subcommand && GROUP_MEMORY_EXTENDED_SUBCOMMANDS.has(subcommand)) {
      return runGroupMemoryExtendedCli({
        subcommand,
        arguments: subArgs,
        stdin: input.stdin,
        callerThreadId: input.callerThreadId,
        request: input.request,
      });
    }
    if (subcommand !== "read" && subcommand !== "update") {
      throw invalid(
        "Use group memory read, update, list, get, add, reinforce, supersede, archive, restore, pin, unpin, edit, consolidate, history, rollback, promote-plan or promote-apply; see group memory --help",
      );
    }
    const { positionals, options } = parseDelegationArguments(subArgs);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    if (subcommand === "read") {
      assertAllowedOptions(options, new Set());
      const result = groupsReadMemoryResultSchema.parse(
        await input.request(GROUP_CLI_MEMORY_READ, {
          roomId: roomId.data,
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      return renderOutput(format, result, formatMemoryRead(result));
    }
    assertAllowedOptions(
      options,
      new Set(["--content", "--content-file", "--clear", "--expected-version"]),
    );
    const rawClear = options.get("--clear");
    if (rawClear !== undefined && rawClear !== "true" && rawClear !== "false") {
      throw invalid("--clear must be true or false");
    }
    const clear = rawClear === "true";
    if (clear && (options.has("--content") || options.has("--content-file"))) {
      throw invalid("--clear cannot be combined with --content or --content-file");
    }
    let content: string;
    if (clear) {
      content = "";
    } else {
      const resolved = await resolveCliTextInput(options, "--content", input.stdin);
      if (resolved === undefined) {
        throw invalid("group memory update requires --content, --content-file, or --clear");
      }
      if (!resolved.trim()) {
        throw invalid("Memory content is empty; pass --clear to clear shared room memory");
      }
      content = resolved;
    }
    if (groupUtf8ByteLength(content) > GROUP_MEMORY_HARD_MAX_BYTES) {
      throw invalid(
        `Shared room memory must be at most ${GROUP_MEMORY_HARD_MAX_BYTES} UTF-8 bytes`,
      );
    }
    const rawExpectedVersion = options.get("--expected-version");
    let expectedVersion: number | undefined;
    if (rawExpectedVersion !== undefined) {
      const parsedVersion = /^[0-9]+$/u.test(rawExpectedVersion)
        ? Number(rawExpectedVersion)
        : Number.NaN;
      if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 0) {
        throw invalid("--expected-version must be a non-negative integer");
      }
      expectedVersion = parsedVersion;
    }
    const result = groupsUpdateMemoryResultSchema.parse(
      await input.request(GROUP_CLI_MEMORY_UPDATE, {
        roomId: roomId.data,
        content,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, formatMemoryUpdate(result));
  }

  const post = input.command === "post";
  if (!post && input.command !== "read")
    throw invalid(
      "Use group list, group read, group post, group member rebind, group memory or group reflect; see group --help",
    );
  const { positionals, options, repeated } = parseDelegationArguments(
    input.arguments,
    post ? ["--to"] : [],
  );
  const roomId = groupRoomIdSchema.safeParse(positionals[0]);
  if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
  const format = parseFormat(options);
  assertAllowedOptions(
    options,
    new Set(
      post ? ["--to", "--notice", "--message", "--message-file"] : ["--from", "--to", "--limit"],
    ),
  );

  if (post) {
    const rawNotice = options.get("--notice");
    if (rawNotice !== undefined && rawNotice !== "true" && rawNotice !== "false") {
      throw invalid("--notice must be true or false");
    }
    const notice = rawNotice === "true";
    const rawTargets = repeated.get("--to") ?? [];
    if (notice && rawTargets.length > 0) {
      throw invalid("--notice cannot be combined with --to");
    }
    const content = await resolveCliTextInput(options, "--message", input.stdin);
    if (!content?.trim()) throw invalid("group post requires --message or --message-file");
    if (notice && content.length > GROUP_NOTICE_MAX_LENGTH) {
      throw invalid(`Notice content must be at most ${GROUP_NOTICE_MAX_LENGTH} characters`);
    }
    const handles = rawTargets.map((raw) => {
      const handle = groupMemberHandleSchema.safeParse(raw.slice(1).toLowerCase());
      if (!raw.startsWith("@") || !handle.success) throw invalid("--to requires @handle");
      return handle.data;
    });
    const result = groupsPostMessageResultSchema.parse(
      await input.request(GROUP_CLI_POST, {
        roomId: roomId.data,
        content,
        handles,
        ...(notice ? { notice: true } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, formatMessage(result.message));
  }

  const { from, to } = parseDelegationTurnRange(options);
  const limit = options.get("--limit");
  const params = groupsReadMessagesParamsSchema.safeParse({
    roomId: roomId.data,
    fromSeq: from,
    toSeq: to,
    limit:
      limit !== undefined && /^[0-9]+$/u.test(limit)
        ? Number(limit)
        : (limit ?? (from === undefined && to === undefined ? 50 : undefined)),
  });
  if (!params.success) throw invalid("--limit must be a positive integer");
  const result = groupsReadMessagesResultSchema.parse(
    await input.request(GROUP_CLI_READ, params.data),
  );
  return renderOutput(format, result, result.messages.map(formatMessage).join("\n"));
}
