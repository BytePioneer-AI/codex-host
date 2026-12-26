/** Canvas presentation of a streamed tab, with input captured for the remote page. */
import {
  SIDEBAR_BROWSER_FRAME_HEADER_BYTES,
  type SidebarBrowserClientMessage,
  type SidebarBrowserFrameHeader,
  type SidebarBrowserMouseButton,
  type SidebarBrowserServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserStreamMetrics } from "../browser/BrowserFrame.ts";
import type { BrowserPresentation } from "../view/BrowserPresentation.ts";
import css from "./Remote.module.css";
import { TouchScroll } from "./TouchScroll.ts";

type ViewerMessage = Extract<
  SidebarBrowserClientMessage,
  { type: "viewport" | "visible" | "mouse" | "wheel" | "key" | "text" }
>;

const BUTTONS: readonly SidebarBrowserMouseButton[] = ["left", "middle", "right"];
const IS_MAC = /Mac|iPhone|iPad/u.test(navigator.platform);
/** The viewer's shortcut modifier; the CodexHost machine maps it to its own. */
const PRIMARY_KEY = IS_MAC ? "Meta" : "Control";
/** Minimum spare margin (px) before switching from flush fill to a centered device frame. */
const FRAMED_MARGIN_THRESHOLD_PX = 4;

export interface StreamCanvasLayout extends BrowserStreamMetrics {
  /** True when visible vertical or horizontal margin surrounds the canvas inside its container. */
  readonly framed: boolean;
}

/**
 * Compute proportional canvas size, centering offsets, and device-frame state for a remote frame.
 * Guarantees `offsetX`, `offsetY`, `displayWidth`, and `displayHeight` are exact integer CSS pixels
 * shared by both the positioned `<canvas>` element and overlay `streamMetrics`.
 */
export function computeStreamCanvasLayout(
  sourceWidth: number,
  sourceHeight: number,
  containerWidth: number,
  containerHeight: number,
): StreamCanvasLayout {
  const safeSourceWidth = Math.max(1, sourceWidth);
  const safeSourceHeight = Math.max(1, sourceHeight);
  const hasContainer = containerWidth > 0 && containerHeight > 0;
  const needsShrink =
    hasContainer &&
    (safeSourceWidth > containerWidth + 1 || safeSourceHeight > containerHeight + 1);
  const scale = needsShrink
    ? Math.min(1, containerWidth / safeSourceWidth, containerHeight / safeSourceHeight)
    : 1;
  const displayWidth = Math.max(1, Math.round(safeSourceWidth * scale));
  const displayHeight = Math.max(1, Math.round(safeSourceHeight * scale));
  const framed =
    hasContainer &&
    (displayHeight < containerHeight - FRAMED_MARGIN_THRESHOLD_PX ||
      displayWidth < containerWidth - FRAMED_MARGIN_THRESHOLD_PX);
  const offsetX =
    hasContainer && containerWidth > displayWidth
      ? Math.round((containerWidth - displayWidth) / 2)
      : 0;
  const offsetY =
    framed && containerHeight > displayHeight
      ? Math.round((containerHeight - displayHeight) / 2)
      : 0;
  return {
    scale,
    displayWidth,
    displayHeight,
    sourceWidth: safeSourceWidth,
    sourceHeight: safeSourceHeight,
    offsetX,
    offsetY,
    framed,
  };
}

export interface NativeIframeSpec {
  readonly localUrl: string;
  readonly title: string;
  readonly reloadNonce: number;
  readonly onLoad: () => void;
  readonly onError: () => void;
}

export interface RemotePresentationCallbacks {
  /** Fired on direct user input (pointer press, wheel, keyboard, text — never hover/mousemove). */
  readonly onUserInteract?: (reason: "pointer_input" | "keyboard_input", isTouch: boolean) => void;
  /** Fired when the displayed canvas geometry or proportional shrink scale changes. */
  readonly onStreamMetrics?: (metrics: BrowserStreamMetrics | undefined) => void;
}

/** Owns the canvas (stream mode) or native iframe (local port-forward mode); the frame owns the connection. */
export class RemotePresentation implements BrowserPresentation {
  private mountedHost: HTMLElement | undefined;
  private rootElement: HTMLElement | undefined;
  private streamCleanup: (() => void) | undefined;
  private iframeElement: HTMLIFrameElement | undefined;
  private nativeIframe: NativeIframeSpec | undefined;
  private canvas: HTMLCanvasElement | undefined;
  private picture: SidebarBrowserFrameHeader | undefined;
  private lastMetrics: BrowserStreamMetrics | undefined;
  private viewportMessage: Extract<ViewerMessage, { type: "viewport" }> | undefined;
  private visibleValue = false;
  private releasedWhileHidden = false;
  private readonly heldKeys = new Set<string>();
  private editables: Extract<SidebarBrowserServerMessage, { type: "editable" }> | undefined;

  /**
   * @param send - forwards viewer state and input to the connection.
   * @param inputLabel - accessible name of the keyboard focus target.
   * @param callbacks - optional user-interaction and proportional-scale hooks.
   */
  constructor(
    private readonly send: (message: ViewerMessage) => void,
    private readonly inputLabel: string,
    private readonly callbacks?: RemotePresentationCallbacks,
  ) {}

  /** Latest viewport and visibility, replayed when the connection reopens. */
  get current(): readonly ViewerMessage[] {
    return [
      ...(this.viewportMessage === undefined ? [] : [this.viewportMessage]),
      { type: "visible", visible: this.visibleValue },
    ];
  }

  mount(viewportId: string): () => void {
    const host = document.getElementById(viewportId);
    if (host === null) throw new Error("remote presentation: viewport is not mounted");
    this.mountedHost = host;
    if (this.nativeIframe !== undefined) {
      this.mountIframe(host, this.nativeIframe);
    } else {
      this.streamCleanup = this.mountStream(host);
    }
    return () => {
      if (this.mountedHost !== host) return;
      this.mountedHost = undefined;
      this.teardownIframe();
      this.teardownStream();
    };
  }

  /** Switch between native local-forwarded iframe rendering and canvas stream rendering. */
  setNativeIframe(spec: NativeIframeSpec | undefined): void {
    this.nativeIframe = spec;
    const host = this.mountedHost;
    if (host === undefined) return;
    if (spec !== undefined) {
      this.mountIframe(host, spec);
      return;
    }
    this.teardownIframe();
    if (this.streamCleanup === undefined) {
      this.streamCleanup = this.mountStream(host);
    }
  }

  private teardownStream(): void {
    const cleanup = this.streamCleanup;
    this.streamCleanup = undefined;
    cleanup?.();
  }

  private teardownIframe(): void {
    const iframe = this.iframeElement;
    this.iframeElement = undefined;
    iframe?.remove();
  }

  private mountIframe(host: HTMLElement, spec: NativeIframeSpec): void {
    this.teardownStream();
    this.teardownIframe();
    const iframe = document.createElement("iframe");
    iframe.className = css.iframe as string;
    iframe.dataset.sidebarBrowserFrame = "forwarded";
    iframe.title = spec.title;
    iframe.allow = "clipboard-read; clipboard-write";
    iframe.addEventListener(
      "load",
      () => {
        if (this.iframeElement === iframe) spec.onLoad();
      },
      { once: true },
    );
    iframe.addEventListener(
      "error",
      () => {
        if (this.iframeElement === iframe) spec.onError();
      },
      { once: true },
    );
    iframe.src = spec.localUrl;
    this.iframeElement = iframe;
    host.append(iframe);
  }

  private mountStream(host: HTMLElement): () => void {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const root = document.createElement("div");
    root.className = css.root as string;
    const canvas = document.createElement("canvas");
    canvas.className = css.canvas as string;
    canvas.dataset.sidebarBrowserFrame = "remote";
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", this.inputLabel);
    const input = document.createElement("textarea");
    input.className = css.input as string;
    input.setAttribute("aria-label", this.inputLabel);
    input.autocapitalize = "off";
    input.spellcheck = false;
    root.append(canvas, input);
    host.append(root);
    this.rootElement = root;
    this.canvas = canvas;
    this.picture = undefined;
    this.releasedWhileHidden = false;
    this.publishMetrics(undefined);

    const measure = (): void => {
      if (this.canvas !== canvas) return;
      const bounds = root.getBoundingClientRect();
      const width = Math.round(bounds.width);
      const height = Math.round(bounds.height);
      if (width > 0 && height > 0) {
        const previous = this.viewportMessage;
        if (previous?.width !== width || previous.height !== height) {
          this.viewportMessage = { type: "viewport", width, height };
          this.send(this.viewportMessage);
        }
      }
      this.applyCanvasLayout();
      this.setVisible(
        width > 0 &&
          height > 0 &&
          document.visibilityState === "visible" &&
          root.closest("[inert]") === null,
      );
    };
    let pendingMeasure: ReturnType<typeof setTimeout> | undefined;
    const scheduleMeasure = (): void => {
      clearTimeout(pendingMeasure);
      pendingMeasure = setTimeout(measure, 80);
    };
    const resize = new ResizeObserver(scheduleMeasure);
    resize.observe(root);
    // Inert tab sections mark a collapsed dock immediately, even while it still
    // has its full size and is sliding out. Floating tabs can remain visible.
    const visibility = new MutationObserver(measure);
    for (let ancestor = root.parentElement; ancestor !== null; ancestor = ancestor.parentElement)
      visibility.observe(ancestor, { attributeFilter: ["inert"] });
    window.addEventListener("resize", scheduleMeasure, { signal });
    document.addEventListener("visibilitychange", measure, { signal });
    const releaseCanvasBackingStore = (): void => {
      if (canvas.width !== 0) canvas.width = 0;
      if (canvas.height !== 0) canvas.height = 0;
      if (this.canvas === canvas) {
        this.picture = undefined;
        this.publishMetrics(undefined);
      }
    };
    const onSustainedHidden = (): void => {
      if (this.canvas !== canvas) return;
      if (!this.visibleValue || document.visibilityState !== "visible") {
        this.releasedWhileHidden = true;
        releaseCanvasBackingStore();
      }
    };
    window.addEventListener("codexhost:window-hidden-sustained", onSustainedHidden, { signal });
    measure();

    this.captureInput(root, canvas, input, signal);
    return () => {
      lifetime.abort();
      resize.disconnect();
      visibility.disconnect();
      clearTimeout(pendingMeasure);
      this.releaseKeys();
      releaseCanvasBackingStore();
      root.remove();
      if (this.rootElement === root) this.rootElement = undefined;
      if (this.canvas === canvas) {
        this.canvas = undefined;
        this.publishMetrics(undefined);
        this.setVisible(false);
      }
    };
  }

  /**
   * Draw one frame at its physical resolution, sized to its CSS viewport.
   * @param frame - header and encoded image.
   * @param header - decoded frame header.
   * @param current - whether the frame still belongs to the active connection.
   */
  async draw(
    frame: ArrayBuffer,
    header: SidebarBrowserFrameHeader,
    current: () => boolean,
  ): Promise<void> {
    const canvas = this.canvas;
    if (canvas === undefined) return;
    const image = await createImageBitmap(
      new Blob([frame.slice(SIDEBAR_BROWSER_FRAME_HEADER_BYTES)], {
        type: header.format === "png" ? "image/png" : "image/jpeg",
      }),
    );
    try {
      if (!current() || this.canvas !== canvas || this.releasedWhileHidden) return;
      if (canvas.width !== image.width) canvas.width = image.width;
      if (canvas.height !== image.height) canvas.height = image.height;
      canvas.getContext("2d")?.drawImage(image, 0, 0);
      this.picture = header;
      this.applyCanvasLayout();
    } finally {
      image.close();
    }
  }

  setEditables(editables: typeof this.editables): void {
    this.editables = editables;
    // A reconnect must paint a picture before using the new connection's hit areas.
    if (editables === undefined) {
      this.picture = undefined;
      this.publishMetrics(undefined);
    }
  }

  /** Forget the canvas and any native iframe; the frame closes the connection. */
  dispose(): void {
    this.nativeIframe = undefined;
    this.mountedHost = undefined;
    this.rootElement = undefined;
    this.teardownIframe();
    this.teardownStream();
    this.canvas = undefined;
    this.releasedWhileHidden = false;
    this.publishMetrics(undefined);
    this.setVisible(false);
  }

  private applyCanvasLayout(): void {
    const canvas = this.canvas;
    const header = this.picture;
    if (canvas === undefined || header === undefined) return;
    const hostBounds = this.rootElement?.getBoundingClientRect();
    const hostWidth = hostBounds?.width ?? 0;
    const hostHeight = hostBounds?.height ?? 0;
    const layout = computeStreamCanvasLayout(header.width, header.height, hostWidth, hostHeight);
    canvas.style.width = `${String(layout.displayWidth)}px`;
    canvas.style.height = `${String(layout.displayHeight)}px`;
    canvas.style.left = `${String(layout.offsetX)}px`;
    canvas.style.top = `${String(layout.offsetY)}px`;
    if (layout.framed) {
      canvas.dataset.framed = "true";
    } else {
      delete canvas.dataset.framed;
    }
    this.publishMetrics({
      scale: layout.scale,
      displayWidth: layout.displayWidth,
      displayHeight: layout.displayHeight,
      sourceWidth: layout.sourceWidth,
      sourceHeight: layout.sourceHeight,
      offsetX: layout.offsetX,
      offsetY: layout.offsetY,
    });
  }

  private publishMetrics(next: BrowserStreamMetrics | undefined): void {
    const prev = this.lastMetrics;
    if (prev === undefined && next === undefined) return;
    if (
      prev !== undefined &&
      next !== undefined &&
      Math.abs(prev.scale - next.scale) < 0.005 &&
      prev.displayWidth === next.displayWidth &&
      prev.displayHeight === next.displayHeight &&
      prev.sourceWidth === next.sourceWidth &&
      prev.sourceHeight === next.sourceHeight &&
      prev.offsetX === next.offsetX &&
      prev.offsetY === next.offsetY
    ) {
      return;
    }
    this.lastMetrics = next;
    this.callbacks?.onStreamMetrics?.(next);
  }

  private setVisible(visible: boolean): void {
    if (visible) this.releasedWhileHidden = false;
    if (visible === this.visibleValue) return;
    this.visibleValue = visible;
    this.send({ type: "visible", visible });
  }

  private point(event: MouseEvent): { x: number; y: number } {
    const canvas = this.canvas;
    const size = this.picture;
    if (canvas === undefined || size === undefined) return { x: event.offsetX, y: event.offsetY };
    const bounds = canvas.getBoundingClientRect();
    const borderLeft = canvas.clientLeft;
    const borderTop = canvas.clientTop;
    const contentWidth = canvas.clientWidth > 0 ? canvas.clientWidth : bounds.width || 1;
    const contentHeight = canvas.clientHeight > 0 ? canvas.clientHeight : bounds.height || 1;
    return {
      x: ((event.clientX - bounds.left - borderLeft) * size.width) / contentWidth,
      y: ((event.clientY - bounds.top - borderTop) * size.height) / contentHeight,
    };
  }

  private captureInput(
    root: HTMLElement,
    canvas: HTMLCanvasElement,
    input: HTMLTextAreaElement,
    signal: AbortSignal,
  ): void {
    const on = <K extends keyof HTMLElementEventMap>(
      target: HTMLElement,
      type: K,
      listener: (event: HTMLElementEventMap[K]) => void,
      passive = true,
    ): void => {
      target.addEventListener(type, listener, { signal, passive });
    };
    let touch: TouchScroll | undefined;
    let pointerType = "mouse";
    const focusAt = (event: MouseEvent): void => {
      const at = this.point(event);
      const editable =
        this.editables !== undefined &&
        this.editables.generation === this.picture?.generation &&
        this.editables.regions.some(
          (region) =>
            at.x >= region.x &&
            at.y >= region.y &&
            at.x < region.x + region.width &&
            at.y < region.y + region.height,
        );
      // Canvas focus accepts navigation keys without opening the viewer's virtual keyboard.
      // Editable focus must stay inside the user's gesture because iOS rejects async requests.
      (editable ? input : canvas).focus({ preventScroll: true });
    };

    // Mouse events carry the browser's native double/triple-click count; pointer events do not.
    for (const action of ["down", "up"] as const)
      on(
        canvas,
        `mouse${action}`,
        (event) => {
          event.preventDefault();
          // Some touch browsers still emit compatibility mouse events after a tap.
          if (pointerType !== "mouse") return;
          if (action === "down") {
            this.callbacks?.onUserInteract?.("pointer_input", false);
            focusAt(event);
          }
          this.send({
            type: "mouse",
            action,
            ...this.point(event),
            button: BUTTONS[event.button] ?? "left",
            clickCount: Math.min(3, Math.max(1, event.detail)),
          });
        },
        false,
      );
    on(
      canvas,
      "pointerdown",
      (event) => {
        pointerType = event.pointerType;
        if (event.pointerType === "mouse") {
          focusAt(event);
        } else {
          this.callbacks?.onUserInteract?.("pointer_input", true);
        }
        canvas.setPointerCapture(event.pointerId);
        if (event.pointerType !== "mouse") {
          // Touch taps are forwarded below; suppress their compatibility mouse events.
          event.preventDefault();
          touch = new TouchScroll(event.pointerId, this.point(event), event.clientX, event.clientY);
        }
      },
      false,
    );
    on(canvas, "pointermove", (event) => {
      if (event.pointerType === "mouse") {
        this.send({
          type: "mouse",
          action: "move",
          ...this.point(event),
          button: "none",
          clickCount: 0,
        });
        return;
      }
      if (touch?.id !== event.pointerId) return;
      const wheel = touch.move(event.clientX, event.clientY);
      if (wheel !== undefined) this.send(wheel);
    });
    on(canvas, "pointerup", (event) => {
      if (event.pointerType === "mouse" || touch?.id !== event.pointerId) return;
      const tapped = touch.tapped;
      touch = undefined;
      if (!tapped) return;
      const at = this.point(event);
      focusAt(event);
      for (const action of ["down", "up"] as const)
        this.send({ type: "mouse", action, ...at, button: "left", clickCount: 1 });
    });
    on(canvas, "pointercancel", () => {
      touch = undefined;
    });
    on(
      canvas,
      "wheel",
      (event) => {
        event.preventDefault();
        this.callbacks?.onUserInteract?.("pointer_input", false);
        const scale =
          event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? (this.picture?.height ?? 800)
              : 1;
        this.send({
          type: "wheel",
          ...this.point(event),
          deltaX: event.deltaX * scale,
          deltaY: event.deltaY * scale,
        });
      },
      false,
    );
    on(
      canvas,
      "contextmenu",
      (event) => {
        event.preventDefault();
      },
      false,
    );

    const remoteKey = (event: KeyboardEvent): string | undefined => {
      if (event.isComposing || event.key === "Process" || event.key === "Unidentified")
        return undefined;
      // Printable keys without a shortcut modifier arrive as text, which keeps IME and layouts.
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) return undefined;
      return event.key === PRIMARY_KEY ? "ControlOrMeta" : event.key;
    };
    on(
      root,
      "keydown",
      (event) => {
        const key = remoteKey(event);
        if (key === undefined) return;
        // The viewer's paste shortcut produces a paste event carrying its clipboard.
        if ((event.key === "v" || event.key === "V") && (IS_MAC ? event.metaKey : event.ctrlKey))
          return;
        event.preventDefault();
        this.callbacks?.onUserInteract?.("keyboard_input", false);
        this.heldKeys.add(key);
        this.send({ type: "key", action: "down", key, code: event.code });
      },
      false,
    );
    on(
      root,
      "keyup",
      (event) => {
        const key = remoteKey(event);
        if (key === undefined || !this.heldKeys.delete(key)) return;
        event.preventDefault();
        this.send({ type: "key", action: "up", key, code: event.code });
      },
      false,
    );
    const commit = (text: string): void => {
      input.value = "";
      if (text !== "") {
        this.callbacks?.onUserInteract?.("keyboard_input", false);
        this.send({ type: "text", text });
      }
    };
    on(input, "compositionend", (event) => {
      commit(event.data);
    });
    on(input, "input", (event) => {
      if (!(event as InputEvent).isComposing) commit(input.value);
    });
    on(
      input,
      "paste",
      (event) => {
        event.preventDefault();
        commit(event.clipboardData?.getData("text/plain") ?? "");
      },
      false,
    );
    for (const target of [canvas, input])
      on(target, "blur", () => {
        this.releaseKeys();
      });
  }

  /** Keys held when focus leaves would otherwise stay pressed in the remote page. */
  private releaseKeys(): void {
    for (const key of this.heldKeys) this.send({ type: "key", action: "up", key, code: "" });
    this.heldKeys.clear();
  }
}
