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

interface HarnessOptions {
  readonly frame?: Record<string, unknown>;
  readonly navigationParams?: Record<string, unknown>;
}

function createHarness(initialOverride?: string, options?: HarnessOptions) {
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
      navigation: { params: options?.navigationParams ?? {} },
      actions: { bindCommands: () => () => {}, openTab: vi.fn(), close: vi.fn() },
    },
  };
  const mount = (_request: BrowserMountRequest) => () => {};
  let frame = { ...emptyBrowserFrame(), ...(options?.frame ?? {}) } as ReturnType<
    typeof emptyBrowserFrame
  >;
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
      frame,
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
  return {
    state,
    props,
    saveDeferreds,
    defaultDeferreds,
    setFrame: (next: Record<string, unknown>) => {
      frame = { ...emptyBrowserFrame(), ...next } as ReturnType<typeof emptyBrowserFrame>;
    },
  };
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

  function render(initialOverride?: string, options?: HarnessOptions) {
    const harness = createHarness(initialOverride, options);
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
  it("locks the trigger to the Host viewport in collaborative tabs", async () => {
    const { saveDeferreds } = render("1440x900", {
      frame: {
        collabTab: true,
        streamMetrics: {
          scale: 0.5,
          displayWidth: 640,
          displayHeight: 360,
          sourceWidth: 1280,
          sourceHeight: 720,
          offsetX: 0,
          offsetY: 0,
        },
      },
    });
    const trigger = container!.querySelector(
      "[data-browser-viewport-trigger]",
    ) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.hasAttribute("data-browser-viewport-locked")).toBe(true);
    expect(trigger.textContent).toContain("1280×720");
    expect(trigger.textContent).not.toContain("1440×900");
    click(trigger);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(saveDeferreds).toHaveLength(0);
  });

  it("shows the Host placeholder when collaborative metrics are unavailable", () => {
    render("1440x900", { navigationParams: { collabTab: true } });
    const trigger = container!.querySelector(
      "[data-browser-viewport-trigger]",
    ) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.hasAttribute("data-browser-viewport-locked")).toBe(true);
    expect(trigger.textContent).toContain("viewport.hostLockedShort");
    expect(trigger.getAttribute("aria-label")).toContain("viewport.hostLocked");
    expect(trigger.title).toBe("viewport.hostLocked");
  });

  it("keeps the picker usable outside collaborative tabs", () => {
    render("1440x900");
    const trigger = container!.querySelector(
      "[data-browser-viewport-trigger]",
    ) as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    expect(trigger.hasAttribute("data-browser-viewport-locked")).toBe(false);
    expect(trigger.textContent).toContain("1440×900");
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("ignores IME composition Enter and saves after composition ends", async () => {
    const { saveDeferreds } = render();
    setInputValue("viewport.custom.width", "800");
    setInputValue("viewport.custom.height", "600");
    setInputValue("viewport.custom.name", "IME");

    const dispatchComposition = (type: string): void => {
      act(() => {
        document.body.dispatchEvent(new Event(type, { bubbles: true }));
      });
    };
    const enter = (ariaLabel: string): void => {
      const input = document.body.querySelector(
        `input[aria-label="${ariaLabel}"]`,
      ) as HTMLInputElement | null;
      if (input === null) throw new Error(`missing input ${ariaLabel}`);
      act(() => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
    };

    dispatchComposition("compositionstart");
    enter("viewport.custom.width");
    enter("viewport.custom.height");
    enter("viewport.custom.name");
    await flush();
    expect(saveDeferreds).toHaveLength(0);

    act(() => {
      document.body.dispatchEvent(new Event("compositionend", { bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    });
    enter("viewport.custom.name");
    await flush();
    expect(saveDeferreds).toHaveLength(1);
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(true);
    });
    await flush();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("keeps the form open when the draft changes while a save is pending", async () => {
    const { saveDeferreds } = render();
    saveTemplate("800", "600");
    await flush();
    setInputValue("viewport.custom.name", "Edited later");
    setInputValue("viewport.custom.width", "1111");
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(true);
    });
    await flush();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    const nameInput = document.body.querySelector(
      'input[aria-label="viewport.custom.name"]',
    ) as HTMLInputElement;
    const widthInput = document.body.querySelector(
      'input[aria-label="viewport.custom.width"]',
    ) as HTMLInputElement;
    expect(nameInput.value).toBe("Edited later");
    expect(widthInput.value).toBe("1111");
  });

  it("resets and closes after an unchanged draft save completes", async () => {
    const { saveDeferreds } = render();
    saveTemplate("800", "600");
    await flush();
    await act(async () => {
      saveDeferreds[0]!.deferred.resolve(true);
    });
    await flush();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });
  it("closes an open picker when the tab becomes collaborative and stays closed after unlock", () => {
    const harness = render();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    harness.setFrame({ collabTab: true });
    act(() => {
      root?.render(createElement(BrowserBody, harness.props));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    let trigger = container!.querySelector("[data-browser-viewport-trigger]") as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.hasAttribute("data-browser-viewport-locked")).toBe(true);

    harness.setFrame({});
    act(() => {
      root?.render(createElement(BrowserBody, harness.props));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    trigger = container!.querySelector("[data-browser-viewport-trigger]") as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    expect(trigger.hasAttribute("data-browser-viewport-locked")).toBe(false);
  });
});
