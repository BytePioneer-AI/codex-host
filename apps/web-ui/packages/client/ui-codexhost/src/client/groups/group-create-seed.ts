import {
  resolveGroupMaxAgentHops,
  type GroupMember,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { groupThreadTarget, remoteSessionHostIdOf } from "./subsessions.ts";

export interface GroupCreateSeedMember extends Pick<
  GroupMember,
  "displayName" | "harnessId" | "roleSlug" | "roleSnapshot"
> {
  /** Target execution host ID (`undefined` means this local computer). */
  readonly hostId?: string | undefined;
  readonly hostDisplayName?: string | undefined;
  readonly hostColor?: string | undefined;
  /** True when the original member ran on a transitive remote host that this computer is not paired with. */
  readonly hostUnpaired?: boolean | undefined;
  /** Preserved per-member working directory (`""` means explicitly projectless/auto-allocate). */
  readonly cwd?: string | undefined;
}

export interface GroupCreateSeed {
  readonly title: string;
  readonly defaultCwd: string;
  readonly leaderIndex: number;
  readonly lightweightMode: boolean;
  /** undefined follows the normal leader default; null means no wake; otherwise source roster index. */
  readonly unmentionedMemberIndex?: number | null;
  readonly unmentionedPolicy: GroupRoom["unmentionedPolicy"];
  readonly allowAgentMentions: boolean;
  readonly maxAgentHops: number;
  readonly members: readonly GroupCreateSeedMember[];
}

function normalizeUsableCwd(cwd: string | undefined): string {
  const trimmed = cwd?.trim() ?? "";
  return trimmed.length > 0 && trimmed !== "projectless" ? trimmed : "";
}

function resolveMemberExecutionHost(
  room: GroupRoom,
  member: GroupMember,
): {
  readonly hostId?: string | undefined;
  readonly hostDisplayName?: string | undefined;
  readonly hostColor?: string | undefined;
  readonly hostUnpaired?: boolean | undefined;
  readonly runsOnRoomOwnerHost: boolean;
} {
  if (room.remote !== undefined) {
    if (member.hostId === undefined || member.hostId === room.remote.hostId) {
      return {
        hostId: room.remote.hostId,
        hostDisplayName: room.remote.displayName,
        ...(room.remote.color !== undefined ? { hostColor: room.remote.color } : {}),
        runsOnRoomOwnerHost: true,
      };
    }
    const mapped = room.remote.memberHostIds?.[member.hostId];
    if (mapped === "local") {
      return { runsOnRoomOwnerHost: false };
    }
    if (typeof mapped === "string" && mapped.length > 0) {
      return {
        hostId: mapped,
        ...(member.remote?.displayName !== undefined
          ? { hostDisplayName: member.remote.displayName }
          : {}),
        ...(member.remote?.color !== undefined ? { hostColor: member.remote.color } : {}),
        runsOnRoomOwnerHost: false,
      };
    }
    return {
      hostId: member.hostId,
      hostDisplayName: member.remote?.displayName ?? member.hostId,
      ...(member.remote?.color !== undefined ? { hostColor: member.remote.color } : {}),
      hostUnpaired: true,
      runsOnRoomOwnerHost: false,
    };
  }
  const hostId =
    member.hostId ?? member.remote?.hostId ?? remoteSessionHostIdOf(member.threadId) ?? undefined;
  if (hostId === undefined) {
    return { runsOnRoomOwnerHost: true };
  }
  return {
    hostId,
    ...(member.remote?.displayName !== undefined
      ? { hostDisplayName: member.remote.displayName }
      : {}),
    ...(member.remote?.color !== undefined ? { hostColor: member.remote.color } : {}),
    runsOnRoomOwnerHost: false,
  };
}

function isGeneratedProjectlessCwd(room: GroupRoom, candidate: string): boolean {
  if (!room.projectlessWorkspace || !candidate) return false;
  return (
    candidate === room.defaultCwd ||
    candidate === room.projectlessWorkspace.workspaceRoot ||
    candidate === room.projectlessWorkspace.outputDirectory
  );
}

function resolveMemberSeedCwd(
  room: GroupRoom,
  member: GroupMember,
  runsOnRoomOwnerHost: boolean,
  sessionList?: Pick<SessionListState, "byId"> | undefined,
): string | undefined {
  const memberExplicitCwd = normalizeUsableCwd(member.cwd);
  if (memberExplicitCwd) {
    if (
      member.projectless === true &&
      member.cwdPinned !== true &&
      isGeneratedProjectlessCwd(room, memberExplicitCwd)
    ) {
      return "";
    }
    return memberExplicitCwd;
  }
  if (member.projectless === true) return "";
  const resolvedThreadId =
    room.remote !== undefined
      ? (groupThreadTarget(room, member.threadId) ?? member.threadId)
      : member.threadId;
  const sessionCwd = normalizeUsableCwd(sessionList?.byId[resolvedThreadId as SessionId]?.cwd);
  if (sessionCwd && !isGeneratedProjectlessCwd(room, sessionCwd)) {
    return sessionCwd;
  }
  if (runsOnRoomOwnerHost) {
    if (room.projectlessWorkspace) return "";
    const roomCwd = normalizeUsableCwd(room.defaultCwd);
    if (roomCwd) return roomCwd;
  }
  return undefined;
}

export function copyGroupConfiguration(
  room: GroupRoom,
  sessionList?: Pick<SessionListState, "byId"> | undefined,
): GroupCreateSeed {
  const members = room.members.filter((member) => member.status !== "removed");
  const defaultIndex = members.findIndex((member) => member.memberId === room.unmentionedMemberId);
  const unmentionedMemberIndex =
    room.unmentionedPolicy === "none" && room.leaderSyncedDefaultMember !== true
      ? defaultIndex < 0
        ? null
        : defaultIndex
      : undefined;
  const roomDefaultCwd =
    room.remote !== undefined || room.projectlessWorkspace
      ? ""
      : normalizeUsableCwd(room.defaultCwd);
  const isCrossHost =
    room.remote !== undefined ||
    members.some(
      (member) =>
        member.hostId !== undefined ||
        member.remote !== undefined ||
        remoteSessionHostIdOf(member.threadId) !== undefined,
    );
  const hasPerMemberLocalCwd =
    !isCrossHost &&
    members.some((member) => {
      const resolved = resolveMemberSeedCwd(room, member, true, sessionList);
      return resolved !== undefined && resolved !== roomDefaultCwd;
    });

  return {
    ...(unmentionedMemberIndex === undefined ? {} : { unmentionedMemberIndex }),
    title: room.title,
    defaultCwd: roomDefaultCwd,
    leaderIndex: members.findIndex((member) => member.memberId === room.leaderMemberId),
    lightweightMode: room.lightweightMode === true,
    unmentionedPolicy: room.unmentionedPolicy,
    allowAgentMentions: room.allowAgentMentions,
    maxAgentHops: resolveGroupMaxAgentHops(room),
    members: members.map((member) => {
      const host = resolveMemberExecutionHost(room, member);
      const cwd = resolveMemberSeedCwd(room, member, host.runsOnRoomOwnerHost, sessionList);
      const includeCwd =
        cwd !== undefined &&
        (isCrossHost || hasPerMemberLocalCwd || (cwd.length > 0 && cwd !== roomDefaultCwd));
      return {
        displayName: member.displayName,
        harnessId: member.harnessId,
        ...(member.roleSlug ? { roleSlug: member.roleSlug } : {}),
        ...(member.roleSnapshot ? { roleSnapshot: member.roleSnapshot } : {}),
        ...(host.hostId !== undefined ? { hostId: host.hostId } : {}),
        ...(host.hostDisplayName !== undefined ? { hostDisplayName: host.hostDisplayName } : {}),
        ...(host.hostColor !== undefined ? { hostColor: host.hostColor } : {}),
        ...(host.hostUnpaired === true ? { hostUnpaired: true } : {}),
        ...(includeCwd ? { cwd } : {}),
      };
    }),
  };
}

/** Resolve a fixed default against the edited roster, never against the old index.
 * null explicitly keeps the no-wake policy, even if there is a leader.
 */
export function resolveCopiedDefaultMemberIndex(
  seed: GroupCreateSeed | null | undefined,
  selected: readonly { readonly copyIndex?: number | undefined }[],
): number | null | undefined {
  const sourceIndex = seed?.unmentionedMemberIndex;
  if (sourceIndex === undefined || sourceIndex === null) return sourceIndex;
  const index = selected.findIndex((member) => member.copyIndex === sourceIndex);
  return index < 0 ? null : index;
}
