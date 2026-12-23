import type { JsonObject, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import { SCHEDULES_CHANGED_EVENT, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { codexApproveForMeSettings } from "./codex-runtime/native-permission-presets.js";
import type { ClientChannelEvents } from "./client-channel-events.js";
import type {
  ThreadMailInput,
  ThreadSendMailboxResult,
  ThreadSendResult,
} from "./delegation-types.js";
import { rpcEnvelope } from "./desktop-rpc.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { GroupRoomHost } from "./group-room-host.js";
import type { HarnessDelegationCoordinator } from "./harness-delegation-coordinator.js";
import { ScheduleEngine } from "./schedule-engine.js";
import type { ScheduleCliApi } from "./schedule-cli.js";

const CODEX_APPROVE_FOR_ME_MODE = "codex-approve-for-me";

export function officialDelegationPermissionSettings(permissionModeId: string | undefined) {
  return permissionModeId === CODEX_APPROVE_FOR_ME_MODE
    ? codexApproveForMeSettings
    : permissionModeId
      ? { permissions: permissionModeId }
      : { approvalPolicy: "never", sandbox: "danger-full-access" };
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
