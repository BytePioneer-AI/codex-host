import { stat } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import { SCHEDULES_CHANGED_EVENT, hostThreadIdSchema } from "@codexhost/shared-contracts";
import {
  CODEX_APPROVE_FOR_ME_MODE,
  codexApproveForMeSettings,
} from "./codex-runtime/native-permission-presets.js";
import type { ClientChannelEvents } from "./client-channel-events.js";
import {
  DelegationControlError,
  type ThreadMailInput,
  type ThreadSendMailboxResult,
  type ThreadSendResult,
} from "./delegation-types.js";
import { rpcEnvelope } from "./desktop-rpc.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { GroupRoomHost } from "./group-room-host.js";
import type { HarnessDelegationCoordinator } from "./harness-delegation-coordinator.js";
import { ScheduleEngine } from "./schedule-engine.js";
import type { ScheduleCliApi } from "./schedule-cli.js";

export function officialDelegationPermissionSettings(permissionModeId: string | undefined) {
  return permissionModeId === CODEX_APPROVE_FOR_ME_MODE
    ? codexApproveForMeSettings
    : permissionModeId
      ? { permissions: permissionModeId }
      : { approvalPolicy: "never", sandbox: "danger-full-access" };
}

const OFFICIAL_WRITER_CONFLICT_RE =
  /^thread \S+ already has (?:an active writer|a live local writer)$/iu;

function isJsonRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reuse an already-subscribed loaded official Thread or issue `thread/resume` with `excludeTurns: true`.
 * Annotates cross-process Codex writer conflicts with an actionable remediation message.
 */
export async function ensureOfficialThreadSubscribedForSend(input: {
  readonly threadId: string;
  readonly currentThread: JsonObject | null;
  readonly knowsThread: boolean;
  readonly resumeThread: () => Promise<JsonObject>;
}): Promise<JsonObject> {
  const currentStatus =
    input.currentThread && isJsonRecord(input.currentThread.status)
      ? input.currentThread.status.type
      : undefined;
  if (
    input.knowsThread &&
    input.currentThread !== null &&
    currentStatus !== undefined &&
    currentStatus !== "notLoaded"
  ) {
    return input.currentThread;
  }
  const resumed = await input.resumeThread();
  if (isJsonRecord(resumed.error) || !isJsonRecord(resumed.result)) {
    const rawMessage =
      isJsonRecord(resumed.error) && typeof resumed.error.message === "string"
        ? resumed.error.message
        : "Official Thread resume failed";
    const writerConflict = OFFICIAL_WRITER_CONFLICT_RE.test(rawMessage);
    throw new DelegationControlError(
      "DELEGATION_FAILED",
      writerConflict
        ? `${rawMessage}. Close this Thread in the other client or process before retrying.`
        : rawMessage,
      { notStarted: true, ...(writerConflict ? { writerConflict: true } : {}) },
    );
  }
  const resumedThread = isJsonRecord(resumed.result.thread) ? resumed.result.thread : null;
  if (!resumedThread || resumedThread.id !== input.threadId) {
    throw new DelegationControlError(
      "DELEGATION_FAILED",
      "Official Thread resume did not return the requested Thread",
      { notStarted: true },
    );
  }
  return resumedThread;
}

export async function validateScheduleWorkingDirectory(cwd: string): Promise<void> {
  const resolved = path.resolve(cwd);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      `Working directory does not exist or is unavailable: ${cwd}`,
    );
  }
  if (!info.isDirectory()) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      `Working directory is not a directory: ${cwd}`,
    );
  }
}

export async function dispatchProxiedOrLocalControlRequest(
  request: JsonRpcRequest,
  proxy:
    | {
        request(
          method: string,
          params: JsonObject,
        ): Promise<{
          result?: JsonValue;
          error?: { code: number; message: string; data?: JsonValue };
        }>;
      }
    | undefined,
  requestParams: (request: JsonRpcRequest) => JsonObject,
  handleLocal: (request: JsonRpcRequest) => Promise<JsonObject>,
  writeJson: (value: JsonObject) => Promise<void>,
): Promise<void> {
  if (!proxy) {
    await writeJson(await handleLocal(request));
    return;
  }
  const forwarded = await proxy.request(request.method, requestParams(request));
  await writeJson(
    rpcEnvelope(
      request,
      forwarded.error === undefined
        ? { result: forwarded.result ?? null }
        : { error: forwarded.error },
    ),
  );
}

export interface CreateHostScheduleEngineInput {
  readonly repository: ExternalThreadRepository;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly groups: GroupRoomHost;
  readonly mailDirectThread?: (
    input: ThreadMailInput,
  ) => Promise<ThreadSendResult | ThreadSendMailboxResult>;
  readonly isThreadWaiting: (threadId: string) => boolean;
  readonly clientEvents: ClientChannelEvents;
  readonly writeNotification: (message: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}

export function createHostScheduleEngine(input: CreateHostScheduleEngineInput): ScheduleEngine {
  return new ScheduleEngine({
    store: input.repository,
    sendDirectThread: ({ threadId, message }) =>
      input.delegationCoordinator.send({ threadId, message }),
    ...(input.mailDirectThread ? { mailDirectThread: input.mailDirectThread } : {}),
    startNewThread: (startInput) => input.delegationCoordinator.start(startInput),
    readThread: (readInput) => input.delegationCoordinator.read(readInput),
    postGroupMessage: (groupInput) => input.groups.postScheduledMessage(groupInput),
    validateCwd: validateScheduleWorkingDirectory,
    isThreadWaiting: input.isThreadWaiting,
    changed: (scheduleId) => {
      input.clientEvents.schedulesChanged(scheduleId);
      void input
        .writeNotification({
          method: SCHEDULES_CHANGED_EVENT,
          params: scheduleId !== undefined ? { scheduleId } : {},
        })
        .catch(input.diagnose);
    },
    diagnose: input.diagnose,
  });
}

export function createHostGroupAndScheduleCliApis(input: {
  readonly schedules: ScheduleEngine;
  readonly groups: GroupRoomHost;
  readonly repository: ExternalThreadRepository;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly activeNativeThreadIds: () => readonly string[];
}) {
  return {
    groups: {
      listForThread: (threadId: string | undefined, callerThreadId: string | undefined) =>
        input.groups.listForThread(threadId, callerThreadId),
      read: (params: Parameters<GroupRoomHost["read"]>[0], callerThreadId: string | undefined) =>
        input.groups.read(params, callerThreadId),
      readMemoryFromCli: (
        params: Parameters<GroupRoomHost["readMemoryFromCli"]>[0],
        callerThreadId: string | undefined,
      ) => input.groups.readMemoryFromCli(params, callerThreadId),
      updateMemoryFromCli: (
        params: Parameters<GroupRoomHost["updateMemoryFromCli"]>[0],
        callerThreadId: string | undefined,
      ) => input.groups.updateMemoryFromCli(params, callerThreadId),
      postFromCli: (
        params: Parameters<GroupRoomHost["postFromCli"]>[0],
        handles: Parameters<GroupRoomHost["postFromCli"]>[1],
        threadId: Parameters<GroupRoomHost["postFromCli"]>[2],
      ) => input.groups.postFromCli(params, handles, threadId),
      rebindMemberFromCli: (params: Parameters<GroupRoomHost["rebindMemberFromCli"]>[0]) =>
        input.groups.rebindMemberFromCli(params),
      resetMemberFromCli: (
        params: Parameters<GroupRoomHost["resetMemberFromCli"]>[0],
        callerThreadId: string | undefined,
      ) => input.groups.resetMemberFromCli(params, callerThreadId),
      resetMembers: (params: Parameters<GroupRoomHost["resetMembers"]>[0]) =>
        input.groups.resetMembers(params),
      activeNativeThreadIds: input.activeNativeThreadIds,
    },
    schedules: createHostScheduleCliApi(input),
  };
}

export function createHostScheduleCliApi(input: {
  readonly schedules: ScheduleEngine;
  readonly groups: GroupRoomHost;
  readonly repository: ExternalThreadRepository;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly activeNativeThreadIds: () => readonly string[];
}): ScheduleCliApi {
  return {
    engine: input.schedules,
    isScheduleOriginatedTurn: (threadId) => input.schedules.isScheduleOriginatedTurn(threadId),
    activeNativeThreadIds: input.activeNativeThreadIds,
    listActiveGroupRoomsForThread: async (threadId) => {
      const { rooms } = await input.groups.listForThread(threadId, threadId);
      return rooms
        .filter((entry) => entry.member?.status === "active")
        .map((entry) => ({ roomId: entry.roomId, name: entry.title }));
    },
    getGroupRoom: async (roomId) => (await input.groups.get({ roomId, limit: 1 })).room,
    getThreadMeta: async (threadId) => {
      const parsed = hostThreadIdSchema.safeParse(threadId);
      if (parsed.success) {
        const stored = await input.repository.find(parsed.data);
        if (stored) {
          return {
            cwd: stored.cwd,
            title: stored.title,
            harnessId: stored.harnessId,
          };
        }
      }
      const snapshot = await input.delegationCoordinator
        .read({ threadId, view: "result" })
        .catch(() => null);
      if (!snapshot) return null;
      return {
        cwd: snapshot.cwd,
        title: snapshot.title,
        harnessId: snapshot.harnessId,
      };
    },
  };
}
