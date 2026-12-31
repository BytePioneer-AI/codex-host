/** DOM slot observer synchronizing CSS bounds and overlay visibility to a Tauri child Webview. */
import { computeBrowserViewportFit, type BrowserResolvedViewport } from "../../browser-viewport.ts";
import type { BrowserPresentation } from "../view/BrowserPresentation.ts";
import type { CodexhostShellHost, TauriSidebarBrowserBounds } from "./bridge.ts";
import { isOccludedByOverlay, isSlotDisplayable } from "./overlay.ts";

export interface TauriPresentationEvents {
  readonly mounted: (bounds: TauriSidebarBrowserBounds) => void;
  readonly unmounted: () => void;
  readonly boundsChanged: (bounds: TauriSidebarBrowserBounds) => void;
}

const HIDDEN_BOUNDS: TauriSidebarBrowserBounds = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
};

function sameBounds(a: TauriSidebarBrowserBounds, b: TauriSidebarBrowserBounds): boolean {
  return (
    a.visible === b.visible &&
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5 &&
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight
  );
}

/**
 * Tracks the Sidebar browser viewport slot and reports exact CSS geometry and
 * visibility (accounting for `[inert]` folding, zoom changes, and covering overlays).
 */
export class TauriWebViewPresentation implements BrowserPresentation {
  private host: HTMLElement | undefined;
  private lastBounds: TauriSidebarBrowserBounds = HIDDEN_BOUNDS;
  private cleanup: (() => void) | undefined;
  private viewport: BrowserResolvedViewport = { kind: "adaptive" };
  private remeasure: (() => void) | undefined;

  constructor(private readonly events: TauriPresentationEvents) {}

  get currentBounds(): TauriSidebarBrowserBounds {
    return this.lastBounds;
  }

  /** Apply the fixed logical viewport rectangle or return to adaptive full-slot size. */
  setViewport(viewport: BrowserResolvedViewport): void {
    this.viewport = viewport;
    this.remeasure?.();
  }

  mount(viewportId: string): () => void {
    const host = document.getElementById(viewportId);
    if (host === null) throw new Error("Tauri presentation: content container is not mounted");
    this.teardown();
    this.host = host;
    host.dataset.sidebarBrowserFrame = "tauri-webview";

    const doc = host.ownerDocument;
    const win = doc.defaultView as (Window & CodexhostShellHost) | null;
    const lifetime = new AbortController();
    const { signal } = lifetime;

    let rafId: number | undefined;
    let microtaskScheduled = false;

    const boundsFor = (
      rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
      visible: boolean,
    ): TauriSidebarBrowserBounds => {
      const viewport = this.viewport;
      // The native child Webview bridge only accepts bounds, not a logical viewport/zoom pair.
      // Fixed mode therefore lays out the fitted display rectangle; when scaled, the child's CSS
      // viewport equals the display size (it matches the logical size only at 1:1).
      const fit =
        viewport.kind === "fixed"
          ? computeBrowserViewportFit(viewport.width, viewport.height, rect.width, rect.height)
          : undefined;
      return {
        x: rect.left + (fit?.offsetX ?? 0),
        y: rect.top + (fit?.offsetY ?? 0),
        width: fit?.displayWidth ?? rect.width,
        height: fit?.displayHeight ?? rect.height,
        visible,
        ...(win === null ? {} : { viewportWidth: win.innerWidth, viewportHeight: win.innerHeight }),
      };
    };

    const measure = (): void => {
      if (this.host !== host || signal.aborted) return;
      const rect = host.getBoundingClientRect();
      const displayable = isSlotDisplayable(host, doc);
      const visible =
        displayable && rect.width >= 1 && rect.height >= 1 && !isOccludedByOverlay(host, rect, doc);
      const next = boundsFor(rect, visible);
      if (sameBounds(this.lastBounds, next)) return;
      this.lastBounds = next;
      this.events.boundsChanged(next);
    };
    this.remeasure = measure;

    const scheduleMeasure = (): void => {
      if (this.host !== host || signal.aborted) return;
      if (win !== null && typeof win.requestAnimationFrame === "function") {
        if (rafId !== undefined) return;
        rafId = win.requestAnimationFrame(() => {
          rafId = undefined;
          measure();
        });
      } else if (!microtaskScheduled) {
        microtaskScheduled = true;
        queueMicrotask(() => {
          microtaskScheduled = false;
          measure();
        });
      }
    };

    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(scheduleMeasure) : undefined;
    resizeObserver?.observe(host);
    if (doc.documentElement !== null) {
      resizeObserver?.observe(doc.documentElement);
    }

    const ancestorObserver =
      typeof MutationObserver === "function" ? new MutationObserver(measure) : undefined;
    for (let ancestor = host.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
      ancestorObserver?.observe(ancestor, {
        attributes: true,
        attributeFilter: ["inert", "hidden", "style", "class"],
      });
    }

    const overlayObserver =
      typeof MutationObserver === "function" ? new MutationObserver(scheduleMeasure) : undefined;
    if (doc.body !== null) {
      overlayObserver?.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          "data-state",
          "open",
          "aria-modal",
          "role",
          "style",
          "class",
          "hidden",
          "data-menu-popup",
          "data-drop-overlay",
          "data-hover-card",
          "data-selection-actions",
          "data-preview-floating-chat",
          "data-download-tray",
          "data-dockkit-pointer",
        ],
      });
    }

    win?.addEventListener("resize", scheduleMeasure, { signal });
    win?.addEventListener("scroll", scheduleMeasure, { signal, capture: true, passive: true });
    win?.addEventListener("codexhost:window-hidden-change", measure, { signal });
    doc.addEventListener("visibilitychange", measure, { signal });
    const unsubscribeZoom = win?.__codexhostZoom?.subscribe?.(() => {
      scheduleMeasure();
    });

    // Compute initial bounds synchronously before notifying the frame.
    const initialRect = host.getBoundingClientRect();
    const initialVisible =
      isSlotDisplayable(host, doc) &&
      initialRect.width >= 1 &&
      initialRect.height >= 1 &&
      !isOccludedByOverlay(host, initialRect, doc);
    this.lastBounds = boundsFor(initialRect, initialVisible);
    this.events.mounted(this.lastBounds);

    const teardown = (): void => {
      lifetime.abort();
      if (rafId !== undefined && win !== null && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      resizeObserver?.disconnect();
      ancestorObserver?.disconnect();
      overlayObserver?.disconnect();
      unsubscribeZoom?.();
      if (this.remeasure === measure) this.remeasure = undefined;
      if (this.host === host) {
        this.host = undefined;
        this.lastBounds = HIDDEN_BOUNDS;
        this.events.boundsChanged(HIDDEN_BOUNDS);
        this.events.unmounted();
      }
    };
    this.cleanup = teardown;

    return () => {
      if (this.cleanup === teardown) {
        this.cleanup = undefined;
      }
      teardown();
    };
  }

  dispose(): void {
    this.teardown();
  }

  private teardown(): void {
    const cleanup = this.cleanup;
    this.cleanup = undefined;
    cleanup?.();
  }
}
