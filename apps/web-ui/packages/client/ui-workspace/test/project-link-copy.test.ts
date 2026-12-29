// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { writeAsyncClipboard } from "@deepseek-ai/dsh-client-ui-primitives";
import { createProjectLinkCopier } from "../src/client/project-link-copy.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("copyProjectLink race safety and async clipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the second project's link when the first RPC returns slower (Promise-backed ClipboardItem)", async () => {
    const clipboardHistory: string[] = [];
    const writeCalls: Array<{
      readonly item: { readonly data: Record<string, Promise<Blob> | Blob> };
      readonly startedInSyncTurn: boolean;
    }> = [];
    let inClickTurn = false;

    class FakeClipboardItem {
      constructor(readonly data: Record<string, Promise<Blob> | Blob>) {}
    }

    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: vi.fn(async (items: FakeClipboardItem[]) => {
          const item = items[0]!;
          writeCalls.push({ item, startedInSyncTurn: inClickTurn });
          const blob = await item.data["text/plain"];
          if (!(blob instanceof Blob)) throw new Error("Expected Blob");
          clipboardHistory.push(await blob.text());
        }),
        writeText: vi.fn(async (text: string) => {
          clipboardHistory.push(text);
        }),
      },
    });

    const rpcA = deferred<string | undefined>();
    const rpcB = deferred<string | undefined>();
    const notifications: boolean[] = [];

    const copier = createProjectLinkCopier({
      fetchProjectLink: (workspaceId) => (workspaceId === "ws-a" ? rpcA.promise : rpcB.promise),
      notify: (copied) => {
        notifications.push(copied);
      },
    });

    inClickTurn = true;
    const copyA = copier.copy("ws-a");
    inClickTurn = false;

    inClickTurn = true;
    const copyB = copier.copy("ws-b");
    inClickTurn = false;

    // Both clipboard.write() calls must start synchronously in their click turn to preserve user activation.
    expect(writeCalls).toHaveLength(2);
    expect(writeCalls[0]!.startedInSyncTurn).toBe(true);
    expect(writeCalls[1]!.startedInSyncTurn).toBe(true);

    // Project B resolves first, then Project A resolves slower.
    rpcB.resolve("https://app.chost.dev/#2.BBBB");
    expect(await copyB).toBe("copied");

    rpcA.resolve("https://app.chost.dev/#2.AAAA");
    expect(await copyA).toBe("aborted");

    // Only Project B's URL reaches the clipboard and triggers the success toast.
    expect(clipboardHistory).toEqual(["https://app.chost.dev/#2.BBBB"]);
    expect(notifications).toEqual([true]);
  });

  it("keeps the second project's link when falling back to writeClipboard (no ClipboardItem)", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          written.push(text);
        }),
      },
    });

    const rpcA = deferred<string | undefined>();
    const rpcB = deferred<string | undefined>();
    const notifications: boolean[] = [];

    const copier = createProjectLinkCopier({
      fetchProjectLink: (workspaceId) => (workspaceId === "ws-a" ? rpcA.promise : rpcB.promise),
      notify: (copied) => {
        notifications.push(copied);
      },
    });

    const copyA = copier.copy("ws-a");
    const copyB = copier.copy("ws-b");

    rpcB.resolve("https://app.chost.dev/#2.SECOND");
    expect(await copyB).toBe("copied");

    rpcA.resolve("https://app.chost.dev/#2.FIRST");
    expect(await copyA).toBe("aborted");

    expect(written).toEqual(["https://app.chost.dev/#2.SECOND"]);
    expect(notifications).toEqual([true]);
  });

  it("falls back to writeClipboard when ClipboardItem write rejects and reports failure when RPC or clipboard fails", async () => {
    class FakeClipboardItem {
      constructor(readonly data: Record<string, Promise<Blob> | Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: vi.fn(async () => {
          throw new Error("NotAllowedError");
        }),
        writeText,
      },
    });

    expect(await writeAsyncClipboard(async () => "https://app.chost.dev/#2.FALLBACK")).toBe(
      "copied",
    );
    expect(writeText).toHaveBeenCalledWith("https://app.chost.dev/#2.FALLBACK");

    writeText.mockClear();
    expect(
      await writeAsyncClipboard(async () => {
        throw new Error("rpc failed");
      }),
    ).toBe("failed");
    expect(writeText).not.toHaveBeenCalled();

    writeText.mockRejectedValueOnce(new Error("denied"));
    const execSpy = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execSpy });
    expect(await writeAsyncClipboard(async () => "https://app.chost.dev/#2.FAIL")).toBe("failed");
    expect(execSpy).toHaveBeenCalledWith("copy");
  });
});
