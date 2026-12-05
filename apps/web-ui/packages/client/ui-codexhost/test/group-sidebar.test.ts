import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  canAccessGroupSharedMemory,
  canToggleMemberSidebarVisibility,
  deriveSidebarGroupRooms,
  isGroupMemberVisibleInSidebar,
  parseGroupMaxAgentHopsInput,
  resolveGroupEditorWorktreeState,
} from "../src/client/groups/derive.ts";
import {
  resolveSessionGroupPrefixRoom,
  SessionGroupPrefix,
} from "../src/client/groups/SessionGroupPrefix.tsx";
import { GroupStore, mergeRoomSnapshot } from "../src/client/groups/store.ts";

function makeRoom(
  roomId: string,
  title: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
    readonly status?: "active" | "muted" | "removed";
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

function makeGroupStore(rooms: readonly GroupRoom[], showInSidebar = true): GroupStore {
  const groupStore = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => false,
    markMemberSessionsRead: () => {},
  });
  groupStore.store.update((draft) => {
    draft.rooms = [...rooms];
    draft.showInSidebar = showInSidebar;
    draft.listStatus = "ready";
  });
  return groupStore;
}

describe("SessionGroupPrefix", () => {
  it("renders data-group-room-id matching each room and distinguishes same-title groups", () => {
    const roomA = makeRoom("room-alpha", "Design Sync", [
      { memberId: "m-a1", threadId: "thread-a1" },
    ]);
    const roomB = makeRoom("room-beta", "Design Sync", [
      { memberId: "m-b1", threadId: "thread-b1" },
    ]);
    const store = makeGroupStore([roomA, roomB], true);

    const htmlA = renderToStaticMarkup(
      createElement(SessionGroupPrefix, {
        sessionId: SessionId("thread-a1"),
        groupStore: store,
      }),
    );
    const htmlB = renderToStaticMarkup(
      createElement(SessionGroupPrefix, {
        sessionId: SessionId("thread-b1"),
        groupStore: store,
      }),
    );

    expect(htmlA).toContain('data-group-prefix=""');
    expect(htmlA).toContain('data-group-room-id="room-alpha"');
    expect(htmlA).toContain('title="Design Sync"');
    expect(htmlB).toContain('data-group-prefix=""');
    expect(htmlB).toContain('data-group-room-id="room-beta"');
    expect(htmlB).toContain('title="Design Sync"');
  });

  it("omits prefix for removed members, hidden sidebar setting, empty titles, and standalone threads", () => {
    const roomWithRemoved = makeRoom("room-1", "Shared Name", [
      { memberId: "m-removed", threadId: "thread-1", status: "removed" },
    ]);
    const roomActive = makeRoom("room-2", "Shared Name", [
      { memberId: "m-active", threadId: "thread-1", status: "active" },
    ]);
    const emptyTitleRoom = makeRoom("room-empty", "", [
      { memberId: "m-empty", threadId: "thread-empty" },
    ]);

    expect(
      resolveSessionGroupPrefixRoom([roomWithRemoved, roomActive], SessionId("thread-1"), true)
        ?.roomId,
    ).toBe("room-2");
    expect(
      resolveSessionGroupPrefixRoom([roomWithRemoved], SessionId("thread-1"), true),
    ).toBeNull();
    expect(resolveSessionGroupPrefixRoom([roomActive], SessionId("thread-1"), false)).toBeNull();

    const hiddenStore = makeGroupStore([roomActive], false);
    expect(
      renderToStaticMarkup(
        createElement(SessionGroupPrefix, {
          sessionId: SessionId("thread-1"),
          groupStore: hiddenStore,
        }),
      ),
    ).toBe("");

    const emptyTitleStore = makeGroupStore([emptyTitleRoom], true);
    expect(
      renderToStaticMarkup(
        createElement(SessionGroupPrefix, {
          sessionId: SessionId("thread-empty"),
          groupStore: emptyTitleStore,
        }),
      ),
    ).toBe("");

    const visibleStore = makeGroupStore([roomActive], true);
    expect(
      renderToStaticMarkup(
        createElement(SessionGroupPrefix, {
          sessionId: SessionId("standalone-thread"),
          groupStore: visibleStore,
        }),
      ),
    ).toBe("");
  });
});

describe("deriveSidebarGroupRooms", () => {
  it("keeps legacy members without showInSidebar visible and hides only explicit showInSidebar: false", () => {
    expect(isGroupMemberVisibleInSidebar({})).toBe(true);
    expect(isGroupMemberVisibleInSidebar({ showInSidebar: true })).toBe(true);
    expect(isGroupMemberVisibleInSidebar({ showInSidebar: false })).toBe(false);

    const rooms = deriveSidebarGroupRooms([
      makeRoom("room-1", "Ops", [
        { memberId: "m-legacy", threadId: "t-legacy", status: "active" },
        { memberId: "m-hidden", threadId: "t-hidden", status: "muted", showInSidebar: false },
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
