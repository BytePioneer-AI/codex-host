// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import {
  ImageLightboxGalleryProvider,
  type ImageLightboxGalleryContextValue,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { clearGroupAttachmentImageCache } from "../src/client/groups/attachment-images.ts";
import {
  collectGroupLightboxEntries,
  resolveGroupGalleryFileEntry,
} from "../src/client/groups/group-gallery.ts";

const baseRoom: GroupRoom = {
  roomId: "room-1",
  title: "Test Room",
  defaultCwd: "F:/demo",
  createdAt: 1,
  updatedAt: 1,
  members: [
    {
      memberId: "m1",
      displayName: "Agent",
      harnessId: "codex",
      threadId: "t1",
      status: "idle",
      cwd: "F:/demo",
    } as never,
  ],
} as unknown as GroupRoom;

describe("collectGroupLightboxEntries & resolveGroupGalleryFileEntry", () => {
  it("collects message attachments, markdown embedded images, local image links, and live streaming images in order", () => {
    const messages: GroupMessage[] = [
      {
        roomId: "room-1",
        seq: 1,
        senderType: "user",
        content: "",
        createdAt: 1,
        attachments: [
          {
            attachmentId: "web-image:1",
            kind: "image",
            name: "user-shot.png",
            path: "F:/demo/user-shot.png",
            bytes: 100,
          },
          {
            attachmentId: "file:1",
            kind: "file",
            name: "notes.md",
            path: "F:/demo/notes.md",
            bytes: 50,
          },
        ],
      } as unknown as GroupMessage,
      {
        roomId: "room-1",
        seq: 2,
        senderType: "agent",
        senderMemberId: "m1",
        senderThreadId: "t1",
        content:
          "Compare ![plot](https://example.com/plot.png) and [desktop](file:///F:/demo/desktop.png) and [raw](file:///F:/demo/raw.tiff).",
        createdAt: 2,
      } as unknown as GroupMessage,
    ];

    const entries = collectGroupLightboxEntries({
      room: baseRoom,
      messages,
      liveEntries: [
        {
          member: baseRoom.members[0]!,
          activity: {
            streamingText: "Live preview ![live](https://example.com/live.webp)",
          },
          inGracePeriod: false,
        } as never,
      ],
      isRemoteRoom: false,
      remoteAttachments: false,
      remoteFilePreview: false,
      remoteProxySessionId: undefined,
      baseUri: "http://127.0.0.1:4400/",
    });

    expect(entries.map((e) => e.alt)).toEqual(["user-shot.png", "plot", "desktop", "live"]);
    expect(entries[0]?.key).toBe("group-att:web-image:1");
    expect(entries[2]?.filePath).toBe("F:/demo/desktop.png");
    expect(entries[3]?.src).toBe("https://example.com/live.webp");
  });

  it("uses senderThreadId/senderMemberId cwd and enforces per-sender remote preview rules in local groups", () => {
    const mixedRoom: GroupRoom = {
      ...baseRoom,
      members: [
        {
          memberId: "m-local",
          displayName: "Local",
          harnessId: "codex",
          threadId: "t-local",
          status: "idle",
          cwd: "F:/member-cwd",
        } as never,
        {
          memberId: "m-remote-denied",
          displayName: "RemoteDenied",
          harnessId: "codex",
          hostId: "remote-peer:peer-a",
          remote: { hostId: "remote-peer:peer-a", filePreview: false },
          threadId: "t-remote-1",
          status: "idle",
          cwd: "/srv/remote",
        } as never,
        {
          memberId: "m-remote-allowed",
          displayName: "RemoteAllowed",
          harnessId: "codex",
          hostId: "remote-peer:peer-b",
          remote: { hostId: "remote-peer:peer-b", filePreview: true },
          threadId: "t-remote-2",
          status: "idle",
          cwd: "/srv/remote",
        } as never,
      ],
    };

    const messages: GroupMessage[] = [
      {
        roomId: "room-1",
        seq: 1,
        senderType: "agent",
        senderMemberId: "m-local",
        content: "![local](shot.png)",
        createdAt: 1,
      } as unknown as GroupMessage,
      {
        roomId: "room-1",
        seq: 2,
        senderType: "agent",
        senderMemberId: "m-remote-denied",
        senderThreadId: "t-remote-1",
        content: "![remote](/tmp/secret.png)",
        createdAt: 2,
      } as unknown as GroupMessage,
      {
        roomId: "room-1",
        seq: 3,
        senderType: "agent",
        senderMemberId: "m-remote-allowed",
        senderThreadId: "t-remote-2",
        content: "![allowed](/tmp/ok.png)",
        createdAt: 3,
      } as unknown as GroupMessage,
    ];

    const entries = collectGroupLightboxEntries({
      room: mixedRoom,
      messages,
      isRemoteRoom: false,
      remoteAttachments: false,
      remoteFilePreview: false,
      remoteProxySessionId: undefined,
      baseUri: "http://127.0.0.1:4400/",
    });

    // Local member resolves relative path against member cwd (not room.defaultCwd)
    // Remote sender without filePreview is omitted; remote sender with filePreview uses remote proxy
    expect(entries).toHaveLength(2);
    expect(entries[0]?.src).toContain(encodeURIComponent("F:/member-cwd/shot.png"));
    expect(entries.some((e) => e.src.includes("secret.png"))).toBe(false);
    expect(entries[1]?.src).toContain("sessionId=t-remote-2");
    expect(entries[1]?.src).toContain(encodeURIComponent("/tmp/ok.png"));
  });

  it("keeps historical local message images when senderMemberId was rebound to a remote host", () => {
    const reboundRoom: GroupRoom = {
      ...baseRoom,
      defaultCwd: "F:/room-local",
      members: [
        {
          memberId: "m-rebound",
          displayName: "Rebound",
          harnessId: "codex",
          hostId: "remote-peer:peer-x",
          remote: { hostId: "remote-peer:peer-x", filePreview: false },
          threadId: "t-remote-new",
          status: "idle",
          cwd: "/srv/remote-new",
        } as never,
      ],
    };

    const messages: GroupMessage[] = [
      {
        roomId: "room-1",
        seq: 1,
        senderType: "agent",
        senderMemberId: "m-rebound",
        senderThreadId: "t-local-old",
        content: "![history](shot.png)",
        createdAt: 1,
      } as unknown as GroupMessage,
    ];

    const entries = collectGroupLightboxEntries({
      room: reboundRoom,
      messages,
      isRemoteRoom: false,
      remoteAttachments: false,
      remoteFilePreview: false,
      remoteProxySessionId: undefined,
      baseUri: "http://127.0.0.1:4400/",
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.src).toContain(encodeURIComponent("F:/room-local/shot.png"));
    expect(entries[0]?.src).not.toContain(encodeURIComponent("/srv/remote-new"));
  });

  it("rejects unsafe or non-renderable file paths in resolveGroupGalleryFileEntry", () => {
    const ok = resolveGroupGalleryFileEntry({
      room: baseRoom,
      rawPath: "F:/demo/a.png",
      isRemoteRoom: false,
      remoteFilePreview: false,
      remoteProxySessionId: undefined,
      baseUri: "http://127.0.0.1:4400/",
    });
    expect(ok?.fileName).toBe("a.png");
    expect(ok?.src).toContain("/api/file");

    expect(
      resolveGroupGalleryFileEntry({
        room: baseRoom,
        rawPath: "\\\\server\\share\\a.png",
        isRemoteRoom: false,
        remoteFilePreview: false,
        remoteProxySessionId: undefined,
        baseUri: "http://127.0.0.1:4400/",
      }),
    ).toBeUndefined();

    expect(
      resolveGroupGalleryFileEntry({
        room: baseRoom,
        rawPath: "F:/demo/photo.heic",
        isRemoteRoom: false,
        remoteFilePreview: false,
        remoteProxySessionId: undefined,
        baseUri: "http://127.0.0.1:4400/",
      }),
    ).toBeUndefined();
  });

  describe("cold-cache RPC gallery loading", () => {
    afterEach(() => {
      setGroupRpcTransport(undefined);
      clearGroupAttachmentImageCache();
      vi.restoreAllMocks();
    });

    it("issues only one RPC read when opening a cold-cache RPC image in ImageLightboxGalleryProvider", async () => {
      // @vitest-environment-note: this test uses a minimal DOM if document exists, or verifies collector shape + single load.
      const rpc = vi.fn(async () => ({
        mediaType: "image/png",
        dataBase64: "iVBORw==",
        bytes: 4,
      }));
      setGroupRpcTransport(rpc as never);

      const messages: GroupMessage[] = [
        {
          roomId: "room-1",
          seq: 1,
          senderType: "user",
          content: "",
          createdAt: 1,
          attachments: [
            {
              attachmentId: "web-image:cold-1.png",
              kind: "image",
              name: "cold-1.png",
              path: "F:/demo/cold-1.png",
              bytes: 100,
            },
          ],
        } as unknown as GroupMessage,
      ];

      const entries = collectGroupLightboxEntries({
        room: baseRoom,
        messages,
        isRemoteRoom: false,
        remoteAttachments: false,
        remoteFilePreview: false,
        remoteProxySessionId: undefined,
        baseUri: "http://127.0.0.1:4400/",
      });

      expect(entries).toHaveLength(1);
      expect(entries[0]?.src).toBe("");
      // Cold-cache RPC entry must NOT set both loadUrl and loadOriginal.
      expect(entries[0]?.loadUrl).toBeUndefined();
      expect(typeof entries[0]?.loadOriginal).toBe("function");

      if (typeof document !== "undefined") {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        const galleryRef: { current: ImageLightboxGalleryContextValue | null } = { current: null };
        function Host() {
          const ref = useRef<ImageLightboxGalleryContextValue | null>(null);
          return createElement(
            ImageLightboxGalleryProvider,
            {
              galleryRef: galleryRef,
              collectItems: () => entries,
              labels: {
                dialog: "Preview",
                close: "Close",
                previous: "Prev",
                next: "Next",
                loading: "Loading",
                failed: "Failed",
              },
            },
            createElement("div", { ref: ref as never }),
          );
        }
        const host = document.createElement("div");
        document.body.appendChild(host);
        const root = createRoot(host);
        try {
          await act(async () => {
            root.render(createElement(Host));
          });
          await act(async () => {
            galleryRef.current?.openImage({ key: "group-att:web-image:cold-1.png" });
          });
          expect(rpc).toHaveBeenCalledTimes(1);
        } finally {
          await act(async () => {
            root.unmount();
          });
          host.remove();
        }
      } else {
        const lease = await entries[0]!.loadOriginal!();
        expect(rpc).toHaveBeenCalledTimes(1);
        lease.release();
      }
    });
  });
});
