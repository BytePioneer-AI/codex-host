import path from "node:path";

import type { GroupRoomStore, GroupRoomHost } from "../group-room-host.js";
import type { ClientChannelEvents } from "../client-channel-events.js";
import { codexhostDataDirectory } from "../external-clients.js";
import { readNativeWorkspaceSnapshot } from "../native-workspace-snapshot.js";
import type { ProjectRootsResolver } from "../external-thread-cwd.js";
import type { ExternalThreadRepository } from "../external-thread-repository.js";
import {
  ArtifactsService,
  type ArtifactActiveTurnResolver,
  type ArtifactThreadCwdResolver,
  type ArtifactUiCardLookup,
  type ResolvedArtifactGroupContext,
} from "./service.js";

/** Project membership can change without moving a Thread's execution directory. */
export async function artifactThreadWorkspace(
  thread:
    | {
        readonly cwd?: string | undefined;
        readonly projectId?: string | null | undefined;
        readonly projectlessWorkspace?: unknown;
        readonly projectless?: boolean | undefined;
      }
    | null
    | undefined,
  environment: NodeJS.ProcessEnv,
  nativeId?: string,
  readRoots?: ProjectRootsResolver,
) {
  const cwd = thread?.cwd?.trim();
  if (!cwd || !thread) return undefined;
  const snapshot =
    nativeId || thread.projectId
      ? await readNativeWorkspaceSnapshot(environment).catch(() => null)
      : null;
  const projectId = thread.projectId || (nativeId && snapshot?.assignments[nativeId]);
  if (projectId) {
    const official = await readRoots?.(projectId).catch(() => undefined);
    const project = snapshot?.projects.find((item) => item.id === projectId);
    const roots = official?.length ? official : project?.rootPaths;
    if (roots?.length) {
      const match = roots
        .filter((root) => {
          const relative = path.relative(root, cwd);
          return (
            relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
          );
        })
        .sort((a, b) => b.length - a.length)[0];
      const owner = match && snapshot?.projects.find((item) => item.rootPaths[0] === match);
      return { cwd, projectPath: match && (!owner || owner.id === projectId) ? match : roots[0]! };
    }
    // An unavailable project may be resolvable by the next shared owner.
    return { cwd, projectPath: null };
  }
  const unassigned =
    thread.projectlessWorkspace ||
    thread.projectless ||
    (nativeId && snapshot?.projectless.includes(nativeId));
  return unassigned ? { cwd, projectless: true as const } : cwd;
}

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
          listScannableSessions: async () => {
            const records = await input.repository!.list();
            return records
              .filter((rec) => typeof rec.cwd === "string" && rec.cwd.trim().length > 0)
              .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
              .map((rec) => ({
                threadId: rec.hostThreadId,
                title: rec.title?.trim() || path.basename(rec.cwd),
                harnessId: rec.harnessId ?? null,
                projectPath: rec.cwd,
                updatedAt: rec.updatedAt ?? null,
              }));
          },
        }
      : {}),
    resolveThreadCwd: async (threadId, purpose) => {
      if (input.resolveThreadCwd) {
        const direct = await input.resolveThreadCwd(threadId, purpose);
        if (typeof direct === "string" ? direct.trim() : direct) return direct;
      }
      return artifactThreadWorkspace(
        await input.repository?.find(threadId),
        input.environment ?? process.env,
      );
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
