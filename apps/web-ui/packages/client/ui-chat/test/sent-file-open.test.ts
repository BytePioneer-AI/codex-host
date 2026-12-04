import { describe, expect, it } from "vitest";
import { sentFileOpenPath } from "../src/client/chat/sent-file-open.ts";

const stored = "/data/attachments/files/abc/clip.mp4";

describe("sentFileOpenPath", () => {
  it("opens a durable history path and a ready upload path", () => {
    expect(sentFileOpenPath({ nativePath: stored }, undefined)).toBe(stored);
    expect(
      sentFileOpenPath({ nativePath: "/stale" }, { status: "ready", file: { nativePath: stored } }),
    ).toBe(stored);
  });

  it("stays closed while uploading, after a failed upload, and without a path", () => {
    expect(sentFileOpenPath({ nativePath: stored }, { status: "uploading" })).toBeUndefined();
    expect(sentFileOpenPath({ nativePath: stored }, { status: "error" })).toBeUndefined();
    expect(sentFileOpenPath({}, { status: "ready", file: {} })).toBeUndefined();
    expect(sentFileOpenPath({ nativePath: "has\0nul" }, undefined)).toBeUndefined();
    expect(sentFileOpenPath({ nativePath: "" }, undefined)).toBeUndefined();
  });
});
