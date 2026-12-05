import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_PEER_FILE_PROXY_PATH,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { WorkspaceFileStat } from "@deepseek-ai/dsh-api-workspace-files/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { RemoteError, type RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import { setGroupAttachmentsEnabled } from "../src/client/groups/api.ts";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import {
  GroupTimeline,
  isInlinePreviewableVideoPath,
  resolveGroupFileImageUrl,
  resolveGroupFileVideoUrl,
} from "../src/client/groups/GroupTimeline.tsx";
import {
  GroupFileOpenTimeoutError,
  openGroupWorkspaceFile,
  waitForSidebarMounted,
} from "../src/client/groups/open-file.ts";
import { GroupStore } from "../src/client/groups/store.ts";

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

function makeGroupStore(room: GroupRoom): GroupStore {
  const store = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => true,
    markMemberSessionsRead: () => {},
  });
  store.store.update((draft) => {
    draft.rooms = [room];
    draft.activeRoomId = room.roomId;
    draft.listStatus = "ready";
  });
  return store;
}

const t = ((key: GroupsLocaleKey, params?: Record<string, string | number>) => {
  const raw = groupsEn[key] ?? String(key);
  if (!params) return raw;
  return raw.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_m, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
  );
}) as TranslateNS<"codexhostGroups">;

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

describe("resolveGroupFileVideoUrl", () => {
  it("recognizes supported video extensions case-insensitively and rejects unsupported or unsafe paths", () => {
    for (const valid of [
      "clips/demo.mp4",
      "clips/demo.MP4",
      "clips/demo.m4v",
      "clips/demo.mov",
      "clips/demo.webm",
      "clips/demo.ogv",
    ]) {
      expect(isInlinePreviewableVideoPath(valid)).toBe(true);
    }
    for (const invalid of [
      "clips/demo.png",
      "clips/demo.mkv",
      "clips/demo.mp3",
      "clips/demo.txt",
      "\\\\server\\share\\demo.mp4",
      "//server/share/demo.mp4",
      "bad\u0000demo.mp4",
      "",
    ]) {
      expect(isInlinePreviewableVideoPath(invalid)).toBe(false);
    }
  });

  it("resolves local video paths with sender threadId, preserves relative paths for uncached worktree members, and anchors fallback attachments to room.defaultCwd", () => {
    const room = makeRoom({ defaultCwd: "/workspace/default" });

    // Sender with known cwd resolves relative path against that cwd.
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "http://127.0.0.1:4321/codex/",
        room,
        senderThreadId: "thread-member-1",
        defaultMemberThreadId: "thread-member-1",
        cwd: "/workspace/member-a",
        rawPath: "demos/walkthrough.mp4",
      }),
    ).toBe(
      "http://127.0.0.1:4321/codex/api/workspace-file/media?sessionId=thread-member-1&path=%2Fworkspace%2Fmember-a%2Fdemos%2Fwalkthrough.mp4",
    );

    // Sender without a cached cwd keeps relative paths relative so the server resolves the member's real worktree.
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "http://127.0.0.1:4321/",
        room,
        senderThreadId: "thread-member-1",
        defaultMemberThreadId: "thread-member-1",
        cwd: undefined,
        rawPath: "demos/walkthrough.webm",
      }),
    ).toBe(
      "http://127.0.0.1:4321/api/workspace-file/media?sessionId=thread-member-1&path=demos%2Fwalkthrough.webm",
    );

    // Fallback (no senderThreadId, e.g. user attachment) uses defaultMemberThreadId and anchors relative paths to room.defaultCwd.
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "http://127.0.0.1:4321/",
        room,
        senderThreadId: undefined,
        defaultMemberThreadId: "thread-member-1",
        cwd: undefined,
        rawPath: "uploads/clip.mov",
      }),
    ).toBe(
      "http://127.0.0.1:4321/api/workspace-file/media?sessionId=thread-member-1&path=%2Fworkspace%2Fdefault%2Fuploads%2Fclip.mov",
    );

    // Absolute paths are passed straight through.
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "http://127.0.0.1:4321/",
        room,
        senderThreadId: undefined,
        defaultMemberThreadId: "thread-member-1",
        cwd: "/workspace/default",
        rawPath: "/tmp/uploads/recording.mp4",
      }),
    ).toBe(
      "http://127.0.0.1:4321/api/workspace-file/media?sessionId=thread-member-1&path=%2Ftmp%2Fuploads%2Frecording.mp4",
    );
  });

  it("returns undefined for remote rooms, dsh-app:// origins, disabled attachments, or rooms without members", () => {
    const localRoom = makeRoom();
    const remoteRoom = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: true,
      },
    });
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "http://127.0.0.1:4321/",
        room: remoteRoom,
        senderThreadId: "web-remote:sess-1",
        defaultMemberThreadId: "web-remote:sess-1",
        cwd: "/remote/cwd",
        rawPath: "clip.mp4",
      }),
    ).toBeUndefined();
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "dsh-app://app/index.html",
        room: localRoom,
        senderThreadId: "thread-member-1",
        cwd: "/workspace/default",
        rawPath: "/tmp/clip.mp4",
      }),
    ).toBeUndefined();
    expect(
      resolveGroupFileVideoUrl({
        baseUri: "http://127.0.0.1:4321/",
        room: localRoom,
        senderThreadId: undefined,
        defaultMemberThreadId: undefined,
        cwd: "/workspace/default",
        rawPath: "/tmp/clip.mp4",
      }),
    ).toBeUndefined();
    setGroupAttachmentsEnabled(false);
    try {
      expect(
        resolveGroupFileVideoUrl({
          baseUri: "http://127.0.0.1:4321/",
          room: localRoom,
          senderThreadId: "thread-member-1",
          cwd: "/workspace/default",
          rawPath: "/tmp/clip.mp4",
        }),
      ).toBeUndefined();
    } finally {
      setGroupAttachmentsEnabled(true);
    }
  });
});

describe("GroupTimeline Markdown links, images, citations, and attachments", () => {
  it("renders Agent file links as clickable buttons, inline images with resolved /api/file URLs, citations as buttons, and file attachments as buttons", () => {
    const room = makeRoom();
    const groupStore = makeGroupStore(room);
    const messages: GroupMessage[] = [
      {
        messageId: "msg-1",
        roomId: room.roomId,
        seq: 1,
        senderType: "user",
        senderName: "You",
        content: "请查收附件",
        attachments: [
          {
            attachmentId: "att-1",
            kind: "file",
            name: "spec.md",
            mimeType: "text/markdown",
            path: "/workspace/member-a/docs/spec.md",
            bytes: 2048,
          },
        ],
        createdAt: "2026-06-01T10:01:00.000Z",
      },
      {
        messageId: "msg-2",
        roomId: room.roomId,
        seq: 2,
        senderType: "agent",
        senderMemberId: "m-1",
        senderThreadId: "thread-member-1",
        senderName: "总控工程师",
        content: [
          "- 二维码图片：[oldstreet-motors-preview-1.0.1-qr.png](release/oldstreet-motors-preview-1.0.1-qr.png)",
          "- 设计文档：[README.md](README.md#L12)",
          "- 预览图：![预览二维码](release/oldstreet-motors-preview-1.0.1-qr.png)",
          '- 引用：:codex-file-citation{path="src/index.ts"}',
        ].join("\n"),
        createdAt: "2026-06-01T10:02:00.000Z",
      },
    ];

    const previousDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { baseURI: "http://127.0.0.1:4321/" };
    let html = "";
    try {
      html = renderToStaticMarkup(
        createElement(GroupTimeline, {
          room,
          messages,
          hasMore: false,
          loadingOlder: false,
          liveEntries: [],
          harnessLabelOf: () => "Antigravity CLI",
          cwdOfThread: (threadId) =>
            threadId === "thread-member-1" ? "/workspace/member-a" : undefined,
          groupStore,
          onLoadEarlier: () => {},
          onJumpThread: () => {},
          onReply: () => {},
          onOpenFile: () => {},
          t,
        }),
      );
    } finally {
      if (previousDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = previousDocument;
      }
    }

    // Markdown file links must render as interactive role="button" elements rather than plain text.
    expect(html).toContain('role="button"');
    expect(html).toContain("oldstreet-motors-preview-1.0.1-qr.png");
    expect(html).toContain("README.md");
    // Markdown image resolves against the sender member's cwd (/workspace/member-a).
    expect(html).toContain(
      'src="http://127.0.0.1:4321/api/file?path=%2Fworkspace%2Fmember-a%2Frelease%2Foldstreet-motors-preview-1.0.1-qr.png"',
    );
    // Harness file citation renders as an interactive button instead of raw marker text.
    expect(html).toContain("src/index.ts");
    expect(html).not.toContain(":codex-file-citation");
    // File attachment renders as a clickable button.
    expect(html).toMatch(/<button[^>]*title="\/workspace\/member-a\/docs\/spec\.md"[^>]*>/u);
  });

  it("disables file links, citations, inline images, and attachment buttons when a remote room disables filePreview", () => {
    const room = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: false,
      },
    });
    const groupStore = makeGroupStore(room);
    const messages: GroupMessage[] = [
      {
        messageId: "msg-1",
        roomId: room.roomId,
        seq: 1,
        senderType: "user",
        senderName: "You",
        content: "远程附件",
        attachments: [
          {
            attachmentId: "att-1",
            kind: "file",
            name: "spec.md",
            mimeType: "text/markdown",
            path: "/remote/docs/spec.md",
            bytes: 1024,
          },
        ],
        createdAt: "2026-06-01T10:01:00.000Z",
      },
      {
        messageId: "msg-2",
        roomId: room.roomId,
        seq: 2,
        senderType: "agent",
        senderMemberId: "m-1",
        senderThreadId: "web-remote:thread-1",
        senderName: "总控工程师",
        content: [
          "- 文档：[README.md](README.md)",
          "- 预览图：![图](qr.png)",
          '- 引用：:codex-file-citation{path="src/index.ts"}',
        ].join("\n"),
        createdAt: "2026-06-01T10:02:00.000Z",
      },
    ];

    const previousDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { baseURI: "http://127.0.0.1:4321/" };
    let html = "";
    try {
      html = renderToStaticMarkup(
        createElement(GroupTimeline, {
          room,
          messages,
          hasMore: false,
          loadingOlder: false,
          liveEntries: [],
          harnessLabelOf: () => "Antigravity CLI",
          cwdOfThread: () => "/remote",
          groupStore,
          onLoadEarlier: () => {},
          onJumpThread: () => {},
          onReply: () => {},
          onOpenFile: () => {},
          t,
        }),
      );
    } finally {
      if (previousDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = previousDocument;
      }
    }

    expect(html).not.toContain('role="button"');
    expect(html).not.toContain("/api/file");
    expect(html).not.toContain(REMOTE_PEER_FILE_PROXY_PATH);
    expect(html).not.toMatch(/<button[^>]*title="\/remote\/docs\/spec\.md"[^>]*>/u);
    expect(html).toContain("spec.md");
  });

  it("keeps remote file attachments read-only even when remote.filePreview is enabled", () => {
    const room = makeRoom({
      remote: {
        peerId: "peer-1",
        peerName: "Remote",
        roomId: "remote-room-1",
        filePreview: true,
      },
    });
    const groupStore = makeGroupStore(room);
    const messages: GroupMessage[] = [
      {
        messageId: "msg-1",
        roomId: room.roomId,
        seq: 1,
        senderType: "user",
        senderName: "You",
        content: "远程附件",
        attachments: [
          {
            attachmentId: "att-1",
            kind: "file",
            name: "spec.md",
            mimeType: "text/markdown",
            path: "/remote/docs/spec.md",
            bytes: 1024,
          },
        ],
        createdAt: "2026-06-01T10:01:00.000Z",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(GroupTimeline, {
        room,
        messages,
        hasMore: false,
        loadingOlder: false,
        liveEntries: [],
        harnessLabelOf: () => "Antigravity CLI",
        cwdOfThread: () => "/remote",
        groupStore,
        onLoadEarlier: () => {},
        onJumpThread: () => {},
        onReply: () => {},
        onOpenFile: () => {},
        t,
      }),
    );

    expect(html).not.toMatch(/<button[^>]*title="\/remote\/docs\/spec\.md"[^>]*>/u);
    expect(html).toContain('title="/remote/docs/spec.md"');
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

  it("opens directories in the Files sidebar tab after switching to the member session", async () => {
    const room = makeRoom();
    const mounted = createSnapshotStore<SessionId | undefined>(undefined);
    const openTabIn = vi.fn();
    const openResourceIn = vi.fn();
    const jumpToMemberThread = vi.fn((_roomId: string, threadId: string) => {
      mounted.set(threadId as SessionId);
    });

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: () => "/workspace/member-a",
        jumpToMemberThread,
        openNativeThread: vi.fn(),
        workspaceFiles: {
          stat: async (_sid, target) => directoryStat(target),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, openTabIn, openResourceIn }),
      },
      "docs/guides",
      { threadId: "thread-member-1" },
    );

    expect(openTabIn).toHaveBeenCalledWith(sessionId, "files", {
      params: { directory: "docs/guides" },
    });
    expect(openResourceIn).not.toHaveBeenCalled();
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
});
