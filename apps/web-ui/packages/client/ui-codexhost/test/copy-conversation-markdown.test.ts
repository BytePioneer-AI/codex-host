import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canCopySessionMarkdown,
  copyConversationMarkdownToClipboard,
} from "../src/client/copy-conversation-markdown-action.tsx";
import { en, zh } from "../src/client/locales.ts";

describe("copy conversation as Markdown", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("allows every persisted session and excludes undefined or blank drafts", () => {
    expect(canCopySessionMarkdown(undefined)).toBe(false);
    expect(canCopySessionMarkdown({ blank: true })).toBe(false);
    expect(canCopySessionMarkdown({ blank: false })).toBe(true);
    expect(canCopySessionMarkdown({})).toBe(true);
  });

  it("copies loaded Markdown via fallback writer and handles empty and failure outcomes cleanly", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    const writes: string[] = [];
    const fallbackWrite = async (text: string) => {
      writes.push(text);
      return true;
    };

    expect(
      await copyConversationMarkdownToClipboard(
        async () => "# Demo\n\n## User\n\nHi",
        fallbackWrite,
      ),
    ).toBe("copied");
    expect(writes).toEqual(["# Demo\n\n## User\n\nHi"]);

    expect(await copyConversationMarkdownToClipboard(async () => "   \n ", fallbackWrite)).toBe(
      "empty",
    );
    expect(writes).toHaveLength(1);

    expect(
      await copyConversationMarkdownToClipboard(async () => {
        throw new Error("network down");
      }, fallbackWrite),
    ).toBe("failed");
    expect(writes).toHaveLength(1);

    expect(
      await copyConversationMarkdownToClipboard(
        async () => "# Demo",
        async () => false,
      ),
    ).toBe("failed");
  });

  it("uses Promise-backed ClipboardItem when available and falls back if ClipboardItem write fails", async () => {
    const writtenItems: unknown[] = [];
    class FakeClipboardItem {
      constructor(readonly data: Record<string, Promise<Blob> | Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        write: async (items: FakeClipboardItem[]) => {
          const blob = await items[0]?.data["text/plain"];
          writtenItems.push(blob instanceof Blob ? await blob.text() : blob);
        },
      },
    });

    const fallback = vi.fn(async () => true);
    expect(await copyConversationMarkdownToClipboard(async () => "# Title\n\nBody", fallback)).toBe(
      "copied",
    );
    expect(writtenItems).toEqual(["# Title\n\nBody"]);
    expect(fallback).not.toHaveBeenCalled();

    // If ClipboardItem write rejects, fall back to writeClipboard without losing content.
    vi.stubGlobal("navigator", {
      clipboard: {
        write: async () => {
          throw new Error("permission denied");
        },
      },
    });
    expect(await copyConversationMarkdownToClipboard(async () => "# Fallback", fallback)).toBe(
      "copied",
    );
    expect(fallback).toHaveBeenCalledWith("# Fallback");

    // Empty conversation never invokes fallback write.
    fallback.mockClear();
    expect(await copyConversationMarkdownToClipboard(async () => "", fallback)).toBe("empty");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("ships complete English and Chinese copy for menu item and toast outcomes", () => {
    for (const key of [
      "session.copyAsMarkdown",
      "session.copyAsMarkdownCopied",
      "session.copyAsMarkdownEmpty",
      "session.copyAsMarkdownFailed",
    ] as const) {
      expect(en[key].length).toBeGreaterThan(0);
      expect(zh[key].length).toBeGreaterThan(0);
    }
  });
});
