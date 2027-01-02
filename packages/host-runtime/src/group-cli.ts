import path from "node:path";
import type { Readable } from "node:stream";
import {
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MIN_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  MAX_GROUP_AGENT_HOPS,
  groupCliAddMemberParamsSchema,
  groupCliCreateParamsSchema,
  groupCliDeleteParamsSchema,
  groupCliDeleteResultSchema,
  groupCliListParamsSchema,
  groupCliListResultSchema,
  groupCliMemberInputSchema,
  groupCliRebindMemberParamsSchema,
  groupCliRemoveMemberParamsSchema,
  groupCliRemoveMemberResultSchema,
  groupCliResetMemberParamsSchema,
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupRoomIdSchema,
  groupTaskCommandSchema,
  groupUnmentionedPolicySchema,
  groupsAddMemberResultSchema,
  groupsCreateResultSchema,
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
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  roleModelSchema,
  roleSlugSchema,
  type GroupCliDeleteResult,
  type GroupCliListEntry,
  type GroupCliMemberInput,
  type GroupCliRemoveMemberResult,
  type GroupMessage,
  type GroupsAddMemberResult,
  type GroupsCreateResult,
  type GroupsReadMemoryResult,
  type GroupsRebindMemberResult,
  type GroupsResetMemberResult,
  type GroupsResetMembersResult,
  type GroupsUpdateMemoryResult,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments, parseDelegationTurnRange } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { fields as textFields } from "./delegation-cli-text.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import { LOCAL_CLI_CLIENT_NAME } from "./external-clients.js";
import type { GroupRoomHost } from "./group-room-host.js";
import type { DelegationControlRegistration } from "./delegation-types.js";

export const GROUP_CLI_LIST = "/v1/group/list";
export const GROUP_CLI_TASKS = "/v1/group/tasks";
export const GROUP_CLI_TASK_UPDATE = "/v1/group/task/update";
export const GROUP_CLI_CREATE = "/v1/group/create";
export const GROUP_CLI_DELETE = "/v1/group/delete";
export const GROUP_CLI_READ = "/v1/group/read";
export const GROUP_CLI_POST = "/v1/group/post";
export const GROUP_CLI_RESET = "/v1/group/reset";
export const GROUP_CLI_MEMBER_ADD = "/v1/group/member/add";
export const GROUP_CLI_MEMBER_REMOVE = "/v1/group/member/remove";
export const GROUP_CLI_MEMBER_REBIND = "/v1/group/member/rebind";
export const GROUP_CLI_MEMBER_RESET = "/v1/group/member/reset";
export const GROUP_CLI_MEMORY_READ = "/v1/group/memory/read";
export const GROUP_CLI_MEMORY_UPDATE = "/v1/group/memory/update";
export type GroupCliApi = Pick<
  GroupRoomHost,
  | "listForThread"
  | "createFromCli"
  | "addMemberFromCli"
  | "removeMemberFromCli"
  | "deleteFromCli"
  | "read"
  | "readMemoryFromCli"
  | "updateMemoryFromCli"
  | "postFromCli"
  | "rebindMemberFromCli"
  | "resetMemberFromCli"
  | "resetMembers"
> &
  Partial<Pick<GroupRoomHost, "tasksFromCli">> & {
    activeNativeThreadIds(): readonly string[];
  };

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

export function registeredGroupApi(
  registrations: ReadonlySet<DelegationControlRegistration>,
  preferred?: GroupCliApi,
): GroupCliApi | undefined {
  const groups =
    preferred ?? [...registrations].find((registration) => registration.groups)?.groups;
  if (!groups) return undefined;
  // A single room backend may serve several Desktop connections. Pending turns
  // are not an identity source, and the same live turn can be observed twice.
  return {
    ...groups,
    activeNativeThreadIds: () => {
      const ids = new Set<string>();
      for (const entry of registrations) {
        const live =
          entry.liveGroupNativeThreadIds?.() ?? entry.groups?.activeNativeThreadIds() ?? [];
        for (const id of live) ids.add(id);
      }
      return [...ids];
    },
  };
}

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

function resolveBestEffortAgentThreadId(
  api: Pick<GroupCliApi, "activeNativeThreadIds">,
  auth: Extract<DelegationCallerAuthContext, { kind: "agent" }>,
  callerThreadId: unknown,
): HostThreadId | undefined {
  let raw = auth.boundThreadId;
  if (!raw && typeof callerThreadId === "string") {
    const activeNative = api.activeNativeThreadIds();
    if (activeNative.length === 1 && activeNative[0] === callerThreadId) {
      raw = callerThreadId;
    }
  }
  if (!raw) return undefined;
  const parsed = hostThreadIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function resolveAgentThreadId(
  api: Pick<GroupCliApi, "activeNativeThreadIds">,
  auth: Extract<DelegationCallerAuthContext, { kind: "agent" }>,
  callerThreadId: unknown,
  action: "list" | "read" | "post" | "memoryRead" | "memoryUpdate",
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
              : "Multiple native Codex Threads are active; group memory requires an unambiguous Thread identity",
        { reason: "ambiguous_thread" },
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
            : "Group memory access from a managed session requires an active Thread identity",
      { reason: "unbound_thread" },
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
  if (route === GROUP_CLI_TASKS || route === GROUP_CLI_TASK_UPDATE) {
    const { callerThreadId, ...params } = body;
    const agent = auth?.kind === "agent" ? auth : undefined;
    const room = groupRoomIdSchema.safeParse(params.roomId);
    if (!room.success) throw invalid("Provide one Group Room UUID");
    const caller = agent ? resolveAgentThreadId(api, agent, callerThreadId, "read") : undefined;
    if (!api.tasksFromCli)
      throw new DelegationControlError("UNSUPPORTED", "当前 Host 不支持群任务");
    if (route === GROUP_CLI_TASKS) return api.tasksFromCli(room.data, caller);
    if (!auth || (auth.kind === "external-client" && auth.client === LOCAL_CLI_CLIENT_NAME))
      throw new DelegationControlError(
        "FORBIDDEN",
        "群任务更新需要已识别成员或显式 dispatch 客户端",
      );
    const command = groupTaskCommandSchema.safeParse(params);
    if (!command.success) throw invalid("无效的群任务更新，请查看 group task --help");
    return api.tasksFromCli(room.data, caller, command.data);
  }

  if (route === GROUP_CLI_LIST) {
    const { callerThreadId, ...list } = body;
    const parsed = groupCliListParamsSchema.safeParse(list);
    if (!parsed.success) throw invalid("Invalid group list parameters");
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "list") : undefined;
    return api.listForThread(parsed.data.threadId, agentThreadId);
  }
  if (route === GROUP_CLI_CREATE) {
    const { callerThreadId, ...params } = body;
    const parsed = groupCliCreateParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group create parameters");
    }
    const agentThreadId =
      auth?.kind === "agent"
        ? resolveBestEffortAgentThreadId(api, auth, callerThreadId)
        : undefined;
    return api.createFromCli(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_DELETE) {
    const { callerThreadId: _callerThreadId, ...params } = body;
    const parsed = groupCliDeleteParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group delete parameters");
    }
    return api.deleteFromCli(parsed.data);
  }
  if (route === GROUP_CLI_MEMBER_ADD) {
    const { callerThreadId: _callerThreadId, ...params } = body;
    const parsed = groupCliAddMemberParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member add parameters");
    }
    return api.addMemberFromCli(parsed.data);
  }
  if (route === GROUP_CLI_MEMBER_REMOVE) {
    const { callerThreadId: _callerThreadId, ...params } = body;
    const parsed = groupCliRemoveMemberParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member remove parameters");
    }
    return api.removeMemberFromCli(parsed.data);
  }
  if (route === GROUP_CLI_READ) {
    const { callerThreadId, ...readParams } = body;
    const parsed = groupsReadMessagesParamsSchema.safeParse(readParams);
    if (!parsed.success) throw invalid("Invalid group read parameters");
    const agentThreadId =
      auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId, "read") : undefined;
    return api.read(parsed.data, agentThreadId);
  }
  if (route === GROUP_CLI_MEMBER_REBIND) {
    const { callerThreadId: _callerThreadId, ...params } = body;
    const parsed = groupCliRebindMemberParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member rebind parameters");
    }
    return api.rebindMemberFromCli(parsed.data);
  }
  if (route === GROUP_CLI_MEMBER_RESET) {
    const { callerThreadId: _callerThreadId, ...params } = body;
    const parsed = groupCliResetMemberParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid group member reset parameters");
    }
    return api.resetMemberFromCli(parsed.data);
  }
  if (route === GROUP_CLI_RESET) {
    const { callerThreadId: _callerThreadId, ...params } = body;
    const parsed = groupsResetMembersParamsSchema.safeParse(params);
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
  if (auth?.kind === "external-client" && auth.client === LOCAL_CLI_CLIENT_NAME) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "Local CLI credentials cannot post group messages. Post as the human user in the UI, or register an explicit dispatch client for scripts and integrations. Managed sessions must keep CODEXHOST_RUNTIME_ENDPOINT, CODEXHOST_RUNTIME_TOKEN and CODEXHOST_THREAD_ID instead of clearing them.",
    );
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
  const sender = message.senderHandle
    ? `@${message.senderHandle}`
    : message.senderName || message.senderType;
  const privacy = message.visibleToMemberIds !== undefined ? " [private]" : "";
  return `[${message.seq}] ${sender} (${message.senderType})${privacy}: ${message.content}`;
}

function formatRoomEntry(entry: GroupCliListEntry): string {
  const base = `${entry.roomId} ${entry.title} (members=${entry.memberCount}, updatedAt=${entry.updatedAt})`;
  if (!entry.member) return base;
  const role = entry.member.roleName ? `, role=${entry.member.roleName}` : "";
  return `${base} -> @${entry.member.handle} [${entry.member.memberId}] (${entry.member.displayName}, ${entry.member.status}, ${entry.member.harnessId}${role})`;
}

function formatCreatedRoom(result: GroupsCreateResult): string {
  const { room } = result;
  const active = room.members.filter((m) => m.status !== "removed");
  const lines = [
    `Created group ${room.roomId} "${room.title}" (cwd=${room.defaultCwd}, members=${active.length}, memoryVersion=${room.memoryVersion})`,
    ...active.map((m) => {
      const role = m.roleSlug ? ` role=${m.roleSlug}` : "";
      const leader = room.leaderMemberId === m.memberId ? " [leader]" : "";
      return `  @${m.handle} [${m.memberId}] displayName=${m.displayName} harness=${m.harnessId} thread=${m.threadId}${role}${leader}`;
    }),
  ];
  return lines.join("\n");
}

function formatAddedMember(result: GroupsAddMemberResult): string {
  const { room, member } = result;
  const role = member.roleSlug ? `, role=${member.roleSlug}` : "";
  return `Added @${member.handle} [${member.memberId}] to ${room.roomId} (displayName=${member.displayName}, harness=${member.harnessId}, thread=${member.threadId}${role}, rosterVersion=${room.rosterVersion})`;
}

function formatRemovedMember(result: GroupCliRemoveMemberResult): string {
  const { room, member } = result;
  return `Removed @${member.handle} [${member.memberId}] from ${room.roomId} (displayName=${member.displayName}, thread=${member.threadId}, rosterVersion=${room.rosterVersion})`;
}

function formatDeletedRoom(result: GroupCliDeleteResult): string {
  if (!result.deleted) {
    return `Group ${result.roomId} was not found`;
  }
  const lines = [
    `Deleted group ${result.roomId} (archived=${result.archivedThreadIds.length}, discarded=${result.discardedThreadIds.length}, skipped=${result.skippedThreads.length}, failed=${result.failedThreads.length})`,
    ...result.archivedThreadIds.map((threadId) => `archived: ${threadId}`),
    ...result.discardedThreadIds.map((threadId) => `discarded: ${threadId}`),
    ...result.skippedThreads.map(
      (entry) => `skipped: ${entry.displayName} [${entry.threadId}]: ${entry.reason}`,
    ),
    ...result.failedThreads.map(
      (entry) => `failed: ${entry.displayName} [${entry.threadId}]: ${entry.message}`,
    ),
  ];
  return lines.join("\n");
}

function parseBooleanOption(
  options: ReadonlyMap<string, string>,
  name: string,
): boolean | undefined {
  const raw = options.get(name);
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw invalid(`${name} must be true or false`);
}

function parseBoundedIntOption(
  options: ReadonlyMap<string, string>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = options.get(name);
  if (raw === undefined) return undefined;
  const value = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseMemberHandleValue(raw: string, flagName: string): string {
  const stripped = raw.startsWith("@") ? raw.slice(1) : raw;
  const parsed = groupMemberHandleSchema.safeParse(stripped.toLowerCase());
  if (!parsed.success) {
    throw invalid(`${flagName} requires a valid handle (lowercase letters, digits, '-' or '_')`);
  }
  return parsed.data;
}

function parseMemberSpec(raw: string): GroupCliMemberInput {
  let spec = raw.trim();
  if (!spec) throw invalid("--member must not be empty");
  let handle: string | undefined;
  if (spec.startsWith("@")) {
    const eq = spec.indexOf("=");
    if (eq <= 1 || eq === spec.length - 1) {
      throw invalid("--member starting with @ must use @handle=<role|harness|existing:thread>");
    }
    handle = parseMemberHandleValue(spec.slice(1, eq), "--member handle");
    spec = spec.slice(eq + 1).trim();
  }
  if (spec.startsWith("codex://threads/")) {
    return {
      kind: "existing",
      threadId: normalizeGroupThreadId(spec),
      ...(handle !== undefined ? { handle } : {}),
    };
  }
  if (spec.startsWith("existing:") || spec.startsWith("thread:")) {
    const threadRef = spec.slice(spec.indexOf(":") + 1).trim();
    if (!threadRef) throw invalid("--member existing: requires a Thread identifier");
    return {
      kind: "existing",
      threadId: normalizeGroupThreadId(threadRef),
      ...(handle !== undefined ? { handle } : {}),
    };
  }
  let explicitKind: "role" | "harness" | undefined;
  if (spec.startsWith("role:")) {
    explicitKind = "role";
    spec = spec.slice("role:".length);
  } else if (spec.startsWith("harness:")) {
    explicitKind = "harness";
    spec = spec.slice("harness:".length);
  }
  const firstColon = spec.indexOf(":");
  const target = (firstColon === -1 ? spec : spec.slice(0, firstColon)).trim();
  if (!target) {
    throw invalid("--member requires a role slug, harness id, or existing:<threadId>");
  }
  let model: string | undefined;
  let thinkingOptionId: HarnessThinkingOptionId | undefined;
  if (firstColon !== -1) {
    const rest = spec.slice(firstColon + 1);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon === -1) {
      const candidateModel = rest.trim();
      if (!candidateModel) throw invalid("--member model must not be empty after ':'");
      model = candidateModel;
    } else {
      const candidateModel = rest.slice(0, lastColon).trim();
      const candidateThinking = rest.slice(lastColon + 1).trim();
      if (!candidateThinking) {
        throw invalid("--member thinking option must not be empty after ':'");
      }
      if (candidateModel) model = candidateModel;
      const parsedThinking = harnessThinkingOptionIdSchema.safeParse(candidateThinking);
      if (!parsedThinking.success) {
        throw invalid(`Invalid thinking option '${candidateThinking}' in --member`);
      }
      thinkingOptionId = parsedThinking.data;
    }
  }
  if (model !== undefined && !roleModelSchema.safeParse(model).success) {
    throw invalid(`Invalid model '${model}' in --member`);
  }
  const extras = {
    ...(handle !== undefined ? { handle } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
  };
  if (explicitKind === "role") {
    const slug = roleSlugSchema.safeParse(target);
    if (!slug.success) throw invalid(`Invalid role slug '${target}' in --member`);
    return { kind: "role", roleSlug: slug.data, ...extras };
  }
  if (explicitKind === "harness") {
    const harness = harnessIdSchema.safeParse(target);
    if (!harness.success) throw invalid(`Invalid harness id '${target}' in --member`);
    return { kind: "harness", harnessId: harness.data, ...extras };
  }
  return { kind: "auto", target, ...extras };
}

function parseMemberJson(raw: string): GroupCliMemberInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw invalid(
      `--member-json must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalid("--member-json must be a JSON object");
  }
  const candidate: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  if (candidate.kind === undefined) {
    const inferredKinds: Array<"role" | "harness" | "existing" | "auto"> = [];
    if (candidate.roleSlug !== undefined) inferredKinds.push("role");
    if (candidate.harnessId !== undefined) inferredKinds.push("harness");
    if (candidate.threadId !== undefined) inferredKinds.push("existing");
    if (candidate.target !== undefined) inferredKinds.push("auto");
    if (inferredKinds.length === 1) {
      candidate.kind = inferredKinds[0];
    } else if (inferredKinds.length > 1) {
      throw invalid(
        "--member-json specifies multiple member identity fields; set kind explicitly or provide only one of roleSlug, harnessId, threadId, or target",
      );
    } else {
      throw invalid(
        "--member-json requires kind ('role', 'harness', 'existing', or 'auto') or one of roleSlug, harnessId, threadId, or target",
      );
    }
  }
  if (typeof candidate.handle === "string") {
    candidate.handle = parseMemberHandleValue(candidate.handle, "--member-json handle");
  }
  if (candidate.kind === "existing" && typeof candidate.threadId === "string") {
    candidate.threadId = normalizeGroupThreadId(candidate.threadId);
  }
  const validated = groupCliMemberInputSchema.safeParse(candidate);
  if (!validated.success) {
    throw invalid(validated.error.issues[0]?.message ?? "Invalid --member-json object");
  }
  return validated.data;
}

function resolveLocalMemberCwd(member: GroupCliMemberInput, baseCwd: string): GroupCliMemberInput {
  if (member.kind === "existing" || member.hostId !== undefined || member.cwd === undefined) {
    return member;
  }
  return {
    ...member,
    cwd: path.resolve(baseCwd, member.cwd),
  };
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
  cwd?: string | undefined;
  stdin: (Readable & { isTTY?: boolean }) | undefined;
  callerThreadId: string | undefined;
  request(route: string, body: Record<string, unknown>): Promise<unknown>;
}): Promise<string> {
  const baseCwd = input.cwd ?? process.cwd();

  if (input.command === "task") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const [roomId, action] = positionals;

    if (
      positionals.length > 2 ||
      !roomId ||
      (roomId !== undefined && !groupRoomIdSchema.safeParse(roomId).success)
    )
      throw invalid("需要有效的群 UUID");
    assertAllowedOptions(
      options,
      new Set(
        action !== undefined ? ["--from", "--expected-version", "--member", "--evidence"] : [],
      ),
    );
    const format = parseFormat(options);
    const params: Record<string, unknown> = { ...(roomId ? { roomId } : {}) };
    if (action !== undefined) {
      const member = options.get("--member");
      const update = groupTaskCommandSchema.safeParse({
        roomId,
        action,
        sourceSeq: parseBoundedIntOption(options, "--from", 1, Number.MAX_SAFE_INTEGER),
        expectedVersion: parseBoundedIntOption(
          options,
          "--expected-version",
          0,
          Number.MAX_SAFE_INTEGER,
        ),
        ...(member !== undefined ? { member: parseMemberHandleValue(member, "--member") } : {}),
        ...(options.has("--evidence")
          ? {
              evidenceSeq: parseBoundedIntOption(options, "--evidence", 1, Number.MAX_SAFE_INTEGER),
            }
          : {}),
      });
      if (!update.success)
        throw invalid("请检查任务动作、来源消息、版本号和参数，参见 group task --help");
      Object.assign(params, update.data);
    }
    if (input.callerThreadId) params.callerThreadId = input.callerThreadId;
    const result = await input.request(
      action !== undefined ? GROUP_CLI_TASK_UPDATE : GROUP_CLI_TASKS,
      params,
    );
    return renderOutput(format, result, format === "text" ? textFields(result).join("\n") : "");
  }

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

  if (input.command === "create") {
    const { positionals, options, repeatedEntries } = parseDelegationArguments(input.arguments, [
      "--member",
      "--member-json",
      "--thread",
    ]);
    if (positionals.length > 0) throw invalid("group create accepts no positional arguments");
    const format = parseFormat(options);
    assertAllowedOptions(
      options,
      new Set([
        "--name",
        "--title",
        "--cwd",
        "--member",
        "--member-json",
        "--thread",
        "--description",
        "--memory",
        "--memory-file",
        "--leader",
        "--unmentioned-policy",
        "--allow-agent-mentions",
        "--max-agent-hops",
        "--memory-max-bytes",
      ]),
    );
    if (options.has("--name") && options.has("--title")) {
      throw invalid("--name and --title are mutually exclusive");
    }
    const rawTitle = options.get("--name") ?? options.get("--title");
    if (rawTitle !== undefined && !rawTitle.trim()) {
      throw invalid("--name must be a non-empty string");
    }
    const title = rawTitle?.trim();
    const rawCwd = options.get("--cwd");
    if (rawCwd !== undefined && !rawCwd.trim()) {
      throw invalid("--cwd must be a non-empty path");
    }
    const defaultCwd = rawCwd !== undefined ? path.resolve(baseCwd, rawCwd) : undefined;
    const members: GroupCliMemberInput[] = [];
    for (const entry of repeatedEntries) {
      if (entry.name === "--member") {
        members.push(parseMemberSpec(entry.value));
      } else if (entry.name === "--member-json") {
        members.push(resolveLocalMemberCwd(parseMemberJson(entry.value), baseCwd));
      } else if (entry.name === "--thread") {
        members.push({
          kind: "existing",
          threadId: normalizeGroupThreadId(entry.value),
        });
      }
    }
    if (members.length === 0) {
      throw invalid("group create requires at least one --member, --member-json, or --thread");
    }
    const rawDescription = options.get("--description");
    if (rawDescription !== undefined && !rawDescription.trim()) {
      throw invalid("--description must be a non-empty string");
    }
    const resolvedMemory = await resolveCliTextInput(options, "--memory", input.stdin);
    if (options.has("--memory") && !resolvedMemory?.trim()) {
      throw invalid("--memory must be a non-empty string");
    }
    const initialMemory =
      rawDescription && resolvedMemory
        ? `${rawDescription.trim()}\n\n${resolvedMemory}`
        : (resolvedMemory ?? rawDescription?.trim());
    if (
      initialMemory !== undefined &&
      groupUtf8ByteLength(initialMemory) > GROUP_MEMORY_HARD_MAX_BYTES
    ) {
      throw invalid(
        `Shared room memory must be at most ${GROUP_MEMORY_HARD_MAX_BYTES} UTF-8 bytes`,
      );
    }
    const rawPolicy = options.get("--unmentioned-policy");
    let unmentionedPolicy: "none" | "last_speaker" | "all" | undefined;
    if (rawPolicy !== undefined) {
      const parsedPolicy = groupUnmentionedPolicySchema.safeParse(rawPolicy);
      if (!parsedPolicy.success) {
        throw invalid("--unmentioned-policy must be none, last_speaker or all");
      }
      unmentionedPolicy = parsedPolicy.data;
    }
    const allowAgentMentions = parseBooleanOption(options, "--allow-agent-mentions");
    const maxAgentHops = parseBoundedIntOption(
      options,
      "--max-agent-hops",
      0,
      MAX_GROUP_AGENT_HOPS,
    );
    const memoryMaxBytes = parseBoundedIntOption(
      options,
      "--memory-max-bytes",
      GROUP_MEMORY_MIN_BYTES,
      GROUP_MEMORY_HARD_MAX_BYTES,
    );
    const rawLeader = options.get("--leader");
    let leaderMemberIndex: number | undefined;
    let leaderHandle: string | undefined;
    if (rawLeader !== undefined) {
      if (rawLeader.startsWith("@")) {
        leaderHandle = parseMemberHandleValue(rawLeader, "--leader");
      } else if (/^[0-9]+$/u.test(rawLeader)) {
        const index = Number(rawLeader);
        if (!Number.isSafeInteger(index) || index < 0 || index >= members.length) {
          throw invalid(`--leader index must be between 0 and ${members.length - 1}`);
        }
        leaderMemberIndex = index;
      } else {
        throw invalid("--leader requires @handle or a 0-based member index");
      }
    }
    const result = groupsCreateResultSchema.parse(
      await input.request(GROUP_CLI_CREATE, {
        ...(title !== undefined ? { title } : {}),
        ...(defaultCwd !== undefined ? { defaultCwd } : {}),
        ...(unmentionedPolicy !== undefined ? { unmentionedPolicy } : {}),
        ...(allowAgentMentions !== undefined ? { allowAgentMentions } : {}),
        ...(maxAgentHops !== undefined ? { maxAgentHops } : {}),
        ...(memoryMaxBytes !== undefined ? { memoryMaxBytes } : {}),
        ...(leaderMemberIndex !== undefined ? { leaderMemberIndex } : {}),
        ...(leaderHandle !== undefined ? { leaderHandle } : {}),
        ...(initialMemory !== undefined ? { initialMemory } : {}),
        members,
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    return renderOutput(format, result, formatCreatedRoom(result));
  }

  if (input.command === "delete") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--archive-threads"]));
    const archiveThreads = parseBooleanOption(options, "--archive-threads") ?? false;
    const result = groupCliDeleteResultSchema.parse(
      await input.request(GROUP_CLI_DELETE, {
        roomId: roomId.data,
        ...(archiveThreads ? { archiveThreads: true } : {}),
      }),
    );
    return renderOutput(format, result, formatDeletedRoom(result));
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
    if (
      subcommand !== "add" &&
      subcommand !== "remove" &&
      subcommand !== "rebind" &&
      subcommand !== "reset"
    ) {
      throw invalid(
        "Use group member add, group member remove, group member rebind or group member reset; see group member --help",
      );
    }
    const { positionals, options } = parseDelegationArguments(subArgs);
    const roomId = groupRoomIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
    const format = parseFormat(options);
    const rawMember = options.get("--member");
    if (subcommand === "add") {
      assertAllowedOptions(
        options,
        new Set([
          "--member",
          "--member-json",
          "--thread",
          "--handle",
          "--name",
          "--display-name",
          "--note",
          "--cwd",
          "--model",
          "--thinking",
          "--permission-mode",
          "--worktree",
          "--include-recent-history",
        ]),
      );
      const rawMemberJson = options.get("--member-json");
      const rawThread = options.get("--thread");
      const sourceCount =
        (rawMember !== undefined ? 1 : 0) +
        (rawMemberJson !== undefined ? 1 : 0) +
        (rawThread !== undefined ? 1 : 0);
      if (sourceCount !== 1) {
        throw invalid(
          "group member add requires exactly one of --member, --member-json, or --thread",
        );
      }
      let baseMember: GroupCliMemberInput =
        rawMember !== undefined
          ? parseMemberSpec(rawMember)
          : rawMemberJson !== undefined
            ? parseMemberJson(rawMemberJson)
            : { kind: "existing", threadId: normalizeGroupThreadId(rawThread!) };
      if (options.has("--name") && options.has("--display-name")) {
        throw invalid("--name and --display-name are mutually exclusive");
      }
      const rawHandle = options.get("--handle");
      const rawDisplayName = options.get("--name") ?? options.get("--display-name");
      if (rawDisplayName !== undefined && !rawDisplayName.trim()) {
        throw invalid("--name must be a non-empty string");
      }
      const note = options.get("--note");
      const rawCwd = options.get("--cwd");
      if (rawCwd !== undefined && !rawCwd.trim()) {
        throw invalid("--cwd must be a non-empty path");
      }
      const model = options.get("--model");
      const thinking = options.get("--thinking");
      const permissionMode = options.get("--permission-mode");
      const worktree = parseBooleanOption(options, "--worktree");
      const includeRecentHistory = parseBooleanOption(options, "--include-recent-history");
      if (baseMember.kind === "existing") {
        if (
          rawCwd !== undefined ||
          model !== undefined ||
          thinking !== undefined ||
          permissionMode !== undefined ||
          worktree !== undefined
        ) {
          throw invalid(
            "--cwd, --model, --thinking, --permission-mode and --worktree cannot be used with an existing Thread member",
          );
        }
        baseMember = {
          ...baseMember,
          ...(rawHandle !== undefined
            ? { handle: parseMemberHandleValue(rawHandle, "--handle") }
            : {}),
          ...(rawDisplayName !== undefined ? { displayName: rawDisplayName.trim() } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(includeRecentHistory !== undefined ? { includeRecentHistory } : {}),
        };
      } else {
        if (includeRecentHistory !== undefined) {
          throw invalid("--include-recent-history can only be used with an existing Thread member");
        }
        if (model !== undefined && !roleModelSchema.safeParse(model).success) {
          throw invalid(`Invalid --model '${model}'`);
        }
        let parsedThinking: HarnessThinkingOptionId | undefined;
        if (thinking !== undefined) {
          const check = harnessThinkingOptionIdSchema.safeParse(thinking);
          if (!check.success) throw invalid(`Invalid --thinking '${thinking}'`);
          parsedThinking = check.data;
        }
        let parsedPermissionMode: HarnessPermissionModeId | undefined;
        if (permissionMode !== undefined) {
          const check = harnessPermissionModeIdSchema.safeParse(permissionMode);
          if (!check.success) throw invalid(`Invalid --permission-mode '${permissionMode}'`);
          parsedPermissionMode = check.data;
        }
        const isRemoteMember = "hostId" in baseMember && baseMember.hostId !== undefined;
        const effectiveCwd = rawCwd !== undefined ? rawCwd : baseMember.cwd;
        baseMember = {
          ...baseMember,
          ...(rawHandle !== undefined
            ? { handle: parseMemberHandleValue(rawHandle, "--handle") }
            : {}),
          ...(rawDisplayName !== undefined ? { displayName: rawDisplayName.trim() } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(effectiveCwd !== undefined
            ? { cwd: isRemoteMember ? effectiveCwd : path.resolve(baseCwd, effectiveCwd) }
            : {}),
          ...(model !== undefined ? { model } : {}),
          ...(parsedThinking !== undefined ? { thinkingOptionId: parsedThinking } : {}),
          ...(parsedPermissionMode !== undefined ? { permissionModeId: parsedPermissionMode } : {}),
          ...(worktree !== undefined ? { worktree } : {}),
        };
      }
      const validated = groupCliMemberInputSchema.safeParse(baseMember);
      if (!validated.success) {
        throw invalid(validated.error.issues[0]?.message ?? "Invalid group member definition");
      }
      const result = groupsAddMemberResultSchema.parse(
        await input.request(GROUP_CLI_MEMBER_ADD, {
          roomId: roomId.data,
          member: validated.data,
        }),
      );
      return renderOutput(format, result, formatAddedMember(result));
    }
    if (subcommand === "remove") {
      assertAllowedOptions(options, new Set(["--member"]));
      if (!rawMember) throw invalid("group member remove requires --member");
      const result = groupCliRemoveMemberResultSchema.parse(
        await input.request(GROUP_CLI_MEMBER_REMOVE, {
          roomId: roomId.data,
          ...parseResetMemberTarget(rawMember),
        }),
      );
      return renderOutput(format, result, formatRemovedMember(result));
    }
    if (subcommand === "reset") {
      assertAllowedOptions(options, new Set(["--member"]));
      if (!rawMember) throw invalid("group member reset requires --member");
      const result = groupsResetMemberResultSchema.parse(
        await input.request(GROUP_CLI_MEMBER_RESET, {
          roomId: roomId.data,
          ...parseResetMemberTarget(rawMember),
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
      "Use group list, group create, group delete, group read, group post, group reset, group member add|remove|rebind|reset or group memory; see group --help",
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
        ? ["--to", "--notice", "--message", "--message-file", "--reply-to"]
        : ["--from", "--to", "--limit"],
    ),
  );

  if (post) {
    const rawNotice = options.get("--notice");
    if (rawNotice !== undefined && rawNotice !== "true" && rawNotice !== "false") {
      throw invalid("--notice must be true or false");
    }
    const notice = rawNotice === "true";
    const replyToSeq = parseBoundedIntOption(options, "--reply-to", 1, Number.MAX_SAFE_INTEGER);
    if (notice && replyToSeq) throw invalid("--notice 与 --reply-to 不能同时使用");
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
        ...(replyToSeq ? { replyToSeq } : {}),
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
    await input.request(GROUP_CLI_READ, {
      ...params.data,
      ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
    }),
  );
  return renderOutput(format, result, result.messages.map(formatMessage).join("\n"));
}
