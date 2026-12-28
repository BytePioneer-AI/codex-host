// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { WebProjectLink } from "@codexhost/shared-contracts";
import {
  ConnectDevicesAdapterProvider,
  webConnectDevicesHostAdapter,
  type ConnectDevicesHostAdapter,
} from "../src/client/connect-devices-host-adapter.ts";
import { ProjectLinkRow } from "../src/client/ProjectLinkRow.tsx";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";

beforeAll(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

const t = ((key: string) => key) as unknown as PropsLocale<"codexhostImport">["t"];

const LINK_A: WebProjectLink = {
  id: "11111111-1111-4111-8111-111111111111",
  workspaceId: "ws-a",
  title: "Project A",
  lastConnectedAt: null,
  lastIp: null,
};

describe("ProjectLinkRow async clipboard copy", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root !== null) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("initiates Promise-backed ClipboardItem write inside click turn on web adapter", async () => {
    const written: string[] = [];
    let resolveRpc!: (value: { url: string }) => void;
    const rpcPromise = new Promise<{ url: string }>((resolve) => {
      resolveRpc = resolve;
    });

    class FakeClipboardItem {
      constructor(readonly data: Record<string, Promise<Blob> | Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const clipboardWrite = vi.fn(async (items: FakeClipboardItem[]) => {
      const blob = await items[0]!.data["text/plain"];
      written.push(await (blob as Blob).text());
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: clipboardWrite,
        writeText: vi.fn(async () => undefined),
      },
    });

    const adapter: ConnectDevicesHostAdapter = {
      ...webConnectDevicesHostAdapter,
      accessToken: {
        ...webConnectDevicesHostAdapter.accessToken,
        projectLink: vi.fn(() => rpcPromise),
      },
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(
          ConnectDevicesAdapterProvider,
          { adapter },
          createElement(ProjectLinkRow, {
            link: LINK_A,
            t,
            busy: false,
            canCopy: true,
            run: async (action) => {
              await action();
            },
            onRevoke: () => {},
          }),
        ),
      );
    });

    const copyBtn = container.querySelector("button")!;
    act(() => {
      copyBtn.click();
    });

    // ClipboardItem write must already have been initiated synchronously while the RPC is still pending.
    expect(clipboardWrite).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRpc({ url: "https://app.chost.dev/#2.LINK_A" });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(written).toEqual(["https://app.chost.dev/#2.LINK_A"]);
    expect(copyBtn.textContent).toContain("connectDevices.copied");
  });

  it("propagates RPC errors to run() and respects custom desktop adapter.copyText", async () => {
    const customCopyText = vi.fn(async () => undefined);
    const projectLink = vi
      .fn<ConnectDevicesHostAdapter["accessToken"]["projectLink"]>()
      .mockResolvedValueOnce({ url: "https://app.chost.dev/#2.DESKTOP" })
      .mockRejectedValueOnce(new Error("project-share/unavailable"));

    const adapter: ConnectDevicesHostAdapter = {
      ...webConnectDevicesHostAdapter,
      host: "desktop",
      copyText: customCopyText,
      accessToken: {
        ...webConnectDevicesHostAdapter.accessToken,
        projectLink,
      },
    };

    const caughtErrors: unknown[] = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(
          ConnectDevicesAdapterProvider,
          { adapter },
          createElement(ProjectLinkRow, {
            link: LINK_A,
            t,
            busy: false,
            canCopy: true,
            run: async (action) => {
              try {
                await action();
              } catch (err) {
                caughtErrors.push(err);
              }
            },
            onRevoke: () => {},
          }),
        ),
      );
    });

    const copyBtn = container.querySelector("button")!;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(customCopyText).toHaveBeenCalledWith("https://app.chost.dev/#2.DESKTOP");

    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(caughtErrors).toHaveLength(1);
    expect((caughtErrors[0] as Error).message).toBe("project-share/unavailable");
  });
});
