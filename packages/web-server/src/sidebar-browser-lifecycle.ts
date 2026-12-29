import type { CDPSession, Page } from "playwright-core";
import type {
  JsonValue,
  SidebarBrowserDevicePreset,
  SidebarBrowserViewportMode,
} from "@codexhost/shared-contracts";

export interface ScreencastFrame {
  readonly data: string;
  readonly sessionId: number;
}
import type {
  SidebarBrowserClientMessage,
  SidebarBrowserControlState,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { SidebarBrowserViewport as Viewport } from "./sidebar-browser-cast.ts";
import type {
  BrowserHandbackResumePayload,
  UrlForwardMapping,
} from "./sidebar-browser-control-state.ts";
import type { SidebarBrowserDownloads } from "./sidebar-browser-downloads.ts";

export interface SidebarBrowserTabOptions {
  readonly artifactsDirectory?: string;
  readonly downloads?: SidebarBrowserDownloads;
  readonly collabTab?: boolean;
  readonly createdByAgent?: boolean;
  readonly boundThreadId?: string;
  readonly boundAgentLabel?: string;
  readonly originHostId?: string;
  readonly initialViewport?: Viewport;
  readonly initialDevicePreset?: SidebarBrowserDevicePreset;
  readonly initialViewportMode?: SidebarBrowserViewportMode;
  readonly initialForwardMapping?: UrlForwardMapping;
  readonly onCollabChange?: () => void;
  readonly onHandbackResume?: (payload: BrowserHandbackResumePayload) => Promise<void> | void;
  readonly onPageClosed?: () => void;
  readonly getDefaultUserAgent?: () => string | undefined;
  readonly thinkingHoldMs?: number;
  readonly hiddenFreezeDelayMs?: number;
  readonly externalPage?: boolean;
  readonly closeExternalPageOnClose?: boolean;
  readonly onControlStateChange?: (state: SidebarBrowserControlState) => void;
  readonly now?: () => number;
}

export const DEFAULT_HIDDEN_FREEZE_DELAY_MS = 5_000;

async function waitBounded(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      onAbort = () => resolve();
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      waitRaf,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
        onAbort = () => resolve();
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
  if (needsFrameStabilization && !signal?.aborted) {
    clearFrameStabilization();
    await waitBounded(40, signal);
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

export interface SidebarBrowserViewerInput {
  readonly heldKeys: Set<string>;
  readonly heldButtons: Set<"left" | "middle" | "right">;
}

/** Release keys and mouse buttons currently held by any viewer in the provided set. */
export async function releaseAllViewersHeldInput(
  page: Page | undefined,
  isCurrentPage: () => boolean,
  viewers: Iterable<SidebarBrowserViewerInput>,
): Promise<void> {
  if (page === undefined || page.isClosed() || !isCurrentPage()) return;
  const keys = new Set<string>();
  const buttons = new Set<"left" | "middle" | "right">();
  for (const viewer of viewers) {
    for (const key of viewer.heldKeys) keys.add(key);
    for (const button of viewer.heldButtons) buttons.add(button);
    viewer.heldKeys.clear();
    viewer.heldButtons.clear();
  }
  for (const key of keys) await page.keyboard.up(key).catch(() => undefined);
  for (const button of buttons) await page.mouse.up({ button }).catch(() => undefined);
}

export type SidebarBrowserHeldInputRelease =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "mouse"; readonly button: "left" | "middle" | "right" };

/** Match an incoming key/mouse release against input currently held by this viewer. */
export function matchHeldInputRelease(
  viewer: SidebarBrowserViewerInput,
  message: SidebarBrowserClientMessage,
): SidebarBrowserHeldInputRelease | null {
  if (message.type === "key" && message.action === "up" && viewer.heldKeys.has(message.key)) {
    return { kind: "key", key: message.key };
  }
  if (message.type === "mouse" && message.action === "up") {
    const button = message.button === "none" ? "left" : message.button;
    return viewer.heldButtons.has(button) ? { kind: "mouse", button } : null;
  }
  return null;
}

/** Release one held key or button for a viewer while driving, without moving the pointer. */
export async function releaseMatchingViewerInput(
  page: Page | undefined,
  isCurrentPage: () => boolean,
  viewer: SidebarBrowserViewerInput,
  viewers: readonly SidebarBrowserViewerInput[],
  release: SidebarBrowserHeldInputRelease,
): Promise<void> {
  if (page === undefined || page.isClosed() || !isCurrentPage()) return;
  if (release.kind === "key") {
    if (!viewer.heldKeys.delete(release.key)) return;
    if (!viewers.some((other) => other.heldKeys.has(release.key))) {
      await page.keyboard.up(release.key).catch(() => undefined);
    }
    return;
  }
  if (!viewer.heldButtons.delete(release.button)) return;
  if (!viewers.some((other) => other.heldButtons.has(release.button))) {
    await page.mouse.up({ button: release.button }).catch(() => undefined);
  }
}

/** Release a single viewer's held keys and mouse buttons not held by any remaining viewer. */
export async function releaseDisconnectedViewerInput(
  page: Page | undefined,
  isCurrentPage: () => boolean,
  viewer: SidebarBrowserViewerInput,
  remaining: readonly SidebarBrowserViewerInput[],
): Promise<void> {
  if (page === undefined || !isCurrentPage()) return;
  for (const key of viewer.heldKeys) {
    if (!remaining.some((other) => other.heldKeys.has(key))) {
      await page.keyboard.up(key).catch(() => undefined);
    }
  }
  for (const button of viewer.heldButtons) {
    if (!remaining.some((other) => other.heldButtons.has(button))) {
      await page.mouse.up({ button }).catch(() => undefined);
    }
  }
}

/** Coerce an arbitrary sandbox return value into a JSON-safe value. */
export function toSandboxJsonValue(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

/** Release keys and mouse buttons held by the Agent on takeover or handoff. */
export function releaseAgentHeldPageInput(
  page: Page | undefined,
  heldKeys: Set<string>,
  heldButtons: Set<"left" | "middle" | "right">,
): void {
  if (page === undefined || page.isClosed() || (heldKeys.size === 0 && heldButtons.size === 0)) {
    return;
  }
  const keys = [...heldKeys];
  const buttons = [...heldButtons];
  heldKeys.clear();
  heldButtons.clear();
  void (async () => {
    for (const key of keys) await page.keyboard.up(key).catch(() => undefined);
    for (const button of buttons) await page.mouse.up({ button }).catch(() => undefined);
  })();
}

/**
 * Playwright rejects registering the same binding name twice on one Page.
 * External Chrome pages survive local detach/close, so install the binding once per Page
 * and route callbacks to whichever `SidebarBrowserTab` currently owns that Page.
 */
const editableBindingRouters = new WeakMap<Page, { current?: (() => void) | undefined }>();

export async function attachEditableChangeBinding(
  page: Page,
  bindingName: string,
  onChange: () => void,
): Promise<() => void> {
  let router = editableBindingRouters.get(page);
  if (!router) {
    const nextRouter: { current?: (() => void) | undefined } = {};
    await page.exposeBinding(bindingName, () => {
      nextRouter.current?.();
    });
    editableBindingRouters.set(page, nextRouter);
    router = nextRouter;
  }
  const activeRouter = router;
  activeRouter.current = onChange;
  return () => {
    if (activeRouter.current === onChange) {
      activeRouter.current = undefined;
    }
  };
}
