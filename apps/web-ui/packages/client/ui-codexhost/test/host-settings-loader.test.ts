import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOAD_PAGES_TIMEOUT_MS,
  loadHostSettings,
  scheduleHostSettingsMount,
  type WebSettingsPages,
} from "../src/client/HostSettingsSection.tsx";

interface FakeScriptElement {
  src: string;
  fetchPriority?: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  removed: boolean;
  setAttribute?(name: string, value: string): void;
  remove(): void;
}

function setupFakeDom() {
  const appended: FakeScriptElement[] = [];
  const win: Record<string, unknown> = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  const doc = {
    createElement(tag: string) {
      if (tag !== "script") throw new Error(`Unexpected tag ${tag}`);
      const el: FakeScriptElement = {
        src: "",
        onload: null,
        onerror: null,
        removed: false,
        remove() {
          this.removed = true;
        },
      };
      return el;
    },
    head: {
      append(el: FakeScriptElement) {
        appended.push(el);
      },
    },
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  return { appended, win };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HostSettingsSection page loader resilience", () => {
  it("reuses already-registered window.__codexhostWebSettingsV1 without injecting another script", async () => {
    const { appended, win } = setupFakeDom();
    const pages: WebSettingsPages = { mount: () => () => {} };
    win.__codexhostWebSettingsV1 = pages;

    const resolved = await loadHostSettings();
    expect(resolved).toBe(pages);
    expect(appended).toHaveLength(0);
  });

  it("times out a stalled codexhost-settings.js load and allows a subsequent retry to succeed", async () => {
    vi.useFakeTimers();
    const { appended, win } = setupFakeDom();

    const firstAttempt = loadHostSettings();
    const firstRejection = expect(firstAttempt).rejects.toThrow(/timed out/i);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.fetchPriority).toBe("high");

    await vi.advanceTimersByTimeAsync(LOAD_PAGES_TIMEOUT_MS);
    await firstRejection;
    expect(appended[0]!.removed).toBe(true);

    // Retry should inject a fresh script instead of returning the stalled promise.
    const pages: WebSettingsPages = { mount: () => () => {} };
    const secondAttempt = loadHostSettings();
    expect(appended).toHaveLength(2);
    win.__codexhostWebSettingsV1 = pages;
    appended[1]!.onload?.();
    await expect(secondAttempt).resolves.toBe(pages);
  });

  it("reports synchronous mount exceptions inside requestAnimationFrame instead of leaving loading stuck", async () => {
    const pages: WebSettingsPages = {
      mount: () => {
        throw new Error("Settings page connections is unavailable");
      },
    };
    const fakeHost = {} as HTMLElement;
    const onMounted = vi.fn();
    const onError = vi.fn();
    let queuedFrame: (() => void) | undefined;

    const dispose = scheduleHostSettingsMount({
      load: () => Promise.resolve(pages),
      getHost: () => fakeHost,
      mount: (loaded, host) =>
        loaded.mount("connections", host, { locale: "zh-CN", colorScheme: "light" }),
      onMounted,
      onError,
      scheduleFrame: (callback) => {
        queuedFrame = callback;
        return 1;
      },
      cancelFrame: () => {
        queuedFrame = undefined;
      },
    });

    await vi.waitFor(() => expect(queuedFrame).toBeDefined());
    queuedFrame?.();

    expect(onMounted).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith("Settings page connections is unavailable");
    dispose();
  });
});
