import { randomUUID } from "node:crypto";
import type { JsonObject, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import { hostThreadIdSchema, GROUPS_DELETE_METHOD } from "@codexhost/shared-contracts";
import { createDelegationGroupHandlers } from "./group-member-archive.js";
import type { GroupRoomStore } from "./group-room-host.js";
import type { GroupRoomHost } from "./group-room-host.js";
import type { ClientChannelEvents } from "./client-channel-events.js";
import type {
  ThreadMailInput,
  ThreadSendMailboxResult,
  ThreadSendResult,
} from "./delegation-types.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { GroupCliApi } from "./group-cli.js";
import type { HostRequestOrigin } from "./desktop-rpc.js";
import { handleGroupRoomRequest, type GroupRoomRpc } from "./group-room-requests.js";
import type { HarnessDelegationCoordinator } from "./harness-delegation-coordinator.js";
import type { ScheduleEngine } from "./schedule-engine.js";
import {
  createHostScheduleCliApi,
  createHostScheduleEngine,
  dispatchProxiedOrLocalControlRequest,
} from "./schedule-host-bridge.js";
import { handleScheduleRequest } from "./schedule-requests.js";
import {
  appendUiCardsDeveloperInstructions,
  withFirstTurnUiCardsInjectedText,
  type ExternalFirstTurnPromptRecord,
} from "./ui-cards-prompt.js";
import {
  createHostArtifactsService,
  handleArtifactsRequest,
  type ArtifactsService,
  type HostArtifactsBinding,
} from "./artifacts/index.js";
import { handleUiCardsRequest } from "./ui-cards-requests.js";
import {
  UiCardsService,
  type PostGroupCardMessageInput,
  type ResolvedGroupCardContext,
  type UiCardActiveTurnResolver,
  type UiCardsStoreLike,
} from "./ui-cards-service.js";

export {
  UiCardsService,
  appendUiCardsDeveloperInstructions,
  handleUiCardsRequest,
  withFirstTurnUiCardsInjectedText,
};
export type { ArtifactsService, HostArtifactsBinding };

function isDeletedGroupRoomRpcResponse(response: unknown): boolean {
  if (typeof response !== "object" || response === null || "error" in response) {
    return false;
  }
  const result = (response as { result?: unknown }).result;
  return (
    typeof result === "object" &&
    result !== null &&
    !Array.isArray(result) &&
    (result as { deleted?: unknown }).deleted === true
  );
}

export async function handleGroupRoomRequestWithUiCards(
  request: JsonRpcRequest,
  groups: GroupRoomRpc,
  uiCards: UiCardsService,
  diagnose: (error: unknown) => void,
  origin?: HostRequestOrigin,
) {
  if (
    request.method === GROUPS_DELETE_METHOD &&
    request.params &&
    typeof request.params === "object" &&
    !Array.isArray(request.params) &&
    typeof (request.params as Record<string, unknown>).roomId === "string"
  ) {
    const roomId = (request.params as Record<string, unknown>).roomId as string;
    const pendingSnapshot = await uiCards.listPendingForRoom(roomId).catch((error) => {
      diagnose(error);
      return [];
    });
    const response = await handleGroupRoomRequest(request, groups, origin);
    if (isDeletedGroupRoomRpcResponse(response)) {
      await uiCards.expireForRoom(roomId, pendingSnapshot).catch(diagnose);
    }
    return response;
  }
  return handleGroupRoomRequest(request, groups, origin);
}

export function wrapGroupCliApiForUiCards(
  api: GroupCliApi,
  uiCards: UiCardsService,
  diagnose: (error: unknown) => void,
): GroupCliApi {
  return {
    ...api,
    deleteFromCli: async (input) => {
      const pendingSnapshot = await uiCards.listPendingForRoom(input.roomId).catch((error) => {
        diagnose(error);
        return [];
      });
      const result = await api.deleteFromCli(input);
      if (result.deleted === true) {
        await uiCards.expireForRoom(input.roomId, pendingSnapshot).catch(diagnose);
      }
      return result;
    },
  };
}

export function isUiCardsStoreCapable(store: unknown): store is HostUiCardsStore {
  return (
    typeof store === "object" &&
    store !== null &&
    typeof (store as Record<string, unknown>).createUiCard === "function"
  );
}

const NOOP_UI_CARDS_STORE: UiCardsStoreLike = {
  createUiCard: () => Promise.reject(new Error("UI Cards store is unavailable")),
  updateUiCardScope: () => Promise.reject(new Error("UI Cards store is unavailable")),
  getUiCard: () => Promise.resolve(null),
  listUiCards: () => Promise.resolve([]),
  submitUiCard: () => Promise.reject(new Error("UI Cards store is unavailable")),
  dismissUiCard: () => Promise.reject(new Error("UI Cards store is unavailable")),
  expireUiCard: () => Promise.reject(new Error("UI Cards store is unavailable")),
  expireUiCardsByThread: () => Promise.resolve([]),
  expireUiCardsByRoom: () => Promise.resolve([]),
  markUiCardReceiptDelivered: () => Promise.reject(new Error("UI Cards store is unavailable")),
  saveUiCardAsset: () => Promise.reject(new Error("UI Cards store is unavailable")),
  readUiCardAsset: () => Promise.resolve(null),
};

export type HostUiCardsStore = UiCardsStoreLike &
  Pick<
    GroupRoomStore,
    "getGroupRoom" | "saveGroupRoom" | "appendGroupMessage" | "readGroupMessages"
  >;

export interface CreateHostUiCardsBindingInput {
  readonly sharedUiCards?: UiCardsService | undefined;
  readonly repository?: ExternalThreadRepository | undefined;
  readonly store: unknown;
  readonly groups: GroupRoomHost;
  readonly roomLocks: Map<string, Promise<unknown>>;
  readonly groupsChanged: (roomId: string) => void;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly waitForPlugins: () => Promise<void>;
  readonly mailDirectThread?:
    ((input: ThreadMailInput) => Promise<ThreadSendResult | ThreadSendMailboxResult>) | undefined;
  readonly resolveActiveTurnId?: UiCardActiveTurnResolver | undefined;
  readonly clientEvents: ClientChannelEvents;
  readonly diagnose: (error: unknown) => void;
}

export interface HostUiCardsBinding {
  readonly service: UiCardsService;
  readonly owns: boolean;
  readonly close: () => void;
  readonly expireArchived: (threadId: string) => Promise<void>;
  readonly observeOfficialArchived: (method: unknown, params: unknown) => void;
}

function withRoomLock<T>(
  locks: Map<string, Promise<unknown>>,
  roomId: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(roomId) ?? Promise.resolve();
  const next = previous.then(work, work);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(roomId, tail);
  void tail.finally(() => {
    if (locks.get(roomId) === tail) locks.delete(roomId);
  });
  return next;
}

export function createHostUiCardsService(input: CreateHostUiCardsBindingInput): HostUiCardsBinding {
  const emitChanged = (event: {
    readonly cardId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly roomId?: string | undefined;
  }) => {
    input.clientEvents.uiCardsChanged(event);
  };

  if (input.sharedUiCards) {
    const shared = input.sharedUiCards;
    const unsubscribeChanged = shared.subscribeChanged(emitChanged);
    const unsubscribeTurnResolver = input.resolveActiveTurnId
      ? shared.registerActiveTurnResolver(input.resolveActiveTurnId)
      : undefined;
    return {
      service: shared,
      owns: false,
      close: () => {
        unsubscribeTurnResolver?.();
        unsubscribeChanged();
      },
      expireArchived: (threadId) => expireArchivedThreadUiCards(shared, threadId, input.diagnose),
      observeOfficialArchived: (method, params) =>
        observeOfficialArchivedUiCards(method, params, shared, input.diagnose),
    };
  }

  const capableStore = isUiCardsStoreCapable(input.store) ? input.store : undefined;
  const service = new UiCardsService({
    store: capableStore ?? NOOP_UI_CARDS_STORE,
    changed: emitChanged,
    diagnose: input.diagnose,
    ...(input.resolveActiveTurnId ? { resolveActiveTurnId: input.resolveActiveTurnId } : {}),
    ...(input.repository
      ? {
          resolveFallbackTurnId: async (threadId) =>
            (await input.repository!.find(threadId))?.turnMappings.at(-1)?.hostTurnId,
        }
      : {}),
    resolveGroupContextForThread: async (
      threadId,
      explicitRoomId,
    ): Promise<ResolvedGroupCardContext | null> => {
      if (!capableStore) return null;
      if (explicitRoomId !== undefined) {
        const room = await capableStore.getGroupRoom(explicitRoomId);
        if (!room) return null;
        const member = room.members.find(
          (entry) => entry.status === "active" && entry.threadId === threadId,
        );
        if (!member) return null;
        return {
          roomId: room.roomId,
          senderMemberId: member.memberId,
          senderThreadId: threadId,
          senderName: member.displayName,
          senderHandle: member.handle,
        };
      }
      const { rooms } = await input.groups.listForThread(threadId, threadId);
      const active = rooms.filter((entry) => entry.member?.status === "active");
      if (active.length !== 1) return null;
      const matched = active[0]!;
      return {
        roomId: matched.roomId,
        ...(matched.member?.memberId !== undefined
          ? { senderMemberId: matched.member.memberId }
          : {}),
        senderThreadId: threadId,
        ...(matched.member?.displayName !== undefined
          ? { senderName: matched.member.displayName }
          : {}),
        ...(matched.member?.handle !== undefined ? { senderHandle: matched.member.handle } : {}),
      };
    },
    postGroupCardMessage: (msg: PostGroupCardMessageInput) =>
      withRoomLock(input.roomLocks, msg.roomId, async () => {
        if (!capableStore) throw new Error("UI Cards store is unavailable");
        const room = await capableStore.getGroupRoom(msg.roomId);
        if (!room) {
          throw new Error(`Group Room not found: ${msg.roomId}`);
        }
        const tail = (await capableStore.readGroupMessages(room.roomId, { limit: 1 })).messages[0];
        const seq = Math.max(room.lastSeq, tail?.seq ?? 0) + 1;
        await capableStore.appendGroupMessage({
          roomId: room.roomId,
          seq,
          messageId: randomUUID(),
          senderType: "agent",
          ...(msg.senderMemberId !== undefined ? { senderMemberId: msg.senderMemberId } : {}),
          ...(msg.senderHandle !== undefined ? { senderHandle: msg.senderHandle } : {}),
          ...(msg.senderName !== undefined ? { senderName: msg.senderName } : {}),
          ...(msg.senderThreadId !== undefined ? { senderThreadId: msg.senderThreadId } : {}),
          content: msg.content,
          mentionedMemberIds: [],
          hopCount: 0,
          uiCardId: msg.cardId,
          createdAt: new Date().toISOString(),
        });
        room.lastSeq = seq;
        await capableStore.saveGroupRoom(room);
        input.groupsChanged(room.roomId);
        return { seq };
      }),
    postGroupDecisionMessage: async ({ roomId, replyToSeq, targetMemberId, content }) => {
      await input.waitForPlugins();
      await input.groups.post({
        roomId,
        content,
        ...(replyToSeq !== undefined ? { replyToSeq } : {}),
        ...(targetMemberId !== undefined ? { targetMemberIds: [targetMemberId] } : {}),
      });
    },
    deliverThreadMailbox: async ({ threadId, message, dedupeKey }) => {
      await input.waitForPlugins();
      if (input.mailDirectThread) {
        await input.mailDirectThread({
          threadId,
          message,
          dedupeKey,
          directDelivery: true,
        });
        return;
      }
      await input.delegationCoordinator.send({ threadId, message });
    },
  });

  return {
    service,
    owns: true,
    close: () => service.close(),
    expireArchived: (threadId) => expireArchivedThreadUiCards(service, threadId, input.diagnose),
    observeOfficialArchived: (method, params) =>
      observeOfficialArchivedUiCards(method, params, service, input.diagnose),
  };
}

export function createHostAuxiliaryEngines(input: {
  readonly sharedSchedules?: ScheduleEngine | undefined;
  readonly sharedUiCards?: UiCardsService | undefined;
  readonly sharedArtifacts?: ArtifactsService | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly repository: ExternalThreadRepository;
  readonly store: unknown;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly groups: GroupRoomHost;
  readonly roomLocks: Map<string, Promise<unknown>>;
  readonly groupsChanged: (roomId: string) => void;
  readonly waitForPlugins: () => Promise<void>;
  readonly mailDirectThread?:
    ((input: ThreadMailInput) => Promise<ThreadSendResult | ThreadSendMailboxResult>) | undefined;
  readonly isThreadWaiting: (threadId: string) => boolean;
  readonly resolveActiveTurnId?: UiCardActiveTurnResolver | undefined;
  readonly resolveThreadCwd?:
    | ((threadId: string) => Promise<string | null | undefined> | string | null | undefined)
    | undefined;
  readonly clientEvents: ClientChannelEvents;
  readonly writeNotification: (message: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}) {
  const schedules = createHostScheduleEngine({
    sharedSchedules: input.sharedSchedules,
    repository: input.repository,
    delegationCoordinator: input.delegationCoordinator,
    groups: input.groups,
    waitForPlugins: input.waitForPlugins,
    ...(input.mailDirectThread ? { mailDirectThread: input.mailDirectThread } : {}),
    isThreadWaiting: input.isThreadWaiting,
    clientEvents: input.clientEvents,
    writeNotification: input.writeNotification,
    diagnose: input.diagnose,
  });
  const uiCards = createHostUiCardsService({
    sharedUiCards: input.sharedUiCards,
    repository: input.repository,
    store: input.store,
    groups: input.groups,
    roomLocks: input.roomLocks,
    groupsChanged: input.groupsChanged,
    delegationCoordinator: input.delegationCoordinator,
    waitForPlugins: input.waitForPlugins,
    ...(input.mailDirectThread ? { mailDirectThread: input.mailDirectThread } : {}),
    ...(input.resolveActiveTurnId ? { resolveActiveTurnId: input.resolveActiveTurnId } : {}),
    clientEvents: input.clientEvents,
    diagnose: input.diagnose,
  });
  const artifacts = createHostArtifactsService({
    sharedArtifacts: input.sharedArtifacts,
    environment: input.environment,
    repository: input.repository,
    store: input.store,
    groups: input.groups,
    getUiCard: (cardId) => uiCards.service.getCard(cardId),
    ...(input.resolveActiveTurnId ? { resolveActiveTurnId: input.resolveActiveTurnId } : {}),
    ...(input.resolveThreadCwd ? { resolveThreadCwd: input.resolveThreadCwd } : {}),
    clientEvents: input.clientEvents,
    diagnose: input.diagnose,
  });
  return { schedules, uiCards, artifacts };
}

export function createHostControlDispatchers(input: {
  readonly proxy:
    | {
        request(
          method: string,
          params: JsonObject,
        ): Promise<{
          result?: JsonValue;
          error?: { code: number; message: string; data?: JsonValue };
        }>;
      }
    | undefined;
  readonly requestParams: (request: JsonRpcRequest) => JsonObject;
  readonly groups: GroupRoomRpc;
  readonly schedules: ScheduleEngine;
  readonly uiCards: UiCardsService;
  readonly artifacts: ArtifactsService;
  readonly writeJson: (value: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}) {
  return {
    handleGroupRequest: (request: JsonRpcRequest, origin?: HostRequestOrigin) =>
      dispatchProxiedOrLocalControlRequest(
        request,
        input.proxy,
        input.requestParams,
        (req) =>
          handleGroupRoomRequestWithUiCards(
            req,
            input.groups,
            input.uiCards,
            input.diagnose,
            origin,
          ),
        input.writeJson,
      ),
    handleScheduleRequest: (request: JsonRpcRequest) =>
      dispatchProxiedOrLocalControlRequest(
        request,
        input.proxy,
        input.requestParams,
        (req) => handleScheduleRequest(req, input.schedules),
        input.writeJson,
      ),
    handleUiCardsRequest: (request: JsonRpcRequest) =>
      dispatchProxiedOrLocalControlRequest(
        request,
        input.proxy,
        input.requestParams,
        (req) => handleUiCardsRequest(req, input.uiCards),
        input.writeJson,
      ),
    handleArtifactsRequest: (request: JsonRpcRequest) =>
      dispatchProxiedOrLocalControlRequest(
        request,
        input.proxy,
        input.requestParams,
        (req) => handleArtifactsRequest(req, input.artifacts),
        input.writeJson,
      ),
  };
}

export function createHostDelegationSubsystemApis(input: {
  readonly groups: GroupRoomHost;
  readonly waitForPlugins: () => Promise<void>;
  readonly schedules: ScheduleEngine;
  readonly uiCards: UiCardsService;
  readonly artifacts: ArtifactsService;
  readonly repository: ExternalThreadRepository;
  readonly delegationCoordinator: HarnessDelegationCoordinator;
  readonly activeNativeThreadIds: () => string[];
  readonly isScheduleOriginatedTurn: (threadId: string) => boolean;
  readonly diagnose: (error: unknown) => void;
}) {
  const groupsApi = createDelegationGroupHandlers(
    input.groups,
    input.waitForPlugins,
    input.activeNativeThreadIds,
  );
  return {
    groups: wrapGroupCliApiForUiCards(groupsApi, input.uiCards, input.diagnose),
    uiCards: input.uiCards,
    artifacts: input.artifacts,
    schedules: createHostScheduleCliApi({
      schedules: input.schedules,
      groups: input.groups,
      repository: input.repository,
      delegationCoordinator: input.delegationCoordinator,
      activeNativeThreadIds: input.activeNativeThreadIds,
      isScheduleOriginatedTurn: input.isScheduleOriginatedTurn,
    }),
  };
}

export async function cleanupDeletedThreadPersistence(input: {
  readonly threadId: string;
  readonly repository: ExternalThreadRepository;
  readonly uiCards: UiCardsService;
  readonly diagnose: (error: unknown) => void;
}): Promise<void> {
  const id = hostThreadIdSchema.parse(input.threadId);
  await input.uiCards.expireForThread(id, "thread_deleted").catch(input.diagnose);
  const own = await input.repository.getDelegationByChild(id, { includeDetached: true });
  if (own) await input.repository.removeDelegation(own.delegationId);
  for (const child of await input.repository.listDelegations(id)) {
    await input.repository.removeDelegation(child.delegationId);
  }
  try {
    await Promise.all([
      input.repository.removeThreadHandoff(input.threadId),
      input.repository.removeOfficialRoleSnapshot(input.threadId),
    ]);
  } catch (error) {
    input.diagnose(error);
  }
}

export function expireArchivedThreadUiCards(
  uiCards: UiCardsService,
  threadId: string,
  diagnose: (error: unknown) => void,
): Promise<void> {
  return uiCards.expireForThread(threadId, "thread_archived").then(() => undefined, diagnose);
}

export function observeOfficialArchivedUiCards(
  method: unknown,
  params: unknown,
  uiCards: UiCardsService,
  diagnose: (error: unknown) => void,
): void {
  if (
    method === "thread/archived" &&
    params !== null &&
    typeof params === "object" &&
    !Array.isArray(params) &&
    typeof (params as Record<string, unknown>).threadId === "string"
  ) {
    void expireArchivedThreadUiCards(
      uiCards,
      (params as Record<string, unknown>).threadId as string,
      diagnose,
    );
  }
}

export function roleThreadDeveloperInstructions(
  existing: unknown,
  roleEnvelope: string,
  allowUiCards: boolean,
  environment: NodeJS.ProcessEnv | undefined,
): string {
  const combined =
    typeof existing === "string" && existing ? `${existing}\n\n${roleEnvelope}` : roleEnvelope;
  return allowUiCards ? appendUiCardsDeveloperInstructions(combined, { environment }) : combined;
}

export function externalFirstTurnUiCardsText(
  stored: ExternalFirstTurnPromptRecord | null | undefined,
  text: string,
  allowUiCards: boolean,
  environment: NodeJS.ProcessEnv | undefined,
  hideInput = false,
  extraPrefixes?: readonly string[],
) {
  return withFirstTurnUiCardsInjectedText(stored, text, {
    hideInput,
    injectUiCards: allowUiCards ? undefined : false,
    environment,
    extraPrefixes,
  });
}
