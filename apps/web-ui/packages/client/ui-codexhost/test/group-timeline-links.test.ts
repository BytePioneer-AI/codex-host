import { describe, expect, it, vi } from "vitest";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  REMOTE_PEER_FILE_PROXY_PATH,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { WorkspaceFileStat } from "@deepseek-ai/dsh-api-workspace-files/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { RemoteError, type RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import { canUploadGroupAttachments, setGroupAttachmentsEnabled } from "../src/client/groups/api.ts";
import { resolveGroupFileImageUrl } from "../src/client/groups/GroupTimeline.tsx";
import {
  estimateGroupMessageSize,
  groupRowSizeCache,
} from "../src/client/groups/use-group-timeline-scroll.ts";
import {
  GroupFileOpenTimeoutError,
  GroupSidebarUnavailableError,
  openGroupExternalLink,
  openGroupLinkInSidebar,
  openGroupLinkInSidebarWithFallback,
  openGroupMemorySidebar,
  openGroupWorkspaceFile,
  openGroupWorkspaceSidebar,
  resolveGroupWorkspaceSessionId,
  waitForSidebarMounted,
} from "../src/client/groups/open-file.ts";
import {
  parseThreadIdFromMemoryLink,
  resolveMemoryThreadLink,
  resolveMemoryThreadLinkTargets,
} from "../src/client/groups/GroupSharedMemoryView.tsx";
import { createChatLinks } from "../src/client/chat-links.ts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { resolveThreadLinkSessionId } from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { GROUP_MEMORY_TAB_KIND } from "../src/client/groups/register-group-memory-sidebar.tsx";
import {
  isGroupThreadTargetOffline,
  isUnindexedRemoteGroupThread,
  type RemotePeerSummaryLike,
} from "../src/client/groups/derive.ts";
import { groupThreadTarget } from "../src/client/groups/subsessions.ts";
import { GroupStore, type GroupStoreCallbacks } from "../src/client/groups/store.ts";

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: "room-1",
    title: "Release Desk",
    defaultCwd: "/workspace/default",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 2,
    members: [
      {
        memberId: "m-1",
        threadId: "thread-member-1",
        handle: "chief",
        displayName: "总控工程师",
        harnessId: "antigravity",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 2,
        lastRosterVersion: 1,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function makeGroupStore(room: GroupRoom, callbacks: Partial<GroupStoreCallbacks> = {}): GroupStore {
  const store = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => true,
    markMemberSessionsRead: () => {},
    ...callbacks,
  });
  store.store.update((draft) => {
    draft.rooms = [room];
    draft.activeRoomId = room.roomId;
    draft.listStatus = "ready";
  });
  return store;
}

describe("resolveGroupFileImageUrl", () => {
  it("resolves local relative paths against member cwd before room.defaultCwd", () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });
    const url = resolveGroupFileImageUrl({
      baseUri: "http://127.0.0.1:4321/",
      room,
      remoteProxySessionId: undefined,
      cwd: "/workspace/member-a",
      rawPath: "release/preview-qr.png",
    });
    expect(url).toBe(
      "http://127.0.0.1:4321/api/file?path=%2Fworkspace%2Fmember-a%2Frelease%2Fpreview-qr.png",
    );
  });

  it("supports dsh-app://app/ desktop origins without being blocked", () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });
    const url = resolveGroupFileImageUrl({
      baseUri: "dsh-app://app/index.html",
      room,
      remoteProxySessionId: undefined,
      cwd: undefined,
      rawPath: "/tmp/qr.png",
    });
    expect(url).toBe("dsh-app://app/api/file?path=%2Ftmp%2Fqr.png");
  });

  it("proxies remote room image paths only when remote.filePreview is enabled", () => {
    const enabled = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: true,
      },
    });
    const disabled = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: false,
      },
    });

    expect(
      resolveGroupFileImageUrl({
        baseUri: "http://127.0.0.1:4321/",
        room: enabled,
        remoteProxySessionId: "web-remote:sess-1",
        cwd: "/remote/cwd",
        rawPath: "/remote/cwd/qr.png",
      }),
    ).toBe(
      `http://127.0.0.1:4321${REMOTE_PEER_FILE_PROXY_PATH}?sessionId=web-remote%3Asess-1&path=%2Fremote%2Fcwd%2Fqr.png`,
    );

    expect(
      resolveGroupFileImageUrl({
        baseUri: "http://127.0.0.1:4321/",
        room: enabled,
        senderThreadId: "web-remote:sender-thread-2",
        remoteProxySessionId: "web-remote:sess-1",
        cwd: "/remote/cwd",
        rawPath: "/remote/cwd/qr.png",
      }),
    ).toBe(
      `http://127.0.0.1:4321${REMOTE_PEER_FILE_PROXY_PATH}?sessionId=web-remote%3Asender-thread-2&path=%2Fremote%2Fcwd%2Fqr.png`,
    );

    expect(
      resolveGroupFileImageUrl({
        baseUri: "http://127.0.0.1:4321/",
        room: disabled,
        remoteProxySessionId: "web-remote:sess-1",
        cwd: "/remote/cwd",
        rawPath: "/remote/cwd/qr.png",
      }),
    ).toBeUndefined();
  });

  it("gates local /api/file media when allowLocalFileMedia or group attachments are disabled", () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });
    expect(
      resolveGroupFileImageUrl({
        baseUri: "http://127.0.0.1:4321/",
        room,
        remoteProxySessionId: undefined,
        cwd: "/workspace/member-a",
        rawPath: "release/qr.png",
        allowLocalFileMedia: false,
      }),
    ).toBeUndefined();

    setGroupAttachmentsEnabled(false);
    try {
      expect(
        resolveGroupFileImageUrl({
          baseUri: "http://127.0.0.1:4321/",
          room,
          remoteProxySessionId: undefined,
          cwd: "/workspace/member-a",
          rawPath: "release/qr.png",
        }),
      ).toBeUndefined();
    } finally {
      setGroupAttachmentsEnabled(true);
    }
  });

  it("returns undefined for missing baseUri, UNC/device paths, or control characters", () => {
    const room = makeRoom();
    expect(
      resolveGroupFileImageUrl({
        baseUri: undefined,
        room,
        remoteProxySessionId: undefined,
        cwd: "/workspace/default",
        rawPath: "qr.png",
      }),
    ).toBeUndefined();
    for (const unsafe of [
      "bad\u0000path.png",
      "bad\npath.png",
      "\\\\server\\share\\qr.png",
      "//server/share/qr.png",
    ]) {
      expect(
        resolveGroupFileImageUrl({
          baseUri: "http://127.0.0.1:4321/",
          room,
          remoteProxySessionId: undefined,
          cwd: "/workspace/default",
          rawPath: unsafe,
        }),
      ).toBeUndefined();
    }
  });
});

describe("GroupStore capability gates and shell notices", () => {
  it("gates remote group composer upload controls on remote.attachments capability", () => {
    const supportedRemote = makeRoom({
      remote: {
        hostId: "remote-peer:peer-1",
        displayName: "Remote",
        state: "connected",
        attachments: true,
        filePreview: true,
      },
    });
    const legacyRemote = makeRoom({
      remote: {
        hostId: "remote-peer:peer-1",
        displayName: "Legacy Remote",
        state: "connected",
        filePreview: true,
      },
    });

    expect(canUploadGroupAttachments(makeRoom())).toBe(true);
    expect(canUploadGroupAttachments(supportedRemote)).toBe(true);
    expect(canUploadGroupAttachments(legacyRemote)).toBe(false);
  });

  it("stores shell-level notice toasts in GroupStore and only clears matching seq", () => {
    const store = makeGroupStore(makeRoom());
    store.showNotice("First notice");
    const first = store.store.getSnapshot().noticeToast;
    expect(first?.text).toBe("First notice");
    store.showNotice("Second notice");
    const second = store.store.getSnapshot().noticeToast;
    expect(second?.text).toBe("Second notice");
    expect(second?.seq).toBeGreaterThan(first!.seq);

    // Clearing the stale first toast seq must not clear the newer notice.
    store.clearNotice(first!.seq);
    expect(store.store.getSnapshot().noticeToast?.text).toBe("Second notice");

    store.clearNotice(second!.seq);
    expect(store.store.getSnapshot().noticeToast).toBeNull();
  });
});

describe("openGroupWorkspaceFile", () => {
  const sessionId = "thread-member-1" as SessionId;

  function regularFile(absolutePath: string): RemoteResult<WorkspaceFileStat> {
    return { ok: true, value: { absolutePath, bytes: 128, version: "v1" } };
  }

  function directoryStat(path: string): RemoteResult<WorkspaceFileStat> {
    return {
      ok: false,
      error: new RemoteError("workspace-file/not-regular-file", `Not a regular file: ${path}`, {
        path,
        kind: "directory",
      }),
    };
  }

  it("jumps to the member thread, waits for sidebarRight to mount, and opens regular files with line", async () => {
    const room = makeRoom();
    const mounted = createSnapshotStore<SessionId | undefined>(undefined);
    const openTabIn = vi.fn();
    const openResourceIn = vi.fn();
    const jumpToMemberThread = vi.fn((_roomId: string, threadId: string) => {
      queueMicrotask(() => {
        mounted.set(threadId as SessionId);
      });
    });

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/workspace/member-a/README.md"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, openTabIn, openResourceIn }),
        mountTimeoutMs: 500,
      },
      "README.md",
      { line: 42, threadId: "thread-member-1" },
    );

    expect(jumpToMemberThread).toHaveBeenCalledWith("room-1", "thread-member-1");
    expect(openTabIn).not.toHaveBeenCalled();
    expect(openResourceIn).toHaveBeenCalledWith(
      sessionId,
      `dsh-resource://file/session/${sessionId}/README.md`,
      { params: { line: 42 } },
    );
  });

  it("opens trailing-slash directories in the Files sidebar tab after switching to the member session", async () => {
    const room = makeRoom();
    const mounted = createSnapshotStore<SessionId | undefined>(undefined);
    const openTabIn = vi.fn();
    const openResourceIn = vi.fn();
    const stat = vi.fn(() => new Promise<RemoteResult<WorkspaceFileStat>>(() => {}));
    const jumpToMemberThread = vi.fn((_roomId: string, threadId: string) => {
      mounted.set(threadId as SessionId);
    });

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: { stat },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, openTabIn, openResourceIn }),
      },
      "docs/guides/",
      { threadId: "thread-member-1" },
    );

    expect(stat).not.toHaveBeenCalled();
    expect(openTabIn).toHaveBeenCalledWith(sessionId, "files", {
      params: { directory: "docs/guides/" },
    });
    expect(openResourceIn).not.toHaveBeenCalled();
  });

  it("opens remote image links immediately without waiting for workspaceFiles.stat", async () => {
    const room = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: true,
      },
    });
    const mounted = createSnapshotStore<SessionId | undefined>(sessionId);
    const ready = createSnapshotStore<SessionId | undefined>(sessionId);
    const openTabIn = vi.fn();
    const openResourceIn = vi.fn();
    const stat = vi.fn(() => new Promise<RemoteResult<WorkspaceFileStat>>(() => {}));

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/remote/repo",
        selectGroupSidebarSession: vi.fn(),
        jumpToMemberThread: vi.fn(),
        openNativeThread: vi.fn(),
        workspaceFiles: { stat },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn, openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "before.png",
      { threadId: sessionId },
    );

    expect(stat).not.toHaveBeenCalled();
    expect(openResourceIn).toHaveBeenCalledWith(
      sessionId,
      `dsh-resource://file/session/${sessionId}/before.png`,
      undefined,
    );
  });

  it("resolves workspace path and calls openWorkspacePath for external and reveal actions without leaving the room", async () => {
    const room = makeRoom();
    const jumpToMemberThread = vi.fn();
    const openWorkspacePath = vi.fn(async () => ({ ok: true as const, value: { opened: true } }));

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/workspace/member-a/out/qr.png"),
        },
        openWorkspacePath,
        getSidebarRight: () => undefined,
      },
      "out/qr.png",
      { external: true },
    );

    expect(jumpToMemberThread).not.toHaveBeenCalled();
    expect(openWorkspacePath).toHaveBeenCalledWith({
      sessionId,
      path: "/workspace/member-a/out/qr.png",
    });

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: vi.fn(),
        },
        openWorkspacePath,
        getSidebarRight: () => undefined,
      },
      "/workspace/member-a/out/qr.png",
      { reveal: true },
    );

    expect(openWorkspacePath).toHaveBeenLastCalledWith({
      sessionId,
      path: "/workspace/member-a/out/qr.png",
      action: "reveal",
    });
  });

  it("distinguishes timeout vs cancelled in waitForSidebarMounted", async () => {
    const mounted = createSnapshotStore<SessionId | undefined>("other-session" as SessionId);
    const timedOut = await waitForSidebarMounted(mounted, sessionId, 20);
    expect(timedOut).toBe("timeout");

    // Switching to a different session while waiting cancels the wait immediately.
    const switching = createSnapshotStore<SessionId | undefined>("initial-session" as SessionId);
    const cancelBySessionPromise = waitForSidebarMounted(switching, sessionId, 500);
    queueMicrotask(() => {
      switching.set("another-session" as SessionId);
    });
    expect(await cancelBySessionPromise).toBe("cancelled");

    // Switching back to a panel (via subscribeCancel / isCancelled) cancels the wait.
    let cancelled = false;
    const listeners = new Set<() => void>();
    const waiting = createSnapshotStore<SessionId | undefined>(undefined);
    const cancelByPanelPromise = waitForSidebarMounted(waiting, sessionId, 500, {
      isCancelled: () => cancelled,
      subscribeCancel: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    queueMicrotask(() => {
      cancelled = true;
      for (const listener of listeners) listener();
    });
    expect(await cancelByPanelPromise).toBe("cancelled");
  });

  it("throws GroupFileOpenTimeoutError when the sidebar mount times out and returns silently when cancelled", async () => {
    const room = makeRoom();
    const mounted = createSnapshotStore<SessionId | undefined>("other-session" as SessionId);
    const openResourceIn = vi.fn();

    await expect(
      openGroupWorkspaceFile(
        {
          getActiveRoom: () => room,
          getSessionCwd: () => "/workspace/member-a",
          jumpToMemberThread: vi.fn(),
          openNativeThread: vi.fn(),
          workspaceFiles: {
            stat: async () => regularFile("/workspace/member-a/README.md"),
          },
          openWorkspacePath: vi.fn(),
          getSidebarRight: () => ({ mounted, openTabIn: vi.fn(), openResourceIn }),
          mountTimeoutMs: 20,
        },
        "README.md",
        { threadId: "thread-member-1" },
      ),
    ).rejects.toBeInstanceOf(GroupFileOpenTimeoutError);
    expect(openResourceIn).not.toHaveBeenCalled();

    // User navigates back to a panel mid-flight: should resolve silently without opening.
    let panelOpen = false;
    const panelListeners = new Set<() => void>();
    const jumpToMemberThread = vi.fn(() => {
      queueMicrotask(() => {
        panelOpen = true;
        for (const l of panelListeners) l();
      });
    });
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/workspace/member-a/README.md"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, openTabIn: vi.fn(), openResourceIn }),
        isNavigationCancelled: () => panelOpen,
        subscribeNavigation: (listener) => {
          panelListeners.add(listener);
          return () => panelListeners.delete(listener);
        },
        mountTimeoutMs: 500,
      },
      "README.md",
      { threadId: "thread-member-1" },
    );
    expect(openResourceIn).not.toHaveBeenCalled();
  });

  it("still closes the group panel via jumpToMemberThread when sidebarRight already holds the target session", async () => {
    const room = makeRoom();
    const mounted = createSnapshotStore<SessionId | undefined>(sessionId);
    const openResourceIn = vi.fn();
    let groupPanelActive = true;
    const jumpToMemberThread = vi.fn(() => {
      groupPanelActive = false;
    });

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/workspace/member-a/README.md"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, openTabIn: vi.fn(), openResourceIn }),
        isNavigationCancelled: () => groupPanelActive,
      },
      "README.md",
      { threadId: "thread-member-1" },
    );

    expect(jumpToMemberThread).toHaveBeenCalledWith("room-1", "thread-member-1");
    expect(openResourceIn).toHaveBeenCalledWith(
      sessionId,
      `dsh-resource://file/session/${sessionId}/README.md`,
      undefined,
    );
  });

  it("rejects unsafe paths, disabled remote preview, and remote external/reveal actions", async () => {
    const localRoom = makeRoom();
    const disabledRemoteRoom = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: false,
      },
    });
    const enabledRemoteRoom = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: true,
      },
    });
    const baseDeps = (room: GroupRoom) => ({
      getActiveRoom: () => room,
      getSessionCwd: () => "/workspace/member-a",
      jumpToMemberThread: vi.fn(),
      openNativeThread: vi.fn(),
      workspaceFiles: { stat: vi.fn() },
      openWorkspacePath: vi.fn(),
      getSidebarRight: () => ({
        mounted: createSnapshotStore<SessionId | undefined>(sessionId),
        openTabIn: vi.fn(),
        openResourceIn: vi.fn(),
      }),
    });

    for (const unsafe of ["\\\\server\\share\\a.txt", "//server/share/a.txt", "a\u0000b.txt"]) {
      await expect(openGroupWorkspaceFile(baseDeps(localRoom), unsafe)).rejects.toThrow(
        /Unsupported file path/u,
      );
    }

    await expect(openGroupWorkspaceFile(baseDeps(disabledRemoteRoom), "README.md")).rejects.toThrow(
      /unavailable for this remote room/u,
    );

    await expect(
      openGroupWorkspaceFile(baseDeps(enabledRemoteRoom), "README.md", { external: true }),
    ).rejects.toThrow(/requires a local session/u);

    await expect(
      openGroupWorkspaceFile(baseDeps(enabledRemoteRoom), "README.md", { reveal: true }),
    ).rejects.toThrow(/requires a local session/u);
  });

  it("opens files, videos, images, and directories in-place inside Group Chat without jumping to a member thread", async () => {
    const room = makeRoom({
      defaultCwd: "/workspace/default",
      members: [
        {
          memberId: "m-1",
          threadId: "thread-worktree",
          handle: "wt",
          displayName: "Worktree",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
        {
          memberId: "m-2",
          threadId: "thread-default",
          handle: "main",
          displayName: "Main",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    const cwds: Record<string, string> = {
      "thread-worktree": "/workspace/wt-branch",
      "thread-default": "/workspace/default",
    };
    expect(resolveGroupWorkspaceSessionId(room, (id) => cwds[id])).toBe("thread-default");
    expect(resolveGroupWorkspaceSessionId(room, (id) => cwds[id], "thread-worktree")).toBe(
      "thread-worktree",
    );

    const mounted = createSnapshotStore<SessionId | undefined>("thread-default" as SessionId);
    const ready = createSnapshotStore<SessionId | undefined>("thread-default" as SessionId);
    const openTabIn = vi.fn();
    const openResourceIn = vi.fn();
    const jumpToMemberThread = vi.fn();
    const openNativeThread = vi.fn();
    const selectGroupSidebarSession = vi.fn((_roomId: string | undefined, target: SessionId) => {
      mounted.set(target);
      queueMicrotask(() => {
        ready.set(target);
      });
    });

    // Video link from another member (worktree) switches right sidebar in-place, never jumps thread.
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession,
        jumpToMemberThread,
        openNativeThread,
        workspaceFiles: {
          stat: async () => regularFile("/workspace/wt-branch/demo.mp4"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn, openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "demo.mp4",
      { threadId: "thread-worktree" },
    );

    expect(jumpToMemberThread).not.toHaveBeenCalled();
    expect(openNativeThread).not.toHaveBeenCalled();
    expect(selectGroupSidebarSession).toHaveBeenCalledWith("room-1", "thread-worktree");
    expect(openResourceIn).toHaveBeenCalledWith(
      "thread-worktree",
      "dsh-resource://file/session/thread-worktree/demo.mp4",
      undefined,
    );

    // Image link opens directly in the in-place right sidebar without jumping away.
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession,
        jumpToMemberThread,
        openNativeThread,
        workspaceFiles: {
          stat: async () => regularFile("/workspace/wt-branch/preview.png"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn, openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "preview.png",
      { threadId: "thread-worktree" },
    );
    expect(jumpToMemberThread).not.toHaveBeenCalled();
    expect(openResourceIn).toHaveBeenLastCalledWith(
      "thread-worktree",
      "dsh-resource://file/session/thread-worktree/preview.png",
      undefined,
    );

    // Trailing-slash directory link opens Files tab in-place inside Group Chat without calling stat.
    const neverStat = vi.fn(() => new Promise<RemoteResult<WorkspaceFileStat>>(() => {}));
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession,
        jumpToMemberThread,
        openNativeThread,
        workspaceFiles: { stat: neverStat },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn, openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "src/components/",
      { threadId: "thread-worktree" },
    );
    expect(neverStat).not.toHaveBeenCalled();
    expect(openTabIn).toHaveBeenCalledWith("thread-worktree", "files", {
      params: { directory: "src/components/" },
    });

    // Switching to another group room mid-flight cancels silently.
    let activeRoom: GroupRoom = room;
    const roomListeners = new Set<() => void>();
    const otherRoom = makeRoom({ roomId: "room-2" });
    openResourceIn.mockClear();
    const slowMounted = createSnapshotStore<SessionId | undefined>(undefined);
    const slowReady = createSnapshotStore<SessionId | undefined>(undefined);
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => activeRoom,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession: () => {
          queueMicrotask(() => {
            activeRoom = otherRoom;
            for (const listener of roomListeners) listener();
          });
        },
        jumpToMemberThread,
        openNativeThread,
        workspaceFiles: {
          stat: async () => regularFile("/workspace/default/README.md"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({
          mounted: slowMounted,
          ready: slowReady,
          openTabIn,
          openResourceIn,
        }),
        isNavigationCancelled: () => false,
        subscribeNavigation: (listener) => {
          roomListeners.add(listener);
          return () => roomListeners.delete(listener);
        },
      },
      "README.md",
      { threadId: "thread-default" },
    );
    expect(openResourceIn).not.toHaveBeenCalled();
  });

  it("toggles and opens the in-place workspace Files tab via openGroupWorkspaceSidebar", async () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });
    const mounted = createSnapshotStore<SessionId | undefined>(sessionId);
    const ready = createSnapshotStore<SessionId | undefined>(sessionId);
    const openTabIn = vi.fn();
    const toggleExpanded = vi.fn();
    let expanded = false;
    let tabs: Array<{ id: string; kind: string; contentId: string; title: string }> = [
      { id: "tab1", kind: "guide", contentId: "sidebar://guide", title: "Start" },
    ];
    const deps = {
      getActiveRoom: () => room,
      getSessionCwd: () => "/workspace/member-a",
      selectGroupSidebarSession: vi.fn(),
      getSidebarRight: () => ({
        mounted,
        ready,
        openTabIn,
        openResourceIn: vi.fn(),
        isExpanded: () => expanded,
        toggleExpanded,
        tabsIn: () => tabs as never,
      }),
      isNavigationCancelled: () => false,
    };

    // First toggle with only a guide tab replaces the guide with the Workspace Files tab.
    await openGroupWorkspaceSidebar(deps, "toggle");
    expect(openTabIn).toHaveBeenCalledWith(sessionId, "files", {
      params: { directory: "/workspace/member-a" },
      replaceTab: "tab1",
    });

    // When expanded, toggle collapses the sidebar.
    expanded = true;
    await openGroupWorkspaceSidebar(deps, "toggle");
    expect(toggleExpanded).toHaveBeenCalledTimes(1);

    // When collapsed with existing content tabs, toggle re-expands without resetting active tabs.
    expanded = false;
    tabs = [{ id: "tab2", kind: "text", contentId: "file:demo.mp4", title: "demo.mp4" }];
    openTabIn.mockClear();
    await openGroupWorkspaceSidebar(deps, "toggle");
    expect(toggleExpanded).toHaveBeenCalledTimes(2);
    expect(openTabIn).not.toHaveBeenCalled();

    // Explicit "files" mode always focuses/opens the Files tree at room.defaultCwd.
    await openGroupWorkspaceSidebar(deps, "files");
    expect(openTabIn).toHaveBeenCalledWith(sessionId, "files", {
      params: { directory: "/workspace/default" },
    });

    // When a worktree member was previously preferred, explicit "files" mode returns to room.defaultCwd.
    const wtSessionId = "thread-worktree" as SessionId;
    const defaultSessionId = "thread-default" as SessionId;
    const multiMemberRoom = makeRoom({
      defaultCwd: "/workspace/default",
      members: [
        {
          memberId: "m-wt",
          threadId: wtSessionId,
          handle: "wt",
          displayName: "Worktree",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
        {
          memberId: "m-default",
          threadId: defaultSessionId,
          handle: "main",
          displayName: "Main",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    const multiCwds: Record<string, string> = {
      [wtSessionId]: "/workspace/feature-wt",
      [defaultSessionId]: "/workspace/default",
    };
    const multiMounted = createSnapshotStore<SessionId | undefined>(wtSessionId);
    const multiReady = createSnapshotStore<SessionId | undefined>(wtSessionId);
    const multiSelect = vi.fn((_roomId: string | undefined, target: SessionId) => {
      multiMounted.set(target);
      multiReady.set(target);
    });
    const multiOpenTabIn = vi.fn();
    await openGroupWorkspaceSidebar(
      {
        getActiveRoom: () => multiMemberRoom,
        getSessionCwd: (id) => multiCwds[id],
        selectGroupSidebarSession: multiSelect,
        getCurrentSidebarSessionId: () => wtSessionId,
        getSidebarRight: () => ({
          mounted: multiMounted,
          ready: multiReady,
          openTabIn: multiOpenTabIn,
          openResourceIn: vi.fn(),
          isExpanded: () => true,
          toggleExpanded: vi.fn(),
          tabsIn: () => [],
        }),
        isNavigationCancelled: () => false,
      },
      "files",
    );
    expect(multiSelect).toHaveBeenCalledWith("room-1", defaultSessionId);
    expect(multiOpenTabIn).toHaveBeenCalledWith(defaultSessionId, "files", {
      params: { directory: "/workspace/default" },
    });
  });

  it("loads hidden member session summary before selecting the in-place group right sidebar", async () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });
    const cwds: Record<string, string | undefined> = {};
    const mounted = createSnapshotStore<SessionId | undefined>(undefined);
    const ready = createSnapshotStore<SessionId | undefined>(undefined);
    const openTabIn = vi.fn();
    const openResourceIn = vi.fn();
    const calls: string[] = [];

    const ensureSessionSummary = vi.fn(async (target: SessionId) => {
      calls.push(`loadSummary:${target}`);
      cwds[target] = "/private/workspace/member-hidden";
    });
    const selectGroupSidebarSession = vi.fn((_roomId: string | undefined, target: SessionId) => {
      calls.push(`select:${target}`);
      expect(cwds[target]).toBe("/private/workspace/member-hidden");
      mounted.set(target);
      ready.set(target);
    });

    await openGroupWorkspaceSidebar(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        ensureSessionSummary,
        selectGroupSidebarSession,
        getSidebarRight: () => ({
          mounted,
          ready,
          openTabIn,
          openResourceIn,
          isExpanded: () => false,
          toggleExpanded: vi.fn(),
          tabsIn: () => [],
        }),
        isNavigationCancelled: () => false,
      },
      "toggle",
    );

    expect(calls).toEqual([`loadSummary:${sessionId}`, `select:${sessionId}`]);
    expect(openTabIn).toHaveBeenCalledWith(sessionId, "files", {
      params: { directory: "/private/workspace/member-hidden" },
    });

    // Also verifies openGroupWorkspaceFile loads summary first and resolves with the hydrated cwd.
    const hiddenWorktreeId = "thread-hidden-wt" as SessionId;
    const roomWithWorktree = makeRoom({
      defaultCwd: "/workspace/default",
      members: [
        ...room.members,
        {
          memberId: "m-hidden-wt",
          threadId: hiddenWorktreeId,
          handle: "wt",
          displayName: "Worktree",
          harnessId: "codex",
          status: "active",
          showInSidebar: false,
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    calls.length = 0;
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => roomWithWorktree,
        getSessionCwd: (id) => cwds[id],
        ensureSessionSummary: async (target) => {
          calls.push(`loadSummary:${target}`);
          cwds[target] = "/private/workspace/wt-hidden";
        },
        selectGroupSidebarSession: (_roomId, target) => {
          calls.push(`select:${target}`);
          mounted.set(target);
          ready.set(target);
        },
        jumpToMemberThread: vi.fn(),
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/private/workspace/wt-hidden/notes.md"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn, openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "notes.md",
      { threadId: hiddenWorktreeId },
    );

    expect(calls).toEqual([`loadSummary:${hiddenWorktreeId}`, `select:${hiddenWorktreeId}`]);
    expect(openResourceIn).toHaveBeenCalledWith(
      hiddenWorktreeId,
      `dsh-resource://file/session/${hiddenWorktreeId}/notes.md`,
      undefined,
    );
  });

  it("drops a stale in-place file open when a newer preview completes while the earlier summary is loading", async () => {
    const memberA = "thread-member-a" as SessionId;
    const memberB = "thread-member-b" as SessionId;
    const room = makeRoom({
      defaultCwd: "/workspace/default",
      members: [
        {
          memberId: "m-a",
          threadId: memberA,
          handle: "alpha",
          displayName: "Alpha",
          harnessId: "codex",
          status: "active",
          showInSidebar: false,
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
        {
          memberId: "m-b",
          threadId: memberB,
          handle: "beta",
          displayName: "Beta",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    const cwds: Record<string, string | undefined> = {
      [memberB]: "/workspace/beta",
    };
    const mounted = createSnapshotStore<SessionId | undefined>(undefined);
    const ready = createSnapshotStore<SessionId | undefined>(undefined);
    const selected: SessionId[] = [];
    const openResourceIn = vi.fn();
    let resolveSummaryA!: () => void;

    const baseDeps = {
      getActiveRoom: () => room,
      getSessionCwd: (id: SessionId) => cwds[id],
      ensureSessionSummary: async (target: SessionId) => {
        if (target === memberA) {
          await new Promise<void>((resolve) => {
            resolveSummaryA = () => {
              cwds[memberA] = "/workspace/alpha";
              resolve();
            };
          });
        }
      },
      selectGroupSidebarSession: (_roomId: string | undefined, target: SessionId) => {
        selected.push(target);
        mounted.set(target);
        ready.set(target);
      },
      jumpToMemberThread: vi.fn(),
      openNativeThread: vi.fn(),
      workspaceFiles: {
        stat: async (sid: SessionId, rel: string) =>
          regularFile(`${cwds[sid] ?? "/workspace/default"}/${rel}`),
      },
      openWorkspacePath: vi.fn(),
      getSidebarRight: () => ({ mounted, ready, openTabIn: vi.fn(), openResourceIn }),
      isNavigationCancelled: () => false,
    };

    // Start opening member A's file (blocks on summary load).
    const openA = openGroupWorkspaceFile(baseDeps, "a.md", { threadId: memberA });
    // Before A's summary returns, user opens member B's file in the same room.
    await openGroupWorkspaceFile(baseDeps, "b.md", { threadId: memberB });
    expect(selected).toEqual([memberB]);
    expect(openResourceIn).toHaveBeenCalledTimes(1);
    expect(openResourceIn).toHaveBeenCalledWith(
      memberB,
      `dsh-resource://file/session/${memberB}/b.md`,
      undefined,
    );

    // Late summary resolution for A must NOT switch sidebar back to A or open A's file.
    resolveSummaryA();
    await openA;
    expect(selected).toEqual([memberB]);
    expect(openResourceIn).toHaveBeenCalledTimes(1);

    // Even when B is already ready, opening B's file or toggling the sidebar still persists B
    // via selectGroupSidebarSession so a late summary for another member cannot hijack the room.
    selected.length = 0;
    await openGroupWorkspaceFile(baseDeps, "b2.md", { threadId: memberB });
    expect(selected).toEqual([memberB]);

    selected.length = 0;
    await openGroupWorkspaceSidebar(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession: (_roomId, target) => {
          selected.push(target);
        },
        getCurrentSidebarSessionId: () => memberB,
        getSidebarRight: () => ({
          mounted,
          ready,
          openTabIn: vi.fn(),
          openResourceIn,
          isExpanded: () => false,
          toggleExpanded: vi.fn(),
          tabsIn: () => [],
        }),
        isNavigationCancelled: () => false,
      },
      "toggle",
    );
    expect(selected).toEqual([memberB]);
  });

  it("relativizes absolute paths only against the target session's hydrated cwd, never a stale fallback options.cwd", async () => {
    const wtSession = "thread-nested-wt" as SessionId;
    const room = makeRoom({
      defaultCwd: "/repo",
      members: [
        {
          memberId: "m-wt",
          threadId: wtSession,
          handle: "wt",
          displayName: "Worktree",
          harnessId: "codex",
          status: "active",
          showInSidebar: false,
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    const cwds: Record<string, string | undefined> = {};
    const mounted = createSnapshotStore<SessionId | undefined>(undefined);
    const ready = createSnapshotStore<SessionId | undefined>(undefined);
    const openResourceIn = vi.fn();

    // 1. After ensureSessionSummary hydrates /repo/wt, absolute /repo/wt/preview.png resolves
    //    to preview.png (NOT wt/preview.png from the pre-hydration fallback options.cwd "/repo").
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        ensureSessionSummary: async (target) => {
          cwds[target] = "/repo/wt";
        },
        selectGroupSidebarSession: (_roomId, target) => {
          mounted.set(target);
          ready.set(target);
        },
        jumpToMemberThread: vi.fn(),
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/repo/wt/preview.png"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn: vi.fn(), openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "/repo/wt/preview.png",
      { threadId: wtSession, cwd: "/repo" },
    );
    expect(openResourceIn).toHaveBeenLastCalledWith(
      wtSession,
      `dsh-resource://file/session/${wtSession}/preview.png`,
      undefined,
    );

    // 2. When target session cwd remains unknown, absolute paths are preserved intact instead of
    //    being stripped against a stale fallback options.cwd.
    cwds[wtSession] = undefined;
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession: (_roomId, target) => {
          mounted.set(target);
          ready.set(target);
        },
        jumpToMemberThread: vi.fn(),
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async () => regularFile("/repo/wt/preview.png"),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn: vi.fn(), openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "/repo/wt/preview.png",
      { threadId: wtSession, cwd: "/repo" },
    );
    expect(openResourceIn).toHaveBeenLastCalledWith(
      wtSession,
      `dsh-resource://file/session/${wtSession}//repo/wt/preview.png`,
      undefined,
    );
  });

  it("throws GroupSidebarUnavailableError when right sidebar service is unavailable", async () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });
    await expect(
      openGroupWorkspaceFile(
        {
          getActiveRoom: () => room,
          getSessionCwd: () => "/workspace/default",
          selectGroupSidebarSession: vi.fn(),
          jumpToMemberThread: vi.fn(),
          openNativeThread: vi.fn(),
          workspaceFiles: {
            stat: async () => regularFile("/workspace/default/shot.png"),
          },
          openWorkspacePath: vi.fn(),
          getSidebarRight: () => undefined,
          isNavigationCancelled: () => false,
        },
        "shot.png",
        { threadId: sessionId },
      ),
    ).rejects.toBeInstanceOf(GroupSidebarUnavailableError);
  });

  it("opens Group HTTP links in the backing browser tab and routes fallbacks correctly", async () => {
    const room = makeRoom({
      roomId: "room-link",
      members: [{ ...makeRoom().members[0]!, threadId: "session-link" }],
    });
    const sessionId = "session-link" as SessionId;
    const mounted = createSnapshotStore<SessionId | undefined>(sessionId);
    const openTabIn = vi.fn();
    const deps = {
      getActiveRoom: () => room,
      getSessionCwd: () => room.defaultCwd,
      getCurrentSidebarSessionId: () => sessionId,
      getSidebarRight: () => ({
        mounted,
        openTabIn,
        openResourceIn: vi.fn(),
        tabsIn: () => [{ id: "guide", kind: "guide" }],
      }),
      isNavigationCancelled: () => false,
    };

    await expect(openGroupLinkInSidebar(deps, "https://example.com/image.png")).resolves.toBe(true);
    expect(openTabIn).toHaveBeenCalledWith(sessionId, "browser", {
      params: { url: "https://example.com/image.png" },
      replaceTab: "guide",
    });

    const unmounted = createSnapshotStore<SessionId | undefined>(undefined);
    const summaryDeps = {
      ...deps,
      getSidebarRight: () => ({ ...deps.getSidebarRight(), mounted: unmounted }),
      ensureSessionSummary: async () => unmounted.set(sessionId),
    };
    await expect(openGroupLinkInSidebar(summaryDeps, "http://example.com")).resolves.toBe(true);

    const existingTabsDeps = {
      ...deps,
      getSidebarRight: () => ({
        ...deps.getSidebarRight(),
        tabsIn: () => [{ id: "files", kind: "files" }],
      }),
    };
    openTabIn.mockClear();
    await expect(
      openGroupLinkInSidebar(existingTabsDeps, "https://example.com/alongside"),
    ).resolves.toBe(true);
    expect(openTabIn).toHaveBeenCalledWith(sessionId, "browser", {
      params: { url: "https://example.com/alongside" },
    });
    await expect(
      openGroupLinkInSidebar(
        {
          ...deps,
          getSidebarRight: () => ({
            ...deps.getSidebarRight(),
            openTabIn: () => {
              throw new Error("unregistered");
            },
          }),
        },
        "https://example.com/throws",
      ),
    ).resolves.toBe(false);

    await expect(openGroupLinkInSidebar(deps, "mailto:test@example.com")).resolves.toBe(false);
    await expect(
      openGroupLinkInSidebar({ ...deps, getSidebarRight: () => undefined }, "https://example.com"),
    ).resolves.toBe(false);
    await expect(
      openGroupLinkInSidebar({ ...deps, isNavigationCancelled: () => true }, "https://example.com"),
    ).resolves.toBe(true);
    await expect(
      openGroupLinkInSidebar(
        {
          ...deps,
          mountTimeoutMs: 1,
          getSidebarRight: () => ({
            ...deps.getSidebarRight(),
            mounted: createSnapshotStore<SessionId | undefined>(undefined),
          }),
        },
        "https://example.com",
      ),
    ).resolves.toBe(false);

    const external = vi.fn();
    const sidebar = vi.fn(async () => true);
    openGroupExternalLink(
      {
        linkOpening: "sidebar",
        browserAvailable: true,
        openInSidebar: sidebar,
        openExternal: external,
      },
      "https://sidebar",
    );
    await Promise.resolve();
    expect(sidebar).toHaveBeenCalledWith("https://sidebar");
    expect(external).not.toHaveBeenCalled();
    openGroupExternalLink(
      {
        linkOpening: "new-tab",
        browserAvailable: true,
        openInSidebar: sidebar,
        openExternal: external,
      },
      "https://external",
    );
    expect(external).toHaveBeenCalledWith("https://external");
    openGroupExternalLink(
      {
        linkOpening: "sidebar",
        browserAvailable: false,
        openInSidebar: sidebar,
        openExternal: external,
      },
      "https://unavailable",
    );
    expect(external).toHaveBeenCalledWith("https://unavailable");
    openGroupExternalLink(
      {
        linkOpening: "sidebar",
        browserAvailable: true,
        openInSidebar: async () => false,
        openExternal: external,
      },
      "https://fallback",
    );
    await Promise.resolve();
    expect(external).toHaveBeenCalledWith("https://fallback");
    const forcedSidebar = vi.fn(async () => true);
    openGroupLinkInSidebarWithFallback(forcedSidebar, external, "https://explicit-sidebar");
    await Promise.resolve();
    expect(forcedSidebar).toHaveBeenCalledWith("https://explicit-sidebar");
    expect(external).not.toHaveBeenCalledWith("https://explicit-sidebar");
    openGroupLinkInSidebarWithFallback(async () => false, external, "https://explicit-fallback");
    await Promise.resolve();
    expect(external).toHaveBeenCalledWith("https://explicit-fallback");
    openGroupLinkInSidebarWithFallback(
      async () => {
        throw new Error("sidebar unavailable");
      },
      external,
      "https://explicit-error",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(external).toHaveBeenCalledWith("https://explicit-error");
  });

  it("opens shared memory as a native right-sidebar tab and falls back cleanly when unavailable", async () => {
    const room = makeRoom({ roomId: "room-mem", defaultCwd: "/workspace/default" });
    const mounted = createSnapshotStore<SessionId | undefined>(sessionId);
    const ready = createSnapshotStore<SessionId | undefined>(sessionId);
    const openTabIn = vi.fn();
    let tabs: Array<{ id: string; kind: string; contentId: string; title: string }> = [
      { id: "tab-guide", kind: "guide", contentId: "sidebar://guide", title: "Start" },
    ];
    const deps = {
      getActiveRoom: () => room,
      getSessionCwd: () => "/workspace/default",
      selectGroupSidebarSession: vi.fn(),
      getSidebarRight: () => ({
        mounted,
        ready,
        openTabIn,
        openResourceIn: vi.fn(),
        tabsIn: () => tabs as never,
      }),
      isNavigationCancelled: () => false,
    };

    // Replaces a sole guide tab on first open.
    await expect(openGroupMemorySidebar(deps, "room-mem")).resolves.toBe(true);
    expect(openTabIn).toHaveBeenCalledWith(sessionId, GROUP_MEMORY_TAB_KIND, {
      params: { roomId: "room-mem" },
      replaceTab: "tab-guide",
    });

    // Preserves existing content tabs when opening alongside Files/Browser.
    tabs = [{ id: "tab-files", kind: "files", contentId: "sidebar://files", title: "Files" }];
    openTabIn.mockClear();
    await expect(openGroupMemorySidebar(deps, "room-mem")).resolves.toBe(true);
    expect(openTabIn).toHaveBeenCalledWith(sessionId, GROUP_MEMORY_TAB_KIND, {
      params: { roomId: "room-mem" },
    });

    // Returns false when sidebarRight is absent (Codex Desktop fallback) or room has no members.
    await expect(
      openGroupMemorySidebar({ ...deps, getSidebarRight: () => undefined }, "room-mem"),
    ).resolves.toBe(false);
    await expect(
      openGroupMemorySidebar(
        { ...deps, getActiveRoom: () => makeRoom({ roomId: "room-empty", members: [] }) },
        "room-empty",
      ),
    ).resolves.toBe(false);
  });

  it("parses codex://threads and thread:// links for shared memory jump-to-thread", () => {
    expect(parseThreadIdFromMemoryLink("codex://threads/thr_abc123?foo=1")).toBe("thr_abc123");
    expect(parseThreadIdFromMemoryLink("thread://session-42#top")).toBe("session-42");
    expect(parseThreadIdFromMemoryLink("https://example.com/docs")).toBeUndefined();
    expect(parseThreadIdFromMemoryLink("codex://threads/nested/path")).toBeUndefined();

    const peerC = "remote-peer:peer-c";
    const peerD = "remote-peer:peer-d";
    const expectedPeerCChild = resolveThreadLinkSessionId("codex://threads/child-1", peerC);
    const expectedPeerDChild = resolveThreadLinkSessionId("codex://threads/child-d", peerD);
    expect(expectedPeerCChild).toMatch(/^web-remote:/u);
    expect(expectedPeerDChild).toMatch(/^web-remote:/u);

    expect(resolveMemoryThreadLink("codex://threads/child-1", peerC)).toBe(expectedPeerCChild);
    expect(resolveMemoryThreadLink("thread://child-1", peerC)).toBe(expectedPeerCChild);
    expect(
      resolveMemoryThreadLink(`thread://child-d?hostId=${encodeURIComponent(peerD)}`, peerC),
    ).toBe(expectedPeerDChild);
    expect(resolveMemoryThreadLink("thread://local-1?hostId=local", peerC)).toBe("local-1");
    expect(resolveMemoryThreadLinkTargets("thread://local-1?hostId=local", peerC)).toEqual({
      sessionId: resolveThreadLinkSessionId("codex://threads/local-1", peerC),
      fallbackSessionId: "local-1",
    });
    expect(resolveMemoryThreadLink("thread://bad?hostId=evil", peerC)).toBeUndefined();
    expect(resolveMemoryThreadLinkTargets("thread://bad?hostId=evil", peerC)).toBeUndefined();
    expect(resolveMemoryThreadLink("codex://threads/thr_abc123?foo=1", "local")).toBe("thr_abc123");
    expect(resolveMemoryThreadLink("thread://session-42#top", "local")).toBe("session-42");
    expect(
      resolveMemoryThreadLink(`thread://child-d?hostId=${encodeURIComponent(peerD)}`, "local"),
    ).toBe(expectedPeerDChild);
  });

  it("estimates content-aware group message heights and retains measured heights across room switches", () => {
    const shortMsg = {
      roomId: "room-1",
      seq: 1,
      messageId: "m-1",
      senderType: "user" as const,
      content: "Hi",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    };
    const longMsg = {
      ...shortMsg,
      seq: 2,
      messageId: "m-2",
      senderType: "agent" as const,
      replyToSeq: 1,
      content: Array.from({ length: 18 }, (_, i) => `Line ${String(i + 1)} of analysis`).join("\n"),
    };
    expect(estimateGroupMessageSize(longMsg)).toBeGreaterThan(estimateGroupMessageSize(shortMsg));

    groupRowSizeCache.clear();
    groupRowSizeCache.capture(
      "room-1",
      748,
      new Map([
        ["room-1:m-1", 84],
        ["room-1:m-2", 412.5],
      ]),
    );
    expect(groupRowSizeCache.getSize("room-1", "m-2", 748)).toBe(412.5);
    expect(groupRowSizeCache.getSize("room-1", "m-2", 390)).toBeUndefined();
    groupRowSizeCache.clear();
  });

  it("disambiguates ?hostId=local links inside remote sessions via catalog knowledge and openSession fallback", () => {
    const peerHost = "remote-peer:peer-b";
    const viewingRemote = resolveThreadLinkSessionId(
      "codex://threads/viewing",
      peerHost,
    ) as SessionId;
    const targetRemote = resolveThreadLinkSessionId(
      "codex://threads/target-1",
      peerHost,
    ) as SessionId;
    const targetLocal = "target-1" as SessionId;
    const href = "thread://target-1?hostId=local";
    const openSession = vi.fn();
    const sessionsList = createSnapshotStore<SessionListState>({
      phase: "ready",
      ids: [],
      byId: {},
      hasMore: false,
      loadingMore: false,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      phase: "ready",
      items: [],
      archivedSessionIds: [],
      canStartProjectless: true,
    });
    const chatLinks = createChatLinks({
      sessions: { list: sessionsList },
      workspaces: { list: workspacesList },
      openSession,
      saveAs: async () => {},
    });
    const resolveForRemote = chatLinks.resolveForSession!(viewingRemote);

    // 1. Neither cached: defaults to remote primary with local fallback (keeping plain single-session href).
    const uncached = resolveForRemote(href);
    expect(uncached?.href).toContain(encodeURIComponent(targetRemote));
    expect(uncached?.href).not.toContain("fallbackSession=");
    uncached?.open();
    expect(openSession).toHaveBeenLastCalledWith(targetRemote, undefined, {
      fallbackSessionId: targetLocal,
    });

    // 2. Archived local session does NOT shadow an uncached remote candidate.
    workspacesList.update((draft) => {
      draft.archivedSessionIds = [targetLocal];
    });
    sessionsList.update((draft) => {
      draft.ids = [targetLocal];
      draft.byId = {
        [targetLocal]: {
          id: targetLocal,
          blank: false,
          title: "Archived Local",
          updatedAt: 1,
          retainedBy: {},
          projectionValues: { threadReference: { hostId: "local", threadId: "target-1" } },
        } as SessionListState["byId"][SessionId],
      };
    });
    const archivedLocal = resolveForRemote(href);
    expect(archivedLocal?.href).toContain(encodeURIComponent(targetRemote));
    archivedLocal?.open();
    expect(openSession).toHaveBeenLastCalledWith(targetRemote, undefined, {
      fallbackSessionId: targetLocal,
    });
    workspacesList.update((draft) => {
      draft.archivedSessionIds = [];
    });

    // 3. Remote cached in catalog: resolves directly to remote without fallback.
    sessionsList.update((draft) => {
      draft.ids = [targetRemote];
      draft.byId = {
        [targetRemote]: {
          id: targetRemote,
          blank: false,
          title: "Remote Target",
          updatedAt: 1,
          retainedBy: {},
          projectionValues: { threadReference: { hostId: peerHost, threadId: "target-1" } },
        } as SessionListState["byId"][SessionId],
      };
    });
    const remoteCached = resolveForRemote(href);
    expect(remoteCached?.href).toContain(encodeURIComponent(targetRemote));
    expect(remoteCached?.href).not.toContain("fallbackSession=");
    remoteCached?.open();
    expect(openSession).toHaveBeenLastCalledWith(targetRemote, undefined, undefined);

    // watchTarget strictly honors an explicit hostId (never hijacks explicit local to remote).
    const watchExplicitLocal = chatLinks.watchTarget?.(viewingRemote, "target-1", "local");
    expect(watchExplicitLocal?.href).toBe("thread://target-1?hostId=local");
    expect(watchExplicitLocal?.sessionUrl).toContain(encodeURIComponent(targetLocal));
    watchExplicitLocal?.open();
    expect(openSession).toHaveBeenLastCalledWith(targetLocal);

    const watchInherited = chatLinks.watchTarget?.(viewingRemote, "target-1");
    expect(watchInherited?.href).toBe(`thread://target-1?hostId=${encodeURIComponent(peerHost)}`);
    expect(chatLinks.describe?.(watchInherited!.href)?.title).toBe("Remote Target");
    watchInherited?.open();
    expect(openSession).toHaveBeenLastCalledWith(targetRemote);

    // 4. Only unarchived local cached (one-way unpaired link): resolves directly to local.
    sessionsList.update((draft) => {
      draft.ids = [targetLocal];
      draft.byId = {
        [targetLocal]: {
          id: targetLocal,
          blank: false,
          title: "Local Target",
          updatedAt: 1,
          retainedBy: {},
          projectionValues: { threadReference: { hostId: "local", threadId: "target-1" } },
        } as SessionListState["byId"][SessionId],
      };
    });
    const localCached = resolveForRemote(href);
    expect(localCached?.href).toContain(encodeURIComponent(targetLocal));
    expect(localCached?.href).not.toContain(encodeURIComponent(targetRemote));
    expect(localCached?.href).not.toContain("fallbackSession=");
    localCached?.open();
    expect(openSession).toHaveBeenLastCalledWith(targetLocal, undefined, undefined);
  });

  it("jumps from a peer-owned room to the viewer's direct peer or self, never via the owner", () => {
    const owner = "remote-peer:owner";
    const scoped = (host: string, roomHost = owner) =>
      `web-remote:${btoa(JSON.stringify([roomHost, `${host}\0shared`])).replace(/=+$/u, "")}`;
    const room = makeRoom({
      remote: {
        hostId: owner,
        displayName: "Owner",
        memberHostIds: { "remote-peer:c": "remote-peer:direct", "remote-peer:self": "local" },
      },
    });
    const opened: string[] = [];
    const unavailable = vi.fn();
    const store = makeGroupStore(room, {
      openNativeThread: (id) => opened.push(id),
      onThreadUnavailable: unavailable,
    });
    store.jumpToMemberThread(room.roomId, scoped("remote-peer:c"));
    const direct = resolveThreadLinkSessionId("thread://shared?hostId=remote-peer:direct");
    expect(opened).toEqual([direct]);
    expect(store.store.getSnapshot().returnToGroupThreadId).toBe(direct);
    store.jumpToMemberThread(room.roomId, scoped("remote-peer:self"));
    store.jumpToMemberThread(room.roomId, scoped("remote-peer:missing"), "shared");
    store.jumpToMemberThread(room.roomId, scoped("remote-peer:c", "remote-peer:other"));
    expect(unavailable).toHaveBeenCalledTimes(2);
    expect(opened).toEqual([direct, "shared"]);
    expect(store.store.getSnapshot().returnToGroupThreadId).toBe("shared");
  });

  it("checks the direct target host for preview offline state and avoids misclassifying local-mapped seats as unindexed remote", () => {
    const owner = "remote-peer:owner";
    const directHost = "remote-peer:direct";
    const scoped = (host: string) =>
      `web-remote:${btoa(JSON.stringify([owner, `${host}\0shared`])).replace(/=+$/u, "")}`;
    const room = makeRoom({
      remote: {
        hostId: owner,
        displayName: "Owner",
        state: "connected",
        memberHostIds: { "remote-peer:c": directHost, "remote-peer:self": "local" },
      },
    });
    const seat = (hostId: string) => ({
      harnessId: harnessIdSchema.parse("codex"),
      lastDeliveredSeq: 0,
      hostId,
      threadId: hostThreadIdSchema.parse(scoped(hostId)),
    });
    const remoteMember = seat("remote-peer:c");
    const localMappedMember = seat("remote-peer:self");
    const unmappedMember = seat("remote-peer:missing");

    const directTarget = groupThreadTarget(room, remoteMember.threadId);
    const localTarget = groupThreadTarget(room, localMappedMember.threadId);
    const unmappedTarget = groupThreadTarget(room, unmappedMember.threadId);
    expect(directTarget).toBe(
      resolveThreadLinkSessionId("thread://shared?hostId=remote-peer:direct"),
    );
    expect(localTarget).toBe("shared");
    expect(unmappedTarget).toBeUndefined();

    const peers = new Map<string, RemotePeerSummaryLike>([
      [owner, { hostId: owner, displayName: "Owner", state: "connected", online: true }],
      [directHost, { hostId: directHost, displayName: "Direct", state: "offline", online: false }],
    ]);
    expect(isGroupThreadTargetOffline(remoteMember, room, directTarget, undefined, peers)).toBe(
      true,
    );
    expect(isGroupThreadTargetOffline(localMappedMember, room, localTarget, undefined, peers)).toBe(
      false,
    );
    expect(isGroupThreadTargetOffline(unmappedMember, room, unmappedTarget, undefined, peers)).toBe(
      false,
    );

    peers.set(directHost, {
      hostId: directHost,
      displayName: "Direct",
      state: "connected",
      online: true,
    });
    expect(isGroupThreadTargetOffline(remoteMember, room, directTarget, undefined, peers)).toBe(
      false,
    );

    const offlineRoom = { ...room, remote: { ...room.remote!, state: "offline" } };
    peers.set(owner, { hostId: owner, displayName: "Owner", state: "offline", online: false });
    expect(
      isGroupThreadTargetOffline(unmappedMember, offlineRoom, unmappedTarget, undefined, peers),
    ).toBe(true);
    expect(
      isGroupThreadTargetOffline(localMappedMember, offlineRoom, localTarget, undefined, peers),
    ).toBe(false);

    const emptySessions: Pick<SessionListState, "byId"> = { byId: {} };
    const emptyStatuses = new Map();
    // Desktop keeps the native Thread ID and identifies a remote seat by hostId.
    const desktopSeat = { ...remoteMember, threadId: hostThreadIdSchema.parse("shared") };
    expect(
      isUnindexedRemoteGroupThread(desktopSeat, makeRoom(), emptySessions, emptyStatuses),
    ).toBe(true);
    expect(
      isUnindexedRemoteGroupThread(localMappedMember, room, emptySessions, emptyStatuses),
    ).toBe(false);
    expect(isUnindexedRemoteGroupThread(unmappedMember, room, emptySessions, emptyStatuses)).toBe(
      false,
    );
    expect(isUnindexedRemoteGroupThread(remoteMember, room, emptySessions, emptyStatuses)).toBe(
      true,
    );
    const indexedSessions: Pick<SessionListState, "byId"> = {
      byId: { [directTarget as SessionId]: {} as SessionListState["byId"][SessionId] },
    };
    expect(isUnindexedRemoteGroupThread(remoteMember, room, indexedSessions, emptyStatuses)).toBe(
      false,
    );
  });

  it("syncs returnToGroupThreadId and dismissed state when jumpToMemberThread opens a fallback, ignoring superseded opens", () => {
    const callbacks: Array<(openedThreadId: string) => void> = [];
    const openNativeThread = vi.fn(
      (_threadId: string, _fallbackThreadId?: string, onOpened?: (opened: string) => void) => {
        if (onOpened !== undefined) callbacks.push(onOpened);
      },
    );
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread,
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    store.store.update((draft) => {
      draft.rooms = [makeRoom({ roomId: "room-1" }), makeRoom({ roomId: "room-2" })];
      draft.activeRoomId = "room-1";
      draft.dismissedReturnKeys = ["room-1:local-fallback"];
    });

    store.jumpToMemberThread("room-1", "web-remote:peer-a-target", "local-fallback");
    expect(store.store.getSnapshot().returnToGroupRoomId).toBe("room-1");
    expect(store.store.getSnapshot().returnToGroupThreadId).toBe("web-remote:peer-a-target");

    // Fallback commit updates returnToGroupThreadId and un-dismisses the fallback key.
    callbacks[0]?.("local-fallback");
    expect(store.store.getSnapshot().returnToGroupRoomId).toBe("room-1");
    expect(store.store.getSnapshot().returnToGroupThreadId).toBe("local-fallback");
    expect(store.store.getSnapshot().dismissedReturnKeys).not.toContain("room-1:local-fallback");

    // A later room switch supersedes an in-flight fallback callback.
    store.jumpToMemberThread("room-1", "web-remote:peer-b-target", "local-stale");
    store.openRoom("room-2");
    callbacks[1]?.("local-stale");
    expect(store.store.getSnapshot().returnToGroupRoomId).toBeNull();
    expect(store.store.getSnapshot().returnToGroupThreadId).toBeNull();
  });
});
