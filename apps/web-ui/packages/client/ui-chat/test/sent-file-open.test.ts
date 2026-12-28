import { describe, expect, it } from "vitest";
import { sentFileOpenPath, sentFileSizeLabel } from "../src/client/chat/sent-file-open.ts";

const stored = "/data/attachments/files/abc/clip.mp4";
const hosted = {
  attachmentId: "web-file:abc/clip.mp4",
  name: "clip.mp4",
  bytes: 4,
  nativePath: stored,
};

describe("sentFileOpenPath", () => {
  it("opens a durable history path and a ready upload path", () => {
    expect(sentFileOpenPath(hosted, undefined)).toBe(stored);
    expect(
      sentFileOpenPath(
        { attachmentId: "web-file:abc/clip.mp4", name: "clip.mp4", bytes: 4, nativePath: "/stale" },
        { status: "ready", nativePath: stored },
      ),
    ).toBe(stored);
  });

  it("stays closed while uploading, after a failed upload, and without a path", () => {
    expect(sentFileOpenPath(hosted, { status: "uploading" })).toBeUndefined();
    expect(sentFileOpenPath(hosted, { status: "error" })).toBeUndefined();
    expect(
      sentFileOpenPath(
        { attachmentId: "web-file:abc/clip.mp4", name: "clip.mp4", bytes: 4 },
        { status: "ready" },
      ),
    ).toBeUndefined();
    expect(
      sentFileOpenPath(
        {
          attachmentId: "web-file:abc/clip.mp4",
          name: "clip.mp4",
          bytes: 4,
          nativePath: "has\0nul",
        },
        undefined,
      ),
    ).toBeUndefined();
  });

  it("opens a Remote Peer file card when a nativePath or ready upload path is present", () => {
    expect(
      sentFileOpenPath(
        { attachmentId: "peer-file:abc", name: "clip.mp4", bytes: 0, nativePath: stored },
        undefined,
      ),
    ).toBe(stored);
    expect(
      sentFileOpenPath(
        { attachmentId: "peer-file:abc", name: "clip.mp4", bytes: 0 },
        { status: "ready", nativePath: stored },
      ),
    ).toBe(stored);
    expect(
      sentFileOpenPath(
        { attachmentId: "peer-file:abc", name: "clip.mp4", bytes: 0, nativePath: stored },
        { status: "uploading" },
      ),
    ).toBeUndefined();
    expect(
      sentFileOpenPath({ attachmentId: "peer-file:abc", name: "clip.mp4", bytes: 0 }, undefined),
    ).toBeUndefined();
  });
});

describe("sentFileSizeLabel", () => {
  it("shows a hosted file's real size, including zero bytes", () => {
    expect(
      sentFileSizeLabel({
        attachmentId: "web-file:abc/empty.txt",
        bytes: 0,
      }),
    ).toBe("0B");
    expect(sentFileSizeLabel({ attachmentId: "draft-1", bytes: 0 })).toBe("0B");
    expect(
      sentFileSizeLabel({ attachmentId: "web-file:abc/clip.mp4", bytes: 43 * 1024 * 1024 }),
    ).toBe("43MB");
  });

  it("keeps native history references extension-only", () => {
    expect(sentFileSizeLabel({ attachmentId: "ch-file:abc", bytes: 0 })).toBeUndefined();
    expect(sentFileSizeLabel({ attachmentId: "peer-file:abc", bytes: 0 })).toBeUndefined();
  });
});
