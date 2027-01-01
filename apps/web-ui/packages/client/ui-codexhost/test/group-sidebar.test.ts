import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";

vi.mock("@deepseek-ai/dsh-client-ui-workspace/client", () => ({
  ReferenceSessionMenuItem: () => null,
}));

import { apply as applyUiCodexhost } from "../src/client/index.ts";
import { createNotificationRooms } from "../src/client/groups/notification-rooms.ts";
import {
  GROUP_REQUEST_TIMEOUT_MS,
  GroupRequestError,
  groupsApi,
  setGroupRpcTransport,
} from "../src/client/groups/api.ts";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupLeaderMode,
  canConfigureGroupSharedMemoryMaxBytes,
  canToggleMemberSidebarVisibility,
  createRoomMemoryMaxBytesCoordinator,
  deriveSessionGroupPrefixes,
  deriveSidebarGroupRooms,
  groupMemoryMaxBytesToKb,
  isGroupMemberVisibleInSidebar,
  parseGroupMaxAgentHopsInput,
  parseGroupMemoryMaxKbInput,
  resolveGroupEditorWorktreeState,
} from "../src/client/groups/derive.ts";
import {
  GROUP_LIST_RECOVERY_RETRY_DELAYS_MS,
  INITIAL_GROUP_LOAD_RETRY_DELAY_MS,
  startGroupListRecovery,
} from "../src/client/groups/recovery.ts";
import { resolveSessionGroupPrefixRoom } from "../src/client/groups/SessionGroupPrefix.tsx";
import {
  copyGroupConfiguration,
  resolveCopiedDefaultMemberIndex,
} from "../src/client/groups/group-create-seed.ts";
import {
  applyDraftHostChange,
  buildDraftMembersFromSeed,
  buildGroupCreateMemberInputs,
  resolveDraftMemberTargetIssue,
} from "../src/client/groups/group-editor-draft.ts";
import { GroupStore, GroupStoreCore, mergeRoomSnapshot } from "../src/client/groups/store.ts";

function makeRoom(
  roomId: string,
  title: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
    readonly formerThreadIds?: string[];
    readonly status?: "active" | "muted" | "removed";
    readonly hostId?: GroupRoom["members"][number]["hostId"];
    readonly cwd?: string;
    readonly remote?: GroupRoom["members"][number]["remote"];
    readonly showInSidebar?: boolean;
  }>,
  overrides: Partial<GroupRoom> = {},
): GroupRoom {
  return {
    roomId,
    title,
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: members.map((member) => ({
      memberId: member.memberId,
      threadId: member.threadId,
      ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
      ...(member.cwd !== undefined ? { cwd: member.cwd } : {}),
      ...(member.remote !== undefined ? { remote: member.remote } : {}),
      ...(member.formerThreadIds !== undefined ? { formerThreadIds: member.formerThreadIds } : {}),
      handle: member.memberId,
      displayName: member.memberId,
      harnessId: "claude-code",
      status: member.status ?? "active",
      ...(member.showInSidebar !== undefined ? { showInSidebar: member.showInSidebar } : {}),
      joinedAtSeq: 0,
      lastDeliveredSeq: 1,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    })),
    ...overrides,
  };
}

function makeGroupStore(
  rooms: readonly GroupRoom[],
  showInSidebar = true,
  options?: {
    readonly isGroupPanelActive?: () => boolean;
    readonly openNativeThread?: (id: string) => void;
  },
): GroupStore {
  const groupStore = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: options?.openNativeThread ?? (() => {}),
    isGroupPanelActive: options?.isGroupPanelActive ?? (() => false),
    markMemberSessionsRead: () => {},
  });
  groupStore.store.update((draft) => {
    draft.rooms = [...rooms];
    draft.showInSidebar = showInSidebar;
    draft.listStatus = "ready";
  });
  return groupStore;
}

describe("copy group configuration", () => {
  it("prefills fresh member definitions and keeps a leader hidden from the sidebar", () => {
    const source = makeRoom(
      "old-room",
      "Design Sync",
      [
        { memberId: "retired", threadId: "old-removed", status: "removed" },
        { memberId: "leader", threadId: "old-leader", showInSidebar: false },
        { memberId: "reviewer", threadId: "old-reviewer" },
      ],
      {
        leaderMemberId: "leader",
        lightweightMode: true,
        allowAgentMentions: false,
        maxAgentHops: 20,
        relayHopLimit: 0,
      },
    );
    source.members[2]!.roleSlug = "reviewer";
    const store = makeGroupStore([source]);

    store.openCreateModal(source);
    expect(store.store.getSnapshot().createModalOpen).toBe(true);
    expect(store.store.getSnapshot().createSeed).toEqual({
      title: "Design Sync",
      defaultCwd: "/workspace/demo",
      leaderIndex: 0,
      lightweightMode: true,
      unmentionedPolicy: "none",
      unmentionedMemberIndex: null,
      allowAgentMentions: false,
      maxAgentHops: 0,
      members: [
        { displayName: "leader", harnessId: "claude-code" },
        { displayName: "reviewer", harnessId: "claude-code", roleSlug: "reviewer" },
      ],
    });
    store.closeCreateModal();
    store.openCreateModal();
    expect(store.store.getSnapshot().createSeed).toBeNull();
  });

  it("maps an explicit fixed recipient through draft removal or reordering without copying IDs", () => {
    const source = makeRoom(
      "source",
      "Review",
      [
        { memberId: "gone", threadId: "old-gone", status: "removed" },
        { memberId: "lead", threadId: "old-lead" },
        { memberId: "peer", threadId: "old-peer" },
      ],
      { leaderMemberId: "lead", unmentionedMemberId: "peer" },
    );
    const seed = copyGroupConfiguration(source);
    expect(seed.unmentionedMemberIndex).toBe(1);
    expect(resolveCopiedDefaultMemberIndex(seed, [{ copyIndex: 1 }, { copyIndex: 0 }])).toBe(0);
    expect(resolveCopiedDefaultMemberIndex(seed, [{ copyIndex: 0 }, {}])).toBeNull();
    expect(
      copyGroupConfiguration({ ...source, unmentionedMemberId: "lead" }).unmentionedMemberIndex,
    ).toBe(0);
    expect(
      copyGroupConfiguration({
        ...source,
        unmentionedMemberId: "lead",
        leaderSyncedDefaultMember: true,
      }).unmentionedMemberIndex,
    ).toBeUndefined();
  });

  it("does not reuse a projectless room's generated workspace and copies remote/hybrid rooms with per-member host and cwd (#3515)", () => {
    const source = makeRoom("room-a", "Projectless", [{ memberId: "a", threadId: "old-a" }], {
      projectlessWorkspace: { workspaceRoot: "/generated", outputDirectory: "/generated/output" },
      defaultCwd: "/generated",
    });
    // The Web shell instantiates Core directly, before attaching the lazy chat runtime.
    const store = new GroupStoreCore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });

    store.openCreateModal(source);
    expect(store.store.getSnapshot().createSeed?.defaultCwd).toBe("");
    store.closeCreateModal();

    // Hybrid cross-device room with two members on the same local host (different dirs)
    // and two members on the same remote peer (different dirs).
    const hybrid = makeRoom(
      "hybrid-room",
      "Cross-Device Build",
      [
        { memberId: "local-1", threadId: "t-l1", cwd: "/projects/app" },
        { memberId: "local-2", threadId: "t-l2", cwd: "/projects/docs" },
        {
          memberId: "remote-1",
          threadId: "t-r1",
          hostId: "remote-peer:pc-b",
          cwd: "/srv/api",
          remote: {
            hostId: "remote-peer:pc-b",
            displayName: "PC B",
            state: "connected",
            online: true,
          },
        },
        {
          memberId: "remote-2",
          threadId: "t-r2",
          hostId: "remote-peer:pc-b",
          cwd: "/srv/worker",
          remote: {
            hostId: "remote-peer:pc-b",
            displayName: "PC B",
            state: "connected",
            online: true,
          },
        },
      ],
      { defaultCwd: "/projects/app", leaderMemberId: "local-1" },
    );
    store.openCreateModal(hybrid);
    const hybridSeed = store.store.getSnapshot().createSeed;
    expect(store.store.getSnapshot().createModalOpen).toBe(true);
    expect(hybridSeed?.defaultCwd).toBe("/projects/app");
    expect(hybridSeed?.leaderIndex).toBe(0);
    expect(hybridSeed?.members).toEqual([
      { displayName: "local-1", harnessId: "claude-code", cwd: "/projects/app" },
      { displayName: "local-2", harnessId: "claude-code", cwd: "/projects/docs" },
      {
        displayName: "remote-1",
        harnessId: "claude-code",
        hostId: "remote-peer:pc-b",
        hostDisplayName: "PC B",
        cwd: "/srv/api",
      },
      {
        displayName: "remote-2",
        harnessId: "claude-code",
        hostId: "remote-peer:pc-b",
        hostDisplayName: "PC B",
        cwd: "/srv/worker",
      },
    ]);

    // Build submit inputs and ensure all four members keep distinct hosts and directories.
    let seq = 0;
    const drafts = buildDraftMembersFromSeed(hybridSeed, () => `d-${String(++seq)}`);
    const inputs = buildGroupCreateMemberInputs({
      selected: drafts,
      isRemoteRoom: false,
      draftHostIdFor: (d) => d.hostId,
      draftCwdFor: (d) => d.cwd ?? "/projects/app",
      canUseWorktreeFor: () => false,
      harnessGroupFor: () => undefined,
    });
    expect(
      inputs.map((m) => (m.kind === "existing" ? null : { hostId: m.hostId, cwd: m.cwd })),
    ).toEqual([
      { hostId: undefined, cwd: "/projects/app" },
      { hostId: undefined, cwd: "/projects/docs" },
      { hostId: "remote-peer:pc-b", cwd: "/srv/api" },
      { hostId: "remote-peer:pc-b", cwd: "/srv/worker" },
    ]);
    store.closeCreateModal();

    // Remote-owned room keeps owner members on the remote host, resolves paired/local transitive members,
    // and marks unpaired transitive peers without silently falling back to local.
    const remoteOwned: GroupRoom = {
      ...makeRoom(
        "remote:remote-peer:pc-a:room-9",
        "Remote Squad",
        [
          { memberId: "owner-agent", threadId: "t-a1", cwd: "/srv/app" },
          {
            memberId: "viewer-local",
            threadId: "t-v1",
            hostId: "remote-peer:from-a-to-me",
            cwd: "/Users/me/repo",
          },
          {
            memberId: "unpaired-peer",
            threadId: "t-u1",
            hostId: "remote-peer:pc-c",
            cwd: "/opt/c",
            remote: {
              hostId: "remote-peer:pc-c",
              displayName: "PC C",
              state: "offline",
              online: false,
            },
          },
        ],
        { defaultCwd: "/srv/app" },
      ),
      remote: {
        hostId: "remote-peer:pc-a",
        displayName: "PC A",
        state: "connected",
        online: true,
        memberHostIds: {
          "remote-peer:from-a-to-me": "local",
        },
      },
    };
    const remoteSeed = copyGroupConfiguration(remoteOwned);
    expect(remoteSeed.defaultCwd).toBe("");
    expect(remoteSeed.members).toEqual([
      {
        displayName: "owner-agent",
        harnessId: "claude-code",
        hostId: "remote-peer:pc-a",
        hostDisplayName: "PC A",
        cwd: "/srv/app",
      },
      {
        displayName: "viewer-local",
        harnessId: "claude-code",
        cwd: "/Users/me/repo",
      },
      {
        displayName: "unpaired-peer",
        harnessId: "claude-code",
        hostId: "remote-peer:pc-c",
        hostDisplayName: "PC C",
        hostUnpaired: true,
        cwd: "/opt/c",
      },
    ]);
  });

  it("flags offline hosts, invalid pairings, and unavailable directories without falling back (#3515)", () => {
    const baseDraft = {
      key: "d-1",
      copyIndex: 0,
      kind: "harness" as const,
      hostId: "remote-peer:pc-b",
      hostDisplayName: "PC B",
      cwd: "/srv/api",
      defaultName: "API",
      displayName: "API",
      worktree: false,
    };

    expect(
      resolveDraftMemberTargetIssue({
        draft: baseDraft,
        itemHostId: baseDraft.hostId,
        itemCwd: baseDraft.cwd,
        localHostLabel: "This computer",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: { peerId: "pc-b", displayName: "PC B", state: "offline", online: false },
        inspection: { status: "idle" },
      }),
    ).toEqual({ kind: "host-offline", hostLabel: "PC B", state: "offline", peerId: "pc-b" });

    expect(
      resolveDraftMemberTargetIssue({
        draft: baseDraft,
        itemHostId: baseDraft.hostId,
        itemCwd: baseDraft.cwd,
        localHostLabel: "This computer",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: { peerId: "pc-b", displayName: "PC B", state: "auth-error", online: false },
        inspection: { status: "idle" },
      }),
    ).toEqual({ kind: "host-unpaired", hostLabel: "PC B", peerId: "pc-b" });

    expect(
      resolveDraftMemberTargetIssue({
        draft: { ...baseDraft, hostUnpaired: true },
        itemHostId: baseDraft.hostId,
        itemCwd: baseDraft.cwd,
        localHostLabel: "This computer",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: undefined,
        inspection: { status: "idle" },
      }),
    ).toEqual({ kind: "host-unpaired", hostLabel: "PC B" });

    expect(
      resolveDraftMemberTargetIssue({
        draft: baseDraft,
        itemHostId: baseDraft.hostId,
        itemCwd: baseDraft.cwd,
        localHostLabel: "This computer",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: { peerId: "pc-b", displayName: "PC B", state: "connected", online: true },
        inspection: { status: "ready", exists: false },
      }),
    ).toEqual({ kind: "cwd-unavailable", cwd: "/srv/api", hostLabel: "PC B" });

    expect(
      resolveDraftMemberTargetIssue({
        draft: baseDraft,
        itemHostId: baseDraft.hostId,
        itemCwd: baseDraft.cwd,
        localHostLabel: "This computer",
        isRemoteRoom: false,
        remotePeersLoaded: true,
        peer: { peerId: "pc-b", displayName: "PC B", state: "connected", online: true },
        inspection: { status: "ready", exists: true },
      }),
    ).toBeNull();

    // Explicitly re-selecting another host clears hostUnpaired and old host's directory.
    const switched = applyDraftHostChange(
      { ...baseDraft, hostUnpaired: true },
      "remote-peer:pc-d",
      { displayName: "PC D" },
    );
    expect(switched.hostId).toBe("remote-peer:pc-d");
    expect(switched.hostUnpaired).toBeUndefined();
    expect(switched.cwd).toBe("");
  });
});

describe("resolveSessionGroupPrefixRoom", () => {
  it("omits prefix for removed members, hidden sidebar setting, and standalone threads", () => {
    const roomWithRemoved = makeRoom("room-1", "Shared Name", [
      { memberId: "m-removed", threadId: "thread-1", status: "removed" },
    ]);
    const roomActive = makeRoom("room-2", "Shared Name", [
      { memberId: "m-active", threadId: "thread-1", status: "active" },
    ]);

    expect(
      resolveSessionGroupPrefixRoom([roomWithRemoved, roomActive], SessionId("thread-1"), true)
        ?.roomId,
    ).toBe("room-2");
    expect(
      resolveSessionGroupPrefixRoom([roomWithRemoved], SessionId("thread-1"), true),
    ).toBeNull();
    expect(resolveSessionGroupPrefixRoom([roomActive], SessionId("thread-1"), false)).toBeNull();
    expect(
      resolveSessionGroupPrefixRoom([roomActive], SessionId("standalone-thread"), true),
    ).toBeNull();
  });
});

describe("deriveSessionGroupPrefixes", () => {
  it("keeps each former seat once, including the last and earlier threads of removed seats", () => {
    const rooms = [
      makeRoom("room-a", "Shared name", [
        { memberId: "seat-1", threadId: "former", status: "removed" },
        { memberId: "seat-2", threadId: "current", formerThreadIds: ["former", "former"] },
      ]),
      makeRoom("room-b", "Shared name", [
        { memberId: "seat-2", threadId: "last", status: "removed", formerThreadIds: ["former"] },
      ]),
    ];
    for (const showInSidebar of [true, false]) {
      const prefixes = deriveSessionGroupPrefixes(rooms, showInSidebar);
      expect(prefixes.get("former")).toEqual({
        formerSeats: [
          { roomId: "room-a", memberId: "seat-1" },
          { roomId: "room-a", memberId: "seat-2" },
          { roomId: "room-b", memberId: "seat-2" },
        ],
      });
      expect(prefixes.get("last")).toEqual({
        formerSeats: [{ roomId: "room-b", memberId: "seat-2" }],
      });
    }
  });

  it("gives a current seat priority even when its room title is empty or its prefix is hidden", () => {
    const rooms = [
      makeRoom("old", "Old room", [{ memberId: "seat-1", threadId: "thread", status: "removed" }]),
      makeRoom("current", "", [{ memberId: "seat-2", threadId: "thread" }]),
    ];
    expect(deriveSessionGroupPrefixes(rooms, true).get("thread")).toEqual({
      roomId: "current",
      title: "",
    });
    expect(deriveSessionGroupPrefixes(rooms, false).has("thread")).toBe(false);
  });
});

describe("deriveSidebarGroupRooms", () => {
  it("flags unread group messages only when a recorded read cursor is behind and the room is not selected", () => {
    const rooms = [
      makeRoom("room-no-cursor", "No cursor", [{ memberId: "m1", threadId: "t1" }]),
      makeRoom("room-behind", "Behind", [{ memberId: "m2", threadId: "t2" }], { lastSeq: 9 }),
      makeRoom("room-caught-up", "Caught up", [{ memberId: "m3", threadId: "t3" }], { lastSeq: 4 }),
      makeRoom("room-selected", "Selected", [{ memberId: "m4", threadId: "t4" }], { lastSeq: 9 }),
    ];
    const items = deriveSidebarGroupRooms(rooms, undefined, {
      lastReadSeqByRoom: { "room-behind": 5, "room-caught-up": 4, "room-selected": 5 },
      selectedRoomId: "room-selected",
    });
    expect(Object.fromEntries(items.map((item) => [item.roomId, item.hasUnreadMessages]))).toEqual({
      "room-no-cursor": false,
      "room-behind": true,
      "room-caught-up": false,
      "room-selected": false,
    });
    // Callers that do not pass read cursors keep the legacy projection shape.
    expect(deriveSidebarGroupRooms(rooms)[0]).not.toHaveProperty("hasUnreadMessages");
  });

  it("keeps legacy members without showInSidebar visible and hides only explicit showInSidebar: false", () => {
    expect(isGroupMemberVisibleInSidebar({})).toBe(true);
    expect(isGroupMemberVisibleInSidebar({ showInSidebar: true })).toBe(true);
    expect(isGroupMemberVisibleInSidebar({ showInSidebar: false })).toBe(false);

    const rooms = deriveSidebarGroupRooms([
      makeRoom("room-1", "Ops", [
        { memberId: "m-legacy", threadId: "t-legacy", status: "active" },
        {
          memberId: "m-hidden",
          threadId: "t-hidden",
          formerThreadIds: ["t-former"],
          status: "muted",
          showInSidebar: false,
        },
        { memberId: "m-visible", threadId: "t-visible", status: "active", showInSidebar: true },
        { memberId: "m-removed", threadId: "t-removed", status: "removed", showInSidebar: false },
      ]),
    ]);

    expect(rooms).toHaveLength(1);
    expect(rooms[0]?.memberThreadIds).toEqual([
      SessionId("t-legacy"),
      SessionId("t-hidden"),
      SessionId("t-visible"),
    ]);
    expect(rooms[0]?.hiddenMemberThreadIds).toEqual([SessionId("t-hidden")]);
    expect(rooms[0]?.members).toEqual([
      {
        memberId: "m-legacy",
        threadId: SessionId("t-legacy"),
        displayName: "m-legacy",
        openable: true,
      },
      {
        memberId: "m-hidden",
        threadId: SessionId("t-hidden"),
        formerThreadIds: [SessionId("t-former")],
        displayName: "m-hidden",
        openable: true,
      },
      {
        memberId: "m-visible",
        threadId: SessionId("t-visible"),
        displayName: "m-visible",
        openable: true,
      },
    ]);
  });

  it("uses only verified viewer routes for third-host sidebar rows, including local seats and former Threads", () => {
    const owner = "remote-peer:owner";
    const direct = "remote-peer:direct";
    const scoped = (peer: string, thread = "shared") =>
      `web-remote:${btoa(JSON.stringify([owner, `${peer}\0${thread}`])).replace(/=+$/u, "")}`;
    const target = (thread: string) =>
      `web-remote:${btoa(JSON.stringify([direct, thread])).replace(/=+$/u, "")}`;
    const remote = { hostId: direct, displayName: "Direct", state: "connected", online: true };
    const room = makeRoom(
      "r",
      "Remote",
      [
        {
          memberId: "other",
          hostId: owner,
          threadId: scoped(owner),
          formerThreadIds: [scoped(owner, "old")],
          remote,
        },
        { memberId: "self", hostId: "remote-peer:self", threadId: scoped("remote-peer:self") },
      ],
      {
        remote: {
          hostId: owner,
          displayName: "Owner",
          state: "connected",
          memberHostIds: { [owner]: direct, "remote-peer:self": "local" },
        },
      },
    );
    const members = deriveSidebarGroupRooms([room])[0]!.members!;
    expect(members[0]).toMatchObject({
      threadId: target("shared"),
      formerThreadIds: [target("old")],
      openable: true,
      remote,
    });
    expect(members[1]).toMatchObject({ threadId: "shared", openable: true });
    expect(members[1]?.remote).toBeUndefined();
    expect(room.members[0]?.threadId).toBe(scoped(owner));
    // The selected row, native session and return banner must share the viewer's ID.
    const openNativeThread = vi.fn();
    const store = makeGroupStore([room], true, { openNativeThread });
    for (const { threadId } of members) {
      store.jumpToMemberThread(room.roomId, threadId);
      expect(openNativeThread).toHaveBeenLastCalledWith(threadId);
      expect(store.store.getSnapshot().returnToGroupThreadId).toBe(threadId);
    }
    const hidden = { ...room.members[0]!, showInSidebar: false };
    const offline = { ...hidden, remote: { ...remote, state: "offline", online: false } };
    const [disconnected, unmapped] = deriveSidebarGroupRooms([
      { ...room, members: [offline] },
      {
        ...room,
        members: [hidden, room.members[1]!],
        remote: { ...room.remote!, memberHostIds: {} },
      },
    ]);
    expect(disconnected?.members?.[0]?.openable).toBe(false);
    expect(unmapped?.members?.map((m) => m.openable)).toEqual([false, false]);
    for (const item of [disconnected, unmapped]) {
      expect(item?.members?.[0]?.threadId).toBe(scoped(owner));
      expect(item?.memberThreadIds?.[0]).toBe(scoped(owner));
      expect(item?.hiddenMemberThreadIds).toEqual([scoped(owner)]);
    }
  });

  it("derives remote member openable from peer online state while keeping transitive foreign-peer members disabled", () => {
    const rooms = deriveSidebarGroupRooms([
      makeRoom(
        "room-remote-online",
        "Remote Online",
        [
          { memberId: "m-online", threadId: "web-remote:p1-t1", status: "active" },
          {
            memberId: "m-transitive",
            threadId: "web-remote:p1-p2-t2",
            hostId: "remote-peer:p2",
            status: "active",
          },
        ],
        {
          remote: {
            hostId: "remote-peer:p1",
            displayName: "Peer One",
            state: "connected",
            color: "#123456",
          },
        },
      ),
      makeRoom(
        "room-remote-offline",
        "Remote Offline",
        [{ memberId: "m-r", threadId: "t-r", status: "active" }],
        {
          remote: { hostId: "remote-peer:p1", displayName: "Peer One", state: "offline" },
        },
      ),
      makeRoom("room-local-mixed", "Local Mixed", [
        {
          memberId: "m-mixed-on",
          threadId: "web-remote:p1-t3",
          hostId: "remote-peer:p1",
          remote: {
            hostId: "remote-peer:p1",
            displayName: "Peer One",
            state: "connected",
            online: true,
          },
          status: "active",
        },
        {
          memberId: "m-mixed-off",
          threadId: "web-remote:p2-t4",
          hostId: "remote-peer:p2",
          remote: {
            hostId: "remote-peer:p2",
            displayName: "Peer Two",
            state: "offline",
            online: false,
          },
          status: "active",
        },
      ]),
    ]);
    expect(rooms[0]?.members).toEqual([
      {
        memberId: "m-online",
        threadId: SessionId("web-remote:p1-t1"),
        displayName: "m-online",
        openable: true,
        remote: {
          hostId: "remote-peer:p1",
          displayName: "Peer One",
          state: "connected",
          color: "#123456",
          online: true,
        },
      },
      {
        memberId: "m-transitive",
        threadId: SessionId("web-remote:p1-p2-t2"),
        displayName: "m-transitive",
        directHostId: null,
        openable: false,
        remote: {
          hostId: "remote-peer:p2",
          displayName: "p2",
          online: false,
        },
      },
    ]);
    expect(rooms[1]?.members).toEqual([
      {
        memberId: "m-r",
        threadId: SessionId("t-r"),
        displayName: "m-r",
        openable: false,
        remote: {
          hostId: "remote-peer:p1",
          displayName: "Peer One",
          state: "offline",
          online: false,
        },
      },
    ]);
    expect(rooms[2]?.members).toEqual([
      {
        memberId: "m-mixed-on",
        threadId: SessionId("web-remote:p1-t3"),
        displayName: "m-mixed-on",
        openable: true,
        remote: {
          hostId: "remote-peer:p1",
          displayName: "Peer One",
          state: "connected",
          online: true,
        },
      },
      {
        memberId: "m-mixed-off",
        threadId: SessionId("web-remote:p2-t4"),
        displayName: "m-mixed-off",
        openable: false,
        remote: {
          hostId: "remote-peer:p2",
          displayName: "Peer Two",
          state: "offline",
          online: false,
        },
      },
    ]);
  });

  it("gates per-member sidebar visibility toggle on host support and remote peer capability", () => {
    expect(canToggleMemberSidebarVisibility({}, true)).toBe(true);
    expect(canToggleMemberSidebarVisibility({}, false)).toBe(false);
    expect(
      canToggleMemberSidebarVisibility(
        {
          remote: {
            hostId: "remote-peer:p1",
            displayName: "Peer",
            memberSidebarVisibility: true,
          },
        },
        true,
      ),
    ).toBe(true);
    expect(
      canToggleMemberSidebarVisibility(
        {
          remote: {
            hostId: "remote-peer:v34",
            displayName: "Legacy v0.34.0 Peer",
          },
        },
        true,
      ),
    ).toBe(false);
  });

  it("gates shared room memory on remote peer capability while enabling local rooms", () => {
    expect(canAccessGroupSharedMemory({})).toBe(true);
    expect(
      canAccessGroupSharedMemory({
        remote: {
          hostId: "remote-peer:p1",
          displayName: "Peer",
          sharedMemory: true,
        },
      }),
    ).toBe(true);
    expect(
      canAccessGroupSharedMemory({
        remote: {
          hostId: "remote-peer:v34",
          displayName: "Legacy v0.34.0 Peer",
        },
      }),
    ).toBe(false);
  });

  it("gates configurable memoryMaxBytes on dedicated remote capability so v0.35.x peers hide the setting", () => {
    expect(canConfigureGroupSharedMemoryMaxBytes({})).toBe(true);
    expect(
      canConfigureGroupSharedMemoryMaxBytes({
        remote: {
          hostId: "remote-peer:new",
          displayName: "New Peer",
          sharedMemory: true,
          sharedMemoryMaxBytes: true,
        },
      }),
    ).toBe(true);
    expect(
      canConfigureGroupSharedMemoryMaxBytes({
        remote: {
          hostId: "remote-peer:v35",
          displayName: "v0.35.1 Peer",
          sharedMemory: true,
        },
      }),
    ).toBe(false);
  });
});

describe("parseGroupMaxAgentHopsInput", () => {
  it("accepts only non-negative integers in 0..200 and rejects negatives, decimals, and junk", () => {
    expect(parseGroupMaxAgentHopsInput("0")).toBe(0);
    expect(parseGroupMaxAgentHopsInput(" 0 ")).toBe(0);
    expect(parseGroupMaxAgentHopsInput("1")).toBe(1);
    expect(parseGroupMaxAgentHopsInput("10")).toBe(10);
    expect(parseGroupMaxAgentHopsInput("200")).toBe(200);
    for (const invalid of ["-1", "-0", "0.5", "1.5", "201", "1e2", "", "   ", "0a", "abc"]) {
      expect(parseGroupMaxAgentHopsInput(invalid)).toBeNull();
    }
  });
});

describe("parseGroupMemoryMaxKbInput & groupMemoryMaxBytesToKb", () => {
  it("accepts integer KB values in 1..256 and rejects zero, negatives, decimals, and out-of-range strings", () => {
    expect(parseGroupMemoryMaxKbInput("1")).toBe(1);
    expect(parseGroupMemoryMaxKbInput("4")).toBe(4);
    expect(parseGroupMemoryMaxKbInput(" 16 ")).toBe(16);
    expect(parseGroupMemoryMaxKbInput("256")).toBe(256);
    for (const invalid of ["0", "-1", "257", "4.5", "1e2", "", "   ", "16kb", "abc"]) {
      expect(parseGroupMemoryMaxKbInput(invalid)).toBeNull();
    }
  });

  it("converts byte limits to rounded and clamped integer KB values", () => {
    expect(groupMemoryMaxBytesToKb(1_024)).toBe(1);
    expect(groupMemoryMaxBytesToKb(4_096)).toBe(4);
    expect(groupMemoryMaxBytesToKb(16_384)).toBe(16);
    expect(groupMemoryMaxBytesToKb(262_144)).toBe(256);
    expect(groupMemoryMaxBytesToKb(5_000)).toBe(5);
    expect(groupMemoryMaxBytesToKb(512)).toBe(1);
    expect(groupMemoryMaxBytesToKb(500_000)).toBe(256);
  });
});

describe("createRoomMemoryMaxBytesCoordinator", () => {
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };

  it("overrides non-KiB byte limits, serializes A -> B -> A, re-associates same-target resubmits, and drains queued writes across detach", async () => {
    const roomId = "room-1";
    const pendingHistory: Array<number | null> = [];
    const rollbacks: string[] = [];
    const detachedErrors: string[] = [];
    const coordinator = createRoomMemoryMaxBytesCoordinator();
    const observer = {
      onPendingChange: (next: number | null) => pendingHistory.push(next),
      onRollback: (err: unknown) =>
        rollbacks.push(err instanceof Error ? err.message : String(err)),
    };
    expect(coordinator.attach(roomId, observer)).toBeNull();

    // 1. Non-KiB byte limit (1500 B displays as 1 KB): explicit 1 KB (1024 B) still submits.
    const submittedBytes: number[] = [];
    expect(
      coordinator.submit(roomId, 1_024, 1_500, async (bytes) => {
        submittedBytes.push(bytes);
      }),
    ).toBe(true);
    await flush();
    expect(submittedBytes).toEqual([1_024]);
    expect(pendingHistory).toEqual([1_024, null]);

    // 2. Rapid 4 KB -> 16 KB -> 4 KB while 16 KB is still in-flight serializes 4 KB next.
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const calls: number[] = [];
    const applySerial = (bytes: number): Promise<void> => {
      calls.push(bytes);
      return new Promise<void>((resolve) => {
        if (calls.length === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    };
    expect(coordinator.submit(roomId, 16_384, 4_096, applySerial)).toBe(true);
    expect(coordinator.submit(roomId, 4_096, 4_096, applySerial)).toBe(true);
    expect(calls).toEqual([16_384]);
    resolveFirst();
    await flush();
    expect(calls).toEqual([16_384, 4_096]);
    resolveSecond();
    await flush();
    expect(rollbacks).toEqual([]);

    // 3. Stale failure when a newer submit is queued must not roll back or drop the newer submit.
    let rejectStale!: (err: Error) => void;
    let resolveNewer!: () => void;
    const raceCalls: number[] = [];
    const applyRace = (bytes: number): Promise<void> => {
      raceCalls.push(bytes);
      return new Promise<void>((resolve, reject) => {
        if (raceCalls.length === 1) rejectStale = reject;
        else resolveNewer = resolve;
      });
    };
    expect(coordinator.submit(roomId, 16_384, 4_096, applyRace)).toBe(true);
    expect(coordinator.submit(roomId, 32_768, 4_096, applyRace)).toBe(true);
    rejectStale(new Error("stale failure"));
    await flush();
    expect(rollbacks).toEqual([]);
    expect(raceCalls).toEqual([16_384, 32_768]);
    resolveNewer();
    await flush();
    expect(rollbacks).toEqual([]);

    // 4. Unsubmitted typing during in-flight request suppresses rollback on failure.
    let rejectDuringEdit!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectDuringEdit = reject)),
      ),
    ).toBe(true);
    coordinator.markEdited(roomId);
    rejectDuringEdit(new Error("superseded by typing"));
    await flush();
    expect(rollbacks).toEqual([]);

    // 5. Editing to 32 then back to 16 and explicitly re-submitting re-associates failure ownership.
    let rejectResubmitted!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectResubmitted = reject)),
      ),
    ).toBe(true);
    coordinator.markEdited(roomId);
    expect(coordinator.submit(roomId, 16_384, 4_096, async () => {})).toBe(false);
    rejectResubmitted(new Error("resubmitted failure"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure"]);

    // 6. Detaching on room switch/unmount still drains queued writes and reports detached failures.
    let resolveBeforeNav!: () => void;
    let rejectAfterNav!: (err: Error) => void;
    const navCalls: number[] = [];
    const applyNav = (bytes: number): Promise<void> => {
      navCalls.push(bytes);
      return new Promise<void>((resolve, reject) => {
        if (navCalls.length === 1) resolveBeforeNav = resolve;
        else rejectAfterNav = reject;
      });
    };
    const onDetachedError = (err: unknown) =>
      detachedErrors.push(err instanceof Error ? err.message : String(err));
    expect(coordinator.submit(roomId, 16_384, 4_096, applyNav, onDetachedError)).toBe(true);
    expect(coordinator.submit(roomId, 32_768, 4_096, applyNav, onDetachedError)).toBe(true);
    coordinator.detach(roomId, observer);
    resolveBeforeNav();
    await flush();
    expect(navCalls).toEqual([16_384, 32_768]);
    // Re-attaching before the queued write finishes surfaces the in-flight target immediately.
    expect(coordinator.getPendingBytes(roomId)).toBe(32_768);
    expect(coordinator.attach(roomId, observer)).toBe(32_768);
    coordinator.detach(roomId, observer);
    rejectAfterNav(new Error("background save failed"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure"]);
    expect(detachedErrors).toEqual(["background save failed"]);

    // 7. Typing an unsubmitted draft, leaving, and re-attaching restores pending ownership so failure rolls back;
    //    typing again after re-attach still suppresses rollback.
    let resolveFirstReattach!: () => void;
    let rejectQueuedReattach!: (err: Error) => void;
    const reattachCalls: number[] = [];
    const applyReattach = (bytes: number): Promise<void> => {
      reattachCalls.push(bytes);
      return new Promise<void>((resolve, reject) => {
        if (reattachCalls.length === 1) resolveFirstReattach = resolve;
        else rejectQueuedReattach = reject;
      });
    };
    expect(coordinator.attach(roomId, observer)).toBeNull();
    expect(coordinator.submit(roomId, 16_384, 4_096, applyReattach)).toBe(true);
    expect(coordinator.submit(roomId, 32_768, 4_096, applyReattach)).toBe(true);
    // Unsubmitted edit to 64 before leaving.
    coordinator.markEdited(roomId);
    coordinator.detach(roomId, observer);
    // Re-attach restores pending 32 and re-associates failure ownership.
    expect(coordinator.attach(roomId, observer)).toBe(32_768);
    resolveFirstReattach();
    await flush();
    rejectQueuedReattach(new Error("reattached save failed"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure", "reattached save failed"]);
    expect(coordinator.getPendingBytes(roomId)).toBeNull();

    // New edit AFTER re-attach still protects the new draft from rollback.
    let rejectAfterReattachEdit!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectAfterReattachEdit = reject)),
      ),
    ).toBe(true);
    coordinator.detach(roomId, observer);
    expect(coordinator.attach(roomId, observer)).toBe(16_384);
    coordinator.markEdited(roomId);
    rejectAfterReattachEdit(new Error("edited after reattach"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure", "reattached save failed"]);

    // 8. Discarding an invalid/unsubmitted draft via reassociatePending restores rollback ownership,
    //    while another markEdited afterwards suppresses rollback again.
    let rejectAfterRestore!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectAfterRestore = reject)),
      ),
    ).toBe(true);
    coordinator.markEdited(roomId);
    expect(coordinator.reassociatePending(roomId)).toBe(16_384);
    rejectAfterRestore(new Error("failed after draft discarded"));
    await flush();
    expect(rollbacks).toEqual([
      "resubmitted failure",
      "reattached save failed",
      "failed after draft discarded",
    ]);
    expect(coordinator.reassociatePending(roomId)).toBeNull();
  });
});

describe("mergeRoomSnapshot", () => {
  it("preserves newer core room progress while still adopting higher memoryVersion from late responses", () => {
    const newerCore = makeRoom("room-1", "Ops", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 10,
      rosterVersion: 3,
      humanEpoch: 2,
      memoryVersion: 1,
      updatedAt: "2026-06-01T10:10:00.000Z",
    });
    const staleMemoryResponse = makeRoom("room-1", "Ops", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 8,
      rosterVersion: 2,
      humanEpoch: 2,
      memoryVersion: 2,
      updatedAt: "2026-06-01T10:11:00.000Z",
    });

    const merged = mergeRoomSnapshot(newerCore, staleMemoryResponse);
    expect(merged.lastSeq).toBe(10);
    expect(merged.rosterVersion).toBe(3);
    expect(merged.memoryVersion).toBe(2);
    expect(merged.updatedAt).toBe("2026-06-01T10:11:00.000Z");

    const newerCoreOlderMemory = makeRoom("room-1", "Ops", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 12,
      rosterVersion: 3,
      humanEpoch: 2,
      memoryVersion: 1,
      updatedAt: "2026-06-01T10:12:00.000Z",
    });
    const merged2 = mergeRoomSnapshot(merged, newerCoreOlderMemory);
    expect(merged2.lastSeq).toBe(12);
    expect(merged2.memoryVersion).toBe(2);
  });
});

describe("resolveGroupEditorWorktreeState", () => {
  it("distinguishes non-Git, empty unborn repo, unresolvable HEAD with history, committed repo, checking/error fallback, projectless, and legacy remote peers", () => {
    // Projectless auto-allocated directory
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "",
        hasWorktreeMember: true,
        inspection: {
          status: "idle",
          isGitRepo: false,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: true,
        },
      }),
    ).toEqual({ canUseWorktree: true, noticeKind: "projectless" });

    // Inspection loading vs failed/idle on local cwd distinguish active checking from failed verification
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "/tmp/local-dir",
        hasWorktreeMember: true,
        inspection: {
          status: "loading",
          isGitRepo: false,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: true,
        },
      }),
    ).toEqual({ canUseWorktree: true, noticeKind: "checking" });
    for (const status of ["error", "idle"] as const) {
      expect(
        resolveGroupEditorWorktreeState({
          effectiveCwd: "/tmp/local-dir",
          hasWorktreeMember: true,
          inspection: {
            status,
            isGitRepo: false,
            hasCommits: false,
            hasHeadCommit: false,
            autoInitGitSupported: true,
          },
        }),
      ).toEqual({ canUseWorktree: true, noticeKind: "check-failed" });
    }

    // Non-Git directory
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "/tmp/non-git",
        hasWorktreeMember: true,
        inspection: {
          status: "ready",
          isGitRepo: false,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: true,
        },
      }),
    ).toEqual({ canUseWorktree: true, noticeKind: "no-git" });

    // Empty unborn Git repository (zero commits anywhere)
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "/tmp/empty-repo",
        hasWorktreeMember: true,
        inspection: {
          status: "ready",
          isGitRepo: true,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: true,
        },
      }),
    ).toEqual({ canUseWorktree: true, noticeKind: "no-commits" });

    // Existing-history repository with unresolvable HEAD (e.g. unborn orphan branch)
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "/tmp/orphan-branch-repo",
        hasWorktreeMember: true,
        inspection: {
          status: "ready",
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: false,
          autoInitGitSupported: true,
        },
      }),
    ).toEqual({ canUseWorktree: true, noticeKind: "head-unresolved" });

    // Committed repository with resolvable HEAD needs no notice
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "/tmp/committed-repo",
        hasWorktreeMember: true,
        inspection: {
          status: "ready",
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        },
      }),
    ).toEqual({ canUseWorktree: true, noticeKind: null });

    // Legacy remote peer without autoInitGitSupported on non-Git path disables worktree
    expect(
      resolveGroupEditorWorktreeState({
        effectiveCwd: "/srv/non-git",
        hasWorktreeMember: true,
        inspection: {
          status: "ready",
          isGitRepo: false,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: false,
        },
      }),
    ).toEqual({ canUseWorktree: false, noticeKind: null });
  });
});

describe("groups timeout, recovery, and remote capability gates", () => {
  afterEach(() => {
    setGroupRpcTransport(undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("applies the 15s timeout only to read-only group RPCs and never aborts non-idempotent writes", async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; signal: AbortSignal | undefined }> = [];
    const pendingResolvers: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), signal: init?.signal ?? undefined });
        return new Promise<Response>((resolve, reject) => {
          pendingResolvers.push(resolve);
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }),
    );

    const readCases: Array<() => Promise<unknown>> = [
      () => groupsApi.list({}),
      () => groupsApi.get({ roomId: "11111111-1111-4111-8111-111111111111" }),
      () => groupsApi.readMessages({ roomId: "11111111-1111-4111-8111-111111111111" }),
      () => groupsApi.readMemory({ roomId: "11111111-1111-4111-8111-111111111111" }),
      () => groupsApi.inspectCwd({ cwd: "/workspace/demo" }),
    ];

    for (const invokeRead of readCases) {
      const idx = calls.length;
      const pending = invokeRead();
      const rejection = expect(pending).rejects.toSatisfy(
        (err: unknown) => err instanceof GroupRequestError && err.code === "timeout",
      );
      await vi.advanceTimersByTimeAsync(GROUP_REQUEST_TIMEOUT_MS);
      await rejection;
      expect(calls[idx]?.signal?.aborted).toBe(true);
    }

    // Write RPCs must not attach a timeout abort signal and must survive past GROUP_REQUEST_TIMEOUT_MS.
    const writeStartIdx = calls.length;
    const createdRoom = makeRoom("room-created", "Created", []);
    const pendingCreate = groupsApi.create({ defaultCwd: "/workspace/demo", members: [] });
    const pendingPost = groupsApi.postMessage({
      roomId: "11111111-1111-4111-8111-111111111111",
      content: "hello",
    });
    const pendingAddMember = groupsApi.addMember({
      roomId: "11111111-1111-4111-8111-111111111111",
      member: { kind: "harness", harnessId: "claude-code" },
    });
    const pendingUpdate = groupsApi.update({
      roomId: "11111111-1111-4111-8111-111111111111",
      title: "Renamed",
    });

    await vi.advanceTimersByTimeAsync(GROUP_REQUEST_TIMEOUT_MS * 2);

    for (let i = writeStartIdx; i < calls.length; i += 1) {
      expect(calls[i]?.signal).toBeUndefined();
    }

    const okJson = (value: unknown) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ result: { ok: true, value } }),
      }) as Response;
    pendingResolvers[writeStartIdx]?.(okJson({ room: createdRoom }));
    pendingResolvers[writeStartIdx + 1]?.(okJson({ room: createdRoom, awakenedMemberIds: [] }));
    pendingResolvers[writeStartIdx + 2]?.(okJson({ room: createdRoom }));
    pendingResolvers[writeStartIdx + 3]?.(okJson({ room: createdRoom }));

    await expect(pendingCreate).resolves.toEqual({ room: createdRoom });
    await expect(pendingPost).resolves.toEqual({ room: createdRoom, awakenedMemberIds: [] });
    await expect(pendingAddMember).resolves.toEqual({ room: createdRoom });
    await expect(pendingUpdate).resolves.toEqual({ room: createdRoom });
  });

  it("tracks loading, failedHostIds, and upsertRoom recovery in GroupStore and sidebarStatus", async () => {
    const room = makeRoom("room-1", "Local Room", [{ memberId: "m1", threadId: "t1" }]);
    const createdRoom = makeRoom("room-2", "Created Room", [{ memberId: "m2", threadId: "t2" }]);
    let callCount = 0;
    let resolveLoadingList: ((value: unknown) => void) | undefined;
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/create") {
        return { room: createdRoom } as never;
      }
      callCount += 1;
      if (callCount === 1) {
        return await new Promise((resolve) => {
          resolveLoadingList = resolve;
        });
      }
      if (callCount === 2) {
        throw new Error("temporary offline");
      }
      return { rooms: [room] } as never;
    });

    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });

    const firstRefresh = store.refreshRooms();
    expect(store.sidebarStatus.getSnapshot()).toEqual({
      loading: true,
      listError: false,
      failedHostIds: [],
    });
    resolveLoadingList?.({ rooms: [room], failedHostIds: ["remote-peer:peer-a"] });
    await firstRefresh;

    expect(store.store.getSnapshot().failedHostIds).toEqual(["remote-peer:peer-a"]);
    expect(store.sidebarStatus.getSnapshot()).toEqual({
      loading: false,
      listError: false,
      failedHostIds: ["remote-peer:peer-a"],
    });

    // When list refresh fails and a room is created via upsertRoom, sidebarStatus clears listError.
    await expect(store.refreshRooms()).rejects.toThrow("temporary offline");
    expect(store.sidebarStatus.getSnapshot()).toEqual({
      loading: false,
      listError: true,
      failedHostIds: ["remote-peer:peer-a"],
    });

    await store.createRoom({ defaultCwd: "/workspace/demo", members: [] });
    expect(store.store.getSnapshot().listStatus).toBe("ready");
    expect(store.store.getSnapshot().listError).toBeNull();
    expect(store.sidebarStatus.getSnapshot()).toEqual({
      loading: false,
      listError: false,
      failedHostIds: ["remote-peer:peer-a"],
    });

    await store.refreshRooms();
    expect(store.store.getSnapshot().failedHostIds).toEqual([]);
    expect(store.sidebarStatus.getSnapshot()).toEqual({
      loading: false,
      listError: false,
      failedHostIds: [],
    });
  });

  it("retries initial load failure, recovers on foreground/online, and stops after dispose", async () => {
    vi.useFakeTimers();
    let listAttempt = 0;
    const room = makeRoom("room-1", "Recovered Room", [{ memberId: "m1", threadId: "t1" }]);
    setGroupRpcTransport(async () => {
      listAttempt += 1;
      if (listAttempt === 1) throw new Error("vpn cold start");
      if (listAttempt === 2) {
        return { rooms: [room], failedHostIds: ["remote-peer:peer-b"] } as never;
      }
      return { rooms: [room] } as never;
    });

    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });

    let prefAttempt = 0;
    const docListeners = new Map<string, Set<EventListener>>();
    const winListeners = new Map<string, Set<EventListener>>();
    const fakeDoc = {
      visibilityState: "hidden" as DocumentVisibilityState,
      addEventListener: (type: string, fn: EventListener) => {
        const set = docListeners.get(type) ?? new Set<EventListener>();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    const fakeWin = {
      addEventListener: (type: string, fn: EventListener) => {
        const set = winListeners.get(type) ?? new Set<EventListener>();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    const handle = startGroupListRecovery({
      groupStore: store,
      fetchPreferences: async () => {
        prefAttempt += 1;
        if (prefAttempt === 1) throw new Error("prefs unavailable");
        return { showGroupChatsInSidebar: true };
      },
      doc: fakeDoc,
      win: fakeWin,
      nav: { onLine: true },
    });

    // Flush initial load & preference rejection
    await vi.advanceTimersByTimeAsync(0);
    expect(listAttempt).toBe(1);
    expect(prefAttempt).toBe(1);
    expect(store.store.getSnapshot().listStatus).toBe("error");

    // Delayed startup retry fires after 2_500ms and succeeds with a failed remote peer
    await vi.advanceTimersByTimeAsync(INITIAL_GROUP_LOAD_RETRY_DELAY_MS);
    expect(listAttempt).toBe(2);
    expect(store.store.getSnapshot().listStatus).toBe("ready");
    expect(store.store.getSnapshot().failedHostIds).toEqual(["remote-peer:peer-b"]);

    // Returning to foreground retries failed remote host AND unsynced preferences
    fakeDoc.visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({} as Event);
    await vi.advanceTimersByTimeAsync(0);
    expect(listAttempt).toBe(3);
    expect(prefAttempt).toBe(2);
    expect(store.store.getSnapshot().failedHostIds).toEqual([]);

    // Once healthy and preferences synced, online event does not trigger redundant calls
    for (const fn of winListeners.get("online") ?? []) fn({} as Event);
    await vi.advanceTimersByTimeAsync(0);
    expect(listAttempt).toBe(3);
    expect(prefAttempt).toBe(2);

    // After dispose, listeners are removed
    handle.dispose();
    expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
    expect(winListeners.get("online")?.size ?? 0).toBe(0);
  });

  it("silently retries partial remote failures with backoff while visible and pauses while hidden", async () => {
    vi.useFakeTimers();
    let listAttempt = 0;
    const localRoom = makeRoom("room-1", "Local Room", [{ memberId: "m1", threadId: "t1" }]);
    const remoteRoom = makeRoom("remote:peer-a:room-2", "Remote Room", [
      { memberId: "m2", threadId: "t2" },
    ]);
    setGroupRpcTransport(async () => {
      listAttempt += 1;
      if (listAttempt <= 3) {
        return { rooms: [localRoom], failedHostIds: ["remote-peer:peer-a"] } as never;
      }
      return { rooms: [localRoom, remoteRoom] } as never;
    });

    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });

    const docListeners = new Map<string, Set<EventListener>>();
    const winListeners = new Map<string, Set<EventListener>>();
    const fakeDoc = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (type: string, fn: EventListener) => {
        const set = docListeners.get(type) ?? new Set<EventListener>();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    const fakeWin = {
      addEventListener: (type: string, fn: EventListener) => {
        const set = winListeners.get(type) ?? new Set<EventListener>();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    const handle = startGroupListRecovery({
      groupStore: store,
      fetchPreferences: async () => ({ showGroupChatsInSidebar: true }),
      doc: fakeDoc,
      win: fakeWin,
      nav: { onLine: true },
    });

    // Initial load returns partial remote failure while visible
    await vi.advanceTimersByTimeAsync(0);
    expect(listAttempt).toBe(1);
    expect(store.store.getSnapshot().failedHostIds).toEqual(["remote-peer:peer-a"]);

    // First background backoff retry fires after 3_000ms and still sees partial failure
    await vi.advanceTimersByTimeAsync(GROUP_LIST_RECOVERY_RETRY_DELAYS_MS[0] - 1);
    expect(listAttempt).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listAttempt).toBe(2);
    expect(store.store.getSnapshot().failedHostIds).toEqual(["remote-peer:peer-a"]);

    // Second backoff retry waits 6_000ms
    await vi.advanceTimersByTimeAsync(GROUP_LIST_RECOVERY_RETRY_DELAYS_MS[1] - 1);
    expect(listAttempt).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listAttempt).toBe(3);

    // Switching tab to hidden pauses scheduled retries
    fakeDoc.visibilityState = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({} as Event);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listAttempt).toBe(3);

    // Returning to foreground immediately retries and clears failedHostIds
    fakeDoc.visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({} as Event);
    await vi.advanceTimersByTimeAsync(0);
    expect(listAttempt).toBe(4);
    expect(store.store.getSnapshot().failedHostIds).toEqual([]);
    expect(store.store.getSnapshot().rooms).toHaveLength(2);

    // No further background polling after recovery
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listAttempt).toBe(4);

    handle.dispose();
    expect(winListeners.get("offline")?.size ?? 0).toBe(0);
  });

  it("stops a room via codexhost/groups/stop and falls back to relayPaused=true on legacy hosts", async () => {
    const baseRoom = makeRoom("room-stop-1", "Stop Test", [{ memberId: "m-1", threadId: "t-1" }], {
      relayPaused: false,
    });
    const makeStore = () =>
      new GroupStore({
        selectGroupPanel: () => {},
        closeGroupPanelIfActive: () => {},
        openNativeThread: () => {},
        isGroupPanelActive: () => true,
        markMemberSessionsRead: () => {},
      });

    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    setGroupRpcTransport(async <T>(method: string, args: Record<string, unknown>) => {
      calls.push({ method, args });
      if (method === "codexhost/groups/stop") {
        return {
          room: { ...baseRoom, relayPaused: true },
          clearedPendingMemberIds: ["m-1"],
        } as T;
      }
      throw new Error(`unexpected method ${method}`);
    });
    const store = makeStore();
    const stopped = await store.stopRoom(baseRoom.roomId);
    expect(stopped.relayPaused).toBe(true);
    expect(store.store.getSnapshot().rooms[0]?.relayPaused).toBe(true);
    expect(calls).toEqual([{ method: "codexhost/groups/stop", args: { roomId: baseRoom.roomId } }]);

    // Legacy host without codexhost/groups/stop falls back to codexhost/groups/update { relayPaused: true }.
    const fallbackCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    setGroupRpcTransport(async <T>(method: string, args: Record<string, unknown>) => {
      fallbackCalls.push({ method, args });
      if (method === "codexhost/groups/stop") {
        throw new GroupRequestError("Client method is not available", "rpc/method-not-found");
      }
      if (method === "codexhost/groups/update") {
        return { room: { ...baseRoom, relayPaused: true } } as T;
      }
      throw new Error(`unexpected method ${method}`);
    });
    const legacyStore = makeStore();
    const fallbackRoom = await legacyStore.stopRoom(baseRoom.roomId);
    expect(fallbackRoom.relayPaused).toBe(true);
    expect(fallbackCalls).toEqual([
      { method: "codexhost/groups/stop", args: { roomId: baseRoom.roomId } },
      { method: "codexhost/groups/update", args: { roomId: baseRoom.roomId, relayPaused: true } },
    ]);

    // Legacy v0.35.1 gateway/not-found envelope also falls back to relayPaused: true.
    const gatewayCalls: string[] = [];
    setGroupRpcTransport(async <T>(method: string) => {
      gatewayCalls.push(method);
      if (method === "codexhost/groups/stop") {
        throw new GroupRequestError(
          "codexhost: no handler for codexhost/groups/stop",
          "gateway/not-found",
        );
      }
      if (method === "codexhost/groups/update") {
        return { room: { ...baseRoom, relayPaused: true } } as T;
      }
      throw new Error(`unexpected method ${method}`);
    });
    const gatewayStore = makeStore();
    const gatewayStopped = await gatewayStore.stopRoom(baseRoom.roomId);
    expect(gatewayStopped.relayPaused).toBe(true);
    expect(gatewayCalls).toEqual(["codexhost/groups/stop", "codexhost/groups/update"]);
    expect(gatewayStore.store.getSnapshot().stopErrorByRoom[baseRoom.roomId]).toBeUndefined();

    // Real stop failure (e.g. HTTP 500 or remote offline) does NOT fall back, records stopErrorByRoom,
    // and clears once a subsequent retry succeeds.
    let shouldFail = true;
    const retryCalls: string[] = [];
    setGroupRpcTransport(async <T>(method: string) => {
      retryCalls.push(method);
      if (method === "codexhost/groups/stop") {
        if (shouldFail) throw new GroupRequestError("HTTP 500", "http");
        return {
          room: { ...baseRoom, relayPaused: true },
          clearedPendingMemberIds: [],
        } as T;
      }
      throw new Error(`unexpected method ${method}`);
    });
    const failingStore = makeStore();
    await expect(failingStore.stopRoom(baseRoom.roomId)).rejects.toThrow("HTTP 500");
    expect(retryCalls).toEqual(["codexhost/groups/stop"]);
    expect(failingStore.store.getSnapshot().stopErrorByRoom[baseRoom.roomId]).toBe("HTTP 500");

    shouldFail = false;
    await failingStore.stopRoom(baseRoom.roomId);
    expect(failingStore.store.getSnapshot().stopErrorByRoom[baseRoom.roomId]).toBeUndefined();
  });

  it("gates leader mode controls by local vs remote capability", () => {
    expect(canConfigureGroupLeaderMode({ remote: undefined })).toBe(true);
    expect(
      canConfigureGroupLeaderMode({
        remote: { hostId: "h1", displayName: "Modern", leaderMode: true },
      }),
    ).toBe(true);
    expect(
      canConfigureGroupLeaderMode({
        remote: { hostId: "h2", displayName: "Legacy" },
      }),
    ).toBe(false);
  });
});

describe("GroupStore group message read cursor", () => {
  it("keeps the selected room unread during a background refresh until focus returns", async () => {
    const room = makeRoom("team", "Team", [], { lastSeq: 1 });
    const store = makeGroupStore([room], true, { isGroupPanelActive: () => true });
    store.store.update((draft) => {
      draft.activeRoomId = room.roomId;
      draft.lastReadSeqByRoom = { team: 1 };
    });
    const newer = { ...room, lastSeq: 3 };
    setGroupRpcTransport(
      async (method) =>
        (method === "codexhost/groups/list"
          ? { rooms: [newer] }
          : { room: newer, messages: [] }) as never,
    );
    let focused = false;
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), {
        visibilityState: "visible",
        hasFocus: () => focused,
      }),
    );
    const source = createNotificationRooms();
    const unbind = source.bind(store);
    try {
      await store.refreshRooms();
      expect(store.store.getSnapshot().lastReadSeqByRoom.team).toBe(1);
      expect(store.sidebarRooms.getSnapshot()[0]?.hasUnreadMessages).toBe(true);
      expect(source.rooms.getSnapshot()[0]?.unread).toBe(true);
      focused = true;
      window.dispatchEvent(new Event("focus"));
      expect(store.store.getSnapshot().lastReadSeqByRoom.team).toBe(3);
      expect(store.sidebarRooms.getSnapshot()[0]?.hasUnreadMessages).toBe(false);
      expect(source.rooms.getSnapshot()[0]?.unread).toBe(false);
    } finally {
      unbind();
      vi.unstubAllGlobals();
      setGroupRpcTransport(undefined);
    }
  });

  it("projects unread group messages from the read cursor and selected room, and advances the cursor on batch mark read", () => {
    let panelActive = false;
    const room1 = makeRoom("room-1", "Room 1", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 5,
    });
    const room2 = makeRoom("room-2", "Room 2", [{ memberId: "m2", threadId: "t2" }], {
      lastSeq: 7,
    });
    const store = makeGroupStore([room1, room2], true, {
      isGroupPanelActive: () => panelActive,
    });
    const unreadFlags = () =>
      Object.fromEntries(
        store.sidebarRooms.getSnapshot().map((room) => [room.roomId, room.hasUnreadMessages]),
      );

    // Without a recorded read cursor a room is never reported unread (matches GroupSidebarRow).
    expect(unreadFlags()).toEqual({ "room-1": false, "room-2": false });
    store.store.update((draft) => {
      draft.lastReadSeqByRoom = { "room-1": 5, "room-2": 7 };
    });
    expect(unreadFlags()).toEqual({ "room-1": false, "room-2": false });

    // A background reply bumps room-2's lastSeq while it is not being viewed.
    store.store.update((draft) => {
      draft.rooms = [room1, { ...room2, lastSeq: 10 }];
    });
    expect(unreadFlags()).toEqual({ "room-1": false, "room-2": true });

    // Selecting the room in an active Group Chat panel hides its unread flag without moving the cursor.
    panelActive = true;
    store.store.update((draft) => {
      draft.activeRoomId = "room-2";
    });
    expect(unreadFlags()).toEqual({ "room-1": false, "room-2": false });
    expect(store.store.getSnapshot().lastReadSeqByRoom["room-2"]).toBe(7);
    store.store.update((draft) => {
      draft.activeRoomId = "room-1";
    });
    expect(unreadFlags()).toEqual({ "room-1": false, "room-2": true });

    // "Mark all read" advances the cursor to the latest sequence, ignoring duplicate and unknown ids.
    store.markGroupRoomsRead(["room-2", "room-2", "missing-room"]);
    expect(store.store.getSnapshot().lastReadSeqByRoom).toEqual({ "room-1": 5, "room-2": 10 });
    expect(unreadFlags()).toEqual({ "room-1": false, "room-2": false });
  });
});

describe("GroupStore leader selection queue", () => {
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  afterEach(() => {
    setGroupRpcTransport(undefined);
  });

  it("keeps per-room save order across page unmount/remount so an older queued save cannot overwrite a newer choice", async () => {
    const room1 = makeRoom(
      "room-1",
      "Room 1",
      [
        { memberId: "m-a", threadId: "t-a" },
        { memberId: "m-b", threadId: "t-b" },
        { memberId: "m-c", threadId: "t-c" },
        { memberId: "m-d", threadId: "t-d" },
      ],
      { leaderMemberId: "m-a" },
    );
    const store = makeGroupStore([room1]);

    const sent: Array<{
      roomId: string;
      hasLeaderMemberId: boolean;
      leaderMemberId: string | null | undefined;
    }> = [];
    const deferred: Array<{
      roomId: string;
      hasLeaderMemberId: boolean;
      leaderMemberId: string | null | undefined;
      resolve: (room: GroupRoom) => void;
      reject: (err: unknown) => void;
    }> = [];

    let currentServerRoom = room1;
    setGroupRpcTransport(async (method, params) => {
      if (method !== "codexhost/groups/update") return {} as never;
      const p = params as { roomId: string; leaderMemberId?: string | null };
      const hasLeaderMemberId = Object.prototype.hasOwnProperty.call(p, "leaderMemberId");
      const rawLeaderMemberId = p.leaderMemberId;
      sent.push({
        roomId: p.roomId,
        hasLeaderMemberId,
        leaderMemberId: rawLeaderMemberId,
      });
      return new Promise((resolve, reject) => {
        deferred.push({
          roomId: p.roomId,
          hasLeaderMemberId,
          leaderMemberId: rawLeaderMemberId,
          resolve: (updated) => resolve({ room: updated }),
          reject,
        });
      });
    });

    const applyServerLeader = (
      base: GroupRoom,
      req: { hasLeaderMemberId: boolean; leaderMemberId: string | null | undefined },
    ): GroupRoom => {
      if (!req.hasLeaderMemberId || req.leaderMemberId === undefined) {
        return { ...base, rosterVersion: base.rosterVersion + 1 };
      }
      if (req.leaderMemberId === null) {
        const { leaderMemberId: _removedLeader, ...rest } = base;
        return { ...rest, rosterVersion: base.rosterVersion + 1 };
      }
      return {
        ...base,
        leaderMemberId: req.leaderMemberId,
        rosterVersion: base.rosterVersion + 1,
      };
    };

    // Mount 1: select B (in-flight), then select C (queued).
    store.selectRoomLeader("room-1", "m-b");
    store.selectRoomLeader("room-1", "m-c");
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBe("m-c");
    expect(sent).toEqual([{ roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: "m-b" }]);

    // User switches to a normal conversation (unmounting GroupChatPage/Header) and returns.
    // While B is still in-flight, user selects D -> D supersedes queued C and waits behind B.
    store.selectRoomLeader("room-1", "m-d");
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBe("m-d");
    expect(sent).toEqual([{ roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: "m-b" }]);

    // B finishes -> queue must submit D (not stale C).
    const first = deferred.shift()!;
    currentServerRoom = applyServerLeader(currentServerRoom, first);
    first.resolve(currentServerRoom);
    await flush();

    expect(sent).toEqual([
      { roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: "m-b" },
      { roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: "m-d" },
    ]);
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBe("m-d");

    // Even if user switches away and returns after D is already in-flight and picks off (null),
    // null waits strictly behind D and explicitly sends `leaderMemberId: null`.
    store.selectRoomLeader("room-1", null);
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBeNull();
    expect(sent).toHaveLength(2);

    const second = deferred.shift()!;
    currentServerRoom = applyServerLeader(currentServerRoom, second);
    second.resolve(currentServerRoom);
    await flush();

    expect(sent).toEqual([
      { roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: "m-b" },
      { roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: "m-d" },
      { roomId: "room-1", hasLeaderMemberId: true, leaderMemberId: null },
    ]);

    const third = deferred.shift()!;
    currentServerRoom = applyServerLeader(currentServerRoom, third);
    third.resolve(currentServerRoom);
    await flush();

    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().rooms[0]?.leaderMemberId).toBeUndefined();
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]).toBeUndefined();
  });

  it("retains final save errors for inactive rooms, surfaces notice once on return, and clears on retry or room delete", async () => {
    const room1 = makeRoom(
      "room-1",
      "Room 1",
      [
        { memberId: "m-a", threadId: "t-a" },
        { memberId: "m-b", threadId: "t-b" },
        { memberId: "m-c", threadId: "t-c" },
      ],
      { leaderMemberId: "m-a" },
    );
    const room2 = makeRoom("room-2", "Room 2", [{ memberId: "m-x", threadId: "t-x" }]);
    const store = makeGroupStore([room1, room2]);
    store.store.update((draft) => {
      draft.activeRoomId = "room-1";
    });

    const deferred: Array<{
      roomId: string;
      leaderMemberId: string | null;
      resolve: (room: GroupRoom) => void;
      reject: (err: unknown) => void;
    }> = [];

    let serverRoom1 = room1;
    setGroupRpcTransport(async (method, params) => {
      if (method === "codexhost/groups/delete") return { deleted: true } as never;
      if (method !== "codexhost/groups/update") return {} as never;
      const p = params as { roomId: string; leaderMemberId?: string | null };
      return new Promise((resolve, reject) => {
        deferred.push({
          roomId: p.roomId,
          leaderMemberId: p.leaderMemberId ?? null,
          resolve: (updated) => resolve({ room: updated }),
          reject,
        });
      });
    });

    // Room 1: select B (in-flight) -> select C (queued), then switch to Room 2.
    store.selectRoomLeader("room-1", "m-b");
    store.selectRoomLeader("room-1", "m-c");
    store.store.update((draft) => {
      draft.activeRoomId = "room-2";
    });

    // B succeeds -> C runs and fails while Room 2 is active.
    const reqB = deferred.shift()!;
    serverRoom1 = {
      ...serverRoom1,
      leaderMemberId: "m-b",
      rosterVersion: serverRoom1.rosterVersion + 1,
    };
    reqB.resolve(serverRoom1);
    await flush();

    const reqC = deferred.shift()!;
    reqC.reject(new Error("leader C rejected"));
    await flush();

    // Room 2 has no error; Room 1 keeps C's error and rolls back to saved leader B.
    const snapAfterFail = store.store.getSnapshot();
    expect(snapAfterFail.leaderErrorByRoom["room-2"]).toBeUndefined();
    expect(snapAfterFail.pendingLeaderByRoom["room-1"]).toBeUndefined();
    expect(snapAfterFail.rooms.find((r) => r.roomId === "room-1")?.leaderMemberId).toBe("m-b");
    const retainedError = snapAfterFail.leaderErrorByRoom["room-1"];
    expect(retainedError?.message).toBe("leader C rejected");

    // Returning to Room 1 consumes the one-shot toast notice exactly once while retaining inline error.
    expect(store.consumeRoomLeaderErrorNotice("room-1", retainedError!.seq)).toBe(true);
    expect(store.consumeRoomLeaderErrorNotice("room-1", retainedError!.seq)).toBe(false);
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]?.message).toBe(
      "leader C rejected",
    );

    // Retrying C clears the retained error immediately; if it succeeds, error stays cleared.
    store.selectRoomLeader("room-1", "m-c");
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBe("m-c");

    const retryC = deferred.shift()!;
    serverRoom1 = {
      ...serverRoom1,
      leaderMemberId: "m-c",
      rosterVersion: serverRoom1.rosterVersion + 1,
    };
    retryC.resolve(serverRoom1);
    await flush();

    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().rooms.find((r) => r.roomId === "room-1")?.leaderMemberId).toBe(
      "m-c",
    );

    // Deleting a room with an in-flight leader update clears its queue state and ignores late failure.
    store.selectRoomLeader("room-1", "m-a");
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBe("m-a");
    const staleReq = deferred.shift()!;
    await store.deleteRoom("room-1");
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]).toBeUndefined();

    staleReq.reject(new Error("room deleted"));
    await flush();
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().rooms.some((r) => r.roomId === "room-1")).toBe(false);
  });

  it("does not resurrect a deleted room when a late leader-update success response arrives", async () => {
    const room1 = makeRoom(
      "room-1",
      "Room 1",
      [
        { memberId: "m-a", threadId: "t-a" },
        { memberId: "m-b", threadId: "t-b" },
      ],
      { leaderMemberId: "m-a" },
    );
    const room2 = makeRoom("room-2", "Room 2", [{ memberId: "m-x", threadId: "t-x" }]);
    const store = makeGroupStore([room1, room2]);

    let resolveLateUpdate: ((value: { room: GroupRoom }) => void) | undefined;
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/delete") return { deleted: true } as never;
      if (method === "codexhost/groups/update") {
        return new Promise((resolve) => {
          resolveLateUpdate = resolve as (value: { room: GroupRoom }) => void;
        });
      }
      return {} as never;
    });

    store.selectRoomLeader("room-1", "m-b");
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBe("m-b");

    await store.deleteRoom("room-1");
    expect(store.store.getSnapshot().rooms.map((r) => r.roomId)).toEqual(["room-2"]);

    // Late success response arrives after room-1 was deleted: must NOT re-insert room-1.
    resolveLateUpdate?.({
      room: { ...room1, leaderMemberId: "m-b", rosterVersion: room1.rosterVersion + 1 },
    });
    await flush();

    expect(store.store.getSnapshot().rooms.map((r) => r.roomId)).toEqual(["room-2"]);
    expect(store.store.getSnapshot().pendingLeaderByRoom["room-1"]).toBeUndefined();
    expect(store.store.getSnapshot().leaderErrorByRoom["room-1"]).toBeUndefined();
  });

  it("prevents a slower concurrent refreshRooms snapshot from overwriting a newly saved leader selection", async () => {
    const room1 = makeRoom("room-1", "Room 1", [
      { memberId: "m-a", threadId: "t-a" },
      { memberId: "m-b", threadId: "t-b" },
    ]);
    const updatedRoom1: GroupRoom = {
      ...room1,
      leaderMemberId: "m-b",
      unmentionedMemberId: "m-b",
      leaderSyncedDefaultMember: true,
      rosterVersion: room1.rosterVersion + 1,
    };
    const store = makeGroupStore([room1]);

    let listCallCount = 0;
    let resolveSlowList: ((value: { rooms: GroupRoom[] }) => void) | undefined;
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/list") {
        listCallCount += 1;
        if (listCallCount === 1) {
          return new Promise((resolve) => {
            resolveSlowList = resolve as (value: { rooms: GroupRoom[] }) => void;
          });
        }
        return { rooms: [updatedRoom1] } as never;
      }
      if (method === "codexhost/groups/update") {
        return { room: updatedRoom1 } as never;
      }
      return {} as never;
    });

    // 1. Start a slow list refresh while the room still has no leader.
    const slowListPromise = store.refreshRooms();
    expect(listCallCount).toBe(1);

    // 2. While the slow refresh is in flight, select leader B and let the update finish first.
    store.selectRoomLeader("room-1", "m-b");
    await flush();
    expect(store.store.getSnapshot().rooms[0]?.leaderMemberId).toBe("m-b");

    // 3. The earlier slow list refresh resolves with stale pre-update room1 -> must NOT roll back
    // the saved leader selection, and schedules a follow-up refresh to reconcile cleanly.
    resolveSlowList?.({ rooms: [room1] });
    await slowListPromise;
    expect(store.store.getSnapshot().rooms[0]?.leaderMemberId).toBe("m-b");
    expect(store.store.getSnapshot().rooms[0]?.rosterVersion).toBe(updatedRoom1.rosterVersion);

    await flush();
    expect(listCallCount).toBe(2);
    expect(store.store.getSnapshot().rooms[0]?.leaderMemberId).toBe("m-b");
  });

  it("coalesces burst handleGroupsChanged pushes, preserves room references on unchanged refreshes, trims tail on panel hide, and deduplicates reuseInflight loads", async () => {
    vi.useFakeTimers();
    try {
      let panelActive = true;
      const room1 = makeRoom("room-1", "Room 1", [{ memberId: "m-a", threadId: "t-a" }]);
      const store = makeGroupStore([room1], true, { isGroupPanelActive: () => panelActive });
      store.store.update((draft) => {
        draft.activeRoomId = "room-1";
      });

      let listCalls = 0;
      let getCalls = 0;
      const makeMsg = (seq: number) => ({
        roomId: "room-1",
        seq,
        messageId: `msg-${String(seq)}`,
        senderType: "agent" as const,
        senderMemberId: "m-a",
        senderName: "A",
        content: `Body ${String(seq)}`,
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-06-01T10:00:00.000Z",
      });
      let serverRoom = structuredClone(room1);
      let serverMessages = Array.from({ length: 80 }, (_, i) => makeMsg(i + 1));
      let holdGetResolve: (() => void) | null = null;

      setGroupRpcTransport(async (method) => {
        if (method === "codexhost/groups/list") {
          listCalls += 1;
          return { rooms: [structuredClone(serverRoom)] } as never;
        }
        if (method === "codexhost/groups/get") {
          getCalls += 1;
          if (holdGetResolve !== null) {
            await new Promise<void>((resolve) => {
              const prev = holdGetResolve;
              holdGetResolve = () => {
                prev?.();
                resolve();
              };
            });
          }
          return {
            room: structuredClone(serverRoom),
            messages: serverMessages,
            hasMore: false,
          } as never;
        }
        return {} as never;
      });

      const initialRoomRef = store.store.getSnapshot().rooms[0];
      const sidebarMetaListener = vi.fn();
      const prefixListener = vi.fn();
      store.sidebarMeta.subscribe(sidebarMetaListener);
      store.memberPrefixes.subscribe(prefixListener);

      // Five rapid groups-changed notifications while viewing the panel coalesce into 1 list + 1 get.
      for (let i = 0; i < 5; i += 1) {
        store.handleGroupsChanged("room-1");
      }
      await vi.advanceTimersByTimeAsync(60);
      expect(listCalls).toBe(1);
      expect(getCalls).toBe(1);

      // Identical room payload preserves object identity and skips sidebar/prefix notifications.
      expect(store.store.getSnapshot().rooms[0]).toBe(initialRoomRef);
      expect(sidebarMetaListener).not.toHaveBeenCalled();
      expect(prefixListener).not.toHaveBeenCalled();

      // While following tail, growing beyond 240 messages trims to the latest 200 and flags hasMore.
      store.saveScrollState("room-1", { scrollTop: 9999, followingTail: true });
      for (let batchStart = 81; batchStart <= 241; batchStart += 40) {
        serverMessages = Array.from({ length: 40 }, (_, i) => makeMsg(batchStart + i));
        await store.loadRoom("room-1");
      }
      const trimmed = store.store.getSnapshot().messagesByRoom["room-1"] ?? [];
      expect(trimmed.length).toBe(200);
      expect(trimmed[0]?.seq).toBe(81);
      expect(trimmed.at(-1)?.seq).toBe(280);
      expect(store.store.getSnapshot().hasMoreByRoom["room-1"]).toBe(true);

      // Switching away from the Group panel shrinks a tail-following room back to 80 messages.
      panelActive = false;
      store.handleGroupPanelActive(false);
      const shrunk = store.store.getSnapshot().messagesByRoom["room-1"] ?? [];
      expect(shrunk.length).toBe(80);
      expect(shrunk[0]?.seq).toBe(201);
      expect(shrunk.at(-1)?.seq).toBe(280);
      expect(store.store.getSnapshot().hasMoreByRoom["room-1"]).toBe(true);

      // Background groups-changed pushes while the panel is hidden refresh rooms only (no groups/get).
      const getCallsBeforeHiddenPush = getCalls;
      serverRoom = { ...serverRoom, lastSeq: 285 };
      serverMessages = Array.from({ length: 80 }, (_, i) => makeMsg(206 + i));
      store.handleGroupsChanged("room-1");
      await vi.advanceTimersByTimeAsync(60);
      expect(listCalls).toBe(2);
      expect(getCalls).toBe(getCallsBeforeHiddenPush);

      // Returning to the panel catches up when cached messages trail room.lastSeq.
      panelActive = true;
      store.handleGroupPanelActive(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(getCallsBeforeHiddenPush + 1);
      expect(store.store.getSnapshot().messagesByRoom["room-1"]?.at(-1)?.seq).toBe(285);

      // Concurrent loadRoom with reuseInflight shares the in-flight request instead of re-fetching,
      // and freshWithinMs skips a redundant follow-up immediately after completion.
      const getCallsBeforeReuse = getCalls;
      holdGetResolve = () => {};
      const firstLoad = store.loadRoom("room-1");
      const reusedLoad = store.loadRoom("room-1", { reuseInflight: true, freshWithinMs: 1_500 });
      expect(reusedLoad).toBe(firstLoad);
      holdGetResolve();
      holdGetResolve = null;
      await firstLoad;
      await store.loadRoom("room-1", { reuseInflight: true, freshWithinMs: 1_500 });
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(getCallsBeforeReuse + 1);

      // A groups-changed event invalidates the freshness window so the next load fetches immediately.
      store.handleGroupsChanged("room-1");
      await store.loadRoom("room-1", { reuseInflight: true, freshWithinMs: 1_500 });
      await vi.advanceTimersByTimeAsync(60);
      expect(getCalls).toBeGreaterThanOrEqual(getCallsBeforeReuse + 2);

      // When reading older history (followingTail = false), incoming tail updates and panel hide never trim.
      store.saveScrollState("room-1", { scrollTop: 120, followingTail: false });
      serverMessages = Array.from({ length: 60 }, (_, i) => makeMsg(286 + i));
      await store.loadRoom("room-1");
      panelActive = false;
      store.handleGroupPanelActive(false);
      const untrimmed = store.store.getSnapshot().messagesByRoom["room-1"] ?? [];
      expect(untrimmed.length).toBe(145);
      expect(untrimmed[0]?.seq).toBe(201);

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces inactive cache eviction after async loads, drops evicted scroll snapshots, honors live setFollowingTail, and invalidates stale older-page merges on trim", async () => {
    const rooms = Array.from({ length: 9 }, (_, i) =>
      makeRoom(`room-${String(i + 1)}`, `Room ${String(i + 1)}`, [
        { memberId: `m-${String(i + 1)}`, threadId: `t-${String(i + 1)}` },
      ]),
    );
    const makeMsg = (roomId: string, seq: number) => ({
      roomId,
      seq,
      messageId: `${roomId}-msg-${String(seq)}`,
      senderType: "agent" as const,
      senderMemberId: "m-1",
      senderName: "A",
      content: `Body ${String(seq)}`,
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    });

    const store = makeGroupStore(rooms);
    const resolvers = new Map<string, () => void>();
    setGroupRpcTransport(async (method, params) => {
      if (method === "codexhost/groups/get") {
        const { roomId } = params as { roomId: string };
        const room = rooms.find((item) => item.roomId === roomId)!;
        await new Promise<void>((resolve) => {
          resolvers.set(roomId, resolve);
        });
        return {
          room: structuredClone(room),
          messages: [makeMsg(roomId, 1)],
          hasMore: false,
        } as never;
      }
      return {} as never;
    });

    // Save a historical scroll position on room-1, then open 8 more rooms before any response returns.
    store.saveScrollState("room-1", { scrollTop: 640, followingTail: false });
    for (const room of rooms) {
      store.openRoom(room.roomId);
    }
    for (const room of rooms) {
      resolvers.get(room.roomId)?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    const snapAfterAsync = store.store.getSnapshot();
    const cachedInactive = Object.keys(snapAfterAsync.messagesByRoom).filter(
      (id) => id !== snapAfterAsync.activeRoomId,
    );
    expect(cachedInactive.length).toBeLessThanOrEqual(6);
    expect(snapAfterAsync.messagesByRoom["room-1"]).toBeUndefined();
    expect(store.getScrollState("room-1")).toBeUndefined();

    // Live setFollowingTail(false) blocks tail trimming even before debounced saveScrollState runs.
    const activeId = "room-9";
    store.store.update((draft) => {
      draft.activeRoomId = activeId;
      draft.messagesByRoom = {
        ...draft.messagesByRoom,
        [activeId]: Array.from({ length: 240 }, (_, i) => makeMsg(activeId, 81 + i)),
      };
      draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [activeId]: true };
    });
    store.saveScrollState(activeId, { scrollTop: 9000, followingTail: true });
    store.setFollowingTail(activeId, false);

    let resolveOlder: ((value: unknown) => void) | undefined;
    setGroupRpcTransport(async (method, params) => {
      if (method === "codexhost/groups/get") {
        const { beforeSeq } = params as { beforeSeq?: number };
        if (beforeSeq !== undefined) {
          return new Promise((resolve) => {
            resolveOlder = resolve;
          }) as never;
        }
        return {
          room: structuredClone(rooms[8]!),
          messages: [makeMsg(activeId, 321)],
          hasMore: true,
        } as never;
      }
      return {} as never;
    });

    await store.loadRoom(activeId);
    expect(store.store.getSnapshot().messagesByRoom[activeId]?.[0]?.seq).toBe(81);
    expect(store.store.getSnapshot().messagesByRoom[activeId]?.at(-1)?.seq).toBe(321);

    // Start loadOlderMessages for 1..80, then return to tail and let a new message trigger tail trim.
    const olderPromise = store.loadOlderMessages(activeId);
    store.setFollowingTail(activeId, true);
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/get") {
        return {
          room: structuredClone(rooms[8]!),
          messages: [makeMsg(activeId, 322)],
          hasMore: true,
        } as never;
      }
      return {} as never;
    });
    await store.loadRoom(activeId);
    const afterTrim = store.store.getSnapshot().messagesByRoom[activeId] ?? [];
    expect(afterTrim.length).toBe(200);
    expect(afterTrim[0]?.seq).toBe(123);

    // Late older-page response (1..80) must be discarded rather than creating a gap 81..122.
    resolveOlder?.({
      room: structuredClone(rooms[8]!),
      messages: Array.from({ length: 80 }, (_, i) => makeMsg(activeId, i + 1)),
      hasMore: false,
    });
    await olderPromise;
    const afterStaleOlder = store.store.getSnapshot().messagesByRoom[activeId] ?? [];
    expect(afterStaleOlder[0]?.seq).toBe(123);
    expect(afterStaleOlder.at(-1)?.seq).toBe(322);
    expect(store.store.getSnapshot().hasMoreByRoom[activeId]).toBe(true);

    // Active sender filter protects loaded history from loadRoom tail trimming while preserving
    // the unfiltered scroll snapshot, and clearing the filter resumes normal trimming.
    store.saveScrollState(activeId, { scrollTop: 9500, followingTail: true });
    const releaseFilterProtection = store.acquireSenderFilterProtection(activeId);
    store.store.update((draft) => {
      draft.messagesByRoom = {
        ...draft.messagesByRoom,
        [activeId]: Array.from({ length: 320 }, (_, i) => makeMsg(activeId, 81 + i)),
      };
      draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [activeId]: true };
    });
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/get") {
        return {
          room: structuredClone(rooms[8]!),
          messages: [makeMsg(activeId, 401)],
          hasMore: true,
        } as never;
      }
      return {} as never;
    });
    await store.loadRoom(activeId);
    const duringFilter = store.store.getSnapshot().messagesByRoom[activeId] ?? [];
    expect(duringFilter.length).toBe(321);
    expect(duringFilter[0]?.seq).toBe(81);
    expect(duringFilter.at(-1)?.seq).toBe(401);
    expect(store.getScrollState(activeId)).toEqual({ scrollTop: 9500, followingTail: true });

    releaseFilterProtection();
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/get") {
        return {
          room: structuredClone(rooms[8]!),
          messages: [makeMsg(activeId, 402)],
          hasMore: true,
        } as never;
      }
      return {} as never;
    });
    await store.loadRoom(activeId);
    const afterClearFilter = store.store.getSnapshot().messagesByRoom[activeId] ?? [];
    expect(afterClearFilter.length).toBe(200);
    expect(afterClearFilter[0]?.seq).toBe(203);
    expect(afterClearFilter.at(-1)?.seq).toBe(402);

    store.dispose();
  });

  it("keeps sender filter tail-trim protection active until all owners for the room release", async () => {
    const room = makeRoom("r_shared_filter", "Shared Filter Room", [
      { memberId: "m-1", threadId: "t-1" },
    ]);
    const makeMsg = (roomId: string, seq: number) => ({
      roomId,
      seq,
      messageId: `${roomId}-msg-${String(seq)}`,
      senderType: "agent" as const,
      senderMemberId: "m-1",
      senderName: "A",
      content: `Body ${String(seq)}`,
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    });

    const store = makeGroupStore([room]);
    store.saveScrollState(room.roomId, { scrollTop: 9500, followingTail: true });
    store.store.update((draft) => {
      draft.activeRoomId = room.roomId;
      draft.messagesByRoom = {
        [room.roomId]: Array.from({ length: 260 }, (_, i) => makeMsg(room.roomId, i + 1)),
      };
      draft.hasMoreByRoom = { [room.roomId]: true };
    });

    const releaseFirst = store.acquireSenderFilterProtection(room.roomId);
    const releaseSecond = store.acquireSenderFilterProtection(room.roomId);

    // Releasing one owner (even twice) must not drop protection held by the second owner.
    releaseFirst();
    releaseFirst();

    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/get") {
        return {
          room: structuredClone(room),
          messages: [makeMsg(room.roomId, 261)],
          hasMore: true,
        } as never;
      }
      return {} as never;
    });
    await store.loadRoom(room.roomId);
    const whileSecondActive = store.store.getSnapshot().messagesByRoom[room.roomId] ?? [];
    expect(whileSecondActive.length).toBe(261);
    expect(whileSecondActive[0]?.seq).toBe(1);
    expect(whileSecondActive.at(-1)?.seq).toBe(261);

    // Once the last owner releases, tail trimming resumes normally.
    releaseSecond();
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/get") {
        return {
          room: structuredClone(room),
          messages: [makeMsg(room.roomId, 262)],
          hasMore: true,
        } as never;
      }
      return {} as never;
    });
    await store.loadRoom(room.roomId);
    const afterAllReleased = store.store.getSnapshot().messagesByRoom[room.roomId] ?? [];
    expect(afterAllReleased.length).toBe(200);
    expect(afterAllReleased[0]?.seq).toBe(63);
    expect(afterAllReleased.at(-1)?.seq).toBe(262);
    expect(store.store.getSnapshot().hasMoreByRoom[room.roomId]).toBe(true);

    store.dispose();
  });

  it("registers group sidebar and visibility slots when ui-codexhost mounts uiSession + modelDirectories", () => {
    const disposers: Array<() => void> = [];
    const registeredSlots: Array<{ name: string; id?: string }> = [];
    const injectors: Array<{ deps: readonly string[]; fn: (scope: unknown) => void }> = [];
    const noopSub = () => () => {};
    const makeStore = <T>(value: T) => ({
      getSnapshot: () => value,
      subscribe: noopSub,
    });

    vi.stubGlobal("window", {
      navigator: {},
      location: { href: "http://127.0.0.1:4400/", pathname: "/", search: "", hash: "" },
      history: { replaceState: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    vi.stubGlobal("document", {
      visibilityState: "hidden",
      hasFocus: () => false,
      addEventListener: () => {},
      removeEventListener: () => {},
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
    });
    vi.stubGlobal("fetch", async () => Response.json({ result: { ok: true, value: {} } }));

    const ctx: Record<string, unknown> = {
      locale: {
        register: () => () => {},
        registerLazy: () => () => {},
        registerTieredLazy: () => () => {},
        bind: () => (key: string) => key,
        subscribe: noopSub,
        getSnapshot: () => "zh",
      },
      slots: {
        inject: (_name: string, fn: () => unknown) => {
          const dispose = fn();
          if (typeof dispose === "function") disposers.push(dispose as () => void);
          return () => {};
        },
        register: (meta: { name: string; id?: string }) => {
          registeredSlots.push({
            name: meta.name,
            ...(meta.id === undefined ? {} : { id: meta.id }),
          });
          return () => {};
        },
      },
      layout: {
        panelInfo: makeStore({ activePanelId: null }),
        selectPanel: () => {},
        beginNavigation: () => new AbortController().signal,
        registerPanelRightbarDefault: () => () => {},
      },
      uiWorkspace: {
        openSession: () => {},
        startSession: () => {},
        startSessionInFolder: async () => {},
        registerPanelSubView: () => () => {},
        setGroupSidebarSource: () => () => {},
        setRelatedThreadRedirect: () => () => {},
      },
      workspaces: {
        list: makeStore<WorkspaceSnapshot>({
          items: [],
          archivedSessionIds: [],
          pinnedSessionIds: [],
          state: "idle",
          phase: "ready",
          error: null,
        }),
        archiveSession: async () => {},
      },
      sessions: {
        list: makeStore({ byId: {}, order: [] }),
        search: async () => ({ ok: true, value: { items: [] } }),
        loadSummary: async () => {},
        loadMore: async () => {},
        syncSummary: () => false,
      },
      uiSession: {
        sessionStatus: makeStore({}),
        markCompletionsRead: () => {},
      },
      modelDirectories: {
        roles: { store: makeStore({ items: [] }), load: async () => {} },
        harnessCatalog: makeStore({ harnesses: [] }),
      },
      remote: {
        $on: noopSub,
        session: {
          modelCatalog: async () => ({ ok: true, value: { harnesses: [] } }),
          openWorkspacePath: async () => ({ ok: true, value: undefined }),
        },
        commands: {},
        workspaceFiles: {},
      },
      inputTriggers: { registerSource: () => () => {} },
      theme: {
        mode: makeStore("dark"),
        resolved: makeStore("dark"),
        subscribe: noopSub,
      },
      connection: {
        state: makeStore({ status: "connected" }),
        generation: makeStore({ id: 1 }),
        rpc: { call: async () => ({ ok: true, value: {} }) },
      },
      on: noopSub,
      get: (name: string) => ctx[name],
      provide: () => () => {},
      effect: (fn: () => unknown) => {
        const cleanup = fn();
        if (typeof cleanup === "function") disposers.push(cleanup as () => void);
        return () => {};
      },
      inject: (deps: readonly string[], fn: (scope: unknown) => void) => {
        injectors.push({ deps, fn });
        return () => {};
      },
    };

    try {
      applyUiCodexhost(ctx as never);
      const groupInjector = injectors.find(
        (entry) =>
          entry.deps.length === 2 &&
          entry.deps.includes("uiSession") &&
          entry.deps.includes("modelDirectories"),
      );
      expect(groupInjector).toBeDefined();
      groupInjector!.fn(ctx);

      expect(registeredSlots).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "sidebar.workspaces.groups.section" }),
          expect.objectContaining({ name: "sidebar.workspaces.groups.row" }),
          expect.objectContaining({
            name: "settings.general.item",
            id: "codexhost.group-chats-visibility",
          }),
        ]),
      );
    } finally {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // ignore stub cleanup errors
        }
      }
      vi.unstubAllGlobals();
    }
  });
});
