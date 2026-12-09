import { describe, expect, it, vi } from "vitest";
import type {
  RelatedThreadReadResponse,
  RelatedThreadTarget,
  RelatedThreadTurn,
} from "@codexhost/shared-contracts";
import type { readRelatedThread } from "../src/client/related-threads/related-threads-api.ts";
import { rereadRelatedImage } from "../src/client/related-threads/related-threads-image-retry.ts";

const target: RelatedThreadTarget = {
  hostId: "local",
  parentId: "p",
  childId: "c",
  kind: "sidechat",
};
const thumb = { name: "plot.png", available: true, url: "/projected/token" };
const turn: RelatedThreadTurn = {
  id: "t",
  status: "completed",
  items: [
    {
      type: "userMessage",
      itemId: "message",
      text: "",
      images: [{ ...thumb, url: "/different" }, thumb],
    },
    { type: "imageView", itemId: "view", image: thumb },
  ],
};
const reply = (
  turns: RelatedThreadTurn[] = [turn],
  nextCursor: string | null = null,
): RelatedThreadReadResponse => ({
  ...target,
  epoch: "epoch",
  summary: {
    ...target,
    harnessId: "pi",
    harnessName: "Pi",
    title: "Child",
    status: "idle",
    updatedAt: 0,
  },
  turns,
  nextCursor,
  hasOlder: nextCursor !== null,
  liveSupported: false,
});
const location = { turnId: "t", itemId: "view" };

describe("retrying a projected related-thread image", () => {
  it("re-reads the anchored older page and chooses the exact image in a multi-image message", async () => {
    const read = vi.fn<typeof readRelatedThread>().mockResolvedValue(reply());
    const signal = new AbortController().signal;
    expect(
      await rereadRelatedImage(
        read,
        target,
        "epoch",
        { turnId: "t", itemId: "message", index: 1 },
        "bound-cursor",
        "oldest",
        signal,
      ),
    ).toEqual(thumb);
    expect(read.mock.calls).toEqual([[{ ...target, cursor: "bound-cursor" }, signal]]);
  });

  it("follows a fresh scoped cursor when a live image moves out of the head", async () => {
    const read = vi
      .fn<typeof readRelatedThread>()
      .mockResolvedValueOnce(reply([{ ...turn, id: "newer" }], "next"))
      .mockResolvedValueOnce(reply());
    expect(
      await rereadRelatedImage(
        read,
        target,
        "epoch",
        location,
        undefined,
        "oldest",
        new AbortController().signal,
      ),
    ).toEqual(thumb);
    expect(read.mock.calls.map(([request]) => request)).toEqual([
      target,
      { ...target, cursor: "next" },
    ]);
  });

  it.each([
    { epoch: "changed" },
    { kind: "subagent" as const },
    { parentId: "other" },
    { childId: "other" },
    { hostId: "other" },
    { bodyUnavailableReason: "unknown-inherited-boundary" as const },
  ])("does not accept an unverified projection (%j)", async (change) => {
    const read = vi.fn<typeof readRelatedThread>().mockResolvedValue({ ...reply(), ...change });
    expect(
      await rereadRelatedImage(
        read,
        target,
        "epoch",
        location,
        undefined,
        "oldest",
        new AbortController().signal,
      ),
    ).toBeUndefined();
  });

  it("stops at the visible boundary or a fixed budget if concurrent history moves", async () => {
    let seq = 0;
    const read = vi
      .fn<typeof readRelatedThread>()
      .mockImplementation(async () => reply([{ ...turn, id: "visible" }], String(++seq)));
    const signal = new AbortController().signal;
    expect(
      await rereadRelatedImage(read, target, "epoch", location, undefined, "visible", signal),
    ).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    expect(
      await rereadRelatedImage(read, target, "epoch", location, undefined, "now-missing", signal),
    ).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("discards an in-flight retry after closing the thumbnail", async () => {
    const controller = new AbortController();
    const read = vi.fn<typeof readRelatedThread>().mockImplementation(async () => {
      controller.abort();
      return reply();
    });
    expect(
      await rereadRelatedImage(
        read,
        target,
        "epoch",
        location,
        undefined,
        "oldest",
        controller.signal,
      ),
    ).toBeUndefined();
  });
});
