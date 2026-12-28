import { describe, expect, it, vi } from "vitest";
import type { MessageImageLoader } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatSnapshot } from "../src/client/contract/snapshot.ts";
import {
  collectChatLightboxEntries,
  resolveChatGalleryFileEntry,
} from "../src/client/chat/chat-gallery.ts";

function makeLoader(peekMap: Record<string, string>): MessageImageLoader {
  const fn = vi.fn(async (att: { attachmentId: string }) => `blob:loaded:${att.attachmentId}`);
  const loader = fn as unknown as MessageImageLoader;
  (loader as { peek?: (att: { attachmentId: string }) => string | undefined }).peek = (att) =>
    peekMap[att.attachmentId];
  (
    loader as {
      loadOriginal?: (att: {
        attachmentId: string;
      }) => Promise<{ url: string; release: () => void }>;
    }
  ).loadOriginal = vi.fn(async (att) => ({
    url: `blob:orig:${att.attachmentId}`,
    release: vi.fn(),
  }));
  return loader;
}

describe("collectChatLightboxEntries", () => {
  it("collects images across user attachments, assistant blocks, tool results, markdown links, and pending submissions in order", () => {
    const nodes = new Map<string, unknown>([
      [
        "u1",
        {
          kind: "user",
          data: {
            content: [
              { type: "text", text: "Check this screenshot" },
              {
                type: "image",
                attachment: { attachmentId: "a1", mediaType: "image/png", name: "before.png" },
              },
            ],
          },
        },
      ],
      [
        "t1",
        {
          kind: "tool",
          data: {
            root: {
              kind: "tool-result",
              content: [
                {
                  type: "image",
                  attachment: { attachmentId: "tool1", mediaType: "image/png", name: "read.png" },
                },
              ],
            },
          },
        },
      ],
      [
        "a1",
        {
          kind: "assistant-step",
          data: {
            blocks: [
              {
                kind: "viewed-images",
                attachment: { attachmentId: "v1", mediaType: "image/webp", name: "viewed.webp" },
              },
              {
                kind: "text",
                text: [
                  "Result ![embed](https://example.com/chart.png)",
                  "Also see [light](file:///F:/demo/light.png) and [dark](file:///F:/demo/dark.png).",
                  "Non-image [readme](file:///F:/demo/README.md) and unsupported [raw](file:///F:/demo/raw.heic).",
                ].join("\n"),
              },
            ],
          },
        },
      ],
    ]);

    const nodeStore = {
      get: (key: string) => nodes.get(key),
    } as unknown as ChatSnapshot["nodes"];

    const loadImage = makeLoader({ a1: "blob:thumb:a1" });
    const resolveFileImage = (p: string) =>
      `http://localhost:4400/api/file?path=${encodeURIComponent(p)}`;

    const entries = collectChatLightboxEntries({
      order: ["u1", "t1", "a1"],
      nodeStore,
      pendingSubmissions: [
        {
          requestId: "req1",
          placement: "transcript",
          text: "",
          time: 1,
          attachments: [
            {
              type: "image",
              value: { previewUrl: "blob:pending:1", name: "draft.png" },
            },
          ],
        } as never,
      ],
      inboxSteering: [],
      loadImage,
      resolveFileImage,
      resolvePathImage: () => undefined,
      fallbackLabel: "Image",
    });

    expect(entries.map((e) => e.alt)).toEqual([
      "before.png",
      "read.png",
      "viewed.webp",
      "embed",
      "light",
      "dark",
      "draft.png",
    ]);
    // Cold-cache scrolled-out attachment (tool1) uses single loadOriginal when available (no double loadUrl)
    expect(entries[1]?.src).toBe("");
    expect(entries[1]?.loadUrl).toBeUndefined();
    expect(typeof entries[1]?.loadOriginal).toBe("function");
    // Cached attachment (a1) reuses its peeked thumbnail URL immediately and keeps loadOriginal for full-res upgrade
    expect(entries[0]?.src).toBe("blob:thumb:a1");
    expect(entries[0]?.loadUrl).toBeUndefined();
    expect(typeof entries[0]?.loadOriginal).toBe("function");
  });

  it("falls back to loadUrl for cold-cache attachments when loadOriginal is not provided", () => {
    const nodes = new Map<string, unknown>([
      [
        "u1",
        {
          kind: "user",
          data: {
            content: [
              {
                type: "image",
                attachment: { attachmentId: "a-no-orig", mediaType: "image/png", name: "shot.png" },
              },
            ],
          },
        },
      ],
    ]);
    const loader = vi.fn(async () => "blob:thumb") as unknown as MessageImageLoader;
    const entries = collectChatLightboxEntries({
      order: ["u1"],
      nodeStore: { get: (k: string) => nodes.get(k) } as unknown as ChatSnapshot["nodes"],
      pendingSubmissions: [],
      inboxSteering: [],
      loadImage: loader,
      resolveFileImage: () => undefined,
      resolvePathImage: () => undefined,
      fallbackLabel: "Image",
    });
    expect(entries[0]?.src).toBe("");
    expect(typeof entries[0]?.loadUrl).toBe("function");
    expect(entries[0]?.loadOriginal).toBeUndefined();
  });

  it("resolveChatGalleryFileEntry allows renderable image extensions and rejects non-renderable formats", () => {
    const resolve = (p: string) => `http://localhost:4400/api/file?path=${encodeURIComponent(p)}`;
    const ok = resolveChatGalleryFileEntry("F:/demo/shot.png", resolve);
    expect(ok?.fileName).toBe("shot.png");
    expect(ok?.src).toContain("shot.png");
    expect(resolveChatGalleryFileEntry("F:/demo/photo.heic", resolve)).toBeUndefined();
    expect(resolveChatGalleryFileEntry("F:/demo/notes.md", resolve)).toBeUndefined();
  });
});
