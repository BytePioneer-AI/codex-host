import type { Readable } from "node:stream";
import {
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  groupCliListParamsSchema,
  groupCliListResultSchema,
  groupCliRebindMemberParamsSchema,
  groupCliResetMemberParamsSchema,
  groupIdleSettingsSchema,
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupRoomIdSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  groupsRebindMemberResultSchema,
  groupsResetMemberResultSchema,
  groupsResetMembersParamsSchema,
  groupsResetMembersResultSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateMemoryResultSchema,
  groupUtf8ByteLength,
  hostThreadIdSchema,
  type GroupCliListEntry,
  type GroupMessage,
  type GroupsReadMemoryResult,
  type GroupsRebindMemberResult,
  type GroupsResetMemberResult,
  type GroupsResetMembersResult,
  type GroupsUpdateMemoryResult,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments, parseDelegationTurnRange } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import type { GroupRoomHost } from "./group-room-host.js";
import { projectGroupMemory, temporaryMemoryLine } from "./group-temporary-memory.js";

export const GROUP_CLI_LIST = "/v1/group/list";
export const GROUP_CLI_IDLE = "/v1/group/idle";
export const GROUP_CLI_READ = "/v1/group/read";
export const GROUP_CLI_POST = "/v1/group/post";
export const GROUP_CLI_RESET = "/v1/group/reset";
export const GROUP_CLI_MEMBER_REBIND = "/v1/group/member/rebind";
export const GROUP_CLI_MEMBER_RESET = "/v1/group/member/reset";
export const GROUP_CLI_MEMORY_READ = "/v1/group/memory/read";
export const GROUP_CLI_MEMORY_UPDATE = "/v1/group/memory/update";
export type GroupCliApi = Pick<
  GroupRoomHost,
  | "listForThread"
  | "update"
  | "read"
  | "readMemoryFromCli"
  | "updateMemoryFromCli"
  | "postFromCli"
  | "rebindMemberFromCli"
  | "resetMemberFromCli"
  | "resetMembers"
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
  action: "list" | "read" | "post" | "memoryRead" | "memoryUpdate" | "memberReset",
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
            : action === "read"
              ? "Multiple native Codex Threads are active; group read requires an unambiguous Thread identity"
              : action === "memberReset"
                ? "Multiple native Codex Threads are active; group member reset requires an unambiguous Thread identity"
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
          : action === "read"
            ? "Group reading from a managed session requires an active Thread identity"
            : action === "memberReset"
              ? "Group member reset from a managed session requires an active Thread identity"
              : "Group memory access from a managed session requires an active Thread identity",
    );
  }
  return threadId;
}

function parseMemberTarget(raw: string): { memberId: string } | { memberHandle: string } {
  if (raw.startsWith("@")) {
    const handle = groupMemberHandleSchema.safeParse(raw.slice(1).toLowerCase());
    if (!handle.success) throw invalid("--member requires @handle or member UUID");
    return { memberHandle: handle.data };
  }
  const id = groupMemberIdSchema.safeParse(raw);
  if (!id.success) throw invalid("--member requires @handle or member UUID");
  return { memberId: id.data };
}

function parseResetMemberTarget(
  raw: string,
): { memberId: string } | { memberHandle: string } | { memberName: string } {
  if (raw.startsWith("@")) {
    const name = raw.slice(1).trim();
    if (!name) throw invalid("--member requires @handle, @display name or member UUID");
    // Handle-shaped tokens keep using the handle field; the Host falls back to display names
    // when no seat owns that handle. Other roster names (spaces, non-ASCII) travel as memberName.
    const handle = groupMemberHandleSchema.safeParse(name.toLowerCase());
    return handle.success ? { memberHandle: handle.data } : { memberName: name };
  }
  const id = groupMemberIdSchema.safeParse(raw);
  if (!id.success) throw invalid("--member requires @handle, @display name or member UUID");
  return { memberId: id.data };
}

export function routeGroupCliRequest(
  api: GroupCliApi | undefined,
  route: string,
  body: Record<string, unknown>,
  auth?: DelegationCallerAuthContext,
) {
  if (!api)
    throw new DelegationControlError("UNSUPPORTED", "Group Rooms are unavailable on this Host");
  if (route === GROUP_CLI_IDLE) {
    if (auth?.kind === "agent") {
      throw new DelegationControlError("FORBIDDEN", "Only operators can configure idle compaction");
    }
    const parsed = groupIdleSettingsSchema.safeParse(body);
    if (!parsed.success) throw invalid("Invalid idle compaction settings");
    return api.update(parsed.data).then(({ room }) => ({
      roomId: room.roomId,
      idleCompaction: room.idleCompaction ?? null,
    }));
  }
  if (route === GROUP_CLI_LIST) {
    const { callerThreadId, ...list } = body;
    const parsed = groupCliListParamsSchema.safeParse(list);
    if (!parsed.success) throw invalid("Invalid group list parameters");
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "list") : undefined;
    return api.listForThread(parsed.data.threadId, agentThreadId);
  }
  if (route === GROUP_CLI_READ) {
    const { callerThreadId, publicOnly, ...readParams } = body;
    if (publicOnly !== undefined && publicOnly !== true) throw invalid("Invalid public-only flag");
    const parsed = groupsReadMessagesParamsSchema.safeParse(readParams);
    if (!parsed.success) throw invalid("Invalid group read parameters");
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "read") : undefined;
    const read = api.read(parsed.data, agentThreadId, publicOnly === true);
    if (!publicOnly) return read;
    return read.then(({ roomId, messages }) => ({
      roomId,
      messages: messages
        .filter(
          (message) => message.visibleToMemberIds === undefined && message.senderType !== "system",
        )
        .map(({ seq, senderType, content }) => ({ seq, senderType, content })),
    }));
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
  if (route === GROUP_CLI_MEMBER_RESET) {
    const { callerThreadId, ...params } = body;
    const parsed = groupCliResetMemberParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member reset parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "memberReset")
        : undefined;
    return api.resetMemberFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_RESET) {
    if (auth?.kind === "agent") {
      throw new DelegationControlError("FORBIDDEN", "Group members cannot reset room seats");
    }
    const parsed = groupsResetMembersParamsSchema.safeParse(body);
    if (!parsed.success) throw invalid("Invalid group reset parameters");
    return api.resetMembers(parsed.data);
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
  if (route !== GROUP_CLI_POST) {
    throw invalid("Unknown group route");
  }
  const { handles = [], callerThreadId, ...post } = body;
  if (auth?.kind === "agent" && post.notice === true) {
    throw new DelegationControlError("FORBIDDEN", "Group members cannot post system notices");
  }
  if (auth?.kind === "agent" && post.private === true) {
    throw new DelegationControlError("FORBIDDEN", "Group members cannot start private whispers");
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
  const privacy = message.visibleToMemberIds !== undefined ? " [private]" : "";
  return `[${message.seq}] ${sender} (${message.senderType})${privacy}: ${message.content}`;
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

function formatResetMember(result: GroupsResetMemberResult): string {
  const { member, previousThreadId, room } = result;
  return `Reset @${member.handle} [${member.memberId}] in ${room.roomId}: ${previousThreadId} -> ${member.threadId} (${member.harnessId}, rosterVersion=${room.rosterVersion}, lastDeliveredSeq=${member.lastDeliveredSeq})`;
}

function formatResetMembers(result: GroupsResetMembersResult): string {
  const lines = [
    `Reset ${result.reset.length} member session(s) in ${result.room.roomId}`,
    ...result.reset.map((entry) => `reset: @${entry.displayName} [${entry.memberId}]`),
    ...result.skipped.map(
      (entry) => `skipped: @${entry.displayName} [${entry.memberId}]: ${entry.reason}`,
    ),
    ...result.failed.map(
      (entry) => `failed: @${entry.displayName} [${entry.memberId}]: ${entry.message}`,
    ),
  ];
  return lines.join("\n");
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

  if (input.command === "idle") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const [roomId, mode] = positionals;
    if (positionals.length !== 2 || (mode !== "on" && mode !== "off")) {
      throw invalid("Use group idle <roomId> on|off");
    }
    assertAllowedOptions(options, new Set(mode === "on" ? ["--minutes", "--percent"] : []));
    const format = parseFormat(options);
    const parsed = groupIdleSettingsSchema.safeParse({
      roomId,
      idleCompaction:
        mode === "off"
          ? null
          : {
              minutes: options.has("--minutes") ? Number(options.get("--minutes")) : undefined,
              percent: options.has("--percent") ? Number(options.get("--percent")) : undefined,
            },
    });
    if (!parsed.success)
      throw invalid("Provide a local room UUID, 1–1440 minutes and 1–100 percent");
    const result = groupIdleSettingsSchema.parse(await input.request(GROUP_CLI_IDLE, parsed.data));
    const settings = result.idleCompaction;
    return renderOutput(
      format,
      result,
      settings
        ? `Idle compaction after ${settings.minutes} min at ${settings.percent}%`
        : "Idle compaction off",
    );
  }
  if (input.command === "reset") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set());
    const result = groupsResetMembersResultSchema.parse(
      await input.request(GROUP_CLI_RESET, { roomId: roomId.data }),
    );
    return renderOutput(format, result, formatResetMembers(result));
  }

  if (input.command === "member") {
    const [subcommand, ...subArgs] = input.arguments;
    if (subcommand !== "rebind" && subcommand !== "reset") {
      throw invalid("Use group member rebind or group member reset; see group member --help");
    }
    const { positionals, options } = parseDelegationArguments(subArgs);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    const rawMember = options.get("--member");
    if (subcommand === "reset") {
      assertAllowedOptions(options, new Set(["--member"]));
      if (!rawMember) throw invalid("group member reset requires --member");
      const result = groupsResetMemberResultSchema.parse(
        await input.request(GROUP_CLI_MEMBER_RESET, {
          roomId: roomId.data,
          ...parseResetMemberTarget(rawMember),
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      return renderOutput(format, result, formatResetMember(result));
    }
    assertAllowedOptions(options, new Set(["--member", "--thread", "--redeliver-from", "--note"]));
    const rawThread = options.get("--thread");
    if (!rawMember || !rawThread) {
      throw invalid("group member rebind requires --member and --thread");
    }
    const memberTarget = parseMemberTarget(rawMember);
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

  if (input.command === "memory") {
    const [subcommand, ...subArgs] = input.arguments;
    if (subcommand !== "read" && subcommand !== "update" && subcommand !== "temporary") {
      throw invalid("Use group memory read, update or temporary");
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
      new Set([
        "--content",
        "--content-file",
        subcommand === "temporary" ? "--until" : "--clear",
        "--expected-version",
      ]),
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
    if (subcommand === "temporary") {
      let line: string;
      try {
        line = temporaryMemoryLine(content, options.get("--until"));
      } catch (error) {
        throw invalid(error instanceof Error ? error.message : "Invalid temporary note");
      }
      const previous = groupsReadMemoryResultSchema.parse(
        await input.request(GROUP_CLI_MEMORY_READ, {
          roomId: roomId.data,
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      if (expectedVersion !== undefined && expectedVersion !== previous.memoryVersion) {
        throw new DelegationControlError("CONFLICT", "Shared room memory version mismatch", {
          expectedVersion,
          actualVersion: previous.memoryVersion,
        });
      }
      expectedVersion = previous.memoryVersion;
      content =
        previous.content +
        (previous.content && !previous.content.endsWith("\n") ? "\n" : "") +
        line +
        "\n";
      if (projectGroupMemory(content, Infinity).content.endsWith(line + "\n")) {
        throw invalid("Close the open Markdown code fence before appending a temporary note");
      }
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
      "Use group list, group read, group post, group reset, group member rebind, group member reset or group memory; see group --help",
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
      post
        ? ["--to", "--notice", "--message", "--message-file"]
        : ["--from", "--to", "--limit", "--public-only"],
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
  if (options.has("--public-only") && options.get("--public-only") !== "true")
    throw invalid("Use --public-only true");
  const publicOnly = options.has("--public-only");
  const response = await input.request(GROUP_CLI_READ, {
    ...params.data,
    ...(publicOnly ? { publicOnly } : {}),
    ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
  });
  if (publicOnly) {
    const projection = groupsReadMessagesResultSchema
      .pick({ roomId: true })
      .strict()
      .extend({
        messages: groupsReadMessagesResultSchema.shape.messages.element
          .pick({ seq: true, senderType: true, content: true })
          .strict()
          .array(),
      })
      .parse(response);
    return renderOutput(
      format,
      projection,
      projection.messages.map(({ content }) => content).join("\n"),
    );
  }
  const result = groupsReadMessagesResultSchema.parse(response);
  return renderOutput(format, result, result.messages.map(formatMessage).join("\n"));
}
