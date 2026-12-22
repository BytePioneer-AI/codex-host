import { describe, expect, it } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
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
        senderId: "m1",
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
          memberId: "m1",
          threadId: "t1",
          streamingText: "Live preview ![live](https://example.com/live.webp)",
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
});
