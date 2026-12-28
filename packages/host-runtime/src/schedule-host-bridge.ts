import { stat } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import { SCHEDULES_CHANGED_EVENT, hostThreadIdSchema } from "@codexhost/shared-contracts";
import {
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  canUseCodexApprovalPolicy,
  isApprovalPolicyRejectionError,
  nativePermissionSettingsForMode,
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

export function officialDelegationPermissionSettings(
  permissionModeId: string | undefined,
  options?: { readonly allowNeverApproval?: boolean },
): JsonObject {
  return permissionModeId
    ? nativePermissionSettingsForMode(permissionModeId, options)
    : { approvalPolicy: "never", sandbox: "danger-full-access" };
}

export async function startOfficialDelegationThread(
  requestOfficial: (method: string, params: JsonObject) => Promise<JsonObject>,
  baseParams: JsonObject,
  permissionModeId: string | undefined,
): Promise<JsonObject> {
  let allowNeverApproval = true;
  if (permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE) {
    const requirements = await requestOfficial("configRequirements/read", {}).catch(
      () => undefined,
    );
    allowNeverApproval = canUseCodexApprovalPolicy(requirements?.result, "never");
  }
  const permissionSettings = officialDelegationPermissionSettings(permissionModeId, {
    allowNeverApproval,
  });
  const started = await requestOfficial("thread/start", {
    ...baseParams,
    ...permissionSettings,
  });
  if (
    permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE &&
    permissionSettings.approvalPolicy === "never" &&
    isJsonRecord(started.error) &&
    isApprovalPolicyRejectionError(started.error)
  ) {
    return requestOfficial("thread/start", {
      ...baseParams,
      permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
    });
  }
  return started;
}

const OFFICIAL_WRITER_CONFLICT_RE =
  /^thread \S+ already has (?:an active writer|a live local writer)$/iu;

function isJsonRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Issue `thread/resume` with `excludeTurns: true` to ensure this Host is subscribed before send.
 * Annotates cross-process Codex writer conflicts with an actionable remediation message.
 */
export async function ensureOfficialThreadSubscribedForSend(input: {
  readonly threadId: string;
  readonly resumeThread: () => Promise<JsonObject>;
}): Promise<JsonObject> {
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
  readonly sharedSchedules?: ScheduleEngine | undefined;
  readonly repository: ExternalThreadRepository;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly groups: GroupRoomHost;
  readonly waitForPlugins: () => Promise<void>;
  readonly mailDirectThread?: (
    input: ThreadMailInput,
  ) => Promise<ThreadSendResult | ThreadSendMailboxResult>;
  readonly isThreadWaiting: (threadId: string) => boolean;
  readonly clientEvents: ClientChannelEvents;
  readonly writeNotification: (message: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}

export interface HostScheduleBinding {
  readonly engine: ScheduleEngine;
  readonly owns: boolean;
  readonly close: () => void;
}

export function createHostScheduleEngine(
  input: CreateHostScheduleEngineInput,
): HostScheduleBinding {
  const emitChanged = (scheduleId?: string) => {
    input.clientEvents.schedulesChanged(scheduleId);
    void input
      .writeNotification({
        method: SCHEDULES_CHANGED_EVENT,
        params: scheduleId !== undefined ? { scheduleId } : {},
      })
      .catch(input.diagnose);
  };
  if (input.sharedSchedules) {
    const unsubscribe = input.sharedSchedules.subscribeChanged(emitChanged);
    return {
      engine: input.sharedSchedules,
      owns: false,
      close: unsubscribe,
    };
  }
  const engine = new ScheduleEngine({
    store: input.repository,
    sendDirectThread: ({ threadId, message }) =>
      input.waitForPlugins().then(() => input.delegationCoordinator.send({ threadId, message })),
    ...(input.mailDirectThread
      ? {
          mailDirectThread: (mailInput) =>
            input.waitForPlugins().then(() => input.mailDirectThread!(mailInput)),
        }
      : {}),
    startNewThread: (startInput) =>
      input.waitForPlugins().then(() => input.delegationCoordinator.start(startInput)),
    readThread: (readInput) =>
      input.waitForPlugins().then(() => input.delegationCoordinator.read(readInput)),
    postGroupMessage: (groupInput) =>
      input.waitForPlugins().then(() => input.groups.postScheduledMessage(groupInput)),
    validateCwd: validateScheduleWorkingDirectory,
    isThreadWaiting: input.isThreadWaiting,
    changed: emitChanged,
    diagnose: input.diagnose,
  });
  return {
    engine,
    owns: true,
    close: () => engine.close(),
  };
}

export function createHostScheduleCliApi(input: {
  readonly schedules: ScheduleEngine;
  readonly groups: GroupRoomHost;
  readonly repository: ExternalThreadRepository;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly activeNativeThreadIds: () => readonly string[];
  readonly isScheduleOriginatedTurn?: (threadId: string) => boolean;
}): ScheduleCliApi {
  return {
    engine: input.schedules,
    isScheduleOriginatedTurn: (threadId) =>
      input.isScheduleOriginatedTurn
        ? input.isScheduleOriginatedTurn(threadId)
        : input.schedules.isScheduleOriginatedTurn(threadId) ||
          input.groups.isScheduleOriginatedTurn(threadId),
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
