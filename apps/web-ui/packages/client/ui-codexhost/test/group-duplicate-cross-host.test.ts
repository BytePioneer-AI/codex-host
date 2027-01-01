import { describe, expect, it } from "vitest";
import type { AgentRole, GroupRoom } from "@codexhost/shared-contracts";
import { copyGroupConfiguration } from "../src/client/groups/group-create-seed.ts";
import {
  isDraftMemberTargetPending,
  resolveDraftMemberTargetIssue,
  updateDraftHostAndReconcile,
  type DraftMember,
} from "../src/client/groups/group-editor-draft.ts";

function makeRemoteMixedRoom(overrides?: Partial<GroupRoom>): GroupRoom {
  return {
    roomId: "web-remote:owner:room-1",
    title: "Cross Host Team",
    defaultCwd: "/owner/workspace",
    lastSeq: 3,
    rosterVersion: 1,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    allowAgentMentions: true,
    unmentionedPolicy: "none",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    members: [],
    ...overrides,
  } as GroupRoom;
}

describe("cross-host copy seed fixes (#3515)", () => {
  it("maps remote room members with member.hostId equal to room.remote.hostId via memberHostIds instead of assuming owner-local", () => {
    const sharedPeerId = "remote-peer:peer-x";
    const room = makeRemoteMixedRoom({
      remote: {
        hostId: sharedPeerId,
        displayName: "Remote Owner",
        state: "connected",
        memberHostIds: {
          [sharedPeerId]: "local",
        },
      },
      members: [
        {
          memberId: "m-owner",
          displayName: "Owner Agent",
          handle: "owner",
          harnessId: "codex",
          threadId: "t-owner",
          status: "active",
          cwd: "/owner/workspace",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
        {
          memberId: "m-viewer-local",
          displayName: "Viewer Local Agent",
          handle: "viewer",
          harnessId: "claude-code",
          hostId: sharedPeerId,
          threadId: "t-viewer",
          status: "active",
          cwd: "/local/repo",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
      ],
    });

    const seed = copyGroupConfiguration(room);
    expect(seed.members[0]?.hostId).toBe(sharedPeerId);
    expect(seed.members[1]?.hostId).toBeUndefined();
    expect(seed.members[1]?.hostUnpaired).toBeUndefined();
    expect(seed.members[1]?.cwd).toBe("/local/repo");
  });

  it("preserves remote auto-allocate semantics for unpinned projectless remote members while keeping pinned directories", () => {
    const room = makeRemoteMixedRoom({
      roomId: "room-local-mixed",
      remote: undefined,
      defaultCwd: "/local/project",
      members: [
        {
          memberId: "m-unpinned",
          displayName: "Remote Auto",
          handle: "remote-auto",
          harnessId: "codex",
          hostId: "remote-peer:gpu-1",
          threadId: "t-remote-auto",
          status: "active",
          projectless: true,
          cwdPinned: false,
          cwd: "/remote/generated/codex-ephemeral-123",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
        {
          memberId: "m-pinned",
          displayName: "Remote Pinned",
          handle: "remote-pinned",
          harnessId: "codex",
          hostId: "remote-peer:gpu-1",
          threadId: "t-remote-pinned",
          status: "active",
          projectless: true,
          cwdPinned: true,
          cwd: "/remote/pinned/repo",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
      ],
    });

    const seed = copyGroupConfiguration(room);
    expect(seed.members[0]?.cwd).toBe("");
    expect(seed.members[1]?.cwd).toBe("/remote/pinned/repo");
  });
});

describe("draft target host switching, retryable role failures, and pending verification (#3515)", () => {
  it("synchronously reconciles copied role harnessId when switching between cached hosts", () => {
    const draft: DraftMember = {
      key: "draft-1",
      copyIndex: 0,
      kind: "role",
      hostId: "remote-peer:host-a",
      hostDisplayName: "Host A",
      roleSlug: "reviewer",
      harnessId: "codex",
      defaultName: "Reviewer",
      displayName: "Reviewer",
      permissionModeId: "auto" as never,
      worktree: false,
    };
    const localRoles = [{ slug: "reviewer", harnessId: "claude-code" } as AgentRole];
    const remoteRolesByHost: Record<string, AgentRole[]> = {
      "remote-peer:host-a": [{ slug: "reviewer", harnessId: "codex" } as AgentRole],
      "remote-peer:host-b": [{ slug: "reviewer", harnessId: "pi" } as AgentRole],
    };

    const switchedToB = updateDraftHostAndReconcile(
      [draft],
      "draft-1",
      "remote-peer:host-b",
      { displayName: "Host B" },
      localRoles,
      (hostId) => remoteRolesByHost[hostId],
    );
    expect(switchedToB[0]?.hostId).toBe("remote-peer:host-b");
    expect(switchedToB[0]?.harnessId).toBe("pi");
    expect(switchedToB[0]?.permissionModeId).toBeUndefined();

    const switchedToLocal = updateDraftHostAndReconcile(
      switchedToB,
      "draft-1",
      "local",
      undefined,
      localRoles,
      (hostId) => remoteRolesByHost[hostId],
    );
    expect(switchedToLocal[0]?.hostId).toBeUndefined();
    expect(switchedToLocal[0]?.harnessId).toBe("claude-code");
  });

  it("reports retryable roles-check-failed when remote role loading errors instead of assuming role missing", () => {
    const draft: DraftMember = {
      key: "draft-1",
      copyIndex: 0,
      kind: "role",
      hostId: "remote-peer:host-a",
      hostDisplayName: "Host A",
      roleSlug: "reviewer",
      harnessId: "codex",
      defaultName: "Reviewer",
      displayName: "Reviewer",
      worktree: false,
    };

    const issue = resolveDraftMemberTargetIssue({
      draft,
      itemHostId: "remote-peer:host-a",
      itemCwd: "",
      localHostLabel: "This Computer",
      isRemoteRoom: false,
      remotePeersLoaded: true,
      peer: { displayName: "Host A", state: "connected", online: true },
      inspection: { status: "idle" },
      remoteRolesStatus: "error",
    });
    expect(issue).toEqual({
      kind: "roles-check-failed",
      hostId: "remote-peer:host-a",
      hostLabel: "Host A",
    });
  });

  it("blocks submit while target directory check, remote host list, or copied role list is still pending", () => {
    const draft: DraftMember = {
      key: "draft-1",
      copyIndex: 0,
      kind: "role",
      hostId: "remote-peer:host-a",
      roleSlug: "reviewer",
      harnessId: "codex",
      defaultName: "Reviewer",
      displayName: "Reviewer",
      worktree: false,
    };

    // Remote peers not yet loaded -> pending
    expect(
      isDraftMemberTargetPending({
        draft,
        itemHostId: "remote-peer:host-a",
        itemCwd: "",
        isRemoteRoom: false,
        remotePeersLoaded: false,
        peer: undefined,
        inspectionStatus: "idle",
        remoteRolesStatus: "ready",
      }),
    ).toBe(true);

    // Non-empty cwd still idle or loading -> pending
    for (const inspectionStatus of ["idle", "loading"] as const) {
      expect(
        isDraftMemberTargetPending({
          draft,
          itemHostId: "remote-peer:host-a",
          itemCwd: "/remote/repo",
          isRemoteRoom: false,
          remotePeersLoaded: true,
          peer: { online: true },
          inspectionStatus,
          remoteRolesStatus: "ready",
        }),
      ).toBe(true);
    }

    // Copied role list still loading -> pending
    expect(
      isDraftMemberTargetPending({
        draft,
        itemHostId: "remote-peer:host-a",
        itemCwd: "",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: { online: true },
        inspectionStatus: "ready",
        remoteRolesStatus: "loading",
      }),
    ).toBe(true);

    // Everything ready -> not pending
    expect(
      isDraftMemberTargetPending({
        draft,
        itemHostId: "remote-peer:host-a",
        itemCwd: "/remote/repo",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: { online: true },
        inspectionStatus: "ready",
        remoteRolesStatus: "ready",
      }),
    ).toBe(false);
  });
});
