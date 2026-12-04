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
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupTimeline, resolveGroupFileImageUrl } from "../src/client/groups/GroupTimeline.tsx";
import { openGroupWorkspaceFile, waitForSidebarMounted } from "../src/client/groups/open-file.ts";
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
        room: disabled,
        remoteProxySessionId: "web-remote:sess-1",
        cwd: "/remote/cwd",
        rawPath: "/remote/cwd/qr.png",
      }),
    ).toBeUndefined();
  });

  it("returns undefined for missing baseUri or invalid paths", () => {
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
    expect(
      resolveGroupFileImageUrl({
        baseUri: "http://127.0.0.1:4321/",
        room,
        remoteProxySessionId: undefined,
        cwd: "/workspace/default",
        rawPath: "bad\u0000path.png",
      }),
    ).toBeUndefined();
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

  it("resolves false from waitForSidebarMounted when target session never mounts", async () => {
    const mounted = createSnapshotStore<SessionId | undefined>("other-session" as SessionId);
    const ok = await waitForSidebarMounted(mounted, sessionId, 20);
    expect(ok).toBe(false);
  });
});
