// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import { BrowseDirectoryFlow } from "../src/client/flow.ts";
import en from "../src/client/locales/en.json" with { type: "json" };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((key: string) => en[key as keyof typeof en] ?? key) as Parameters<
  typeof BrowseDirectoryFlow
>[0]["t"];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

describe("BrowseDirectoryFlow native directory picker integration", () => {
  let container: HTMLDivElement;
  let root: Root;
  let listDirectory: ReturnType<typeof vi.fn<() => Promise<DirectoryListing>>>;
  let createDirectory: ReturnType<typeof vi.fn<() => Promise<string>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    listDirectory = vi.fn(async () => ({
      path: "/home/demo",
      home: "/home/demo",
      crumbs: [{ name: "demo", path: "/home/demo", hidden: false }],
      entries: [],
    }));
    createDirectory = vi.fn(async () => "/home/demo/created");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("opens native OS dialog directly when available, adopts selected path, and never opens DirectoryBrowser", async () => {
    const pickNativeDirectory = vi.fn(async () => "/workspace/native-project");
    const onPicked = vi.fn();
    const onCancel = vi.fn();
    const onError = vi.fn();

    act(() => {
      root.render(
        createElement(BrowseDirectoryFlow, {
          open: true,
          busy: false,
          onPicked,
          onCancel,
          onError,
          listDirectory,
          createDirectory,
          canPickNativeDirectory: () => true,
          pickNativeDirectory,
          t,
        }),
      );
    });
    await flushMicrotasks();

    expect(pickNativeDirectory).toHaveBeenCalledTimes(1);
    expect(pickNativeDirectory).toHaveBeenCalledWith({ title: en["browser.title"] });
    expect(listDirectory).not.toHaveBeenCalled();
    expect(onPicked).toHaveBeenCalledWith("/workspace/native-project");
    expect(onCancel).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("cancels silently on null and ignores stale resolution if closed before native dialog settles", async () => {
    const pending = deferred<string | null>();
    const pickNativeDirectory = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(pending.promise);
    const onPicked = vi.fn();
    const onCancel = vi.fn();
    const onError = vi.fn();

    const render = (open: boolean) => {
      act(() => {
        root.render(
          createElement(BrowseDirectoryFlow, {
            open,
            busy: false,
            onPicked,
            onCancel,
            onError,
            listDirectory,
            createDirectory,
            canPickNativeDirectory: () => true,
            pickNativeDirectory,
            t,
          }),
        );
      });
    };

    render(true);
    await flushMicrotasks();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onPicked).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Reopen, then close before native dialog resolves -> stale result discarded
    render(false);
    render(true);
    await flushMicrotasks();
    render(false);
    pending.resolve("/workspace/stale");
    await flushMicrotasks();
    expect(onPicked).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("falls back to the in-app DirectoryBrowser dialog when native picker is unavailable", async () => {
    const pickNativeDirectory = vi.fn(async () => "/workspace/unused");

    act(() => {
      root.render(
        createElement(BrowseDirectoryFlow, {
          open: true,
          busy: false,
          onPicked: vi.fn(),
          onCancel: vi.fn(),
          onError: vi.fn(),
          listDirectory,
          createDirectory,
          canPickNativeDirectory: () => false,
          pickNativeDirectory,
          t,
        }),
      );
    });
    await flushMicrotasks();

    expect(pickNativeDirectory).not.toHaveBeenCalled();
    expect(listDirectory).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(en["browser.title"]);
  });
});
