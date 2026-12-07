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
import {
  canUploadGroupAttachments,
  groupAttachmentDownloadUrl,
  groupAttachmentImageUrl,
  setGroupAttachmentsEnabled,
} from "../src/client/groups/api.ts";
import { GroupComposer } from "../src/client/groups/GroupComposer.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupTimeline, resolveGroupFileImageUrl } from "../src/client/groups/GroupTimeline.tsx";
import {
  GroupFileOpenTimeoutError,
  GroupSidebarUnavailableError,
  openGroupMemorySidebar,
  openGroupWorkspaceFile,
  openGroupWorkspaceSidebar,
  resolveGroupWorkspaceSessionId,
  waitForSidebarMounted,
} from "../src/client/groups/open-file.ts";
import { parseThreadIdFromMemoryLink } from "../src/client/groups/GroupSharedMemoryView.tsx";
import { GROUP_MEMORY_TAB_KIND } from "../src/client/groups/register-group-memory-sidebar.tsx";
import { GroupStore } from "../src/client/groups/store.ts";

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: "room-1",
    title: "Release Desk",
    defaultCwd: "/workspace/default",
    unmentionedPolicy: "none",
    contextScope: "shared",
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

  it("makes remote file attachments previewable when remote.filePreview is enabled, falls back to direct download when no member session is present, and renders remote web-image attachments via the group image proxy", () => {
    const remoteRoomId = "remote:WyJyZW1vdGUtcGVlcjpwZWVyLTEiLCJyZW1vdGUtcm9vbS0xIl0";
    const room = makeRoom({
      roomId: remoteRoomId,
      remote: {
        hostId: "remote-peer:peer-1",
        displayName: "Remote",
        state: "connected",
        attachments: true,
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
            attachmentId:
              "web-image:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
            kind: "image",
            name: "shot.png",
            path: "/remote/attachments/images/aaa.png",
            bytes: 512,
            mediaType: "image/png",
            width: 100,
            height: 100,
          },
          {
            attachmentId:
              "web-file:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/spec.md",
            kind: "file",
            name: "spec.md",
            path: "/remote/docs/spec.md",
            bytes: 1024,
          },
        ],
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-06-01T10:01:00.000Z",
      },
    ];

    const htmlWithMember = renderToStaticMarkup(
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

    expect(htmlWithMember).toContain(
      `src="${groupAttachmentImageUrl(
        "web-image:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
        remoteRoomId,
      ).replaceAll("&", "&amp;")}"`,
    );
    expect(htmlWithMember).toMatch(/<button[^>]*title="\/remote\/docs\/spec\.md"[^>]*>/u);

    // Without active members, images still render via group proxy and files become direct downloads.
    const emptyMemberRoom = makeRoom({
      roomId: remoteRoomId,
      members: [],
      remote: {
        hostId: "remote-peer:peer-1",
        displayName: "Remote",
        state: "connected",
        attachments: true,
        filePreview: false,
      },
    });
    const htmlWithoutMember = renderToStaticMarkup(
      createElement(GroupTimeline, {
        room: emptyMemberRoom,
        messages,
        hasMore: false,
        loadingOlder: false,
        liveEntries: [],
        harnessLabelOf: () => "Antigravity CLI",
        cwdOfThread: () => "/remote",
        groupStore: makeGroupStore(emptyMemberRoom),
        onLoadEarlier: () => {},
        onJumpThread: () => {},
        onReply: () => {},
        onOpenFile: () => {},
        t,
      }),
    );

    expect(htmlWithoutMember).toContain(
      `src="${groupAttachmentImageUrl(
        "web-image:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
        remoteRoomId,
      ).replaceAll("&", "&amp;")}"`,
    );
    expect(htmlWithoutMember).toContain(
      `href="${groupAttachmentDownloadUrl(
        "web-file:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/spec.md",
        { roomId: remoteRoomId, name: "spec.md" },
      ).replaceAll("&", "&amp;")}"`,
    );
  });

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

    const previousDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { body: {} };
    let supportedHtml = "";
    let legacyHtml = "";
    try {
      supportedHtml = renderToStaticMarkup(
        createElement(GroupComposer, {
          room: supportedRemote,
          replyTarget: null,
          onClearReply: () => {},
          onSend: async () => {},
          onChangePolicy: async () => {},
          t,
        }),
      );
      legacyHtml = renderToStaticMarkup(
        createElement(GroupComposer, {
          room: legacyRemote,
          replyTarget: null,
          onClearReply: () => {},
          onSend: async () => {},
          onChangePolicy: async () => {},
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
    expect(supportedHtml).toContain('aria-label="Upload image"');
    expect(supportedHtml).toContain('aria-label="Upload file"');
    expect(legacyHtml).not.toContain('aria-label="Upload image"');
    expect(legacyHtml).not.toContain('aria-label="Upload file"');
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

    // Directory link opens Files tab in-place inside Group Chat.
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => room,
        getSessionCwd: (id) => cwds[id],
        selectGroupSidebarSession,
        jumpToMemberThread,
        openNativeThread,
        workspaceFiles: {
          stat: async (_sid, target) => directoryStat(target),
        },
        openWorkspacePath: vi.fn(),
        getSidebarRight: () => ({ mounted, ready, openTabIn, openResourceIn }),
        isNavigationCancelled: () => false,
      },
      "src/components",
      { threadId: "thread-worktree" },
    );
    expect(openTabIn).toHaveBeenCalledWith("thread-worktree", "files", {
      params: { directory: "src/components" },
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
  });
});
