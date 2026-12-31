// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  inspectHarnessAccount: vi.fn(),
  listHarnessAccountSources: vi.fn(async () => ({
    sources: [{ harnessId: "pi", harnessName: "Pi" }],
  })),
  listCodexAccounts: vi.fn(async () => ({ accounts: [] })),
  refreshCodexAccounts: vi.fn(async () => ({ accounts: [] })),
  inspectCodexAccountUsage: vi.fn(),
}));

vi.mock("../src/client/api.ts", () => ({ opsStripApi: api }));

import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { QuotaFloatingOrb } from "../src/client/QuotaFloatingOrb.tsx";
import {
  reloadOpsPreferences,
  setQuotaOrbAccountHidden,
  setQuotaOrbPosition,
} from "../src/client/ops-preferences-store.ts";
import { setSettingsOpen } from "../src/client/settings-open-store.ts";

const INITIAL_FETCH_DELAY_MS = 2_500;
const POLL_INTERVAL_MS = 12 * 60_000;

type InspectCall = { refresh?: boolean; allowCredentialRefresh?: boolean };

/** One ordinary read: the Host may refresh native credentials. */
const CREDENTIAL_ENABLED: InspectCall = { refresh: false, allowCredentialRefresh: true };
/** One read of a snapshot the Host already published: no credential may be touched. */
const READ_ONLY: InspectCall = { refresh: false, allowCredentialRefresh: false };

const accountResult = {
  harnessId: "pi",
  harnessName: "Pi",
  account: {
    label: "Pi",
    credits: { usedPercent: 25, periodType: "weekly" as const },
  },
};

/** jsdom keeps the page visible; a test swaps that and fires the event the orb listens to. */
function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** A settled fetch runs its result, its `finally`, and the effect that replays a notification. */
const settleFetch = async (): Promise<void> => {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("QuotaFloatingOrb notification refresh", () => {
  let container: HTMLDivElement;
  let root: Root;
  let calls: InspectCall[];
  let signals: AbortSignal[];
  let notify: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    setSettingsOpen(false);
    calls = [];
    signals = [];
    api.inspectHarnessAccount.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    setSettingsOpen(false);
    delete (document as { visibilityState?: unknown }).visibilityState;
    container.remove();
    vi.useRealTimers();
  });

  /** Mounts a connected orb whose first read runs at the initial delay; `answer` resolves each read. */
  async function mount(answer: (read: number) => Promise<typeof accountResult>): Promise<void> {
    let read = 0;
    api.inspectHarnessAccount.mockImplementation(
      (_harnessId: string, signal: AbortSignal, refresh?: boolean, allow?: boolean) => {
        calls.push({ refresh, allowCredentialRefresh: allow });
        signals.push(signal);
        return answer(++read);
      },
    );
    act(() => {
      root.render(
        createElement(QuotaFloatingOrb, {
          connection: {
            state: { getSnapshot: () => "connected", subscribe: () => () => undefined },
          },
          openSection: () => undefined,
          subscribeHarnessAccountsChanged: (listener: () => void) => {
            notify = listener;
            return () => undefined;
          },
          t: (key: string) => key,
        } as unknown as ComponentProps<typeof QuotaFloatingOrb>),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INITIAL_FETCH_DELAY_MS);
    });
  }

  it("keeps an in-flight read alive when the notification lands, then re-reads once without credentials", async () => {
    const firstRead = Promise.withResolvers<typeof accountResult>();
    await mount(() => firstRead.promise);
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    // The Host refreshed its cache while the first read is still running: it must not be aborted.
    act(() => notify?.());
    expect(calls).toEqual([CREDENTIAL_ENABLED]);
    expect(signals[0]?.aborted).toBe(false);

    await act(async () => {
      firstRead.resolve(accountResult);
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY]);
    expect(signals[0]?.aborted).toBe(false);
  });

  it("re-reads an idle orb once without credentials when the notification lands", async () => {
    await mount(async () => accountResult);
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    await act(async () => {
      notify?.();
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY]);
  });

  it("replays an ordinary poll deferred behind a notification read with its own permission", async () => {
    const held = Promise.withResolvers<typeof accountResult>();
    await mount((read) => (read === 2 ? held.promise : Promise.resolve(accountResult)));
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    // The notification read is still running when the 12-minute poll is due.
    await act(async () => {
      notify?.();
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY]);

    // The poll is a plain read: deferring it behind the notification read must not make it read-only.
    await act(async () => {
      held.resolve(accountResult);
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY, CREDENTIAL_ENABLED]);
  });

  it("keeps a deferred ordinary poll credential-enabled when a notification lands on it", async () => {
    const held = Promise.withResolvers<typeof accountResult>();
    await mount((read) => (read === 2 ? held.promise : Promise.resolve(accountResult)));
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, CREDENTIAL_ENABLED]);

    // The next poll is due while that read still runs, and then the Host cache changes twice.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await settleFetch();
    });
    for (let notification = 0; notification < 2; notification += 1) {
      await act(async () => {
        notify?.();
        await settleFetch();
      });
    }
    expect(calls).toEqual([CREDENTIAL_ENABLED, CREDENTIAL_ENABLED]);

    // One replay serves them all, and it is the poll's read: it may still refresh credentials.
    await act(async () => {
      held.resolve(accountResult);
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, CREDENTIAL_ENABLED, CREDENTIAL_ENABLED]);
  });

  it("re-reads once without credentials when the settings page closes over a pending notification", async () => {
    await mount(async () => accountResult);
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    act(() => setSettingsOpen(true));
    act(() => notify?.());
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    await act(async () => {
      setSettingsOpen(false);
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY]);
  });

  it("re-reads once without credentials when the page becomes visible over a pending notification", async () => {
    await mount(async () => accountResult);
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    setVisibility("hidden");
    act(() => notify?.());
    expect(calls).toEqual([CREDENTIAL_ENABLED]);

    await act(async () => {
      setVisibility("visible");
      await settleFetch();
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, READ_ONLY]);
  });

  it("keeps the ordinary poll a credential-enabled read", async () => {
    await mount(async () => accountResult);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(calls).toEqual([CREDENTIAL_ENABLED, CREDENTIAL_ENABLED]);
  });

  it("defers the initial startup fetch when Settings is already open and caps inspect concurrency to <= 2", async () => {
    api.listHarnessAccountSources.mockResolvedValueOnce({
      sources: ["h1", "h2", "h3", "h4", "h5"].map((id) => ({
        harnessId: id,
        harnessName: id.toUpperCase(),
      })),
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    api.inspectHarnessAccount.mockImplementation((harnessId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve({
            harnessId,
            harnessName: harnessId.toUpperCase(),
            account: {
              label: harnessId,
              credits: { usedPercent: 25, periodType: "weekly" as const },
            },
          });
        });
      });
    });

    setSettingsOpen(true);
    act(() => {
      root.render(
        createElement(QuotaFloatingOrb, {
          connection: {
            state: { getSnapshot: () => "connected", subscribe: () => () => undefined },
          },
          openSection: () => undefined,
          subscribeHarnessAccountsChanged: () => () => undefined,
          t: (key: string) => key,
        } as unknown as ComponentProps<typeof QuotaFloatingOrb>),
      );
    });

    // Startup delay fires while Settings is open -> must defer without calling inspectHarnessAccount.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INITIAL_FETCH_DELAY_MS);
      await settleFetch();
    });
    expect(api.inspectHarnessAccount).not.toHaveBeenCalled();

    // Closing Settings replays the deferred fetch with concurrency capped at 2.
    await act(async () => {
      setSettingsOpen(false);
      await settleFetch();
    });
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(resolvers.length).toBeLessThanOrEqual(2);

    while (resolvers.length > 0) {
      await act(async () => {
        resolvers.shift()?.();
        await settleFetch();
      });
    }
    expect(api.inspectHarnessAccount).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });
});

describe("QuotaFloatingOrb hidden-account probing", () => {
  let container: HTMLDivElement;
  let root: Root;
  let calls: InspectCall[];
  let codexCalls: string[];

  const setHiddenHarnessPi = (): void => {
    setQuotaOrbAccountHidden({ key: "harness:pi:pi", harnessId: "pi", harnessName: "Pi" }, [
      "harness:pi:pi",
    ]);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    setSettingsOpen(false);
    localStorage.clear();
    reloadOpsPreferences();
    calls = [];
    codexCalls = [];
    api.inspectHarnessAccount.mockReset();
    api.inspectCodexAccountUsage.mockReset();
    api.listCodexAccounts.mockReset();
    api.listCodexAccounts.mockResolvedValue({ accounts: [] });
    api.inspectCodexAccountUsage.mockResolvedValue({ account: null, usage: null });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    setSettingsOpen(false);
    localStorage.clear();
    reloadOpsPreferences();
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Mounts a connected orb; the initial read fires at the initial delay unless skipped. */
  async function mount(): Promise<void> {
    api.inspectHarnessAccount.mockImplementation(
      (_harnessId: string, signal: AbortSignal, refresh?: boolean, allow?: boolean) => {
        calls.push({ refresh, allowCredentialRefresh: allow });
        return Promise.resolve(accountResult);
      },
    );
    api.inspectCodexAccountUsage.mockImplementation((accountId: string) => {
      codexCalls.push(accountId);
      return Promise.resolve({ account: null, usage: null });
    });
    act(() => {
      root.render(
        createElement(QuotaFloatingOrb, {
          connection: {
            state: { getSnapshot: () => "connected", subscribe: () => () => undefined },
          },
          openSection: () => undefined,
          subscribeHarnessAccountsChanged: () => () => undefined,
          t: (key: string) => key,
        } as unknown as ComponentProps<typeof QuotaFloatingOrb>),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INITIAL_FETCH_DELAY_MS);
    });
  }

  it("skips a fully hidden harness during passive fetches", async () => {
    setHiddenHarnessPi();
    await mount();
    expect(calls).toEqual([]);
  });

  it("keeps probing a harness with only some accounts hidden", async () => {
    setQuotaOrbAccountHidden({ key: "harness:pi:pi", harnessId: "pi", harnessName: "Pi" }, [
      "harness:pi:pi",
      "harness:pi:second",
    ]);
    await mount();
    expect(calls).toEqual([CREDENTIAL_ENABLED]);
  });

  it("skips a hidden Codex account individually during passive fetches", async () => {
    api.listCodexAccounts.mockResolvedValue({
      accounts: [{ accountId: "acct-1", email: "one@example.com" }],
    });
    setQuotaOrbAccountHidden({
      key: "codex:acct-1",
      harnessId: "codex",
      harnessName: "Codex",
    });
    await mount();
    expect(codexCalls).toEqual([]);
  });
});

describe("QuotaFloatingOrb right-sidebar edge avoidance", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    setSettingsOpen(false);
    localStorage.clear();
    reloadOpsPreferences();
    api.inspectHarnessAccount.mockReset();
    api.inspectHarnessAccount.mockResolvedValue(accountResult);
    api.listCodexAccounts.mockReset();
    api.listCodexAccounts.mockResolvedValue({ accounts: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    setSettingsOpen(false);
    localStorage.clear();
    reloadOpsPreferences();
    container.remove();
    vi.useRealTimers();
  });

  it("enables data-sidebar-avoid when right sidebar expands on right edge, and restores on hover or collapse", async () => {
    const rightSidebarExpanded = createSnapshotStore<boolean>(false);
    act(() => {
      root.render(
        createElement(QuotaFloatingOrb, {
          connection: {
            state: { getSnapshot: () => "connected", subscribe: () => () => undefined },
          },
          openSection: () => undefined,
          subscribeHarnessAccountsChanged: () => () => undefined,
          rightSidebarExpanded,
          t: (key: string) => key,
        } as unknown as ComponentProps<typeof QuotaFloatingOrb>),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INITIAL_FETCH_DELAY_MS);
      await settleFetch();
    });

    const dock = container.querySelector<HTMLDivElement>('[data-quota-orb="dock"]');
    expect(dock).not.toBeNull();
    expect(dock?.dataset.edge).toBe("right");
    expect(dock?.dataset.sidebarAvoid).toBeUndefined();

    // Expanding the right sidebar engages right-edge avoidance while resting.
    act(() => rightSidebarExpanded.set(true));
    expect(dock?.dataset.sidebarAvoid).toBe("true");

    // Hovering restores the full capsule immediately (mode becomes expanded).
    act(() => {
      const over = new MouseEvent("pointerover", { bubbles: true });
      Object.defineProperty(over, "pointerType", { value: "mouse" });
      dock?.dispatchEvent(over);
    });
    expect(dock?.dataset.mode).toBe("expanded");
    expect(dock?.dataset.sidebarAvoid).toBeUndefined();

    // Leaving returns to tucked mode with avoidance re-engaged while the right sidebar stays open.
    act(() => {
      const out = new MouseEvent("pointerout", { bubbles: true });
      Object.defineProperty(out, "pointerType", { value: "mouse" });
      dock?.dispatchEvent(out);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(dock?.dataset.mode).toBe("tucked");
    expect(dock?.dataset.sidebarAvoid).toBe("true");

    // Collapsing the right sidebar disables avoidance.
    act(() => rightSidebarExpanded.set(false));
    expect(dock?.dataset.sidebarAvoid).toBeUndefined();
  });

  it("does not engage avoidance when docked on the left edge", async () => {
    setQuotaOrbPosition({ edge: "left", xRatio: 0, yRatio: 0.46 });
    const rightSidebarExpanded = createSnapshotStore<boolean>(true);
    act(() => {
      root.render(
        createElement(QuotaFloatingOrb, {
          connection: {
            state: { getSnapshot: () => "connected", subscribe: () => () => undefined },
          },
          openSection: () => undefined,
          subscribeHarnessAccountsChanged: () => () => undefined,
          rightSidebarExpanded,
          t: (key: string) => key,
        } as unknown as ComponentProps<typeof QuotaFloatingOrb>),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INITIAL_FETCH_DELAY_MS);
      await settleFetch();
    });

    const dock = container.querySelector<HTMLDivElement>('[data-quota-orb="dock"]');
    expect(dock?.dataset.edge).toBe("left");
    expect(dock?.dataset.sidebarAvoid).toBeUndefined();
  });

  it("leaves only the 4px edge handle visible when recessing away from the right sidebar", () => {
    const cssText = readFileSync(
      resolve(__dirname, "../src/client/QuotaFloatingOrb.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//gu, "");
    // The dock keeps a 12px right gutter, so the capsule must travel 100% + 8px to leave
    // only its 4px left padding (the edge handle) inside the viewport.
    const avoidRule = cssText.match(
      /\.dock\[data-edge="right"\]\[data-sidebar-avoid="true"\]\[data-mode="tucked"\]\s+\.dockSurface\s*\{([^}]*)\}/u,
    );
    expect(avoidRule?.[1]).toMatch(/transform:\s*translateX\(calc\(100% \+ 8px\)\)/u);
    expect(cssText).toMatch(
      /\.dock\[data-edge="right"\]\[data-mode="tucked"\]\s*\{\s*padding:\s*0 12px 0 6px;/u,
    );
  });
});
