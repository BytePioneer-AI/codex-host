import type { Readable } from "node:stream";
import {
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  GROUP_TASK_SUMMARY_MAX_LENGTH,
  GROUP_WAIT_DEFAULT_TIMEOUT_MS,
  GROUP_WAIT_MAX_TIMEOUT_MS,
  GROUP_WAIT_SLICE_MAX_MS,
  groupCliListParamsSchema,
  groupCliListResultSchema,
  groupCliRebindMemberParamsSchema,
  groupCliResetMemberParamsSchema,
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupRoomIdSchema,
  groupWaitUntilSchema,
  groupsDispatchParamsSchema,
  groupsDispatchResultSchema,
  groupsExplainParamsSchema,
  groupsExplainResultSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  groupsRebindMemberResultSchema,
  groupsResetMemberResultSchema,
  groupsStatusParamsSchema,
  groupsStatusResultSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateMemoryResultSchema,
  groupsWaitParamsSchema,
  groupsWaitResultSchema,
  groupUtf8ByteLength,
  hostThreadIdSchema,
  type GroupCliListEntry,
  type GroupDispatchRecord,
  type GroupMessage,
  type GroupWaitUntil,
  type GroupsDispatchResult,
  type GroupsExplainResult,
  type GroupsReadMemoryResult,
  type GroupsRebindMemberResult,
  type GroupsResetMemberResult,
  type GroupsStatusResult,
  type GroupsUpdateMemoryResult,
  type GroupsWaitResult,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments, parseDelegationTurnRange } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import { isTerminalDispatchStatus } from "./group-dispatch-queue.js";
import type { GroupRoomHost } from "./group-room-host.js";

export const GROUP_CLI_LIST = "/v1/group/list";
export const GROUP_CLI_READ = "/v1/group/read";
export const GROUP_CLI_POST = "/v1/group/post";
export const GROUP_CLI_MEMBER_REBIND = "/v1/group/member/rebind";
export const GROUP_CLI_MEMBER_RESET = "/v1/group/member/reset";
export const GROUP_CLI_DISPATCH = "/v1/group/dispatch";
export const GROUP_CLI_STATUS = "/v1/group/status";
export const GROUP_CLI_WAIT = "/v1/group/wait";
export const GROUP_CLI_EXPLAIN = "/v1/group/explain";
export const GROUP_CLI_MEMORY_READ = "/v1/group/memory/read";
export const GROUP_CLI_MEMORY_UPDATE = "/v1/group/memory/update";
export const GROUP_CLI_READ_ROUTES = [GROUP_CLI_STATUS, GROUP_CLI_WAIT, GROUP_CLI_EXPLAIN] as const;
export type GroupCliApi = Pick<
  GroupRoomHost,
  | "listForThread"
  | "read"
  | "readMemoryFromCli"
  | "updateMemoryFromCli"
  | "postFromCli"
  | "rebindMemberFromCli"
  | "resetMemberFromCli"
  | "dispatchFromCli"
  | "statusFromCli"
  | "waitFromCli"
  | "explainFromCli"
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
  action:
    | "list"
    | "post"
    | "memoryRead"
    | "memoryUpdate"
    | "reset"
    | "dispatch"
    | "status"
    | "wait"
    | "explain",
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
            : `Multiple native Codex Threads are active; group ${action} requires an unambiguous Thread identity`,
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
          : `Group ${action} access from a managed session requires an active Thread identity`,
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
  if (route === GROUP_CLI_MEMBER_RESET) {
    const { callerThreadId, ...params } = body;
    const parsed = groupCliResetMemberParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member reset parameters");
    }
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "reset") : undefined;
    return api.resetMemberFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_DISPATCH) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsDispatchParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group dispatch parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "dispatch")
        : undefined;
    return api.dispatchFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_STATUS) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsStatusParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group status parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "status")
        : undefined;
    return api.statusFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_WAIT) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsWaitParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group wait parameters");
    }
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "wait") : undefined;
    return api.waitFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_EXPLAIN) {
    const { callerThreadId, ...params } = body;
    const parsed = groupsExplainParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group explain parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveAgentThreadId(api, auth, callerThreadId, "explain")
        : undefined;
    return api.explainFromCli(parsed.data, agentThreadId);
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
  const modeSuffix = entry.mode === "workbench" ? ", mode=workbench" : "";
  const base = `${entry.roomId} ${entry.title} (members=${entry.memberCount}${modeSuffix}, updatedAt=${entry.updatedAt})`;
  if (!entry.member) return base;
  const role = entry.member.roleName ? `, role=${entry.member.roleName}` : "";
  return `${base} -> @${entry.member.handle} [${entry.member.memberId}] (${entry.member.displayName}, ${entry.member.status}, ${entry.member.harnessId}${role})`;
}

function formatRebind(result: GroupsRebindMemberResult): string {
  const { member, previousThreadId, awakened, room } = result;
  return `Rebound @${member.handle} [${member.memberId}] in ${room.roomId}: ${previousThreadId} -> ${member.threadId} (${member.harnessId}, rosterVersion=${room.rosterVersion}, lastDeliveredSeq=${member.lastDeliveredSeq}, awakened=${awakened})`;
}

function formatReset(result: GroupsResetMemberResult): string {
  const { member, previousThreadId, room } = result;
  return `Reset @${member.handle} [${member.memberId}] in ${room.roomId}: ${previousThreadId} -> ${member.threadId} (resetCount=${member.contextResetCount ?? 0})`;
}

function formatStatus(result: GroupsStatusResult): string {
  const lines = [
    `roomId: ${result.roomId}`,
    `title: ${result.title}`,
    `mode: ${result.mode}`,
    `relayPaused: ${result.relayPaused}  lastSeq: ${result.lastSeq}`,
    "---",
  ];
  for (const m of result.members) {
    const branch = m.worktree?.branch ? ` branch=${m.worktree.branch}` : "";
    const task = m.currentTask ? ` task="${m.currentTask}"` : "";
    const resets = m.contextResetCount ? ` resets=${m.contextResetCount}` : "";
    const activeDispatch = m.activeDispatchId ? ` dispatch=${m.activeDispatchId}` : "";
    const queued = m.queuedDispatchCount ? ` queued=${m.queuedDispatchCount}` : "";
    lines.push(
      `@${m.handle} [${m.runtimeState}] (${m.displayName}, ${m.harnessId}, thread=${m.threadId}, delivered=${m.lastDeliveredSeq}${branch}${resets}${activeDispatch}${queued})${task}`,
    );
  }
  if (result.activeDispatches && result.activeDispatches.length > 0) {
    lines.push("--- dispatches ---");
    for (const d of result.activeDispatches) {
      const dur = d.durationMs !== undefined ? ` durationMs=${d.durationMs}` : "";
      const summary = d.taskSummary ? ` "${d.taskSummary}"` : "";
      lines.push(`${d.dispatchId} -> @${d.targetHandle} [${d.status}]${dur}${summary}`);
    }
  }
  return lines.join("\n");
}

function formatWait(result: GroupsWaitResult): string {
  const target = result.member ? ` @${result.member.handle} [${result.member.runtimeState}]` : "";
  const dispatchPart = result.dispatchId ? ` dispatch=${result.dispatchId}` : "";
  const head = `roomId=${result.roomId}${dispatchPart}${target} reason=${result.reason} matched=${result.matched} timedOut=${result.timedOut} lastSeq=${result.lastSeq}`;
  if (result.completedDispatches && result.completedDispatches.length > 1) {
    const sections = result.completedDispatches.map((rec) => {
      const dur = rec.durationMs !== undefined ? ` (${rec.durationMs}ms)` : "";
      const body = rec.reply
        ? rec.reply.content
        : rec.error
          ? `[error] ${rec.error}`
          : "(no reply)";
      return `[${rec.dispatchId}] @${rec.targetHandle} (${rec.targetDisplayName}) [${rec.status}]${dur}:\n${body}`;
    });
    return `${head}\n---\n${sections.join("\n---\n")}`;
  }
  if (!result.latestMessage) {
    const single =
      result.completedDispatches?.length === 1 ? result.completedDispatches[0] : undefined;
    if (single?.error) {
      return `${head}\n---\n[error] ${single.error}`;
    }
    return head;
  }
  return `${head}\n---\n${formatMessage(result.latestMessage)}`;
}

function formatDispatch(result: GroupsDispatchResult): string {
  const reset = result.resetApplied ? " (fresh context)" : "";
  const queued = result.queued ? ` (queued #${result.queuePosition ?? 1})` : "";
  const head = `Dispatched ${result.dispatchId} [${result.message.seq}] to @${result.member.handle}${reset}${queued}: awakened=${result.awakenedMemberIds.includes(result.member.memberId)}`;
  if (!result.waitResult) return head;
  return `${head}\n${formatWait(result.waitResult)}`;
}

function formatExplain(result: GroupsExplainResult): string {
  const lines = [
    `roomId: ${result.roomId}  mode: ${result.mode}  relayPaused: ${result.relayPaused}  allowAgentMentions: ${result.allowAgentMentions}`,
    "---",
  ];
  if (result.decisions.length === 0) {
    lines.push("(no routing decisions recorded)");
    return lines.join("\n");
  }
  for (const d of result.decisions) {
    const seq = d.seq !== undefined ? `[#${d.seq}] ` : "";
    const who = d.displayName ?? d.memberId ?? "room";
    const detail = d.detail ? ` — ${d.detail}` : "";
    lines.push(`${d.timestamp} ${seq}${who}: ${d.action} (${d.reasonCode})${detail}`);
  }
  return lines.join("\n");
}

function parseMemberSelector(
  raw: string,
  flagName: string,
): { memberId: string } | { memberHandle: string } {
  if (raw.startsWith("@")) {
    const handle = groupMemberHandleSchema.safeParse(raw.slice(1).toLowerCase());
    if (!handle.success) throw invalid(`${flagName} requires @handle or member UUID`);
    return { memberHandle: handle.data };
  }
  const id = groupMemberIdSchema.safeParse(raw);
  if (!id.success) throw invalid(`${flagName} requires @handle or member UUID`);
  return { memberId: id.data };
}

function parseTimeoutMsOption(options: ReadonlyMap<string, string>): number | undefined {
  const rawMs = options.get("--timeout-ms");
  const rawAlias = options.get("--timeout");
  if (rawMs !== undefined && rawAlias !== undefined) {
    throw invalid("Specify only one of --timeout-ms or --timeout");
  }
  const raw = rawMs ?? rawAlias;
  if (raw === undefined) return undefined;
  const value = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > GROUP_WAIT_MAX_TIMEOUT_MS) {
    throw invalid(`--timeout-ms must be an integer between 1 and ${GROUP_WAIT_MAX_TIMEOUT_MS}`);
  }
  return value;
}

function parseUntilOptions(rawValues: readonly string[] | undefined): GroupWaitUntil[] | undefined {
  if (!rawValues || rawValues.length === 0) return undefined;
  const out: GroupWaitUntil[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const parsed = groupWaitUntilSchema.safeParse(trimmed);
      if (!parsed.success) {
        throw invalid(`--until must be idle, blocked or message (got '${trimmed}')`);
      }
      if (!out.includes(parsed.data)) out.push(parsed.data);
    }
  }
  if (out.length === 0) throw invalid("--until must specify idle, blocked or message");
  return out;
}

async function waitGroupInSlices(
  request: (route: string, body: Record<string, unknown>) => Promise<unknown>,
  body: Record<string, unknown>,
  totalTimeoutMs: number,
): Promise<GroupsWaitResult> {
  const deadline = Date.now() + totalTimeoutMs;
  let nextBody = body;
  let cursorAfterSeq = typeof body.afterSeq === "number" ? body.afterSeq : undefined;
  const settledDispatches = new Map<string, GroupDispatchRecord>();
  const trackedOrder: string[] = [];

  const recordOrder = (id: string) => {
    if (!trackedOrder.includes(id)) trackedOrder.push(id);
  };

  const mergeBatchResult = (result: GroupsWaitResult): GroupsWaitResult => {
    if (settledDispatches.size === 0) return result;
    const mergedById = new Map<string, GroupDispatchRecord>(settledDispatches);
    for (const rec of result.completedDispatches ?? []) {
      recordOrder(rec.dispatchId);
      mergedById.set(rec.dispatchId, rec);
    }
    const merged: GroupDispatchRecord[] = [];
    for (const id of trackedOrder) {
      const rec = mergedById.get(id);
      if (rec) merged.push(rec);
    }
    if (result.timedOut || result.reason === "blocked" || result.reason === "room_deleted") {
      return {
        ...result,
        completedDispatches: merged,
      };
    }
    const anyCompleted = merged.some((rec) => rec.status === "completed");
    const latestReply = [...merged].reverse().find((rec) => rec.reply !== undefined)?.reply;
    if (anyCompleted) {
      return {
        ...result,
        matched: true,
        reason: "completed",
        ...(latestReply ? { latestMessage: latestReply } : {}),
        completedDispatches: merged,
      };
    }
    return {
      ...result,
      ...(latestReply ? { latestMessage: latestReply } : {}),
      completedDispatches: merged,
    };
  };

  while (true) {
    const remaining = Math.max(1, deadline - Date.now());
    const sliceTimeoutMs = Math.min(remaining, GROUP_WAIT_SLICE_MAX_MS);
    const result = groupsWaitResultSchema.parse(
      await request(GROUP_CLI_WAIT, {
        ...nextBody,
        ...(cursorAfterSeq !== undefined ? { afterSeq: cursorAfterSeq } : {}),
        timeoutMs: sliceTimeoutMs,
      }),
    );
    if (cursorAfterSeq === undefined && result.afterSeq !== undefined) {
      cursorAfterSeq = result.afterSeq;
    }
    if (!result.timedOut) return mergeBatchResult(result);
    if (
      (nextBody.all === true || Array.isArray(nextBody.dispatchIds)) &&
      result.completedDispatches !== undefined &&
      result.completedDispatches.length > 0
    ) {
      const pendingIds: string[] = [];
      for (const rec of result.completedDispatches) {
        recordOrder(rec.dispatchId);
        if (isTerminalDispatchStatus(rec.status)) {
          settledDispatches.set(rec.dispatchId, rec);
        } else {
          pendingIds.push(rec.dispatchId);
        }
      }
      if (pendingIds.length === 0) {
        const merged: GroupDispatchRecord[] = [];
        for (const id of trackedOrder) {
          const rec = settledDispatches.get(id);
          if (rec) merged.push(rec);
        }
        const anyCompleted = merged.some((rec) => rec.status === "completed");
        const latestReply = [...merged].reverse().find((rec) => rec.reply !== undefined)?.reply;
        const reason = anyCompleted
          ? "completed"
          : merged.some((rec) => rec.status === "failed")
            ? "failed"
            : merged.some((rec) => rec.status === "removed")
              ? "member_removed"
              : merged.some((rec) => rec.status === "rebound")
                ? "member_rebound"
                : "room_stopped";
        return {
          ...result,
          matched: anyCompleted,
          timedOut: false,
          reason,
          ...(latestReply ? { latestMessage: latestReply } : {}),
          completedDispatches: merged,
        };
      }
      const { all: _ignored, ...rest } = nextBody;
      nextBody = {
        ...rest,
        dispatchIds: pendingIds,
      };
    }
    if (Date.now() >= deadline) return mergeBatchResult(result);
  }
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
    if (subcommand === "reset") {
      const { positionals, options } = parseDelegationArguments(subArgs);
      const roomId = groupRoomIdSchema.safeParse(positionals[0]);
      if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
      const format = parseFormat(options);
      assertAllowedOptions(options, new Set(["--member"]));
      const rawMember = options.get("--member");
      if (!rawMember) throw invalid("group member reset requires --member");
      const memberTarget = parseMemberSelector(rawMember, "--member");
      const result = groupsResetMemberResultSchema.parse(
        await input.request(GROUP_CLI_MEMBER_RESET, {
          roomId: roomId.data,
          ...memberTarget,
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        }),
      );
      return renderOutput(format, result, formatReset(result));
    }
    if (subcommand !== "rebind") {
      throw invalid("Use group member rebind or group member reset; see group member --help");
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
    const memberTarget = parseMemberSelector(rawMember, "--member");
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

  if (input.command === "dispatch") {
    const { positionals, options, repeated } = parseDelegationArguments(input.arguments, [
      "--until",
    ]);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(
      options,
      new Set([
        "--to",
        "--message",
        "--message-file",
        "--task",
        "--fresh",
        "--keep-context",
        "--wait",
        "--until",
        "--timeout-ms",
        "--timeout",
      ]),
    );
    const rawTo = options.get("--to");
    if (!rawTo) throw invalid("group dispatch requires --to <@handle|memberId>");
    const memberTarget = parseMemberSelector(rawTo, "--to");
    const content = await resolveCliTextInput(options, "--message", input.stdin);
    if (!content?.trim()) throw invalid("group dispatch requires --message or --message-file");
    const taskSummary = options.get("--task")?.trim();
    if (taskSummary !== undefined && taskSummary.length > GROUP_TASK_SUMMARY_MAX_LENGTH) {
      throw invalid(`--task must be at most ${GROUP_TASK_SUMMARY_MAX_LENGTH} characters`);
    }
    const rawFresh = options.get("--fresh");
    if (rawFresh !== undefined && rawFresh !== "true" && rawFresh !== "false") {
      throw invalid("--fresh must be true or false");
    }
    const rawKeepContext = options.get("--keep-context");
    if (rawKeepContext !== undefined && rawKeepContext !== "true" && rawKeepContext !== "false") {
      throw invalid("--keep-context must be true or false");
    }
    if (rawFresh === "true" && rawKeepContext === "true") {
      throw invalid("Cannot combine --fresh and --keep-context");
    }
    const freshContext =
      rawKeepContext === "true" ? false : rawFresh !== undefined ? rawFresh === "true" : undefined;
    const rawWait = options.get("--wait");
    if (rawWait !== undefined && rawWait !== "true" && rawWait !== "false") {
      throw invalid("--wait must be true or false");
    }
    const shouldWait = rawWait === "true";
    const waitUntil = parseUntilOptions(repeated.get("--until"));
    const timeoutMs = parseTimeoutMsOption(options);
    if (!shouldWait && (waitUntil !== undefined || timeoutMs !== undefined)) {
      throw invalid("--until and --timeout-ms require --wait");
    }
    if (shouldWait && waitUntil?.includes("message")) {
      throw invalid(
        "--until message is not supported with group dispatch --wait (use idle or blocked)",
      );
    }
    const dispatched = groupsDispatchResultSchema.parse(
      await input.request(GROUP_CLI_DISPATCH, {
        roomId: roomId.data,
        ...memberTarget,
        content,
        ...(taskSummary ? { taskSummary } : {}),
        ...(freshContext !== undefined ? { freshContext } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    let finalResult: GroupsDispatchResult = dispatched;
    if (shouldWait) {
      const waitResult = await waitGroupInSlices(
        input.request,
        {
          roomId: roomId.data,
          dispatchId: dispatched.dispatchId,
          until: waitUntil ?? ["idle", "blocked"],
          afterSeq: dispatched.message.seq,
          ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        },
        timeoutMs ?? GROUP_WAIT_DEFAULT_TIMEOUT_MS,
      );
      finalResult = {
        ...dispatched,
        ...(waitResult.latestMessage ? { reply: waitResult.latestMessage } : {}),
        waitResult,
      };
    }
    return renderOutput(format, finalResult, formatDispatch(finalResult));
  }

  if (input.command === "status") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--member"]));
    const rawMember = options.get("--member");
    const memberTarget = rawMember ? parseMemberSelector(rawMember, "--member") : {};
    const result = groupsStatusResultSchema.parse(
      await input.request(GROUP_CLI_STATUS, {
        roomId: roomId.data,
        ...memberTarget,
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, formatStatus(result));
  }

  if (input.command === "wait") {
    const { positionals, options, repeated } = parseDelegationArguments(input.arguments, [
      "--until",
    ]);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(
      options,
      new Set([
        "--member",
        "--dispatch",
        "--all",
        "--until",
        "--after-seq",
        "--timeout-ms",
        "--timeout",
      ]),
    );
    const rawMember = options.get("--member");
    const memberTarget = rawMember ? parseMemberSelector(rawMember, "--member") : {};
    const rawDispatch = options.get("--dispatch");
    const dispatchId = rawDispatch !== undefined ? rawDispatch.trim() : undefined;
    if (rawDispatch !== undefined && !dispatchId) {
      throw invalid("--dispatch must not be blank");
    }
    const rawAll = options.get("--all");
    if (rawAll !== undefined && rawAll !== "true" && rawAll !== "false") {
      throw invalid("--all must be true or false");
    }
    const waitAll = rawAll === "true";
    if (waitAll && (rawMember !== undefined || dispatchId !== undefined)) {
      throw invalid("Cannot combine --all with --member or --dispatch");
    }
    if (dispatchId !== undefined && rawMember !== undefined) {
      throw invalid("Cannot combine --dispatch with --member");
    }
    const until = parseUntilOptions(repeated.get("--until"));
    if ((dispatchId !== undefined || waitAll) && until?.includes("message")) {
      throw invalid(
        "--until message cannot be combined with --dispatch or --all (use idle or blocked)",
      );
    }
    const rawAfterSeq = options.get("--after-seq");
    let afterSeq: number | undefined;
    if (rawAfterSeq !== undefined) {
      const parsedSeq = /^[0-9]+$/u.test(rawAfterSeq) ? Number(rawAfterSeq) : Number.NaN;
      if (!Number.isSafeInteger(parsedSeq) || parsedSeq < 0) {
        throw invalid("--after-seq must be a non-negative integer");
      }
      afterSeq = parsedSeq;
    }
    const timeoutMs = parseTimeoutMsOption(options) ?? GROUP_WAIT_DEFAULT_TIMEOUT_MS;
    const result = await waitGroupInSlices(
      input.request,
      {
        roomId: roomId.data,
        ...memberTarget,
        ...(dispatchId ? { dispatchId } : {}),
        ...(waitAll ? { all: true } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      },
      timeoutMs,
    );
    return renderOutput(format, result, formatWait(result));
  }

  if (input.command === "explain") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--seq", "--member", "--limit"]));
    const rawSeq = options.get("--seq");
    let seq: number | undefined;
    if (rawSeq !== undefined) {
      const parsedSeq = /^[0-9]+$/u.test(rawSeq) ? Number(rawSeq) : Number.NaN;
      if (!Number.isSafeInteger(parsedSeq) || parsedSeq < 1) {
        throw invalid("--seq must be a positive integer");
      }
      seq = parsedSeq;
    }
    const rawMember = options.get("--member");
    const memberTarget = rawMember ? parseMemberSelector(rawMember, "--member") : {};
    const rawLimit = options.get("--limit");
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsedLimit = /^[0-9]+$/u.test(rawLimit) ? Number(rawLimit) : Number.NaN;
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw invalid("--limit must be an integer between 1 and 100");
      }
      limit = parsedLimit;
    }
    const result = groupsExplainResultSchema.parse(
      await input.request(GROUP_CLI_EXPLAIN, {
        roomId: roomId.data,
        ...(seq !== undefined ? { seq } : {}),
        ...memberTarget,
        ...(limit !== undefined ? { limit } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, formatExplain(result));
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

  const post = input.command === "post";
  if (!post && input.command !== "read")
    throw invalid(
      "Use group list, group read, group post, group dispatch, group status, group wait, group explain, group member rebind|reset or group memory; see group --help",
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
