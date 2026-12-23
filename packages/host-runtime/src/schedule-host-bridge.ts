import type { JsonObject, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import { SCHEDULES_CHANGED_EVENT } from "@codexhost/shared-contracts";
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
