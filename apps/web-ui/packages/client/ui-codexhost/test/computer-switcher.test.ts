// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemotePeerSwitchTargetResult } from "@codexhost/shared-contracts";
import {
  COMPUTER_SWITCHER_PEERS_INITIAL_DELAY_MS,
  ComputerSwitcher,
  HOST_SWITCH_FAILED_EVENT,
  HOST_SWITCH_INDICATOR_DELAY_MS,
  HOST_SWITCH_SLOW_LABEL_MS,
  HOST_SWITCH_TIMEOUT_MS,
  type HostSwitchFailedEventDetail,
} from "../src/client/ComputerSwitcher.tsx";
import { remotePeersApi } from "../src/client/api.ts";
import { en } from "./locale-test-dicts.ts";
import type { RemotePeerListResultWithSsh } from "../src/client/ssh-peer-contracts.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createTranslator() {
  return (key: keyof typeof en, params?: Record<string, string | number>): string => {
    let text = String(en[key] ?? key);
    if (params) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(paramValue));
      }
    }
    return text;
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePeerList(): RemotePeerListResultWithSsh {
  return {
    localHostname: "Work Mac",
    localPlatform: "darwin",
    localClient: true,
    peers: [
      {
        peerId: "peer-home",
        name: "Home Studio",
        origin: "https://home.example.com",
        platform: "darwin",
        enabled: true,
        state: "connected",
        transportKind: "relay-v2",
      },
      {
        peerId: "peer-vps",
        name: "US VPS",
        origin: "https://vps.example.com",
        platform: "linux",
        enabled: true,
        state: "connected",
        transportKind: "relay-v2",
      },
      {
        peerId: "peer-offline",
        name: "Offline Box",
        origin: "https://offline.example.com",
        platform: "win32",
        enabled: true,
        state: "offline",
        transportKind: "lan",
      },
    ],
  };
}

describe("ComputerSwitcher loading & lifecycle UX", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    document.documentElement.removeAttribute("data-host-switching");
    window.sessionStorage.clear();
    delete window.__codexhostDesktopHostSwitcher;
    delete window.__codexhostAndroidHostSwitcher;
    delete window.__CODEXHOST_RELAY_V2__;
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(makePeerList());
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.documentElement.removeAttribute("data-host-switching");
    window.sessionStorage.clear();
    delete window.__codexhostDesktopHostSwitcher;
    delete window.__codexhostAndroidHostSwitcher;
    delete window.__CODEXHOST_RELAY_V2__;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function renderSwitcher(options?: {
    wide?: boolean;
    navigateToUrl?: (url: string) => void;
  }) {
    const connection = {
      state: {
        subscribe: () => () => undefined,
        getSnapshot: () => "connected" as const,
      },
    };
    await act(async () => {
      root.render(
        createElement(ComputerSwitcher, {
          wide: options?.wide ?? true,
          connection,
          openConnectDevices: vi.fn(),
          navigateToUrl: options?.navigateToUrl,
          t: createTranslator() as never,
        }),
      );
      await Promise.resolve();
    });
  }

  function getTrigger(): HTMLButtonElement {
    const el = container.querySelector<HTMLButtonElement>("[data-computer-switcher-trigger]");
    if (!el) throw new Error("trigger button not found");
    return el;
  }

  async function clickElement(el: HTMLElement) {
    await act(async () => {
      el.click();
      await Promise.resolve();
    });
  }

  function findMenuItemByText(text: string): HTMLButtonElement {
    const buttons = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]'),
    );
    const match = buttons.find((button) => button.textContent?.includes(text));
    if (!match) throw new Error(`Menu item containing "${text}" not found`);
    return match;
  }

  it("shows 3x3 dot-grid loading, delays sidebar transition by 150ms, and does not render an elapsed timer", async () => {
    const deferred = createDeferred<RemotePeerSwitchTargetResult>();
    const switchSpy = vi.spyOn(remotePeersApi, "switchTarget").mockReturnValue(deferred.promise);
    const navigatedUrls: string[] = [];

    await renderSwitcher({ navigateToUrl: (url) => navigatedUrls.push(url) });
    const trigger = getTrigger();
    expect(remotePeersApi.list).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(COMPUTER_SWITCHER_PEERS_INITIAL_DELAY_MS);
      await Promise.resolve();
    });
    expect(trigger.textContent).toContain("Work Mac");

    await clickElement(trigger);
    await clickElement(findMenuItemByText("US VPS"));

    expect(switchSpy).toHaveBeenCalledWith("peer-vps", { signal: expect.any(AbortSignal) });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.disabled).toBe(false);
    expect(trigger.dataset.switching).toBe("true");
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(trigger.textContent).toBe("US VPS");
    expect(trigger.querySelector('[data-shimmer="true"]')).not.toBeNull();
    const dotGrid = trigger.querySelector("[data-dot-grid-loader]");
    expect(dotGrid).not.toBeNull();
    expect(dotGrid?.querySelectorAll("[data-diagonal]")).toHaveLength(9);
    expect(trigger.querySelector("[data-switch-elapsed]")).toBeNull();
    expect(document.documentElement.getAttribute("data-host-switching")).toBeNull();

    // 150ms threshold activates sidebar transition attribute without rendering any elapsed seconds
    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_INDICATOR_DELAY_MS);
    });
    expect(document.documentElement.getAttribute("data-host-switching")).toBe("true");
    expect(trigger.querySelector("[data-switch-elapsed]")).toBeNull();
    expect(trigger.textContent).toBe("US VPS");

    // Resolve switchTarget and issue navigation; loading must NOT reset early
    await act(async () => {
      deferred.resolve({ ok: true, url: "https://vps.example.com/#token=abc" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(navigatedUrls).toHaveLength(1);
    expect(navigatedUrls[0]).toContain("https://vps.example.com/");
    expect(trigger.dataset.switching).toBe("true");
    expect(trigger.textContent).toBe("US VPS");
    expect(document.documentElement.getAttribute("data-host-switching")).toBe("true");

    // After 1.5s accessible label upgrades to Connecting without rendering elapsed seconds
    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_SLOW_LABEL_MS);
    });
    expect(trigger.getAttribute("aria-label")).toBe("Connecting to US VPS…");
    expect(trigger.querySelector("[data-switch-elapsed]")).toBeNull();
    expect(trigger.textContent).toBe("US VPS");
  });

  it("allows reopening menu during slow switch, switching to another peer without race leaks, and cancelling via current host", async () => {
    const first = createDeferred<RemotePeerSwitchTargetResult>();
    const second = createDeferred<RemotePeerSwitchTargetResult>();
    const signals: AbortSignal[] = [];
    const navigatedUrls: string[] = [];

    vi.spyOn(remotePeersApi, "switchTarget").mockImplementation((peerId, options) => {
      if (options?.signal) signals.push(options.signal);
      return peerId === "peer-vps" ? first.promise : second.promise;
    });
    const stopSpy = vi.spyOn(window, "stop").mockImplementation(() => undefined);

    await renderSwitcher({ navigateToUrl: (url) => navigatedUrls.push(url) });
    const trigger = getTrigger();

    // Start switching to US VPS and let slow indicator activate
    await clickElement(trigger);
    await clickElement(findMenuItemByText("US VPS"));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(700);
    });

    // Reopen menu while switching
    await clickElement(trigger);
    const vpsRow = findMenuItemByText("US VPS");
    expect(vpsRow.textContent).toContain("Switching…");
    expect(vpsRow.querySelector("[data-dot-grid-loader]")).not.toBeNull();
    expect(vpsRow.querySelector("[data-switch-elapsed]")).toBeNull();
    expect(vpsRow.textContent).not.toMatch(/\d+\.\ds/);
    const homeRow = findMenuItemByText("Home Studio");
    expect(homeRow.disabled).toBe(false);
    expect(findMenuItemByText("Offline Box").disabled).toBe(true);

    // Switch to Home Studio instead -> aborts first request
    await clickElement(homeRow);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    expect(trigger.textContent).toBe("Home Studio");

    // Stale resolution from first request must be ignored
    await act(async () => {
      first.resolve({ ok: true, url: "https://vps.example.com/" });
      await Promise.resolve();
    });
    expect(navigatedUrls).toHaveLength(0);
    expect(trigger.textContent).toBe("Home Studio");

    // Let second enter navigating phase and slow indicator, then cancel by selecting current host
    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_INDICATOR_DELAY_MS + 200);
      second.resolve({ ok: true, url: "https://home.example.com/" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(navigatedUrls).toEqual(["https://home.example.com/"]);
    expect(document.documentElement.getAttribute("data-host-switching")).toBe("true");

    await clickElement(trigger);
    await clickElement(findMenuItemByText("Work Mac"));
    expect(signals[1]?.aborted).toBe(true);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(trigger.dataset.switching).toBeUndefined();
    expect(trigger.querySelector("[data-dot-grid-loader]")).toBeNull();
    expect(trigger.textContent).toContain("Work Mac");
    expect(document.documentElement.getAttribute("data-host-switching")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles 15s timeout, native host-switch-failed event, and pagehide cleanup", async () => {
    const first = createDeferred<RemotePeerSwitchTargetResult>();
    const second = createDeferred<RemotePeerSwitchTargetResult>();
    const third = createDeferred<RemotePeerSwitchTargetResult>();
    let callIndex = 0;
    vi.spyOn(remotePeersApi, "switchTarget").mockImplementation(() => {
      callIndex += 1;
      if (callIndex === 1) return first.promise;
      if (callIndex === 2) return second.promise;
      return third.promise;
    });

    await renderSwitcher();
    const trigger = getTrigger();

    // 1. Timeout after 15s restores state, clears timers, and shows timeout toast
    await clickElement(trigger);
    await clickElement(findMenuItemByText("US VPS"));
    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_TIMEOUT_MS);
    });
    expect(trigger.dataset.switching).toBeUndefined();
    expect(trigger.textContent).toContain("Work Mac");
    expect(document.documentElement.getAttribute("data-host-switching")).toBeNull();
    expect(document.body.textContent).toContain(
      "Timed out connecting to US VPS. Check the network or computer status.",
    );

    // 2. Native failure event immediately restores state and shows error toast
    await clickElement(trigger);
    await clickElement(findMenuItemByText("Home Studio"));
    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_INDICATOR_DELAY_MS);
    });
    expect(document.documentElement.getAttribute("data-host-switching")).toBe("true");
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<HostSwitchFailedEventDetail>(HOST_SWITCH_FAILED_EVENT, {
          detail: { reason: "TLS handshake failed" },
        }),
      );
    });
    expect(trigger.dataset.switching).toBeUndefined();
    expect(document.documentElement.getAttribute("data-host-switching")).toBeNull();
    expect(document.body.textContent).toContain("Could not switch computer: TLS handshake failed");

    // 3. pagehide cleans up timers and state so no timeout toast fires later
    await clickElement(trigger);
    await clickElement(findMenuItemByText("US VPS"));
    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_INDICATOR_DELAY_MS);
    });
    expect(document.documentElement.getAttribute("data-host-switching")).toBe("true");
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(trigger.dataset.switching).toBeUndefined();
    expect(document.documentElement.getAttribute("data-host-switching")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(HOST_SWITCH_TIMEOUT_MS + 5_000);
    });
    expect(document.body.textContent).not.toContain("Timed out connecting to US VPS");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("covers return-home, browser-return, relay-saved paths and collapsed rail mode", async () => {
    // Path: return-home (desktop bridge) + collapsed rail
    const returnHome = vi.fn().mockResolvedValue(undefined);
    window.__codexhostDesktopHostSwitcher = {
      getState: vi.fn().mockResolvedValue({
        isRemote: true,
        homeName: "Office Mac",
        homePlatform: "darwin",
        homeOrigin: "http://127.0.0.1:4400",
      }),
      returnHome,
    };

    await renderSwitcher({ wide: false });
    const collapsedTrigger = getTrigger();
    await clickElement(collapsedTrigger);
    await clickElement(findMenuItemByText("Office Mac"));
    expect(returnHome).toHaveBeenCalledTimes(1);
    expect(collapsedTrigger.dataset.switching).toBe("true");
    expect(collapsedTrigger.getAttribute("aria-label")).toBe("Switching to Office Mac…");
    expect(collapsedTrigger.querySelector("[data-dot-grid-loader]")).not.toBeNull();

    // Unmount and test browser-return + relay-saved
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    delete window.__codexhostDesktopHostSwitcher;
    window.sessionStorage.setItem(
      "codexhost.computerSwitcher.returnTarget.v1",
      JSON.stringify({
        origin: "https://origin-home.example.com",
        name: "Origin Home",
        platform: "darwin",
      }),
    );
    const connectSavedHost = vi.fn().mockReturnValue(true);
    window.__CODEXHOST_RELAY_V2__ = {
      hostId: "host-current",
      listSavedHosts: () => [
        {
          hostId: "host-saved",
          relayUrl: "https://ws.chost.dev",
          name: "Saved Relay Mac",
          platform: "darwin",
          active: false,
        },
      ],
      connectSavedHost,
    };
    const navigatedUrls: string[] = [];
    await renderSwitcher({ wide: true, navigateToUrl: (url) => navigatedUrls.push(url) });
    const trigger = getTrigger();

    await clickElement(trigger);
    await clickElement(findMenuItemByText("Origin Home"));
    expect(navigatedUrls).toEqual(["https://origin-home.example.com/"]);
    expect(trigger.dataset.switching).toBe("true");
    expect(trigger.textContent).toContain("Origin Home");

    await clickElement(trigger);
    await clickElement(findMenuItemByText("Saved Relay Mac"));
    expect(connectSavedHost).toHaveBeenCalledWith("host-saved", "https://ws.chost.dev");
    expect(trigger.dataset.switching).toBe("true");
    expect(trigger.textContent).toContain("Saved Relay Mac");
  });

  it("hides peer switch items in remote desktop mode and never falls back to browser navigation", async () => {
    const returnHome = vi.fn().mockResolvedValue(undefined);
    const navigatedUrls: string[] = [];
    window.__codexhostDesktopHostSwitcher = {
      getState: vi.fn().mockResolvedValue({
        isRemote: true,
        homeName: "Office Mac",
        homePlatform: "darwin",
        homeOrigin: "http://127.0.0.1:4400",
      }),
      returnHome,
    };

    await renderSwitcher({ navigateToUrl: (url) => navigatedUrls.push(url) });
    const trigger = getTrigger();
    await clickElement(trigger);

    const menuTexts = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]'),
    ).map((button) => button.textContent ?? "");

    expect(menuTexts.some((text) => text.includes("Work Mac"))).toBe(true);
    expect(menuTexts.some((text) => text.includes("Office Mac"))).toBe(true);
    expect(menuTexts.some((text) => text.includes("US VPS"))).toBe(false);
    expect(menuTexts.some((text) => text.includes("Home Studio"))).toBe(false);
    expect(menuTexts.some((text) => text.includes("Offline Box"))).toBe(false);

    await clickElement(findMenuItemByText("Office Mac"));
    expect(returnHome).toHaveBeenCalledTimes(1);
    expect(navigatedUrls).toHaveLength(0);

    // Local desktop bridge with navigate uses desktopBridge.navigate instead of browser navigation
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    const desktopNavigate = vi.fn().mockResolvedValue(undefined);
    const localDeferred = createDeferred<RemotePeerSwitchTargetResult>();
    vi.spyOn(remotePeersApi, "switchTarget").mockReturnValue(localDeferred.promise);
    window.__codexhostDesktopHostSwitcher = {
      getState: vi.fn().mockResolvedValue({
        isRemote: false,
        homeOrigin: "http://127.0.0.1:4400",
      }),
      navigate: desktopNavigate,
      returnHome,
    };

    await renderSwitcher({ navigateToUrl: (url) => navigatedUrls.push(url) });
    await clickElement(getTrigger());
    await clickElement(findMenuItemByText("US VPS"));
    await act(async () => {
      localDeferred.resolve({ ok: true, url: "https://vps.example.com/#token=local" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(desktopNavigate).toHaveBeenCalledWith("https://vps.example.com/#token=local", {
      homeName: "Work Mac",
      homePlatform: "darwin",
    });
    expect(navigatedUrls).toHaveLength(0);

    // Defense-in-depth: if desktop bridge loses navigate mid-flight, never fall back to assignLocation
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    const lockedDeferred = createDeferred<RemotePeerSwitchTargetResult>();
    vi.spyOn(remotePeersApi, "switchTarget").mockReturnValue(lockedDeferred.promise);
    window.__codexhostDesktopHostSwitcher = {
      getState: vi.fn().mockResolvedValue({
        isRemote: false,
        homeOrigin: "http://127.0.0.1:4400",
      }),
      navigate: desktopNavigate,
      returnHome,
    };

    await renderSwitcher({ navigateToUrl: (url) => navigatedUrls.push(url) });
    const lockedTrigger = getTrigger();
    await clickElement(lockedTrigger);
    await clickElement(findMenuItemByText("Home Studio"));
    // Simulate remote desktop bridge without navigate before switchTarget resolves
    window.__codexhostDesktopHostSwitcher = {
      getState: vi.fn().mockResolvedValue({
        isRemote: true,
        homeOrigin: "http://127.0.0.1:4400",
      }),
      returnHome,
    };
    await act(async () => {
      lockedDeferred.resolve({ ok: true, url: "https://home.example.com/#token=blocked" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(navigatedUrls).toHaveLength(0);
    expect(desktopNavigate).toHaveBeenCalledTimes(1);
    expect(lockedTrigger.dataset.switching).toBeUndefined();
    expect(document.body.textContent).toContain("Could not switch computer");
  });
});
