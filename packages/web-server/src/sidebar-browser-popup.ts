/**
 * Helpers for collaborative popup tab adoption, same-CDP screenshot capture (preventing
 * cross-session device metrics resets), and headless platform Passkey probe suppression.
 */

import type { BrowserContext, CDPSession, Page } from "playwright-core";
import type { SidebarBrowserOpenedTab } from "@codexhost/shared-contracts";
import type { SidebarBrowserTab } from "./sidebar-browser-tab.ts";

const FONTS_READY_TIMEOUT_MS = 1_500;
const POPUP_TRACK_SETTLE_TIMEOUT_MS = 2_000;
const ADOPTED_POPUP_SETTLE_TIMEOUT_MS = 2_000;

/** Wait briefly for a freshly adopted popup page to leave `about:blank` and reach DOMContentLoaded. */
export async function settleAdoptedPopupPage(page: Page): Promise<void> {
  if (page.url() === "about:blank" && !page.isClosed()) {
    await page
      .waitForURL((url) => url.href !== "about:blank", {
        waitUntil: "commit",
        timeout: ADOPTED_POPUP_SETTLE_TIMEOUT_MS,
      })
      .catch(() => undefined);
  }
  if (!page.isClosed()) {
    await page
      .waitForLoadState("domcontentloaded", { timeout: ADOPTED_POPUP_SETTLE_TIMEOUT_MS })
      .catch(() => undefined);
  }
}

/** True when a freshly adopted popup remained on `about:blank` with a ready document. */
export async function isSettledBlankPopupPage(page: Page): Promise<boolean> {
  if (page.isClosed() || page.url() !== "about:blank") return false;
  if (typeof page.evaluate !== "function") return true;
  try {
    const readyState = await page.evaluate(() => document.readyState);
    return readyState === "interactive" || readyState === "complete";
  } catch {
    return false;
  }
}

export interface AdoptPopupPageHooks {
  readonly attach: () => Promise<unknown>;
  readonly setLoading: (loading: boolean) => void;
  readonly observe: () => Promise<void>;
  readonly refreshAfterSettle: () => void;
  readonly onAttached?: () => void;
  readonly skipSettle?: boolean;
}

/** Attach an already-created popup or external page, notify listeners immediately, then observe. */
export async function adoptPopupPage(page: Page, hooks: AdoptPopupPageHooks): Promise<Page> {
  await hooks.attach();
  if (hooks.skipSettle) {
    if (!page.isClosed()) {
      await hooks.observe();
      hooks.onAttached?.();
      hooks.refreshAfterSettle();
    }
    return page;
  }
  let markedBlankLoading = false;
  if (!page.isClosed()) {
    if (page.url() === "about:blank") {
      markedBlankLoading = true;
      hooks.setLoading(true);
    } else await hooks.observe();
    hooks.onAttached?.();
  }
  await settleAdoptedPopupPage(page);
  if (!page.isClosed()) {
    if (markedBlankLoading && (await isSettledBlankPopupPage(page))) {
      hooks.setLoading(false);
    }
    await hooks.observe();
    hooks.refreshAfterSettle();
  }
  return page;
}

export interface AdoptedPopupTabEvent {
  readonly openerTabKey: string;
  readonly tabKey: string;
  readonly tab: SidebarBrowserTab;
  readonly ready: Promise<void>;
}

export interface PopupAdoptableBrowser {
  onPopupAdopted(listener: (event: AdoptedPopupTabEvent) => void): () => void;
  waitForPendingPopups(timeoutMs?: number): Promise<void>;
}

export interface AdoptedPopupTracker {
  finalize(timeoutMs?: number): Promise<SidebarBrowserOpenedTab[]>;
  dispose(): void;
}

/**
 * Track collaborative popup tabs opened from `openerTabKey` during a command batch so the
 * command result can report `openedTabs` without missing concurrent `context.on("page")` events.
 */
export function trackAdoptedPopups(
  browser: Partial<PopupAdoptableBrowser>,
  openerTabKey: string,
): AdoptedPopupTracker {
  if (typeof browser.onPopupAdopted !== "function") {
    return {
      finalize: async () => [],
      dispose: () => undefined,
    };
  }
  const captured: AdoptedPopupTabEvent[] = [];
  const seen = new Set<string>();
  const unsubscribe = browser.onPopupAdopted((event) => {
    if (event.openerTabKey !== openerTabKey || seen.has(event.tabKey)) return;
    seen.add(event.tabKey);
    captured.push(event);
  });
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };

  return {
    async finalize(timeoutMs = POPUP_TRACK_SETTLE_TIMEOUT_MS): Promise<SidebarBrowserOpenedTab[]> {
      try {
        if (typeof browser.waitForPendingPopups === "function") {
          await browser.waitForPendingPopups(Math.min(timeoutMs, 1_500));
        }
        if (captured.length === 0) return [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(captured.map((entry) => entry.ready)),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timeoutMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        const summaries: SidebarBrowserOpenedTab[] = [];
        for (const entry of captured) {
          const page = entry.tab.currentPage;
          if (page === undefined || page.isClosed()) continue;
          await entry.tab.refreshState().catch(() => undefined);
          const url = entry.tab.currentDisplayUrl() ?? entry.tab.toDisplayUrl(page.url());
          const title = entry.tab.currentTitle();
          summaries.push({ tabKey: entry.tabKey, url, title });
        }
        return summaries;
      } finally {
        dispose();
      }
    },
    dispose,
  };
}

const PASSKEY_SUPPRESSION_INIT_SCRIPT = `(() => {
  try {
    const pkc = globalThis.PublicKeyCredential;
    if (typeof pkc !== "function" && (typeof pkc !== "object" || pkc === null)) return;
    const returnFalse = function () { return Promise.resolve(false); };
    const override = function (prop) {
      try {
        Object.defineProperty(pkc, prop, {
          value: returnFalse,
          writable: true,
          configurable: true,
        });
      } catch {
        try {
          pkc[prop] = returnFalse;
        } catch {
          // Ignore read-only host definitions.
        }
      }
    };
    override("isUserVerifyingPlatformAuthenticatorAvailable");
    if ("isConditionalMediationAvailable" in pkc) {
      override("isConditionalMediationAvailable");
    }
  } catch {
    // Never interfere with non-WebAuthn page scripts.
  }
})();`;

/**
 * Suppress headless platform authenticator / conditional Passkey probes so login flows
 * (such as Google and GitHub) proceed directly to standard password/OTP steps instead of
 * stalling on an invisible headless Passkey modal.
 */
export async function installPasskeySuppressionScript(context: BrowserContext): Promise<void> {
  await context.addInitScript(PASSKEY_SUPPRESSION_INIT_SCRIPT);
}

async function waitForFontsReadyBounded(page: Page, signal?: AbortSignal): Promise<void> {
  if (page.isClosed() || signal?.aborted) return;
  const fontsReady = page
    .evaluate(() => document.fonts?.ready.then(() => undefined))
    .catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      fontsReady,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FONTS_READY_TIMEOUT_MS);
        onAbort = () => {
          resolve();
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function racePromiseWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Capture a PNG screenshot using the tab's own CDP session so Chromium preserves its active
 * `Emulation.setDeviceMetricsOverride` instead of resetting layout metrics via Playwright's
 * separate CDP session clip override.
 */
export async function captureTabScreenshotViaCdp(options: {
  readonly cdp: CDPSession | undefined;
  readonly page: Page;
  readonly fullPage: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly onFallbackReemulate?: (() => Promise<void>) | undefined;
}): Promise<Buffer> {
  const { cdp, page, fullPage, signal, onFallbackReemulate } = options;
  await waitForFontsReadyBounded(page, signal);
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  if (cdp !== undefined) {
    if (!fullPage) {
      const result = await racePromiseWithSignal(
        cdp.send("Page.captureScreenshot", { format: "png" }),
        signal,
      );
      return Buffer.from(result.data, "base64");
    }
    const metrics = await racePromiseWithSignal(cdp.send("Page.getLayoutMetrics"), signal);
    const width = Math.max(1, Math.ceil(metrics.cssContentSize.width));
    const height = Math.max(1, Math.ceil(metrics.cssContentSize.height));
    const result = await racePromiseWithSignal(
      cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 },
      }),
      signal,
    );
    return Buffer.from(result.data, "base64");
  }
  const png = await racePromiseWithSignal(page.screenshot({ type: "png", fullPage }), signal);
  await onFallbackReemulate?.().catch(() => undefined);
  return png;
}
