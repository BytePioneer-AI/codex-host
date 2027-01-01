/**
 * Scroll-position restoration controller for document preview scrollports.
 *
 * Handles four failure modes uniformly across PDF, Office, Image, Markdown, Code, and Text previews:
 * 1. Async content height growth after mount (e.g. PDF worker/pages, image onload, Mermaid/Markdown images).
 * 2. Display-none hide/show cycles on retained Session views where browsers zero scrollTop/scrollLeft.
 * 3. Transient zero-overflow collapses after settle (blocking zero overwrites and restoring upon regrowth).
 * 4. Renderer-supplied semantic scroll anchors (e.g. PDF page + intra-page offset ratio across mixed page sizes).
 *
 * Pure DOM-interface dependency so all transitions are unit-testable in Node without jsdom.
 */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { ResolvedScrollTarget } from "./view-persistence.ts";
import { flushDirtyViewWriters } from "./view-persistence.ts";

/** Maximum visible non-loading time (ms) a scrollport waits for async content growth to reach target. */
export const SCROLL_RESTORE_TIMEOUT_MS = 2_500;

const USER_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/** Minimal scrollport element contract observed by the controller. */
export interface ScrollportLike {
  scrollTop: number;
  scrollLeft: number;
  readonly scrollHeight: number;
  readonly scrollWidth: number;
  readonly clientHeight: number;
  readonly clientWidth: number;
  readonly children?: ArrayLike<Element> | undefined;
  addEventListener?(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ): void;
  removeEventListener?(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: EventListenerOptions | boolean,
  ): void;
}

/** Minimal ResizeObserver contract for dependency injection in tests. */
export interface ResizeObserverLike {
  observe(target: Element): void;
  unobserve?(target: Element): void;
  disconnect(): void;
}

/** Minimal MutationObserver contract for tracking direct content-child replacements. */
export interface MutationObserverLike {
  observe(target: Node, options?: MutationObserverInit): void;
  disconnect(): void;
}

/** Dynamic scroll target override provided by a semantic renderer (such as PDF page anchoring). */
export interface ResolvedScrollOverride {
  readonly top: number;
  readonly left?: number;
  /** True while the resolved pixel coordinate is still based on unmeasured placeholder geometry. */
  readonly provisional?: boolean;
}

export type ScrollTargetResolver = (
  node: ScrollportLike,
  fallback: ResolvedScrollTarget,
) => ResolvedScrollOverride | undefined;

const scrollTargetResolvers = new WeakMap<ScrollportLike, ScrollTargetResolver>();
const controllerByScrollport = new WeakMap<ScrollportLike, ScrollRestoreController>();

/** Attach or detach a renderer-specific scroll target resolver on `node` (WeakMap-backed, leak-free). */
export function registerScrollTargetResolver(
  node: ScrollportLike | null,
  resolver: ScrollTargetResolver | null,
): void {
  if (node === null) return;
  if (resolver === null) scrollTargetResolvers.delete(node);
  else scrollTargetResolvers.set(node, resolver);
}

/** True while `node`'s attached restoration controller is actively restoring a saved position. */
export function isScrollportRestoring(node: ScrollportLike | null): boolean {
  if (node === null) return false;
  return controllerByScrollport.get(node)?.isRestoring() ?? false;
}

/** Notify `node`'s restoration controller that semantic page geometry updated (e.g. target PDF page sized). */
export function notifyScrollportLayoutChange(node: ScrollportLike | null): void {
  if (node === null) return;
  controllerByScrollport.get(node)?.notifyLayoutChange();
}

export interface ScrollRestoreControllerOptions {
  readonly timeoutMs?: number;
  readonly onShortContent?: () => void;
  readonly onRestoreSettled?: (position: ResolvedScrollTarget) => void;
  /** Return `false` to block automatic restore (e.g. editing, changes diff, or pending line navigation). */
  readonly canAutoRestore?: () => boolean;
  /** Return `true` while paged content loading is actively in flight so timeout pauses cleanly. */
  readonly isContentLoading?: () => boolean;
  readonly createResizeObserver?: (callback: () => void) => ResizeObserverLike | undefined;
  readonly createMutationObserver?: (callback: () => void) => MutationObserverLike | undefined;
}

function defaultCreateResizeObserver(callback: () => void): ResizeObserverLike | undefined {
  if (typeof ResizeObserver === "undefined") return undefined;
  return new ResizeObserver(() => callback());
}

function defaultCreateMutationObserver(callback: () => void): MutationObserverLike | undefined {
  if (typeof MutationObserver === "undefined") return undefined;
  return new MutationObserver(() => callback());
}

function isHiddenBox(node: ScrollportLike): boolean {
  return node.clientWidth <= 0 || node.clientHeight <= 0;
}

function hasPositiveTarget(target: ResolvedScrollTarget): boolean {
  return target.top > 0 || target.left > 0;
}

export interface CancelRestoreOptions {
  /** Keep the previously stored target intact (e.g. switching to edit/diff or changing document). */
  readonly preserveStored?: boolean;
}

export interface ScrollRestoreController {
  /** Update the latest persisted scroll target without triggering an active restore loop. */
  syncStoredTarget(target: ResolvedScrollTarget): void;
  /** Bind a new scrollport (or `null` on detach) and arm restoration if needed. */
  attach(node: ScrollportLike | null, options?: { readonly allowRestore?: boolean }): void;
  /** Explicitly arm a restoration on the currently attached scrollport. */
  requestRestore(target?: ResolvedScrollTarget): void;
  /** Cancel any in-progress restoration (e.g. before programmatic line/TOC/Find jump). */
  cancelRestore(options?: CancelRestoreOptions): void;
  /** Re-attempt an already active restoration after async paged content progresses. */
  notifyContentProgress(): void;
  /** Re-attempt an already active restoration after semantic layout geometry updates. */
  notifyLayoutChange(): void;
  /** True while actively restoring or waiting for content height / visibility. */
  isRestoring(): boolean;
  /**
   * Resolve a genuine scroll position to persist from a scroll event on `node`,
   * or `null` when the event is transient (restoring, hidden via display:none, or collapsed).
   */
  resolveScrollRecord(node: ScrollportLike): ResolvedScrollTarget | null;
  /** Record a genuine scroll position into the controller's in-memory target. */
  noteRecordedScroll(position: ResolvedScrollTarget): void;
  /** Tear down observers, listeners, and timers. */
  dispose(): void;
}

/**
 * Create one scroll-restoration controller for a preview body instance.
 */
export function createScrollRestoreController(
  options: ScrollRestoreControllerOptions = {},
): ScrollRestoreController {
  const timeoutMs = options.timeoutMs ?? SCROLL_RESTORE_TIMEOUT_MS;
  const canAutoRestore = options.canAutoRestore ?? (() => true);
  const isContentLoading = options.isContentLoading ?? (() => false);
  const createResizeObserver = options.createResizeObserver ?? defaultCreateResizeObserver;
  const createMutationObserver = options.createMutationObserver ?? defaultCreateMutationObserver;

  let node: ScrollportLike | null = null;
  let storedTarget: ResolvedScrollTarget = { top: 0, left: 0 };
  let pendingTarget: ResolvedScrollTarget | null = null;
  let hidden = false;
  let collapsed = false;
  let restoring = false;
  let deadlineAt: number | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let resizeObserver: ResizeObserverLike | undefined;
  let mutationObserver: MutationObserverLike | undefined;
  let observedChildren = new Set<Element>();

  const clearSettleTimer = (resetDeadline = false): void => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
    if (resetDeadline) deadlineAt = undefined;
  };

  const stopRestore = (): void => {
    restoring = false;
    pendingTarget = null;
    clearSettleTimer(true);
  };

  const resolveEffectiveTarget = (
    targetNode: ScrollportLike,
    fallback: ResolvedScrollTarget,
  ): { readonly top: number; readonly left: number; readonly provisional: boolean } => {
    const resolver = scrollTargetResolvers.get(targetNode);
    const override = resolver?.(targetNode, fallback);
    if (override !== undefined) {
      return {
        top: Math.max(0, override.top),
        left: Math.max(0, override.left ?? fallback.left),
        provisional: override.provisional === true,
      };
    }
    return {
      top: Math.max(0, fallback.top),
      left: Math.max(0, fallback.left),
      provisional: false,
    };
  };

  const armSettleTimer = (): void => {
    if (timeoutMs <= 0) return;
    if (isContentLoading()) {
      clearSettleTimer(true);
      return;
    }
    const now = Date.now();
    deadlineAt ??= now + timeoutMs;
    const remaining = Math.max(0, deadlineAt - now);
    if (remaining === 0) {
      stopRestore();
      return;
    }
    if (settleTimer !== undefined) return;
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      if (!restoring || node === null || isHiddenBox(node)) return;
      if (isContentLoading()) {
        deadlineAt = undefined;
        return;
      }
      stopRestore();
    }, remaining);
    (settleTimer as { unref?: () => void }).unref?.();
  };

  const tryApply = (): void => {
    if (!restoring || node === null) return;
    if (isHiddenBox(node)) {
      hidden = true;
      clearSettleTimer(true);
      return;
    }
    hidden = false;
    collapsed = false;
    const effective = resolveEffectiveTarget(node, pendingTarget ?? storedTarget);
    if (!hasPositiveTarget(effective)) {
      stopRestore();
      return;
    }
    const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
    const maxLeft = Math.max(0, node.scrollWidth - node.clientWidth);
    const clampedTop = Math.min(effective.top, maxTop);
    const clampedLeft = Math.min(effective.left, maxLeft);

    if (effective.top > 0 && Math.abs(node.scrollTop - clampedTop) >= 1) {
      node.scrollTop = clampedTop;
    }
    if (effective.left > 0 && Math.abs(node.scrollLeft - clampedLeft) >= 1) {
      node.scrollLeft = clampedLeft;
    }

    const topSatisfied =
      effective.top <= 0 ||
      (maxTop >= effective.top - 1 && Math.abs(node.scrollTop - effective.top) <= 2);
    const leftSatisfied =
      effective.left <= 0 ||
      (maxLeft >= effective.left - 1 && Math.abs(node.scrollLeft - effective.left) <= 2);

    if (!effective.provisional && topSatisfied && leftSatisfied) {
      const landed = { top: node.scrollTop, left: node.scrollLeft };
      storedTarget = landed;
      stopRestore();
      options.onRestoreSettled?.(landed);
      return;
    }
    if (effective.top > 0 && maxTop < effective.top - 1) {
      options.onShortContent?.();
    }
    armSettleTimer();
  };

  const syncObservedChildren = (): void => {
    if (node === null || resizeObserver === undefined) return;
    const nextChildren = new Set<Element>();
    const list = node.children;
    if (list !== undefined) {
      for (let i = 0; i < list.length; i += 1) {
        const child = list[i];
        if (child !== undefined) nextChildren.add(child);
      }
    }
    for (const prev of observedChildren) {
      if (!nextChildren.has(prev)) {
        resizeObserver.unobserve?.(prev);
      }
    }
    for (const next of nextChildren) {
      if (!observedChildren.has(next)) {
        resizeObserver.observe(next);
      }
    }
    observedChildren = nextChildren;
  };

  const armRestore = (target: ResolvedScrollTarget): void => {
    if (node === null) return;
    const effective = resolveEffectiveTarget(node, target);
    if (!hasPositiveTarget(effective)) {
      stopRestore();
      return;
    }
    pendingTarget = target;
    collapsed = false;
    restoring = true;
    clearSettleTimer(true);
    tryApply();
  };

  const handleResize = (): void => {
    if (node === null) return;
    if (isHiddenBox(node)) {
      hidden = true;
      clearSettleTimer(true);
      return;
    }
    if (hidden) {
      hidden = false;
      collapsed = false;
      if (canAutoRestore()) {
        const effective = resolveEffectiveTarget(node, storedTarget);
        if (hasPositiveTarget(effective)) {
          pendingTarget = storedTarget;
          restoring = true;
          clearSettleTimer(true);
        }
      }
    } else if (!restoring && canAutoRestore()) {
      const effective = resolveEffectiveTarget(node, storedTarget);
      if (effective.top > 0 && node.scrollTop === 0 && node.scrollHeight <= node.clientHeight) {
        collapsed = true;
        clearSettleTimer(true);
        return;
      }
      if (collapsed && node.scrollHeight > node.clientHeight) {
        collapsed = false;
        if (hasPositiveTarget(effective)) {
          pendingTarget = storedTarget;
          restoring = true;
          clearSettleTimer(true);
        }
      }
    }
    if (restoring) {
      tryApply();
    }
  };

  const abandonPendingAtCurrent = (preserveStored: boolean): void => {
    if (
      (restoring || collapsed) &&
      !preserveStored &&
      node !== null &&
      !hidden &&
      !isHiddenBox(node)
    ) {
      storedTarget = { top: node.scrollTop, left: node.scrollLeft };
    }
    collapsed = false;
    stopRestore();
  };

  const handleUserIntent = (): void => {
    if (restoring || collapsed) abandonPendingAtCurrent(false);
  };

  const handleKeyDown: EventListener = (event) => {
    if (!restoring && !collapsed) return;
    const key = (event as KeyboardEvent).key;
    if (USER_SCROLL_KEYS.has(key)) abandonPendingAtCurrent(false);
  };

  const detachNode = (): void => {
    clearSettleTimer(true);
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    mutationObserver?.disconnect();
    mutationObserver = undefined;
    observedChildren.clear();
    if (node !== null) {
      if (controllerByScrollport.get(node) === controller) {
        controllerByScrollport.delete(node);
      }
      node.removeEventListener?.("wheel", handleUserIntent);
      node.removeEventListener?.("pointerdown", handleUserIntent);
      node.removeEventListener?.("touchstart", handleUserIntent);
      node.removeEventListener?.("keydown", handleKeyDown);
    }
    node = null;
    hidden = false;
    collapsed = false;
  };

  const controller: ScrollRestoreController = {
    syncStoredTarget(target) {
      storedTarget = target;
    },

    attach(nextNode, attachOptions) {
      if (nextNode === node) {
        if (nextNode !== null) syncObservedChildren();
        return;
      }
      detachNode();
      stopRestore();
      if (nextNode === null) return;
      node = nextNode;
      controllerByScrollport.set(nextNode, controller);
      hidden = isHiddenBox(nextNode);
      nextNode.addEventListener?.("wheel", handleUserIntent, { passive: true });
      nextNode.addEventListener?.("pointerdown", handleUserIntent, { passive: true });
      nextNode.addEventListener?.("touchstart", handleUserIntent, { passive: true });
      nextNode.addEventListener?.("keydown", handleKeyDown, { passive: true });
      resizeObserver = createResizeObserver(handleResize);
      if (resizeObserver !== undefined) {
        resizeObserver.observe(nextNode as unknown as Element);
        syncObservedChildren();
      }
      mutationObserver = createMutationObserver(() => {
        syncObservedChildren();
        handleResize();
      });
      if (mutationObserver !== undefined) {
        mutationObserver.observe(nextNode as unknown as Node, { childList: true });
      }
      if (attachOptions?.allowRestore !== false && canAutoRestore()) {
        const effective = resolveEffectiveTarget(nextNode, storedTarget);
        if (hasPositiveTarget(effective)) {
          if (hidden) {
            pendingTarget = storedTarget;
            restoring = true;
          } else {
            armRestore(storedTarget);
          }
        }
      }
    },

    requestRestore(target) {
      if (target !== undefined) storedTarget = target;
      if (node === null) return;
      syncObservedChildren();
      armRestore(storedTarget);
    },

    cancelRestore(cancelOptions) {
      abandonPendingAtCurrent(cancelOptions?.preserveStored === true);
    },

    notifyContentProgress() {
      if (!restoring || node === null) return;
      syncObservedChildren();
      tryApply();
    },

    notifyLayoutChange() {
      if (!restoring || node === null) return;
      tryApply();
    },

    isRestoring() {
      return restoring;
    },

    resolveScrollRecord(targetNode) {
      if (targetNode !== node) return null;
      if (hidden || isHiddenBox(targetNode)) return null;
      if (restoring) return null;
      const effective = resolveEffectiveTarget(targetNode, storedTarget);
      // Ignore browser-clamped 0 scroll events fired when content transiently collapses
      // (zero overflow) and arm recovery once content regrows.
      if (
        targetNode.scrollTop === 0 &&
        targetNode.scrollHeight <= targetNode.clientHeight &&
        effective.top > 0
      ) {
        if (canAutoRestore()) {
          collapsed = true;
          clearSettleTimer(true);
        }
        return null;
      }
      collapsed = false;
      return { top: targetNode.scrollTop, left: targetNode.scrollLeft };
    },

    noteRecordedScroll(position) {
      collapsed = false;
      storedTarget = position;
    },

    dispose() {
      detachNode();
      stopRestore();
    },
  };

  return controller;
}

export interface UseDocumentScrollRestoreOptions {
  readonly docKey: string;
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly scrollportRef: RefObject<HTMLElement | null>;
  readonly storedTarget: ResolvedScrollTarget;
  readonly pendingLineNav: boolean;
  readonly hasContent: boolean;
  readonly loading: boolean;
  readonly contentProgressKey: string;
  readonly selectedId: string | undefined;
  readonly revision: number | undefined;
  readonly activePreview: boolean;
  readonly pendingPreviewScrollRatioRef: RefObject<number | null>;
  readonly onShortContent: () => void;
  readonly onRecordScroll: (position: ResolvedScrollTarget) => void;
}

/**
 * React binding over {@link createScrollRestoreController} used by `TextPreview`,
 * keeping DOM ref attachment, hide/show recovery, edit-ratio handoff, and unmount flushing cohesive.
 */
export function useDocumentScrollRestore(options: UseDocumentScrollRestoreOptions) {
  const storedTargetRef = useRef(options.storedTarget);
  storedTargetRef.current = options.storedTarget;
  const pendingLineNavRef = useRef(options.pendingLineNav);
  pendingLineNavRef.current = options.pendingLineNav;
  const activePreviewRef = useRef(options.activePreview);
  activePreviewRef.current = options.activePreview;
  const loadingRef = useRef(options.loading);
  loadingRef.current = options.loading;
  const onShortContentRef = useRef(options.onShortContent);
  onShortContentRef.current = options.onShortContent;
  const onRecordScrollRef = useRef(options.onRecordScroll);
  onRecordScrollRef.current = options.onRecordScroll;

  const controllerRef = useRef<ScrollRestoreController | null>(null);
  controllerRef.current ??= createScrollRestoreController({
    onShortContent: () => onShortContentRef.current(),
    onRestoreSettled: (pos) => onRecordScrollRef.current(pos),
    canAutoRestore: () => activePreviewRef.current && !pendingLineNavRef.current,
    isContentLoading: () => loadingRef.current,
  });
  controllerRef.current.syncStoredTarget(options.storedTarget);

  useEffect(() => {
    controllerRef.current?.cancelRestore({ preserveStored: true });
  }, [options.docKey]);

  useEffect(() => {
    controllerRef.current?.notifyContentProgress();
  }, [options.contentProgressKey]);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      flushDirtyViewWriters();
    },
    [],
  );

  const bindBody = useCallback(
    (body: HTMLDivElement | null): void => {
      const previous = options.bodyRef.current;
      options.bodyRef.current = body;
      if (options.scrollportRef.current === null || options.scrollportRef.current === previous) {
        options.scrollportRef.current = body;
        controllerRef.current?.attach(body, {
          allowRestore: activePreviewRef.current && !pendingLineNavRef.current,
        });
      }
    },
    [options.bodyRef, options.scrollportRef],
  );

  const bindScrollport = useCallback(
    (scrollport: HTMLElement | null): void => {
      const next = scrollport ?? options.bodyRef.current;
      options.scrollportRef.current = next;
      controllerRef.current?.attach(next, {
        allowRestore: scrollport !== null && activePreviewRef.current && !pendingLineNavRef.current,
      });
    },
    [options.bodyRef, options.scrollportRef],
  );

  useEffect(() => {
    if (!options.activePreview) {
      controllerRef.current?.cancelRestore({ preserveStored: true });
      return;
    }
    const body = options.scrollportRef.current;
    if (!options.hasContent || body === null) return;
    if (options.pendingPreviewScrollRatioRef.current !== null) {
      const ratio = options.pendingPreviewScrollRatioRef.current;
      options.pendingPreviewScrollRatioRef.current = null;
      controllerRef.current?.cancelRestore({ preserveStored: true });
      const frame = requestAnimationFrame(() => {
        const top = Math.round(Math.max(0, body.scrollHeight - body.clientHeight) * ratio);
        body.scrollTop = top;
        const pos = { top, left: body.scrollLeft };
        controllerRef.current?.noteRecordedScroll(pos);
        onRecordScrollRef.current(pos);
      });
      return () => cancelAnimationFrame(frame);
    }
    if (pendingLineNavRef.current) return;
    controllerRef.current?.requestRestore(storedTargetRef.current);
  }, [
    options.activePreview,
    options.docKey,
    options.hasContent,
    options.pendingPreviewScrollRatioRef,
    options.revision,
    options.scrollportRef,
    options.selectedId,
  ]);

  const handleScroll = useCallback((body: HTMLElement): void => {
    const recorded = controllerRef.current?.resolveScrollRecord(body) ?? null;
    if (recorded === null) return;
    controllerRef.current?.noteRecordedScroll(recorded);
    onRecordScrollRef.current(recorded);
  }, []);

  const cancelRestore = useCallback((cancelOptions?: CancelRestoreOptions): void => {
    controllerRef.current?.cancelRestore(cancelOptions);
  }, []);

  const noteRecordedScroll = useCallback((position: ResolvedScrollTarget): void => {
    controllerRef.current?.noteRecordedScroll(position);
  }, []);

  const recordScrollPosition = useCallback((scroller: HTMLElement): void => {
    const position = { top: scroller.scrollTop, left: scroller.scrollLeft };
    controllerRef.current?.noteRecordedScroll(position);
    onRecordScrollRef.current(position);
  }, []);

  return {
    bindBody,
    bindScrollport,
    handleScroll,
    cancelRestore,
    noteRecordedScroll,
    recordScrollPosition,
  };
}
