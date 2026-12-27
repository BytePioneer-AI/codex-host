// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyBrowserFrame, type BrowserFrameState } from "../src/client/browser/BrowserFrame.ts";
import type { BrowserTabState } from "../src/client/browser/BrowserPersistence.ts";
import type { BrowserMountRequest } from "../src/client/browser/BrowserController.ts";
import type { BrowserState } from "../src/client/browser/store.ts";
import { BrowserBody, type BrowserBodyProps } from "../src/client/view/BrowserBody.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBodyProps(options: {
  readonly saved?: BrowserTabState;
  readonly navParams?: Record<string, unknown>;
  readonly frame?: Partial<BrowserFrameState>;
  readonly onMount?: (request: BrowserMountRequest) => void;
}): BrowserBodyProps {
  const state: BrowserState = {
    byTab: options.saved === undefined ? {} : { "tab-1": options.saved },
  };
  const frame: BrowserFrameState = { ...emptyBrowserFrame(), ...options.frame };
  return {
    sessionId: "session-1" as BrowserBodyProps["sessionId"],
    useStore: ((selector: (value: BrowserState) => unknown) =>
      selector(state)) as BrowserBodyProps["useStore"],
    useTabInfo: () => ({
      sidebar: { fullscreen: false },
      panel: { host: "dock" },
      tab: {
        id: "tab-1",
        signal: new AbortController().signal,
        navigation: { params: options.navParams },
        actions: {
          bindCommands: () => () => {},
          openTab: vi.fn(),
          close: vi.fn(),
        },
      },
    }),
    useBrowserState: () => ({
      frame,
      restoreTarget: undefined,
      addressDraft: undefined,
      addressFailure: undefined,
      addressRevision: 0,
    }),
    mount: (request: BrowserMountRequest) => {
      options.onMount?.(request);
      return () => {};
    },
    setAddressDraft: vi.fn(),
    submitAddress: vi.fn(),
    restore: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    setSandbox: vi.fn(),
    switchToStream: vi.fn(),
    setAnnotate: vi.fn(),
    takeover: vi.fn(),
    handback: vi.fn(),
    dismiss: vi.fn(),
    selectOption: vi.fn(),
    dismissSelectPopup: vi.fn(),
    t: (key: string) => key,
  } as unknown as BrowserBodyProps;
}

describe("BrowserBody popup attachOnly restoration and blank loading overlay", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  function renderBody(props: BrowserBodyProps): HTMLDivElement {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<BrowserBody {...props} />);
    });
    return container;
  }

  it("restores persisted attachOnly popup tabs without forcing collabTab and keeps plain tabs native", () => {
    const popupMounts: BrowserMountRequest[] = [];
    renderBody(
      makeBodyProps({
        saved: {
          entries: [{ url: "https://checkout.example/step", title: "Checkout" }],
          index: 0,
          request: undefined,
          navigation: { status: "known", revision: 1 },
          failure: undefined,
          attachOnly: true,
          remoteTabKey: "popup:checkout-1",
        },
        navParams: { url: "https://checkout.example/step" },
        onMount: (req) => popupMounts.push(req),
      }),
    );
    expect(popupMounts).toHaveLength(1);
    expect(popupMounts[0]?.attachOnly).toBe(true);
    expect(popupMounts[0]?.remoteTabKey).toBe("popup:checkout-1");
    expect(popupMounts[0]?.initialUrl).toBeUndefined();
    expect(popupMounts[0]?.collabTab).toBeUndefined();

    act(() => {
      root?.unmount();
    });
    root = undefined;
    container?.remove();
    container = undefined;

    const plainMounts: BrowserMountRequest[] = [];
    renderBody(
      makeBodyProps({
        saved: {
          entries: [{ url: "https://example.com/", title: "Example" }],
          index: 0,
          request: undefined,
          navigation: { status: "known", revision: 1 },
          failure: undefined,
        },
        navParams: { url: "https://example.com/" },
        onMount: (req) => plainMounts.push(req),
      }),
    );
    expect(plainMounts).toHaveLength(1);
    expect(plainMounts[0]?.attachOnly).toBeUndefined();
    expect(plainMounts[0]?.initialUrl).toBe("https://example.com/");
  });

  it("hides loading overlay for settled about:blank attachOnly popups while keeping it while loading", () => {
    const settledHost = renderBody(
      makeBodyProps({
        navParams: { tabKey: "popup:blank-1", attachOnly: true, collabTab: false },
        frame: { target: undefined, loading: false, error: undefined },
      }),
    );
    expect(settledHost.textContent).not.toContain("loading");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    container?.remove();
    container = undefined;

    const loadingHost = renderBody(
      makeBodyProps({
        navParams: { tabKey: "popup:blank-2", attachOnly: true, collabTab: false },
        frame: { target: undefined, loading: true, error: undefined },
      }),
    );
    expect(loadingHost.textContent).toContain("loading");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    container?.remove();
    container = undefined;

    const errorHost = renderBody(
      makeBodyProps({
        navParams: { tabKey: "popup:blank-3", attachOnly: true, collabTab: false },
        frame: {
          target: undefined,
          loading: true,
          error: { code: undefined, description: "offline", disconnected: true },
        },
      }),
    );
    expect(errorHost.textContent).toContain("load.disconnected");
    expect(errorHost.textContent).not.toContain("loading");
  });
});
