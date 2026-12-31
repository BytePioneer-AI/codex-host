import path from "node:path";

import type { GroupRoomStore, GroupRoomHost } from "../group-room-host.js";
import type { ClientChannelEvents } from "../client-channel-events.js";
import { codexhostDataDirectory } from "../external-clients.js";
import type { ExternalThreadRepository } from "../external-thread-repository.js";
import {
  ArtifactsService,
  type ArtifactActiveTurnResolver,
  type ArtifactThreadCwdResolver,
  type ArtifactUiCardLookup,
  type ResolvedArtifactGroupContext,
} from "./service.js";

export interface CreateHostArtifactsBindingInput {
  readonly sharedArtifacts?: ArtifactsService | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly repository?: ExternalThreadRepository | undefined;
  readonly store: unknown;
  readonly groups: GroupRoomHost;
  readonly getUiCard?: ArtifactUiCardLookup | undefined;
  readonly resolveActiveTurnId?: ArtifactActiveTurnResolver | undefined;
  readonly resolveThreadCwd?: ArtifactThreadCwdResolver | undefined;
  readonly clientEvents: ClientChannelEvents;
  readonly diagnose: (error: unknown) => void;
}

export interface HostArtifactsBinding {
  readonly service: ArtifactsService;
  readonly owns: boolean;
  readonly close: () => void;
}

function isGroupRoomStoreCapable(store: unknown): store is Pick<GroupRoomStore, "getGroupRoom"> {
  return (
    typeof store === "object" &&
    store !== null &&
    typeof (store as Record<string, unknown>).getGroupRoom === "function"
  );
}

export function createHostArtifactsService(
  input: CreateHostArtifactsBindingInput,
): HostArtifactsBinding {
  const emitChanged = (event: {
    readonly artifactId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly roomId?: string | undefined;
  }) => {
    input.clientEvents.artifactsChanged(event);
  };

  if (input.sharedArtifacts) {
    const shared = input.sharedArtifacts;
    const unsubscribeChanged = shared.subscribeChanged(emitChanged);
    const unsubscribeTurnResolver = input.resolveActiveTurnId
      ? shared.registerActiveTurnResolver(input.resolveActiveTurnId)
      : undefined;
    const unsubscribeCwdResolver = input.resolveThreadCwd
      ? shared.registerThreadCwdResolver(input.resolveThreadCwd)
      : undefined;
    const unsubscribeUiCardLookup = input.getUiCard
      ? shared.registerUiCardLookup(input.getUiCard)
      : undefined;
    return {
      service: shared,
      owns: false,
      close: () => {
        unsubscribeUiCardLookup?.();
        unsubscribeCwdResolver?.();
        unsubscribeTurnResolver?.();
        unsubscribeChanged();
      },
    };
  }

  const groupStore = isGroupRoomStoreCapable(input.store) ? input.store : undefined;
  const artifactsDir = path.join(
    codexhostDataDirectory(input.environment ?? process.env),
    "artifacts",
  );

  const service = new ArtifactsService({
    directory: artifactsDir,
    changed: emitChanged,
    diagnose: input.diagnose,
    ...(input.getUiCard ? { getUiCard: input.getUiCard } : {}),
    ...(input.resolveActiveTurnId ? { resolveActiveTurnId: input.resolveActiveTurnId } : {}),
    ...(input.repository
      ? {
          resolveFallbackTurnId: async (threadId) =>
            (await input.repository!.find(threadId))?.turnMappings.at(-1)?.hostTurnId,
        }
      : {}),
    resolveThreadCwd: async (threadId) => {
      if (input.resolveThreadCwd) {
        const direct = await input.resolveThreadCwd(threadId);
        if (typeof direct === "string" && direct.trim().length > 0) return direct;
      }
      const record = await input.repository?.find(threadId);
      if (record?.cwd) return record.cwd;
      return null;
    },
    resolveGroupContextForThread: async (
      threadId,
      explicitRoomId,
    ): Promise<ResolvedArtifactGroupContext | null> => {
      if (explicitRoomId !== undefined) {
        if (!groupStore) return null;
        const room = await groupStore.getGroupRoom(explicitRoomId);
        if (!room) return null;
        const member = room.members.find(
          (entry) => entry.status === "active" && entry.threadId === threadId,
        );
        if (!member) return null;
        return {
          roomId: room.roomId,
          ...(room.lastSeq > 0 ? { groupSeq: room.lastSeq } : {}),
        };
      }
      const { rooms } = await input.groups.listForThread(threadId, threadId);
      const active = rooms.filter((entry) => entry.member?.status === "active");
      if (active.length !== 1) return null;
      const matched = active[0]!;
      const room = groupStore ? await groupStore.getGroupRoom(matched.roomId) : null;
      return {
        roomId: matched.roomId,
        ...(room && room.lastSeq > 0 ? { groupSeq: room.lastSeq } : {}),
      };
    },
  });

  return {
    service,
    owns: true,
    close: () => service.close(),
  };
}
