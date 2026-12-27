/**
 * Non-blocking best-effort action feedback and virtual-cursor target rect probing for
 * `sidebar-browser-sandbox`. Never blocks the main Playwright action path on `boundingBox` IPC.
 */

import type { Locator, Page } from "playwright-core";
import type {
  SidebarBrowserActionKind,
  SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts";

const SANDBOX_BOUNDING_BOX_PROBE_MS = 120;

export const SANDBOX_ACTION_FEEDBACK: Readonly<
  Record<string, { readonly kind: SidebarBrowserActionKind; readonly label: string }>
> = {
  click: { kind: "click", label: "Click element" },
  dblclick: { kind: "click", label: "Double-click element" },
  tap: { kind: "click", label: "Tap element" },
  hover: { kind: "hover", label: "Hover element" },
  fill: { kind: "fill", label: "Fill input" },
  clear: { kind: "fill", label: "Clear input" },
  type: { kind: "type", label: "Type text" },
  pressSequentially: { kind: "type", label: "Type text" },
  press: { kind: "press", label: "Press key" },
  check: { kind: "check", label: "Check option" },
  uncheck: { kind: "check", label: "Uncheck option" },
  setChecked: { kind: "check", label: "Toggle option" },
  selectOption: { kind: "select", label: "Select option" },
};

export type SandboxActionReporter = (
  kind: SidebarBrowserActionKind,
  text: string,
  targetRect?: SidebarBrowserTargetRect,
) => void;

type SandboxViewport = { readonly width: number; readonly height: number };

export interface SandboxActionFeedback {
  readonly report: SandboxActionReporter;
  readonly page: Page;
  readonly getViewport?: (() => SandboxViewport) | undefined;
  readonly shouldProbeRect?: (() => boolean) | undefined;
}

export interface PendingSandboxActionFeedback {
  readonly finish: () => void;
  readonly cancel: () => void;
}

const isValidViewport = (v: SandboxViewport | null | undefined): v is SandboxViewport =>
  v != null && Number.isFinite(v.width) && Number.isFinite(v.height) && v.width > 0 && v.height > 0;

function resolveSandboxViewport(feedback: SandboxActionFeedback): SandboxViewport {
  const current = feedback.getViewport?.();
  if (isValidViewport(current)) return current;
  const fallback =
    typeof feedback.page.viewportSize === "function" ? feedback.page.viewportSize() : null;
  return isValidViewport(fallback) ? fallback : { width: 1280, height: 800 };
}

function toSandboxTargetRect(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  feedback: SandboxActionFeedback,
): SidebarBrowserTargetRect | undefined {
  if (
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return undefined;
  }
  const { width: viewportWidth, height: viewportHeight } = resolveSandboxViewport(feedback);
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    viewportWidth,
    viewportHeight,
  };
}

export const pointToSandboxTargetRect = (
  x: unknown,
  y: unknown,
  feedback: SandboxActionFeedback,
): SidebarBrowserTargetRect | undefined =>
  typeof x === "number" && typeof y === "number"
    ? toSandboxTargetRect({ x, y, width: 1, height: 1 }, feedback)
    : undefined;

/**
 * Start a bounded, non-blocking `boundingBox` probe. Returns a cancel callback that stops the
 * deadline timer and suppresses late resolutions or rejections.
 */
export function probeSandboxLocatorRectAsync(
  locator: Locator,
  feedback: SandboxActionFeedback,
  signal: AbortSignal,
  onResolved: (rect?: SidebarBrowserTargetRect) => void,
): () => void {
  if (signal.aborted || typeof locator.boundingBox !== "function") {
    onResolved(undefined);
    return () => {};
  }
  let rawBox: Promise<Awaited<ReturnType<Locator["boundingBox"]>>>;
  try {
    rawBox = Promise.resolve(
      locator.boundingBox({ timeout: SANDBOX_BOUNDING_BOX_PROBE_MS, signal }),
    );
  } catch {
    onResolved(undefined);
    return () => {};
  }
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    signal.removeEventListener("abort", onAbort);
  };
  const settle = (rect?: SidebarBrowserTargetRect) => {
    if (done) return;
    done = true;
    stop();
    onResolved(rect);
  };
  const onAbort = () => {
    done = true;
    stop();
  };
  timer = setTimeout(() => settle(undefined), SANDBOX_BOUNDING_BOX_PROBE_MS);
  signal.addEventListener("abort", onAbort, { once: true });
  rawBox.then(
    (box) => settle(box && !signal.aborted ? toSandboxTargetRect(box, feedback) : undefined),
    () => settle(undefined),
  );
  return onAbort;
}

/**
 * Dispatch best-effort action feedback without blocking the main Playwright action.
 * Skips `boundingBox` IPC entirely when no observer wants target rects (`shouldProbeRect() === false`).
 */
export function startSandboxActionFeedback(
  locator: Locator | undefined,
  entry: { readonly kind: SidebarBrowserActionKind; readonly label: string },
  actionFeedback: SandboxActionFeedback,
  signal: AbortSignal,
  assertActive: () => void,
): PendingSandboxActionFeedback {
  let reported = false;
  const emit = (rect?: SidebarBrowserTargetRect) => {
    if (reported || signal.aborted) return;
    reported = true;
    try {
      assertActive();
    } catch {
      return;
    }
    actionFeedback.report(entry.kind, entry.label, rect);
  };
  if (locator === undefined || actionFeedback.shouldProbeRect?.() === false) {
    emit(undefined);
    return { finish: () => {}, cancel: () => {} };
  }
  const cancelProbe = probeSandboxLocatorRectAsync(locator, actionFeedback, signal, emit);
  return {
    finish: () => {
      cancelProbe();
      emit(undefined);
    },
    cancel: () => {
      reported = true;
      cancelProbe();
    },
  };
}
