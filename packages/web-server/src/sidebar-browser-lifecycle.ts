import type { CDPSession, Page } from "playwright-core";

export const DEFAULT_HIDDEN_FREEZE_DELAY_MS = 5_000;

/** Wait at least two animation frames after layout/viewport changes before capturing screenshots. */
export async function waitForStableBrowserFrame(options: {
  readonly page: Page | undefined;
  readonly hasPendingDialog: boolean;
  readonly needsFrameStabilization: boolean;
  readonly clearFrameStabilization: () => void;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const { page, hasPendingDialog, needsFrameStabilization, clearFrameStabilization, signal } =
    options;
  if (page === undefined || page.isClosed() || signal?.aborted || hasPendingDialog) {
    return;
  }
  const waitRaf = page
    .evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
          });
        }),
    )
    .catch(() => undefined);
  await Promise.race([
    waitRaf,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1500);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }),
  ]);
  if (needsFrameStabilization && !signal?.aborted) {
    clearFrameStabilization();
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
}

export interface SidebarBrowserIdleLifecycleOptions {
  readonly delayMs?: number | undefined;
  readonly canFreeze: () => boolean;
  readonly getCdp: () => CDPSession | undefined;
}

/**
 * Freezes a hidden, idle Chromium page via CDP `Page.setWebLifecycleState` after a short grace
 * period and serializes resume transitions before viewer or Agent activity interacts with it.
 */
export class SidebarBrowserIdleLifecycle {
  private readonly delayMs: number;
  private frozen = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private updates = Promise.resolve();
  private resuming: Promise<void> | undefined;
  private generation = 0;

  constructor(private readonly options: SidebarBrowserIdleLifecycleOptions) {
    this.delayMs = Math.max(0, options.delayMs ?? DEFAULT_HIDDEN_FREEZE_DELAY_MS);
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  reset(): void {
    this.cancel();
    this.generation += 1;
    this.frozen = false;
    this.resuming = undefined;
  }

  schedule(): void {
    if (!this.options.canFreeze()) {
      this.cancel();
      return;
    }
    if (this.frozen || this.resuming !== undefined || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.freezeNow();
    }, this.delayMs);
    this.timer.unref?.();
  }

  private freezeNow(): Promise<void> {
    this.updates = this.updates.then(async () => {
      if (!this.options.canFreeze() || this.frozen || this.resuming !== undefined) return;
      const cdp = this.options.getCdp();
      if (cdp === undefined) return;
      this.frozen = true;
      await cdp.send("Page.setWebLifecycleState", { state: "frozen" }).catch(() => {
        if (this.options.getCdp() === cdp) this.frozen = false;
      });
    });
    return this.updates;
  }

  resume(): Promise<void> {
    this.cancel();
    if (this.resuming !== undefined) return this.resuming;
    if (!this.frozen) return Promise.resolve();
    const generation = this.generation;
    const resuming = this.updates
      .then(async () => {
        if (this.generation !== generation || !this.frozen) return;
        const cdp = this.options.getCdp();
        if (cdp === undefined) {
          if (this.generation === generation) this.frozen = false;
          return;
        }
        await cdp.send("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
        if (this.generation === generation) this.frozen = false;
      })
      .finally(() => {
        if (this.resuming === resuming) this.resuming = undefined;
      });
    this.resuming = resuming;
    this.updates = resuming;
    return resuming;
  }
}

export interface SidebarBrowserViewerFlight {
  readonly inFlight: readonly { readonly bytes: number; readonly via: "direct" | "socket" }[];
  readonly pending: unknown;
}

export function inFlightBytes(
  viewer: SidebarBrowserViewerFlight,
  via?: "socket" | "direct",
): number {
  return viewer.inFlight.reduce(
    (sum, frame) => sum + (via === undefined || frame.via === via ? frame.bytes : 0),
    0,
  );
}

export function hasSpareSlot(
  viewer: SidebarBrowserViewerFlight,
  bytes: number,
  maxInFlightBytes: number,
): boolean {
  return (
    viewer.inFlight.length === 1 && viewer.pending === undefined && 2 * bytes <= maxInFlightBytes
  );
}

/** First line of a browser error, e.g. `net::ERR_CONNECTION_REFUSED at http://…`. */
export function formatBrowserError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const network = /net::ERR_[A-Z_]+/u.exec(text);
  return network?.[0] ?? text.split("\n")[0] ?? text;
}
