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

  it("stops at the visible boundary without looking through more history", async () => {
    const read = vi
      .fn<typeof readRelatedThread>()
      .mockResolvedValue(reply([{ ...turn, id: "visible" }], "next"));
    expect(
      await rereadRelatedImage(
        read,
        target,
        "epoch",
        location,
        undefined,
        "visible",
        new AbortController().signal,
      ),
    ).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("recovers an older retained turn only after the user continues the four-page search", async () => {
    const read = vi.fn<typeof readRelatedThread>().mockImplementation(async (request) => {
      const n = Number(request.cursor ?? 0);
      return n === 5 ? reply() : reply([{ ...turn, id: `newer-${n}` }], String(n + 1));
    });
    const signal = new AbortController().signal;
    const first = await rereadRelatedImage(read, target, "epoch", location, undefined, "t", signal);
    expect(first).toEqual({ nextCursor: "4" });
    expect(read.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, "1", "2", "3"]);
    if (!first || !("nextCursor" in first)) throw new Error("missing continuation");
    const next = await rereadRelatedImage(read, target, "epoch", location, first, "t", signal);
    expect(next).toEqual({ nextCursor: "5" });
    if (!next || !("nextCursor" in next)) throw new Error("missing continuation");
    expect(await rereadRelatedImage(read, target, "epoch", location, next, "t", signal)).toEqual(
      thumb,
    );
    expect(read.mock.calls.slice(4).map(([request]) => request)).toEqual([
      { ...target, cursor: "4" },
      { ...target, cursor: "5" },
    ]);
  });

  it("does not offer a cursor after an epoch change, repeated cursor, or anchored-page miss", async () => {
    const signal = new AbortController().signal;
    const read = vi
      .fn<typeof readRelatedThread>()
      .mockResolvedValueOnce({ ...reply([], "later"), epoch: "other" })
      .mockResolvedValueOnce(reply([{ ...turn, id: "other" }], "next"))
      .mockResolvedValueOnce(reply([{ ...turn, id: "other" }], "later"));
    for (const start of [{ nextCursor: "next" }, { nextCursor: "next" }, "bound"]) {
      expect(
        await rereadRelatedImage(read, target, "epoch", location, start, "oldest", signal),
      ).toBeUndefined();
    }
    expect(read).toHaveBeenCalledTimes(3);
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
