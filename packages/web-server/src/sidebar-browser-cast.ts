import type { CDPSession } from "playwright-core";
import type {
  SidebarBrowserDevicePreset,
  SidebarBrowserViewportMode,
} from "@codexhost/shared-contracts";
import type { SidebarBrowserFrameFormat } from "@codexhost/shared-contracts/sidebar-browser";
import {
  SIDEBAR_MOTION_JPEG_QUALITY,
  SIDEBAR_MOTION_MAX_FPS,
  SidebarBrowserQualitySelection,
  type SidebarPictureMode,
} from "./sidebar-browser-quality.ts";

const COLLAB_AUTO_NARROW_THRESHOLD = 1000;
const COLLAB_AUTO_MIN_DESKTOP_WIDTH = 1280;
const COLLAB_AUTO_MIN_HEIGHT = 600;
const COLLAB_AUTO_MAX_HEIGHT = 2400;
export const DEFAULT_COLLAB_DESKTOP_VIEWPORT: SidebarBrowserViewport = { width: 1280, height: 800 };
export const PHONE_DEVICE_VIEWPORT: SidebarBrowserViewport = { width: 390, height: 844 };
const PHONE_DEVICE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

/** Resolve updated viewport mode, device preset, owner, and rounded dimensions for Agent runs. */
export function resolveAgentViewportUpdate(
  current: {
    readonly viewport: SidebarBrowserViewport;
    readonly devicePreset: SidebarBrowserDevicePreset;
    readonly viewportMode: SidebarBrowserViewportMode;
    readonly viewportOwner: "viewer" | "agent";
    readonly isCollabTab: boolean;
    readonly viewerViewport: SidebarBrowserViewport | undefined;
  },
  options: {
    readonly viewport?: SidebarBrowserViewport;
    readonly device?: SidebarBrowserDevicePreset;
    readonly viewportMode?: SidebarBrowserViewportMode;
  },
): {
  readonly viewport: SidebarBrowserViewport;
  readonly devicePreset: SidebarBrowserDevicePreset;
  readonly viewportMode: SidebarBrowserViewportMode;
  readonly viewportOwner: "viewer" | "agent";
  readonly needsUpdate: boolean;
} {
  let devicePreset = current.devicePreset;
  let viewportMode = current.viewportMode;
  let viewportOwner = current.viewportOwner;
  let nextViewport = current.viewport;

  if (options.device === "phone") {
    devicePreset = "phone";
    viewportMode = "fixed";
    viewportOwner = "agent";
    nextViewport = options.viewport ?? PHONE_DEVICE_VIEWPORT;
  } else if (options.viewportMode === "auto") {
    devicePreset = "desktop";
    viewportMode = "auto";
    viewportOwner = "viewer";
    nextViewport = current.viewerViewport
      ? current.isCollabTab
        ? computeCollabAutoViewport(current.viewerViewport)
        : current.viewerViewport
      : DEFAULT_COLLAB_DESKTOP_VIEWPORT;
  } else if (options.viewport !== undefined) {
    if (options.device === "desktop") devicePreset = "desktop";
    viewportMode = "fixed";
    viewportOwner = "agent";
    nextViewport = options.viewport;
  } else if (options.device === "desktop") {
    devicePreset = "desktop";
    viewportMode = "fixed";
    viewportOwner = "agent";
    nextViewport = DEFAULT_COLLAB_DESKTOP_VIEWPORT;
  } else if (options.viewportMode === "fixed") {
    viewportMode = "fixed";
    viewportOwner = "agent";
  } else if (
    current.isCollabTab &&
    viewportMode === "auto" &&
    devicePreset === "desktop" &&
    current.viewerViewport !== undefined
  ) {
    nextViewport = computeCollabAutoViewport(current.viewerViewport);
  }

  const width = Math.round(nextViewport.width);
  const height = Math.round(nextViewport.height);
  const sizeChanged = width !== current.viewport.width || height !== current.viewport.height;
  const deviceChanged = current.devicePreset !== devicePreset || options.device !== undefined;
  return {
    viewport: { width, height },
    devicePreset,
    viewportMode,
    viewportOwner,
    needsUpdate: sizeChanged || deviceChanged,
  };
}

/**
 * Compute collaborative desktop viewport that fills the sidebar container height without
 * squashing narrow sidebars into mobile layouts.
 */
export function computeCollabAutoViewport(
  viewerViewport: SidebarBrowserViewport,
): SidebarBrowserViewport {
  const viewerW = Math.max(1, Math.round(viewerViewport.width));
  const viewerH = Math.max(1, Math.round(viewerViewport.height));
  const logicalW =
    viewerW >= COLLAB_AUTO_NARROW_THRESHOLD
      ? viewerW
      : Math.max(viewerW, COLLAB_AUTO_MIN_DESKTOP_WIDTH);
  const rawH = Math.round((logicalW * viewerH) / viewerW);
  const logicalH = Math.min(COLLAB_AUTO_MAX_HEIGHT, Math.max(COLLAB_AUTO_MIN_HEIGHT, rawH));
  return { width: logicalW, height: logicalH };
}

/** Apply CDP device metrics, touch emulation, and UA overrides for desktop or phone presets. */
export async function applyTabDeviceEmulation(options: {
  readonly cdp: CDPSession;
  readonly viewport: SidebarBrowserViewport;
  readonly devicePreset: SidebarBrowserDevicePreset;
  readonly touchEmulationActive: boolean;
  readonly getDefaultUserAgent?: () => string | undefined;
}): Promise<boolean> {
  const { cdp, viewport, devicePreset, touchEmulationActive, getDefaultUserAgent } = options;
  const { width, height } = viewport;
  if (devicePreset === "phone") {
    await cdp
      .send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        // Keep 0 so screencast frames, Playwright hit-testing, and boundingBox share the host scale.
        deviceScaleFactor: 0,
        mobile: true,
        screenWidth: width,
        screenHeight: height,
      })
      .catch(() => undefined);
    await cdp
      .send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
      .catch(() => undefined);
    await cdp
      .send("Emulation.setUserAgentOverride", {
        userAgent: PHONE_DEVICE_USER_AGENT,
        platform: "iPhone",
      })
      .catch(() => undefined);
    return true;
  }
  await cdp
    .send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      // 0 keeps the browser's real scale, which screencast frames are rendered at.
      deviceScaleFactor: 0,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    })
    .catch(() => undefined);
  if (touchEmulationActive) {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => undefined);
    const desktopUa = getDefaultUserAgent?.();
    if (desktopUa) {
      await cdp
        .send("Emulation.setUserAgentOverride", { userAgent: desktopUa })
        .catch(() => undefined);
    }
  }
  return false;
}

/**
 * Acknowledgements are paced at full frame rate while the picture changes, and back off to at
 * most this gap while the page is static, so idle Chrome stops re-encoding identical frames.
 */
const IDLE_ACK_MAX_MS = 500;

/** Screencast limits; the browser is launched at deviceScale before per-cast downscaling. */
export interface SidebarBrowserQuality {
  readonly format: SidebarBrowserFrameFormat;
  readonly jpegQuality: number;
  readonly maxFps: number;
  readonly deviceScale: number;
  readonly maxPixels: number;
}

export const DEFAULT_SIDEBAR_BROWSER_QUALITY: SidebarBrowserQuality = {
  format: "png",
  jpegQuality: 85,
  maxFps: 60,
  deviceScale: 2,
  maxPixels: 3200,
};

export interface SidebarBrowserViewport {
  readonly width: number;
  readonly height: number;
}

/**
 * Compute the largest CSS display scale needed across visible viewers that reported a container
 * viewport, bounded to `(0, 1]`. Falls back to `1` when no visible viewer has reported dimensions.
 */
export function computeVisibleDisplayScale(
  logicalViewport: SidebarBrowserViewport,
  viewerViewports: Iterable<SidebarBrowserViewport | undefined>,
): number {
  const logicalW = Math.max(1, logicalViewport.width);
  const logicalH = Math.max(1, logicalViewport.height);
  let maxScale = 0;
  for (const viewer of viewerViewports) {
    if (viewer === undefined || viewer.width <= 0 || viewer.height <= 0) continue;
    const scale = Math.min(1, viewer.width / logicalW, viewer.height / logicalH);
    if (scale > maxScale) maxScale = scale;
  }
  return maxScale > 0 ? maxScale : 1;
}

export function computeCastDimensions(
  viewport: SidebarBrowserViewport,
  mode: SidebarPictureMode,
  quality: SidebarBrowserQuality,
  displayScale = 1,
): { readonly scale: number; readonly width: number; readonly height: number } {
  const clampedDisplayScale = Math.min(1, Math.max(0.1, displayScale));
  // Keep static full-quality frames at least 1x logical resolution so narrow sidebars stay crisp.
  const targetScale =
    mode === "full"
      ? Math.min(quality.deviceScale, Math.max(1, quality.deviceScale * clampedDisplayScale))
      : (mode === "reduced" ? 1 : quality.deviceScale) * clampedDisplayScale;
  const scale = Math.min(
    targetScale,
    quality.maxPixels / Math.max(1, viewport.width, viewport.height),
  );
  return {
    scale,
    width: Math.max(1, Math.round(viewport.width * scale)),
    height: Math.max(1, Math.round(viewport.height * scale)),
  };
}

export class SidebarBrowserCast {
  readonly format: SidebarBrowserFrameFormat;
  readonly width: number;
  readonly height: number;
  private readonly jpegQuality: number;
  private readonly interval: number;
  private lastAck = -Infinity;
  private nextAck = -Infinity;
  private lastSlot = -Infinity;
  private lastPicture: string | undefined;
  private lastDelivered: string | undefined;
  private idleSteps = 0;
  private readonly pendingAcks = new Set<{
    readonly sessionId: number;
    readonly current: () => boolean;
    timer?: ReturnType<typeof setTimeout>;
  }>();

  constructor(
    readonly cdp: CDPSession,
    readonly viewport: SidebarBrowserViewport,
    readonly mode: SidebarPictureMode,
    private readonly quality: SidebarBrowserQuality,
    displayScale = 1,
  ) {
    this.format = mode === "motion" ? "jpeg" : quality.format;
    this.jpegQuality = mode === "motion" ? SIDEBAR_MOTION_JPEG_QUALITY : quality.jpegQuality;
    const dimensions = computeCastDimensions(viewport, mode, quality, displayScale);
    this.width = dimensions.width;
    this.height = dimensions.height;
    this.interval =
      1000 /
      (mode === "motion" ? Math.min(quality.maxFps, SIDEBAR_MOTION_MAX_FPS) : quality.maxFps);
  }

  start(): Promise<boolean> {
    return this.cdp
      .send("Page.startScreencast", {
        format: this.format,
        quality: this.jpegQuality,
        maxWidth: this.width,
        maxHeight: this.height,
        everyNthFrame: 1,
      })
      .then(
        () => true,
        () => false,
      );
  }

  async stop(control: CDPSession): Promise<void> {
    for (const entry of this.pendingAcks) clearTimeout(entry.timer);
    this.pendingAcks.clear();
    await this.cdp.send("Page.stopScreencast").catch(() => undefined);
    if (this.cdp !== control) await this.cdp.detach().catch(() => undefined);
  }

  snapshot(control: CDPSession): Promise<{ data: string }> {
    // Never pass `clip.scale < 1` on the tab's control CDP session: if a navigation commits while
    // a scaled capture is in flight, Chromium can leave the new document permanently shrunk to the
    // top-left corner for all subsequent screencast frames. `Page.startScreencast` downscales safely.
    return control.send("Page.captureScreenshot", {
      format: this.format,
      ...(this.format === "jpeg" ? { quality: this.jpegQuality } : {}),
    });
  }

  sample(data: string, bytes: number, at: number, hasPending: () => boolean) {
    const pixels = this.width * this.height;
    const largePng =
      this.mode === "full" &&
      this.format === "png" &&
      SidebarBrowserQualitySelection.isMotionCandidate(bytes, pixels);
    const changed = data !== this.lastPicture;
    this.lastPicture = data;
    return {
      at,
      bytes,
      pixels,
      changed,
      replacedPending: largePng && changed && hasPending(),
    };
  }

  needsDelivery(data: string): boolean {
    return data !== this.lastDelivered;
  }

  markDelivered(data: string): void {
    this.lastDelivered = data;
  }

  allowPicture(now: number): boolean {
    if (this.mode !== "motion") return true;
    // Chrome may deliver several already-encoded frames together. Admit one per time slot,
    // including any explicitly requested snapshots.
    const slot = Math.floor(now / this.interval);
    if (slot <= this.lastSlot) return false;
    this.lastSlot = slot;
    return true;
  }

  /** Fresh input or motion ends idle pacing immediately and flushes any delayed ACK. */
  resetPace(): void {
    this.idleSteps = 0;
    this.nextAck = Math.min(this.nextAck, this.lastAck + this.interval);
    if (this.pendingAcks.size === 0) return;
    const pending = [...this.pendingAcks];
    this.pendingAcks.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      this.sendAck(entry.sessionId, entry.current);
    }
  }

  acknowledge(sessionId: number, now: number, current: () => boolean, changed = true): void {
    // Chrome re-captures and re-encodes after every acknowledgement, so a static page would keep
    // the encoder busy at full frame rate. Back off when consecutive frames are identical and
    // resume the base pace as soon as the picture changes again.
    // Every screencast frame shares the same sessionId within one startScreencast session, so
    // track each frame independently to avoid dropping ACKs and stalling frames_in_flight_.
    if (changed) this.idleSteps = 0;
    else this.idleSteps = Math.min(this.idleSteps + 1, 16);
    const gap = changed
      ? this.interval
      : Math.min(this.interval * 2 ** this.idleSteps, IDLE_ACK_MAX_MS);
    // Reserve separate ACK times in motion mode to pace Chrome's encodes, not just delivery.
    const due = Math.max(now, this.mode === "motion" ? this.nextAck : this.lastAck + gap);
    this.nextAck = due + gap;
    const entry: {
      readonly sessionId: number;
      readonly current: () => boolean;
      timer?: ReturnType<typeof setTimeout>;
    } = { sessionId, current };
    entry.timer = setTimeout(
      () => {
        if (!this.pendingAcks.delete(entry)) return;
        this.sendAck(sessionId, current);
      },
      Math.max(0, due - now),
    );
    this.pendingAcks.add(entry);
  }

  private sendAck(sessionId: number, current: () => boolean): void {
    if (!current()) return;
    this.lastAck = performance.now();
    void this.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
  }
}
