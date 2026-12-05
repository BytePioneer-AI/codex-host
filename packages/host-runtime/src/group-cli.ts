import type { Readable } from "node:stream";
import {
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH,
  GROUP_TASK_DETAIL_MAX_LENGTH,
  GROUP_TASK_MAX_ARTIFACTS,
  GROUP_TASK_NOTE_MAX_LENGTH,
  GROUP_TASK_TITLE_MAX_LENGTH,
  groupCliListParamsSchema,
  groupCliListResultSchema,
  groupCliRebindMemberParamsSchema,
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupRoomIdSchema,
  groupTaskIdSchema,
  groupTaskStatusSchema,
  groupsCreateTaskParamsSchema,
  groupsCreateTaskResultSchema,
  groupsDeleteTaskResultSchema,
  groupsListTasksParamsSchema,
  groupsListTasksResultSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  groupsRebindMemberResultSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateMemoryResultSchema,
  groupsUpdateTaskParamsSchema,
  groupsUpdateTaskResultSchema,
  groupUtf8ByteLength,
  hostThreadIdSchema,
  type GroupCliListEntry,
  type GroupMessage,
  type GroupTask,
  type GroupTaskArtifact,
  type GroupsCreateTaskResult,
  type GroupsDeleteTaskResult,
  type GroupsListTasksResult,
  type GroupsReadMemoryResult,
  type GroupsRebindMemberResult,
  type GroupsUpdateMemoryResult,
  type GroupsUpdateTaskResult,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments, parseDelegationTurnRange } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import type { GroupRoomHost } from "./group-room-host.js";

export const GROUP_CLI_LIST = "/v1/group/list";
export const GROUP_CLI_READ = "/v1/group/read";
export const GROUP_CLI_POST = "/v1/group/post";
export const GROUP_CLI_MEMBER_REBIND = "/v1/group/member/rebind";
export const GROUP_CLI_MEMORY_READ = "/v1/group/memory/read";
export const GROUP_CLI_MEMORY_UPDATE = "/v1/group/memory/update";
export const GROUP_CLI_TASK_LIST = "/v1/group/task/list";
export const GROUP_CLI_TASK_CREATE = "/v1/group/task/create";
export const GROUP_CLI_TASK_UPDATE = "/v1/group/task/update";
export const GROUP_CLI_TASK_DELETE = "/v1/group/task/delete";
export type GroupCliApi = Pick<
  GroupRoomHost,
  | "listForThread"
  | "read"
  | "readMemoryFromCli"
  | "updateMemoryFromCli"
  | "listTasksFromCli"
  | "createTaskFromCli"
  | "updateTaskFromCli"
  | "deleteTaskFromCli"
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
  action: "list" | "post" | "memoryRead" | "memoryUpdate" | "task",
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
            : action === "task"
              ? "Multiple native Codex Threads are active; group task requires an unambiguous Thread identity"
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
          : action === "task"
            ? "Group task access from a managed session requires an active Thread identity"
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
  if (route === GROUP_CLI_TASK_LIST) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsListTasksParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group task list parameters");
    }
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "task") : undefined;
    return api.listTasksFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_TASK_CREATE) {
    const { callerThreadId, assigneeHandle, ...params } = body;
    const parsed = groupsCreateTaskParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group task create parameters");
    }
    let normalizedHandle: string | undefined;
    if (assigneeHandle !== undefined) {
      const parsedHandle = groupMemberHandleSchema.safeParse(assigneeHandle);
      if (!parsedHandle.success) throw invalid("Invalid assigneeHandle");
      normalizedHandle = parsedHandle.data;
    }
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "task") : undefined;
    return api.createTaskFromCli(
      {
        ...parsed.data,
        ...(normalizedHandle !== undefined ? { assigneeHandle: normalizedHandle } : {}),
      },
      agentThreadId,
    );
  }
  if (route === GROUP_CLI_TASK_UPDATE) {
    const { callerThreadId, assigneeHandle, shortId, ...params } = body;
    let normalizedShortId: number | undefined;
    if (shortId !== undefined) {
      if (!Number.isSafeInteger(shortId) || (shortId as number) < 1) {
        throw invalid("shortId must be a positive integer");
      }
      normalizedShortId = shortId as number;
    }
    let normalizedHandle: string | undefined;
    if (assigneeHandle !== undefined) {
      const parsedHandle = groupMemberHandleSchema.safeParse(assigneeHandle);
      if (!parsedHandle.success) throw invalid("Invalid assigneeHandle");
      normalizedHandle = parsedHandle.data;
    }
    const hasTaskId = params.taskId !== undefined;
    if (hasTaskId === (normalizedShortId !== undefined)) {
      throw invalid("Provide exactly one of taskId or shortId");
    }
    const parsed = groupsUpdateTaskParamsSchema.safeParse({
      ...params,
      taskId: hasTaskId ? params.taskId : "00000000-0000-4000-8000-000000000000",
    });
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group task update parameters");
    }
    const { taskId: validatedTaskId, ...rest } = parsed.data;
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "task") : undefined;
    return api.updateTaskFromCli(
      {
        ...rest,
        ...(hasTaskId ? { taskId: validatedTaskId } : { shortId: normalizedShortId }),
        ...(normalizedHandle !== undefined ? { assigneeHandle: normalizedHandle } : {}),
      },
      agentThreadId,
    );
  }
  if (route === GROUP_CLI_TASK_DELETE) {
    const { callerThreadId, roomId, taskId, shortId } = body;
    const parsedRoomId = groupRoomIdSchema.safeParse(roomId);
    if (!parsedRoomId.success) throw invalid("Invalid roomId");
    const hasTaskId = taskId !== undefined;
    const hasShortId = shortId !== undefined;
    if (hasTaskId === hasShortId) {
      throw invalid("Provide exactly one of taskId or shortId");
    }
    let validatedTaskId: string | undefined;
    let validatedShortId: number | undefined;
    if (hasTaskId) {
      const parsedTaskId = groupTaskIdSchema.safeParse(taskId);
      if (!parsedTaskId.success) throw invalid("Invalid taskId");
      validatedTaskId = parsedTaskId.data;
    } else {
      if (!Number.isSafeInteger(shortId) || (shortId as number) < 1) {
        throw invalid("shortId must be a positive integer");
      }
      validatedShortId = shortId as number;
    }
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "task") : undefined;
    return api.deleteTaskFromCli(
      {
        roomId: parsedRoomId.data,
        ...(validatedTaskId !== undefined ? { taskId: validatedTaskId } : {}),
        ...(validatedShortId !== undefined ? { shortId: validatedShortId } : {}),
      },
      agentThreadId,
    );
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

function escapeTerminalText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, (ch) => {
    switch (ch) {
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\t":
        return "\\t";
      default:
        return `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
    }
  });
}

function formatTaskLine(task: GroupTask): string {
  const flags: string[] = [task.status];
  if (task.needsHuman) flags.push("NEEDS_HUMAN");
  const assignee = task.assigneeMemberId ? ` assignee=${task.assigneeMemberId}` : " unassigned";
  const seq = task.sourceMessageSeq !== undefined ? ` seq=#${task.sourceMessageSeq}` : "";
  const extras: string[] = [];
  if (task.detail) extras.push("detail");
  if (task.artifacts?.length) extras.push(`artifacts=${task.artifacts.length}`);
  const extraPart = extras.length > 0 ? ` ${extras.join(" ")}` : "";
  const title = escapeTerminalText(task.title);
  const note = task.progressNote ? ` — ${escapeTerminalText(task.progressNote)}` : "";
  return `#${task.shortId} [${flags.join(", ")}] ${title} (${task.taskId}${assignee}${seq}${extraPart})${note}`;
}

function parseTaskArtifactsOption(rawValues: readonly string[]): GroupTaskArtifact[] {
  if (rawValues.length > GROUP_TASK_MAX_ARTIFACTS) {
    throw invalid(`--artifact may be passed at most ${GROUP_TASK_MAX_ARTIFACTS} times`);
  }
  return rawValues.map((raw) => {
    const pipeIndex = raw.indexOf("|");
    let label: string | undefined;
    let filePath: string;
    if (pipeIndex > 0) {
      const candidateLabel = raw.slice(0, pipeIndex).trim();
      const candidatePath = raw.slice(pipeIndex + 1).trim();
      if (candidateLabel && candidatePath) {
        label = candidateLabel;
        filePath = candidatePath;
      } else {
        filePath = raw.trim();
      }
    } else {
      filePath = raw.trim();
    }
    if (!filePath) throw invalid("--artifact requires a non-empty file path");
    if (filePath.length > GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH) {
      throw invalid(
        `--artifact path must be at most ${GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH} characters`,
      );
    }
    if (label !== undefined && label.length > GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH) {
      throw invalid(
        `--artifact label must be at most ${GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH} characters`,
      );
    }
    return {
      path: filePath,
      ...(label !== undefined ? { label } : {}),
    };
  });
}

function formatTaskList(result: GroupsListTasksResult): string {
  const header = `roomId: ${result.roomId}\nboardVersion: ${result.boardVersion}\ntasks: ${result.tasks.length}\n---`;
  if (result.tasks.length === 0) return `${header}\n(empty)`;
  return `${header}\n${result.tasks.map(formatTaskLine).join("\n")}`;
}

function formatTaskMutation(
  verb: "Created" | "Updated",
  result: GroupsCreateTaskResult | GroupsUpdateTaskResult,
): string {
  return `${verb} ${formatTaskLine(result.task)} (boardVersion=${result.boardVersion})`;
}

function formatTaskDelete(result: GroupsDeleteTaskResult): string {
  return result.deleted
    ? `Deleted task in ${result.room.roomId} (boardVersion=${result.boardVersion})`
    : `Task not found in ${result.room.roomId} (boardVersion=${result.boardVersion})`;
}

function parseTaskSelector(raw: string): { taskId: string } | { shortId: number } {
  const trimmed = raw.trim();
  const shortMatch = /^#?([0-9]+)$/u.exec(trimmed);
  if (shortMatch?.[1]) {
    const value = Number(shortMatch[1]);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw invalid("--task requires a task UUID or positive #shortId");
    }
    return { shortId: value };
  }
  const parsed = groupTaskIdSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw invalid("--task requires a task UUID or positive #shortId");
  }
  return { taskId: parsed.data };
}

function parseTaskAssigneeOption(
  raw: string,
  allowNone: boolean,
): { assigneeMemberId: string | null } | { assigneeHandle: string } {
  const trimmed = raw.trim();
  if (allowNone && trimmed.toLowerCase() === "none") {
    return { assigneeMemberId: null };
  }
  if (trimmed.startsWith("@")) {
    const handle = groupMemberHandleSchema.safeParse(trimmed.slice(1).toLowerCase());
    if (!handle.success) throw invalid("--assignee requires @handle or member UUID");
    return { assigneeHandle: handle.data };
  }
  const id = groupMemberIdSchema.safeParse(trimmed);
  if (!id.success) {
    throw invalid(
      allowNone
        ? "--assignee requires @handle, member UUID, or none"
        : "--assignee requires @handle or member UUID",
    );
  }
  return { assigneeMemberId: id.data };
}

function parseBooleanFlag(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw invalid(`${name} must be true or false`);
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

  if (input.command === "memory") {
    const [subcommand, ...subArgs] = input.arguments;
    if (subcommand !== "read" && subcommand !== "update") {
      throw invalid("Use group memory read or group memory update; see group memory --help");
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

  if (input.command === "task") {
    const [subcommand, ...subArgs] = input.arguments;
    if (
      subcommand !== "list" &&
      subcommand !== "add" &&
      subcommand !== "update" &&
      subcommand !== "delete"
    ) {
      throw invalid(
        "Use group task list, group task add, group task update or group task delete; see group task --help",
      );
    }
    const { positionals, options, repeated } = parseDelegationArguments(
      subArgs,
      subcommand === "add" || subcommand === "update" ? ["--artifact"] : [],
    );
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);

    if (subcommand === "list") {
      assertAllowedOptions(options, new Set());
      const result = groupsListTasksResultSchema.parse(
        await input.request(GROUP_CLI_TASK_LIST, {
          roomId: roomId.data,
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      return renderOutput(format, result, formatTaskList(result));
    }

    if (subcommand === "add") {
      assertAllowedOptions(
        options,
        new Set([
          "--title",
          "--status",
          "--assignee",
          "--needs-human",
          "--note",
          "--detail",
          "--detail-file",
          "--artifact",
          "--seq",
        ]),
      );
      const rawTitle = options.get("--title")?.trim();
      if (!rawTitle) throw invalid("group task add requires --title");
      if (rawTitle.length > GROUP_TASK_TITLE_MAX_LENGTH) {
        throw invalid(`--title must be at most ${GROUP_TASK_TITLE_MAX_LENGTH} characters`);
      }
      const rawStatus = options.get("--status");
      const status =
        rawStatus !== undefined ? groupTaskStatusSchema.safeParse(rawStatus) : undefined;
      if (status && !status.success) {
        throw invalid("--status must be todo, in_progress, blocked, done or cancelled");
      }
      const rawAssignee = options.get("--assignee");
      const assignee =
        rawAssignee !== undefined ? parseTaskAssigneeOption(rawAssignee, false) : undefined;
      const needsHuman = parseBooleanFlag(options.get("--needs-human"), "--needs-human");
      const rawNote = options.get("--note");
      if (rawNote !== undefined && rawNote.trim().length > GROUP_TASK_NOTE_MAX_LENGTH) {
        throw invalid(`--note must be at most ${GROUP_TASK_NOTE_MAX_LENGTH} characters`);
      }
      const rawDetail = await resolveCliTextInput(options, "--detail", input.stdin);
      if (rawDetail !== undefined && rawDetail.trim().length > GROUP_TASK_DETAIL_MAX_LENGTH) {
        throw invalid(`--detail must be at most ${GROUP_TASK_DETAIL_MAX_LENGTH} characters`);
      }
      const rawArtifacts = repeated.get("--artifact") ?? [];
      const artifacts =
        rawArtifacts.length > 0 ? parseTaskArtifactsOption(rawArtifacts) : undefined;
      const rawSeq = options.get("--seq");
      let sourceMessageSeq: number | undefined;
      if (rawSeq !== undefined) {
        const value = /^[0-9]+$/u.test(rawSeq) ? Number(rawSeq) : Number.NaN;
        if (!Number.isSafeInteger(value) || value < 1) {
          throw invalid("--seq must be a positive integer");
        }
        sourceMessageSeq = value;
      }
      const result = groupsCreateTaskResultSchema.parse(
        await input.request(GROUP_CLI_TASK_CREATE, {
          roomId: roomId.data,
          title: rawTitle,
          ...(status?.success ? { status: status.data } : {}),
          ...(assignee ?? {}),
          ...(needsHuman !== undefined ? { needsHuman } : {}),
          ...(rawNote !== undefined ? { progressNote: rawNote } : {}),
          ...(rawDetail !== undefined ? { detail: rawDetail } : {}),
          ...(artifacts !== undefined ? { artifacts } : {}),
          ...(sourceMessageSeq !== undefined ? { sourceMessageSeq } : {}),
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      return renderOutput(format, result, formatTaskMutation("Created", result));
    }

    if (subcommand === "update") {
      assertAllowedOptions(
        options,
        new Set([
          "--task",
          "--title",
          "--status",
          "--assignee",
          "--needs-human",
          "--note",
          "--clear-note",
          "--detail",
          "--detail-file",
          "--clear-detail",
          "--artifact",
          "--clear-artifacts",
          "--seq",
        ]),
      );
      const rawTask = options.get("--task");
      if (!rawTask) throw invalid("group task update requires --task");
      const selector = parseTaskSelector(rawTask);
      const clearNote = parseBooleanFlag(options.get("--clear-note"), "--clear-note") ?? false;
      if (clearNote && options.has("--note")) {
        throw invalid("--clear-note cannot be combined with --note");
      }
      const clearDetail =
        parseBooleanFlag(options.get("--clear-detail"), "--clear-detail") ?? false;
      if (clearDetail && (options.has("--detail") || options.has("--detail-file"))) {
        throw invalid("--clear-detail cannot be combined with --detail or --detail-file");
      }
      const clearArtifacts =
        parseBooleanFlag(options.get("--clear-artifacts"), "--clear-artifacts") ?? false;
      const rawArtifacts = repeated.get("--artifact") ?? [];
      if (clearArtifacts && rawArtifacts.length > 0) {
        throw invalid("--clear-artifacts cannot be combined with --artifact");
      }
      const rawTitle = options.get("--title");
      let title: string | undefined;
      if (rawTitle !== undefined) {
        title = rawTitle.trim();
        if (!title) throw invalid("--title must not be empty");
        if (title.length > GROUP_TASK_TITLE_MAX_LENGTH) {
          throw invalid(`--title must be at most ${GROUP_TASK_TITLE_MAX_LENGTH} characters`);
        }
      }
      const rawStatus = options.get("--status");
      const status =
        rawStatus !== undefined ? groupTaskStatusSchema.safeParse(rawStatus) : undefined;
      if (status && !status.success) {
        throw invalid("--status must be todo, in_progress, blocked, done or cancelled");
      }
      const rawAssignee = options.get("--assignee");
      const assignee =
        rawAssignee !== undefined ? parseTaskAssigneeOption(rawAssignee, true) : undefined;
      const needsHuman = parseBooleanFlag(options.get("--needs-human"), "--needs-human");
      const rawNote = options.get("--note");
      if (rawNote !== undefined && rawNote.trim().length > GROUP_TASK_NOTE_MAX_LENGTH) {
        throw invalid(`--note must be at most ${GROUP_TASK_NOTE_MAX_LENGTH} characters`);
      }
      const rawDetail = clearDetail
        ? undefined
        : await resolveCliTextInput(options, "--detail", input.stdin);
      if (rawDetail !== undefined && rawDetail.trim().length > GROUP_TASK_DETAIL_MAX_LENGTH) {
        throw invalid(`--detail must be at most ${GROUP_TASK_DETAIL_MAX_LENGTH} characters`);
      }
      const artifacts =
        rawArtifacts.length > 0 ? parseTaskArtifactsOption(rawArtifacts) : undefined;
      const rawSeq = options.get("--seq");
      let sourceMessageSeq: number | null | undefined;
      if (rawSeq !== undefined) {
        if (rawSeq.trim().toLowerCase() === "none") {
          sourceMessageSeq = null;
        } else {
          const value = /^[0-9]+$/u.test(rawSeq) ? Number(rawSeq) : Number.NaN;
          if (!Number.isSafeInteger(value) || value < 1) {
            throw invalid("--seq must be a positive integer or none");
          }
          sourceMessageSeq = value;
        }
      }
      const hasMutation =
        title !== undefined ||
        status !== undefined ||
        assignee !== undefined ||
        needsHuman !== undefined ||
        clearNote ||
        rawNote !== undefined ||
        clearDetail ||
        rawDetail !== undefined ||
        clearArtifacts ||
        artifacts !== undefined ||
        sourceMessageSeq !== undefined;
      if (!hasMutation) {
        throw invalid("group task update requires at least one field to update");
      }
      const result = groupsUpdateTaskResultSchema.parse(
        await input.request(GROUP_CLI_TASK_UPDATE, {
          roomId: roomId.data,
          ...selector,
          ...(title !== undefined ? { title } : {}),
          ...(status?.success ? { status: status.data } : {}),
          ...(assignee ?? {}),
          ...(needsHuman !== undefined ? { needsHuman } : {}),
          ...(clearNote
            ? { progressNote: null }
            : rawNote !== undefined
              ? { progressNote: rawNote }
              : {}),
          ...(clearDetail
            ? { detail: null }
            : rawDetail !== undefined
              ? { detail: rawDetail }
              : {}),
          ...(clearArtifacts ? { artifacts: null } : artifacts !== undefined ? { artifacts } : {}),
          ...(sourceMessageSeq !== undefined ? { sourceMessageSeq } : {}),
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      return renderOutput(format, result, formatTaskMutation("Updated", result));
    }

    assertAllowedOptions(options, new Set(["--task"]));
    const rawTask = options.get("--task");
    if (!rawTask) throw invalid("group task delete requires --task");
    const selector = parseTaskSelector(rawTask);
    const result = groupsDeleteTaskResultSchema.parse(
      await input.request(GROUP_CLI_TASK_DELETE, {
        roomId: roomId.data,
        ...selector,
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, formatTaskDelete(result));
  }

  const post = input.command === "post";
  if (!post && input.command !== "read")
    throw invalid(
      "Use group list, group read, group post, group member rebind, group memory or group task; see group --help",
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
