// @vitest-environment jsdom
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

import { QuotaFloatingOrb } from "../src/client/QuotaFloatingOrb.tsx";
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
});
