// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyBrowserFrame } from "../src/client/browser/BrowserFrame.ts";
import type { BrowserMountRequest } from "../src/client/browser/BrowserController.ts";
import type { BrowserState } from "../src/client/browser/store.ts";
import type { BrowserViewportBridge } from "../src/client/view/BrowserViewportBridge.ts";
import { BrowserBody, type BrowserBodyProps } from "../src/client/view/BrowserBody.tsx";
import type { BrowserCustomViewportTemplate } from "../src/browser-viewport.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createHarness(initialOverride?: string) {
  const state = {
    byTab: {},
    ...(initialOverride === undefined ? {} : { viewportByTab: { "tab-1": initialOverride } }),
  } as BrowserState;
  const storeListeners = new Set<() => void>();
  const notifyStore = (): void => {
    for (const listener of storeListeners) listener();
  };
  let viewportSnapshot = {
    defaultViewport: "adaptive",
    customViewports: [] as readonly BrowserCustomViewportTemplate[],
  };
  const snapshotListeners = new Set<() => void>();
  const notifySnapshot = (): void => {
    for (const listener of snapshotListeners) listener();
  };
  const saveDeferreds: Array<{
    template: BrowserCustomViewportTemplate;
    deferred: Deferred<boolean>;
  }> = [];
  const defaultDeferreds: Deferred<boolean>[] = [];
  const bridge: BrowserViewportBridge = {
    settings: {
      getSnapshot: () => viewportSnapshot,
      subscribe: (listener) => {
        snapshotListeners.add(listener);
        return () => {
          snapshotListeners.delete(listener);
        };
      },
    },
    setDefaultViewport: vi.fn(() => {
      const pending = deferred<boolean>();
      defaultDeferreds.push(pending);
      return pending.promise;
    }),
    saveCustomViewport: vi.fn((template) => {
      const pending = deferred<boolean>();
      saveDeferreds.push({ template, deferred: pending });
      viewportSnapshot = {
        ...viewportSnapshot,
        customViewports: [...viewportSnapshot.customViewports, template],
      };
      notifySnapshot();
      return pending.promise;
    }),
    deleteCustomViewport: vi.fn(async () => true),
  };
  const tabInfo = {
    sidebar: { fullscreen: false },
    panel: { host: "dock" },
    tab: {
      id: "tab-1",
      signal: new AbortController().signal,
      navigation: { params: {} },
      actions: { bindCommands: () => () => {}, openTab: vi.fn(), close: vi.fn() },
    },
  };
  const mount = (_request: BrowserMountRequest) => () => {};
  const props = {
    sessionId: "session-1",
    actions: {
      setViewport: vi.fn((_id: string, value: string | undefined) => {
        state.viewportByTab = (
          value === undefined ? {} : { "tab-1": value }
        ) as BrowserState["viewportByTab"];
        notifyStore();
      }),
    },
    useStore: (selector: (value: BrowserState) => unknown) =>
      useSyncExternalStore(
        (listener) => {
          storeListeners.add(listener);
          return () => {
            storeListeners.delete(listener);
          };
        },
        () => selector(state),
        () => selector(state),
      ),
    useTabInfo: () => tabInfo,
    useBrowserState: () => ({
      frame: emptyBrowserFrame(),
      restoreTarget: undefined,
      addressDraft: undefined,
      addressFailure: undefined,
      addressRevision: 0,
    }),
    mount,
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
    viewportBridge: bridge,
    t: (key: string) => key,
  } as unknown as BrowserBodyProps;
  return { state, props, saveDeferreds, defaultDeferreds };
}

function overrideOf(state: BrowserState): string | undefined {
  return Object.values(state.viewportByTab ?? {})[0];
}

function click(element: Element | null): void {
  if (element === null) throw new Error("missing element");
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function setInputValue(ariaLabel: string, value: string): void {
  const input = document.body.querySelector(
    `input[aria-label="${ariaLabel}"]`,
  ) as HTMLInputElement | null;
  if (input === null) throw new Error(`missing input ${ariaLabel}`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function findButton(text: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (button === undefined) throw new Error(`missing button ${text}`);
  return button as HTMLButtonElement;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("BrowserBody viewport override confirmation ordering", () => {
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
    document.body.innerHTML = "";
  });

  function render(initialOverride?: string) {
    const harness = createHarness(initialOverride);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(createElement(BrowserBody, harness.props));
    });
    click(container.querySelector("[data-browser-viewport-trigger]"));
    return harness;
  }

  function saveTemplate(width: string, height: string): void {
    setInputValue("viewport.custom.width", width);
    setInputValue("viewport.custom.height", height);
    click(findButton("viewport.custom.save"));
  }

  it("keeps newer completed save A when late save B fails", async () => {
    const { state, saveDeferreds } = render();
    saveTemplate("800", "600");
    await flush();
    saveTemplate("900", "700");
    await flush();
    expect(saveDeferreds).toHaveLength(2);
    const idA = `custom:${saveDeferreds[0]!.template.id}`;
    const idB = `custom:${saveDeferreds[1]!.template.id}`;

    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(true);
    });
    await flush();
    expect(overrideOf(state)).toBe(idB);
    await act(async () => {
      saveDeferreds[1]!.deferred.resolve(false);
    });
    await flush();
    expect(overrideOf(state)).toBe(idA);
  });

  it("rolls optimistic template back to the prior confirmed value when save and default both fail", async () => {
    const { state, saveDeferreds, defaultDeferreds } = render("1440x900");
    saveTemplate("800", "600");
    await flush();
    click(
      document.body.querySelector(
        '[data-viewport-row="adaptive"] button[aria-label="viewport.setDefault"]',
      ),
    );
    await flush();
    expect(overrideOf(state)).toBe(`custom:${saveDeferreds[0]!.template.id}`);
    await act(async () => {
      defaultDeferreds[0]!.resolve(false);
    });
    await flush();
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(false);
    });
    await flush();
    expect(overrideOf(state)).toBe("1440x900");
  });

  it("keeps optimistic save A visible when save B fails first, then confirms A on success", async () => {
    const { state, saveDeferreds } = render();
    saveTemplate("800", "600");
    await flush();
    saveTemplate("900", "700");
    await flush();
    const idA = `custom:${saveDeferreds[0]!.template.id}`;
    await act(async () => {
      saveDeferreds[1]!.deferred.resolve(false);
    });
    await flush();
    expect(overrideOf(state)).toBe(idA);
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(true);
    });
    await flush();
    expect(overrideOf(state)).toBe(idA);
  });

  it("applies a successful save and clears the override after a successful set-default", async () => {
    const { state, saveDeferreds, defaultDeferreds } = render();
    saveTemplate("800", "600");
    await flush();
    const idA = `custom:${saveDeferreds[0]!.template.id}`;
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(true);
    });
    await flush();
    expect(overrideOf(state)).toBe(idA);

    click(container!.querySelector("[data-browser-viewport-trigger]"));
    click(
      document.body.querySelector(
        '[data-viewport-row="1440x900"] button[aria-label="viewport.setDefault"]',
      ),
    );
    await flush();
    await act(async () => {
      defaultDeferreds[0]!.resolve(true);
    });
    await flush();
    expect(overrideOf(state)).toBeUndefined();
  });

  it("ignores an unmounted instance settling after a new instance selects another viewport", async () => {
    const harness = render();
    saveTemplate("800", "600");
    await flush();
    expect(harness.saveDeferreds).toHaveLength(1);

    act(() => {
      root?.unmount();
    });
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = "";

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(createElement(BrowserBody, harness.props));
    });
    click(container.querySelector("[data-browser-viewport-trigger]"));
    click(document.body.querySelector('[data-viewport-row="1440x900"] button'));
    await flush();
    expect(overrideOf(harness.state)).toBe("1440x900");

    await act(async () => {
      harness.saveDeferreds[0]!.deferred.resolve(false);
    });
    await flush();
    expect(overrideOf(harness.state)).toBe("1440x900");
  });

  it("rolls back an unsaved optimistic override on unmount before a new instance mounts", async () => {
    const harness = render();
    click(document.body.querySelector('[data-viewport-row="1440x900"] button'));
    await flush();
    expect(overrideOf(harness.state)).toBe("1440x900");
    click(container!.querySelector("[data-browser-viewport-trigger]"));
    saveTemplate("800", "600");
    await flush();
    expect(overrideOf(harness.state)).toBe(`custom:${harness.saveDeferreds[0]!.template.id}`);

    act(() => {
      root?.unmount();
    });
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.innerHTML = "";
    expect(overrideOf(harness.state)).toBe("1440x900");

    await act(async () => {
      harness.saveDeferreds[0]!.deferred.resolve(false);
    });
    await flush();
    expect(overrideOf(harness.state)).toBe("1440x900");

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(createElement(BrowserBody, harness.props));
    });
    await flush();
    expect(overrideOf(harness.state)).toBe("1440x900");
  });

  it("reverts a failed save to the prior confirmed override", async () => {
    const { state, saveDeferreds } = render("1440x900");
    saveTemplate("800", "600");
    await flush();
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(false);
    });
    await flush();
    expect(overrideOf(state)).toBe("1440x900");
  });
});
