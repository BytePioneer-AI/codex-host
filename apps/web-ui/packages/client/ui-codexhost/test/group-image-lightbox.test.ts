// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  GroupImageLightbox,
  GroupMediaLightbox,
  type GroupMediaLightboxLabels,
  type GroupPreviewImageState,
  type GroupPreviewMediaState,
} from "../src/client/groups/GroupLinkMenu.tsx";
import { GroupTimeline } from "../src/client/groups/GroupTimeline.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupStore } from "../src/client/groups/store.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIDEO_LABELS: GroupMediaLightboxLabels = {
  close: "Close preview",
  videoLoading: "Loading video…",
  videoFailed: "Video preview unavailable",
  videoRetry: "Retry",
  videoPreview: (name) => `Video preview: ${name}`,
};

const t = ((key: GroupsLocaleKey, params?: Record<string, string | number>) => {
  const raw = groupsEn[key] ?? String(key);
  if (!params) return raw;
  return raw.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_m, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
  );
}) as TranslateNS<"codexhostGroups">;

function makeRoom(): GroupRoom {
  return {
    roomId: "room-video-1",
    title: "Video QA",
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
        handle: "qa",
        displayName: "测试工程师",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 2,
        lastRosterVersion: 1,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ],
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

describe("GroupImageLightbox modal focus management", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  const renderLightbox = (image: GroupPreviewImageState | null, onClose: () => void): void => {
    act(() => {
      root.render(
        createElement(GroupImageLightbox, {
          image,
          closeLabel: "Close preview",
          onClose,
        }),
      );
    });
  };

  const renderMediaLightbox = (media: GroupPreviewMediaState | null, onClose: () => void): void => {
    act(() => {
      root.render(
        createElement(GroupMediaLightbox, {
          media,
          labels: VIDEO_LABELS,
          onClose,
        }),
      );
    });
  };

  it("moves initial focus into the dialog, traps Tab, closes on Escape, and restores trigger focus", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Inline preview";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onClose = vi.fn();
    renderLightbox({ url: "https://example.test/diagram.png", name: "diagram.png" }, onClose);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    const closeButton = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    expect(dialog).not.toBeNull();
    expect(closeButton).not.toBeNull();
    expect(document.activeElement).toBe(closeButton);

    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton);

    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton);

    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    renderLightbox(null, onClose);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    trigger.remove();
  });

  it("closes once on backdrop or close-button click and ignores clicks on the image", () => {
    const onClose = vi.fn();
    renderLightbox({ url: "https://example.test/shot.png", name: "shot.png" }, onClose);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    const closeButton = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    const img = dialog?.querySelector<HTMLImageElement>("img");
    expect(dialog).not.toBeNull();
    expect(closeButton).not.toBeNull();
    expect(img).not.toBeNull();

    act(() => {
      img!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(0);

    act(() => {
      closeButton!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      dialog!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("restores focus to an explicit returnFocusTarget when opened from an unmounting context menu", () => {
    const linkTrigger = document.createElement("button");
    linkTrigger.type = "button";
    linkTrigger.textContent = "docs/diagram.png";
    document.body.appendChild(linkTrigger);

    // Simulate clicking a portaled menu item that still holds focus when lightbox mounts
    // and is detached before lightbox closes (matching real Menu -> Lightbox transition).
    const transientMenuItem = document.createElement("button");
    transientMenuItem.type = "button";
    transientMenuItem.textContent = "Preview image";
    document.body.appendChild(transientMenuItem);
    transientMenuItem.focus();

    const onClose = vi.fn();
    renderLightbox(
      {
        url: "https://example.test/diagram.png",
        name: "diagram.png",
        returnFocusTarget: linkTrigger,
      },
      onClose,
    );
    transientMenuItem.remove();

    const closeButton = document.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-modal="true"] button[aria-label="Close preview"]',
    );
    expect(closeButton).not.toBeNull();
    expect(document.activeElement).toBe(closeButton);

    renderLightbox(null, onClose);
    expect(document.activeElement).toBe(linkTrigger);

    linkTrigger.remove();
  });

  it("renders a video lightbox with loading/ready/error+retry states, backdrop drag guard, and unmount cleanup", () => {
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => undefined);
    const loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, "load")
      .mockImplementation(() => undefined);

    try {
      const onClose = vi.fn();
      renderMediaLightbox(
        {
          kind: "video",
          url: "http://127.0.0.1:4321/api/workspace-file/media?sessionId=t1&path=demo.mp4",
          name: "demo.mp4",
        },
        onClose,
      );

      const dialog = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-modal="true"][data-group-media-lightbox="video"]',
      );
      const video = dialog?.querySelector<HTMLVideoElement>("video");
      expect(dialog).not.toBeNull();
      expect(video).not.toBeNull();
      expect(video!.controls).toBe(true);
      expect(video!.getAttribute("aria-label")).toBe("Video preview: demo.mp4");
      expect(dialog!.querySelector('[role="status"]')?.textContent).toBe("Loading video…");

      act(() => {
        video!.dispatchEvent(new Event("loadedmetadata"));
      });
      expect(dialog!.querySelector('[role="status"]')).toBeNull();

      // Starting a pointer press inside the video and releasing on the backdrop must not close.
      act(() => {
        video!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        dialog!.click();
      });
      expect(onClose).toHaveBeenCalledTimes(0);

      // Direct click on the video keeps it open.
      act(() => {
        video!.click();
      });
      expect(onClose).toHaveBeenCalledTimes(0);

      // Media failure while focus is on the close button leaves focus on the close button.
      const closeButton = dialog!.querySelector<HTMLButtonElement>(
        'button[aria-label="Close preview"]',
      );
      expect(closeButton).not.toBeNull();
      closeButton!.focus();
      expect(document.activeElement).toBe(closeButton);

      act(() => {
        video!.dispatchEvent(new Event("error"));
      });
      const alert = dialog!.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent).toContain("Video preview unavailable");
      expect(document.activeElement).toBe(closeButton);

      // Activating retry while retry button holds focus moves focus to the remounted video element.
      const retryButton = alert?.querySelector<HTMLButtonElement>("button");
      expect(retryButton).not.toBeNull();
      retryButton!.focus();
      expect(document.activeElement).toBe(retryButton);
      act(() => {
        retryButton!.click();
      });
      const remountedVideo = dialog!.querySelector<HTMLVideoElement>("video");
      expect(remountedVideo).not.toBeNull();
      expect(dialog!.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(remountedVideo);

      // Media failure while the video holds focus hands focus to the retry button instead of losing it to body.
      act(() => {
        remountedVideo!.dispatchEvent(new Event("error"));
      });
      const nextRetryButton = dialog!.querySelector<HTMLButtonElement>('[role="alert"] button');
      expect(nextRetryButton).not.toBeNull();
      expect(document.activeElement).toBe(nextRetryButton);

      // Closing unmounts and releases media playback.
      renderMediaLightbox(null, onClose);
      expect(pauseSpy).toHaveBeenCalled();
      expect(loadSpy).toHaveBeenCalled();
    } finally {
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("opens video links and attachments in GroupTimeline inside the lightbox instead of workspace, while keeping Cmd+click and context menu bypass", () => {
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => undefined);
    const loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, "load")
      .mockImplementation(() => undefined);
    try {
      const room = makeRoom();
      const groupStore = makeGroupStore(room);
      const onOpenFile = vi.fn();
      const messages: GroupMessage[] = [
        {
          messageId: "msg-user-video",
          roomId: room.roomId,
          seq: 1,
          senderType: "user",
          senderName: "You",
          content: "看看这段录屏",
          attachments: [
            {
              attachmentId: "att-vid-1",
              kind: "file",
              name: "recording.mp4",
              mimeType: "video/mp4",
              path: "/tmp/uploads/recording.mp4",
              bytes: 12_345,
            },
          ],
          createdAt: "2026-06-01T10:01:00.000Z",
        },
        {
          messageId: "msg-agent-video",
          roomId: room.roomId,
          seq: 2,
          senderType: "agent",
          senderMemberId: "m-1",
          senderThreadId: "thread-member-1",
          senderName: "测试工程师",
          content: "已生成演示视频：[demo.webm](clips/demo.webm)",
          createdAt: "2026-06-01T10:02:00.000Z",
        },
      ];

      act(() => {
        root.render(
          createElement(GroupTimeline, {
            room,
            messages,
            hasMore: false,
            loadingOlder: false,
            liveEntries: [],
            harnessLabelOf: () => "Codex",
            cwdOfThread: () => "/workspace/member-a",
            groupStore,
            onLoadEarlier: () => {},
            onJumpThread: () => {},
            onReply: () => {},
            onOpenFile,
            t,
          }),
        );
      });

      // 1. Clicking Agent Markdown video link opens video lightbox without calling onOpenFile.
      const videoLink = [...host.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
        el.textContent?.includes("demo.webm"),
      );
      expect(videoLink).toBeDefined();
      act(() => {
        videoLink!.click();
      });
      expect(onOpenFile).not.toHaveBeenCalled();
      let lightboxVideo = document.querySelector<HTMLVideoElement>(
        '[data-group-media-lightbox="video"] video',
      );
      expect(lightboxVideo).not.toBeNull();
      expect(lightboxVideo!.getAttribute("src")).toContain(
        "/api/workspace-file/media?sessionId=thread-member-1&path=%2Fworkspace%2Fmember-a%2Fclips%2Fdemo.webm",
      );

      // Close via Escape.
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(document.querySelector('[data-group-media-lightbox="video"]')).toBeNull();

      // 2. Clicking user video attachment card also opens video lightbox without calling onOpenFile.
      const attachmentBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((el) =>
        el.textContent?.includes("recording.mp4"),
      );
      expect(attachmentBtn).toBeDefined();
      act(() => {
        attachmentBtn!.click();
      });
      expect(onOpenFile).not.toHaveBeenCalled();
      lightboxVideo = document.querySelector<HTMLVideoElement>(
        '[data-group-media-lightbox="video"] video',
      );
      expect(lightboxVideo).not.toBeNull();
      expect(lightboxVideo!.getAttribute("src")).toContain(
        "/api/workspace-file/media?sessionId=thread-member-1&path=%2Ftmp%2Fuploads%2Frecording.mp4",
      );
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });

      // 3. Cmd/Ctrl + click bypasses lightbox and opens externally.
      act(() => {
        videoLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
      });
      expect(onOpenFile).toHaveBeenCalledTimes(1);
      expect(onOpenFile).toHaveBeenCalledWith(
        "clips/demo.webm",
        expect.objectContaining({
          external: true,
          threadId: "thread-member-1",
        }),
      );

      // 4. Context menu exposes both "Preview video" and "Open in CodexHost".
      act(() => {
        videoLink!.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 80,
            clientY: 80,
          }),
        );
      });
      const menuItems = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const previewVideoItem = menuItems.find((el) => el.textContent?.includes("Preview video"));
      const openInAppItem = menuItems.find((el) => el.textContent?.includes("Open in CodexHost"));
      expect(previewVideoItem).toBeDefined();
      expect(openInAppItem).toBeDefined();

      // Selecting "Open in CodexHost" bypasses lightbox and opens in workspace.
      act(() => {
        openInAppItem!.click();
      });
      expect(onOpenFile).toHaveBeenCalledTimes(2);
      expect(onOpenFile).toHaveBeenLastCalledWith(
        "clips/demo.webm",
        expect.objectContaining({
          threadId: "thread-member-1",
          cwd: "/workspace/member-a",
        }),
      );
      expect(document.querySelector('[data-group-media-lightbox="video"]')).toBeNull();
    } finally {
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });
});
