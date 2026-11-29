/** Turn-aware DOM scrolling and geometry, without history-loading or follow policy. */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { DraftResponseAnnotation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatScrollPosition } from "../contract/slots.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import { scrollMetrics, ScrollFollow, type ViewportMetrics } from "./use-scroll-follow.ts";
import { locateResponseAnnotation } from "./response-selection.ts";
export type { ViewportMetrics } from "./use-scroll-follow.ts";

/** Scroll geometry attributed against the last acknowledged position. */
export interface ViewportScroll {
  readonly metrics: ViewportMetrics;
  readonly movedByReader: boolean;
  readonly towardStart: boolean;
}

/** Actual clamped scroll result, including any known semantic anchor and turn. */
export interface ViewportLanding {
  readonly metrics: ViewportMetrics;
  readonly position: ChatScrollPosition | null;
  readonly turn: number | null;
}

interface ViewportEvents {
  scroll: (event: ViewportScroll) => void;
  scrollEnd: () => void;
  resize: () => void;
  interact: () => void;
  olderIntent: () => void;
}

interface ViewportElements {
  readonly list: HTMLElement;
  readonly column: HTMLElement;
  readonly scroller: HTMLElement;
  readonly composer: HTMLElement | null;
}

interface PagingPosition {
  readonly row: HTMLElement;
  readonly position: ChatScrollPosition;
  readonly inFlightPrepend: boolean;
  readonly group: {
    readonly body: HTMLElement;
    readonly content: HTMLElement;
    readonly top: number;
  } | null;
}

interface PendingTouchPrepend {
  readonly row: HTMLElement;
  readonly anchorKey: string;
  readonly targetAnchorTop: number;
  readonly prePrependTop: number;
  readonly appliedTop: number;
  readonly prependedDelta: number;
  readonly deferredUntilTouchEnd: boolean;
  readonly expiresAt: number;
}

const READING_INTENTS = [
  "wheel",
  "touchstart",
  "touchmove",
  "touchend",
  "touchcancel",
  "pointerdown",
  "keydown",
  "beforematch",
] as const;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** Owns one Chat scrollport's DOM operations, event listeners, and size observer. */
export class ChatViewport {
  private elements: ViewportElements | null = null;
  private observer: ResizeObserver | null = null;
  private events: ViewportEvents | null = null;
  private turns: ReturnType<ChatSnapshot["navigation"]["items"]> = [];
  private observation: { top: number; landing: ViewportLanding | null } = { top: 0, landing: null };
  private paging: PagingPosition | null = null;
  private pendingTouchPrepend: PendingTouchPrepend | null = null;
  private touchPrependFrame: number | null = null;
  private touchActive = false;
  private sawTouch = false;
  private touchY: number | null = null;
  private viewportWidth: number | null = null;

  /**
   * Bind to the containing scrollport and observe content and viewport sizes.
   * @param list - Chat root inside an optional shared conversation scrollport.
   * @param column - ordered outer Node/Group boxes; its size changes invalidate cached landings.
   */
  attach(list: HTMLElement, column: HTMLElement): void {
    this.detach();
    const scroller = list.closest<HTMLElement>("[data-conversation-scroll]") ?? list;
    const composer = scroller.querySelector<HTMLElement>("[data-composer-seat]");
    const elements = { list, column, scroller, composer };
    this.elements = elements;
    this.syncViewportWidth();
    scroller.addEventListener("scroll", this.onScroll, { passive: true });
    scroller.addEventListener("scrollend", this.onScrollEnd, { passive: true, capture: true });
    for (const type of READING_INTENTS)
      scroller.addEventListener(type, this.onIntent, { passive: true, capture: true });
    const ownerWindow = scroller.ownerDocument.defaultView;
    ownerWindow?.addEventListener("touchend", this.onWindowTouchEnd, { passive: true });
    ownerWindow?.addEventListener("touchcancel", this.onWindowTouchEnd, { passive: true });
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => {
        if (this.elements !== elements) return;
        this.syncViewportWidth();
        this.invalidate();
        this.events?.resize();
      });
      this.observer.observe(column);
      this.observer.observe(scroller);
      if (list !== scroller) this.observer.observe(list);
      if (composer !== null) this.observer.observe(composer);
    }
  }

  /** Disconnect DOM resources and clear observations for the detached view. */
  detach(): void {
    this.stopPreserving();
    this.elements?.list.style.removeProperty("--dsh-chat-viewport-width");
    this.elements?.scroller.removeEventListener("scroll", this.onScroll);
    this.elements?.scroller.removeEventListener("scrollend", this.onScrollEnd, true);
    for (const type of READING_INTENTS)
      this.elements?.scroller.removeEventListener(type, this.onIntent, true);
    const ownerWindow = this.elements?.scroller.ownerDocument.defaultView;
    ownerWindow?.removeEventListener("touchend", this.onWindowTouchEnd);
    ownerWindow?.removeEventListener("touchcancel", this.onWindowTouchEnd);
    this.observer?.disconnect();
    this.observer = null;
    this.elements = null;
    this.events = null;
    this.turns = [];
    this.touchActive = false;
    this.sawTouch = false;
    this.touchY = null;
    this.viewportWidth = null;
    this.observation = { top: 0, landing: null };
  }

  private syncViewportWidth(): void {
    const list = this.elements?.list;
    if (list === undefined) return;
    const width = list.clientWidth;
    if (width > 0 && width !== this.viewportWidth) {
      this.viewportWidth = width;
      list.style.setProperty("--dsh-chat-viewport-width", `${width}px`);
    }
  }

  /**
   * Connect business policy without changing DOM listener ownership.
   * @param events - business handlers for scroll and layout changes.
   * @returns a disposer that disconnects only these handlers.
   */
  connect(events: ViewportEvents): () => void {
    this.events = events;
    return () => {
      if (this.events === events) this.events = null;
    };
  }

  /**
   * Adopt the loaded turn anchors without querying the DOM.
   * @param turns - ordered loaded turns from the committed Chat snapshot.
   */
  updateTurns(turns: ReturnType<ChatSnapshot["navigation"]["items"]>): void {
    this.turns = turns;
  }

  /**
   * Resolve the tail from the committed turn index.
   * @returns the latest loaded turn, or null for an empty window.
   */
  get latestTurn(): number | null {
    return this.turns.at(-1)?.turn ?? null;
  }

  /** Discard geometry-dependent landing knowledge while retaining scroll attribution. */
  invalidate(): void {
    this.observation.landing = null;
  }

  /**
   * Accept a sampled reader position without retaining a known landing.
   * @param metrics - settled reader position used as the next attribution baseline.
   */
  acknowledge(metrics: ViewportMetrics): void {
    this.observation = { top: metrics.top, landing: null };
  }

  /**
   * Shift the scroll attribution baseline after geometric scroll compensation
   * (such as transcript virtualization) so the adjustment is not misread as reader motion.
   * @param delta - signed change applied to `scroller.scrollTop`.
   */
  shiftObservation(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    this.observation = { top: Math.max(0, this.observation.top + delta), landing: null };
    if (this.paging !== null) {
      this.paging = {
        ...this.paging,
        position: {
          ...this.paging.position,
          scrollTop: Math.max(0, this.paging.position.scrollTop + delta),
        },
      };
    }
  }

  /**
   * Compare the current scroll geometry with the last acknowledged position.
   * @returns current metrics and movement attribution, or null while detached.
   */
  readScroll(): ViewportScroll | null {
    const metrics = this.metrics();
    if (metrics === null) return null;
    return {
      metrics,
      movedByReader: Math.abs(metrics.top - Math.min(this.observation.top, metrics.floor)) > 0.5,
      towardStart: metrics.top < Math.min(this.observation.top, metrics.floor) - 0.5,
    };
  }

  private metrics(): ViewportMetrics | null {
    const scroller = this.elements?.scroller;
    if (scroller === undefined) return null;
    return scrollMetrics(scroller);
  }

  private anchor(key: string, identity: "position" | "node" = "position"): HTMLElement | null {
    if (this.elements === null) return null;
    // Reading anchors name exact parts; Turn navigation names the original Node.
    let nodePart: HTMLElement | null = null;
    for (const row of this.elements.list.querySelectorAll<HTMLElement>(
      "[data-chat-anchor-key]:not([hidden]):not([hidden] *)",
    )) {
      if (
        row.dataset.chatAnchorKey === key ||
        (identity === "node" && row.dataset.chatNodeKey === key)
      )
        return row;
      if (nodePart === null && row.dataset.chatNodeKey === key) nodePart = row;
    }
    return nodePart;
  }

  /**
   * Capture visible transcript content, excluding Turn controls that relocate when history expands.
   * @returns a visible semantic anchor, or null when no anchor can be resolved.
   */
  capturePosition(): ChatScrollPosition | null {
    const elements = this.elements;
    if (elements === null) return null;
    const { list, scroller, composer } = elements;
    const viewport = scroller.getBoundingClientRect();
    const bottom = composer?.getBoundingClientRect().top ?? viewport.bottom;
    let anchor: HTMLElement | null = null;
    if (typeof document.elementsFromPoint === "function" && bottom > viewport.top) {
      const content = list.getBoundingClientRect();
      const left = Math.max(viewport.left, content.left);
      const right = Math.min(viewport.right, content.right);
      for (const element of document.elementsFromPoint(
        left + Math.max(0, right - left) / 2,
        viewport.top + 1,
      )) {
        const row =
          element instanceof HTMLElement
            ? element.closest<HTMLElement>("[data-chat-anchor-key]")
            : null;
        if (row !== null && row.dataset.chatFlowKind !== "turn-process" && list.contains(row)) {
          // An open group's header stays put while older members enter above its body content.
          anchor =
            row.dataset.chatGroupKey === undefined
              ? row
              : (row.querySelector<HTMLElement>(
                  "[data-step-process-content] > [data-chat-anchor-key]:not(:empty:not([data-chat-virtualized])):not([hidden]):not([hidden] *)",
                ) ?? row);
          break;
        }
      }
    }
    if (anchor === null) {
      const rows = list.querySelectorAll<HTMLElement>(
        '[data-chat-flow-key]:not([data-chat-group-key]):not([data-chat-flow-kind="turn-process"])' +
          ":not(:empty:not([data-chat-virtualized])):not([hidden]):not([hidden] *)",
      );
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (rows.item(middle).getBoundingClientRect().bottom > viewport.top) high = middle;
        else low = middle + 1;
      }
      const row = rows[low];
      anchor =
        row !== undefined && row.getBoundingClientRect().top < bottom ? row : (rows[0] ?? null);
    }
    const key = anchor?.dataset.chatAnchorKey;
    return anchor === null || key === undefined
      ? null
      : {
          anchorKey: key,
          anchorTop: anchor.getBoundingClientRect().top - viewport.top,
          scrollTop: scroller.scrollTop,
        };
  }

  /**
   * Approximate the active Turn by binary-searching outer Node/Group boxes.
   * Gaps retain the last visited Turn candidate, not necessarily the immediate predecessor.
   * A known landing bypasses measurement while its position is unchanged.
   * @param metrics - reusable scroll metrics; omitted callers request a fresh read.
   * @returns the Turn near the reading line, or null while detached or empty.
   */
  readVisibleTurn(metrics = this.metrics()): number | null {
    const knownTurn = this.observation.landing?.turn;
    if (knownTurn != null && metrics?.top === this.observation.top) return knownTurn;
    const elements = this.elements;
    const first = this.turns[0];
    if (elements === null || metrics === null || first === undefined) return null;
    const line = elements.scroller.getBoundingClientRect().top + Math.min(96, metrics.height * 0.2);
    const rows = elements.column.children;
    let low = 0;
    let high = rows.length;
    let reading = first.turn;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const row = rows[middle] as Element;
      if (row.getBoundingClientRect().top > line) high = middle;
      else {
        const value = row.getAttribute("data-chat-turn");
        const turn = value === null ? NaN : Number(value);
        if (Number.isSafeInteger(turn)) reading = turn;
        low = middle + 1;
      }
    }
    return reading;
  }

  /**
   * Align a known loaded turn and return its actual clamped position.
   * A split Node anchor selects its first visible part.
   * @param turn - loaded turn to align below the scrollport's top edge.
   * @returns the actual landing, or null when its anchor is unavailable.
   */
  scrollToTurn(turn: number): ViewportLanding | null {
    const item = this.turns.find((candidate) => candidate.turn === turn);
    if (item === undefined) return null;
    const row = this.anchor(item.anchorKey, "node");
    return row === null ? null : this.align(row, 24, turn);
  }

  /**
   * Align the nearest available fallback for an unavailable turn anchor.
   * @param turn - minimum turn number for a mounted fallback row.
   * @returns the fallback landing, or null when no eligible row exists.
   */
  scrollToTurnAtOrAfter(turn: number): ViewportLanding | null {
    if (this.elements === null) return null;
    for (const row of this.elements.list.querySelectorAll<HTMLElement>(
      "[data-chat-turn]:not([hidden]):not([hidden] *)",
    )) {
      const candidate = Number(row.dataset.chatTurn);
      if (Number.isSafeInteger(candidate) && candidate >= turn)
        return this.align(row, 24, candidate);
    }
    return null;
  }

  /** Align the first visible line of a rendered response annotation near the reading line. */
  scrollToResponseAnnotation(annotation: DraftResponseAnnotation): ViewportLanding | null {
    const elements = this.elements;
    const anchor = annotation.anchor;
    if (elements === null || anchor === undefined) return null;
    const located = locateResponseAnnotation(elements.column, anchor, annotation.text);
    if (located === undefined) return null;
    const rect =
      Array.from(located.range.getClientRects()).find(
        (candidate) => candidate.width !== 0 || candidate.height !== 0,
      ) ??
      (() => {
        const fallback = located.range.getBoundingClientRect();
        return fallback.width === 0 && fallback.height === 0 ? undefined : fallback;
      })();
    const metrics = this.metrics();
    if (rect === undefined || metrics === null) return null;
    const viewportTop = elements.scroller.getBoundingClientRect().top;
    const anchorRow = located.host.closest<HTMLElement>("[data-chat-anchor-key]");
    const turnRow = located.host.closest<HTMLElement>("[data-chat-turn]");
    const turnValue = turnRow?.getAttribute("data-chat-turn");
    const turnNumber = turnValue === null || turnValue === undefined ? NaN : Number(turnValue);
    const turn = Number.isSafeInteger(turnNumber) ? turnNumber : null;
    const target = metrics.top + rect.top - viewportTop - metrics.height * 0.3;
    if (anchorRow === null) return this.write(target, metrics, turn);
    return this.write(target, metrics, turn, {
      key: anchorRow.getAttribute("data-chat-anchor-key") ?? undefined,
      top: anchorRow.getBoundingClientRect().top - viewportTop,
    });
  }

  /**
   * Restore a semantic anchor with a raw-position fallback.
   * @param position - semantic scroll memory; raw top is used only if its row is absent.
   * @returns the actual landing, or null while detached.
   */
  restore(position: ChatScrollPosition): ViewportLanding | null {
    const row = this.anchor(position.anchorKey);
    if (row !== null) return this.align(row, position.anchorTop, null);
    const metrics = this.metrics();
    return metrics === null ? null : this.write(position.scrollTop, metrics, null);
  }

  /** Retain the first eligible transcript seat in DOM order; selection reads no geometry. */
  beginPaging(): void {
    this.stopPreserving();
    const row = this.elements?.list.querySelector<HTMLElement>(
      "[data-chat-paging-anchor]:not(:empty:not([data-chat-virtualized])):not([hidden]):not([hidden] *)",
    );
    if (row != null) this.retain(row, undefined, undefined, true);
  }

  /**
   * Retain one old row and its inner/outer offsets for paging and later content growth.
   * @param position - an explicit landing to retain; omitted callers capture the current reading position.
   */
  beginPreserving(position: ChatScrollPosition | null = this.capturePosition()): void {
    this.stopPreserving();
    if (position === null) return;
    const row = this.anchor(position.anchorKey);
    if (row === null) return;
    this.retain(row, position, undefined, false);
  }

  /** Mark the in-flight older-history request settled while keeping the anchor for post-commit growth. */
  settleInFlightPrepend(): void {
    if (this.paging !== null && this.paging.inFlightPrepend) {
      this.paging = { ...this.paging, inFlightPrepend: false };
    }
  }

  private retain(
    row: HTMLElement,
    position?: ChatScrollPosition,
    groupTop?: number,
    inFlightPrepend = this.paging?.inFlightPrepend ?? false,
  ): PagingPosition | null {
    const elements = this.elements;
    const key = row.dataset.chatAnchorKey;
    if (elements === null || key === undefined) return null;
    const previous = this.paging?.group;
    if (previous != null) this.observer?.unobserve(previous.content);
    const top = row.getBoundingClientRect().top;
    const body = row.closest<HTMLElement>("[data-step-process-body]");
    const content = body?.querySelector<HTMLElement>("[data-step-process-content]");
    const group =
      body === null || content == null
        ? null
        : { body, content, top: groupTop ?? top - body.getBoundingClientRect().top };
    this.paging = {
      row,
      group,
      inFlightPrepend,
      position: position ?? {
        anchorKey: key,
        anchorTop: top - elements.scroller.getBoundingClientRect().top,
        scrollTop: elements.scroller.scrollTop,
      },
    };
    if (group !== null) this.observer?.observe(group.content);
    return this.paging;
  }

  /** Release paging ownership and its content-size observation. */
  stopPreserving(): void {
    const group = this.paging?.group;
    if (group != null) this.observer?.unobserve(group.content);
    this.paging = null;
    this.clearPendingTouchPrepend();
  }

  private clearPendingTouchPrepend(): void {
    this.pendingTouchPrepend = null;
    if (this.touchPrependFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.touchPrependFrame);
    }
    this.touchPrependFrame = null;
  }

  private writeScrollTop(scroller: HTMLElement, top: number, breakTouchMomentum: boolean): void {
    if (breakTouchMomentum && this.sawTouch && !this.touchActive) {
      // Cancel active iOS Safari UIScrollView momentum/rubber-band so the native
      // compositor does not overwrite prepend compensation back toward 0.
      const prevOverflowY = scroller.style.overflowY;
      scroller.style.overflowY = "hidden";
      scroller.scrollTop = top;
      void scroller.scrollTop;
      scroller.style.overflowY = prevOverflowY;
      scroller.scrollTop = top;
      return;
    }
    scroller.scrollTop = top;
  }

  private isTouchPrependSnapBack(
    pending: PendingTouchPrepend,
    metrics: ViewportMetrics,
    rowTop: number,
  ): boolean {
    const minDrop = Math.max(200, pending.prependedDelta * 0.5);
    // A true iOS UIScrollView compositor snap-back returns scrollTop right back
    // near the pre-prepend top edge while pushing the anchor row down by the
    // prepended height — unlike a normal user upward flick from mid-batch.
    const snappedNearPrePrependTop = metrics.top <= Math.max(60, pending.prePrependTop + 60);
    return (
      snappedNearPrePrependTop &&
      metrics.top < pending.appliedTop - minDrop &&
      rowTop - pending.targetAnchorTop > minDrop
    );
  }

  private armPendingTouchPrepend(
    row: HTMLElement,
    anchorKey: string,
    targetAnchorTop: number,
    prePrependTop: number,
    appliedTop: number,
    prependedDelta: number,
    deferredUntilTouchEnd: boolean,
  ): void {
    this.clearPendingTouchPrepend();
    this.pendingTouchPrepend = {
      row,
      anchorKey,
      targetAnchorTop,
      prePrependTop,
      appliedTop,
      prependedDelta,
      deferredUntilTouchEnd,
      // Deferred touch-hold waits for touchend regardless of hold length;
      // post-momentum snap-back only occurs within the first 1-2 compositor frames.
      expiresAt: deferredUntilTouchEnd ? Number.POSITIVE_INFINITY : Date.now() + 140,
    };
    if (!deferredUntilTouchEnd && typeof requestAnimationFrame === "function") {
      this.touchPrependFrame = requestAnimationFrame(() => {
        this.touchPrependFrame = null;
        this.recoverPendingTouchPrepend(true);
      });
    }
  }

  private recoverPendingTouchPrepend(allowBreakMomentum: boolean): boolean {
    const pending = this.pendingTouchPrepend;
    const elements = this.elements;
    if (pending === null || elements === null) return false;
    if (Date.now() > pending.expiresAt || !elements.list.contains(pending.row)) {
      this.clearPendingTouchPrepend();
      return false;
    }
    const metrics = this.metrics();
    if (metrics === null) return false;
    const rowTop =
      pending.row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    if (!this.isTouchPrependSnapBack(pending, metrics, rowTop)) {
      if (!this.touchActive) this.clearPendingTouchPrepend();
      return false;
    }
    if (this.touchActive) {
      // Finger is still held on glass (e.g. top rubber-band pull); defer until
      // touchend while suppressing the bogus snap-back from corrupting paging.
      return true;
    }
    const target = Math.max(
      0,
      Math.min(metrics.floor, metrics.top + (rowTop - pending.targetAnchorTop)),
    );
    this.writeScrollTop(elements.scroller, target, allowBreakMomentum);
    const actual = elements.scroller.scrollTop;
    const landing: ViewportLanding = {
      metrics: { ...metrics, top: actual },
      turn: null,
      position: {
        anchorKey: pending.anchorKey,
        anchorTop: rowTop - (actual - metrics.top),
        scrollTop: actual,
      },
    };
    this.observation = { top: actual, landing };
    if (this.paging !== null && this.paging.row === pending.row) {
      this.paging = {
        ...this.paging,
        position: landing.position ?? this.paging.position,
      };
    }
    this.clearPendingTouchPrepend();
    return true;
  }

  /**
   * Expose retained paging ownership to navigation and resize policy.
   * @returns whether a paging row is retained for subsequent layout changes.
   */
  get preserving(): boolean {
    return this.paging !== null;
  }

  private refreshPagingPosition(metrics: ViewportMetrics): void {
    const paging = this.paging;
    const elements = this.elements;
    if (paging === null || elements === null || !elements.list.contains(paging.row)) return;
    const top =
      paging.row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    this.paging = {
      ...paging,
      position: {
        ...paging.position,
        anchorTop: top,
        scrollTop: metrics.top,
      },
    };
  }

  private isPagingDisplaced(metrics: ViewportMetrics): boolean {
    const paging = this.paging;
    const elements = this.elements;
    if (paging === null || elements === null || !elements.list.contains(paging.row)) return false;
    const scrollMoved =
      Math.abs(metrics.top - Math.min(paging.position.scrollTop, metrics.floor)) > 0.5;
    if (!scrollMoved) return false;
    const top =
      paging.row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    return Math.abs(top - paging.position.anchorTop) > 0.5;
  }

  /**
   * Compensate inner scrolling first, then the outer scrollport, within their actual scroll ranges.
   * An inner write pauses its bound follow controller so the reading anchor takes priority.
   * Releases paging ownership without writing if the reader already displaced the scrollport
   * without a matching upward document-space prepend.
   * @param allowDisplacedPrepend - when a history prepend just committed while reader inertia
   * shifted `scrollTop`, compensate by the exact document-space prepend delta instead of aborting.
   * @returns the actual landing, or null when no visible retained row remains or the reader moved.
   */
  preserve(
    allowDisplacedPrepend = false,
    isHistoryPrepend = allowDisplacedPrepend,
  ): ViewportLanding | null {
    let paging = this.paging;
    const elements = this.elements;
    if (paging === null || elements === null) return null;
    if (!elements.list.contains(paging.row)) {
      // Segmentation can remount the same semantic row under another group.
      const replacement = this.anchor(paging.position.anchorKey);
      if (replacement === null) {
        this.stopPreserving();
        return null;
      }
      paging = this.retain(replacement, paging.position, paging.group?.top);
      if (paging === null) return null;
    }
    const { row, group, position } = paging;
    if (row.closest("[hidden]") !== null || row.matches(":empty:not([data-chat-virtualized])")) {
      this.stopPreserving();
      return null;
    }
    const preMetrics = this.metrics();
    if (preMetrics === null) return null;
    const displaced = this.isPagingDisplaced(preMetrics);
    let displacedPrependDelta: number | null = null;
    if (displaced) {
      const currentTop =
        row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
      const docDelta = preMetrics.top + currentTop - (position.scrollTop + position.anchorTop);
      if (!allowDisplacedPrepend || docDelta <= 0.5) {
        this.stopPreserving();
        return null;
      }
      displacedPrependDelta = docDelta;
    }
    if (group !== null && group.body.contains(row)) {
      const top = row.getBoundingClientRect().top - group.body.getBoundingClientRect().top;
      const metrics = scrollMetrics(group.body);
      const target = Math.max(0, Math.min(metrics.floor, metrics.top + top - group.top));
      if (metrics.top !== target) {
        const follow = ScrollFollow.forElement(group.body);
        if (follow === undefined) group.body.scrollTop = target;
        else {
          follow.jump(group.body, metrics, target);
          follow.setFollowing(false);
        }
      }
    }
    const metrics = this.metrics();
    if (metrics === null) return null;
    const top = row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    const target =
      displacedPrependDelta !== null
        ? metrics.top + displacedPrependDelta
        : metrics.top + top - position.anchorTop;
    const clampedTarget = Math.max(0, Math.min(metrics.floor, target));
    const prependShift = clampedTarget - metrics.top;
    // Only break iOS momentum on an actual history prepend near the top/rubber-band
    // edge, so normal mid-batch gliding and later ResizeObserver ticks stay silky smooth.
    const shouldBreakTopMomentum = isHistoryPrepend && prependShift > 0.5 && metrics.top <= 40;
    const landing = this.write(
      target,
      metrics,
      null,
      { key: position.anchorKey, top },
      shouldBreakTopMomentum,
    );
    if (landing !== null && this.paging === paging) {
      const nextAnchorTop = landing.position?.anchorTop ?? position.anchorTop;
      this.paging = {
        ...paging,
        position: {
          ...position,
          anchorTop: nextAnchorTop,
          scrollTop: landing.metrics.top,
        },
      };
      if (isHistoryPrepend && this.sawTouch && prependShift >= 200) {
        const expectedAnchorTop = top - prependShift;
        const ignoredDuringTouch = this.touchActive && landing.metrics.top < clampedTarget - 100;
        this.armPendingTouchPrepend(
          row,
          position.anchorKey,
          expectedAnchorTop,
          Math.max(0, metrics.top),
          clampedTarget,
          prependShift,
          ignoredDuringTouch,
        );
      }
    }
    return landing;
  }

  /**
   * Align the scrollport with its current floor.
   * @param follow - independent follow intent and scrolling controller.
   * @returns the actual floor landing, or null while detached.
   */
  scrollToBottom(follow: ScrollFollow): ViewportLanding | null {
    this.clearPendingTouchPrepend();
    const metrics = this.metrics();
    if (metrics === null || this.elements === null) return null;
    // WebKit can report a top beyond the floor during native rubber-band.
    // It is already at the tail; writing the floor would fight the rebound.
    const landing: ViewportLanding = {
      metrics:
        metrics.top > metrics.floor
          ? metrics
          : follow.toBottom(this.elements.scroller, metrics, "instant"),
      position: null,
      turn: this.latestTurn,
    };
    this.observation = { top: landing.metrics.top, landing };
    return landing;
  }

  private align(row: HTMLElement, offset: number, turn: number | null): ViewportLanding | null {
    const metrics = this.metrics();
    if (metrics === null || this.elements === null) return null;
    const top =
      row.getBoundingClientRect().top - this.elements.scroller.getBoundingClientRect().top;
    return this.write(metrics.top + top - offset, metrics, turn, {
      key: row.dataset.chatAnchorKey,
      top,
    });
  }

  private write(
    target: number,
    metrics: ViewportMetrics,
    turn: number | null,
    anchor?: { key: string | undefined; top: number },
    breakTouchMomentum = false,
  ): ViewportLanding | null {
    if (this.elements === null) return null;
    const top = Math.max(0, Math.min(metrics.floor, target));
    if (top !== metrics.top) this.writeScrollTop(this.elements.scroller, top, breakTouchMomentum);
    const actual = this.elements.scroller.scrollTop;
    const landing: ViewportLanding = {
      metrics: { ...metrics, top: actual },
      turn,
      position:
        anchor?.key === undefined
          ? null
          : {
              anchorKey: anchor.key,
              anchorTop: anchor.top - (actual - metrics.top),
              scrollTop: actual,
            },
    };
    this.observation = { top: actual, landing };
    return landing;
  }

  private readonly onScroll = (event: Event): void => {
    if (this.elements === null || event.target !== this.elements.scroller) return;
    if (
      this.observation.landing !== null &&
      this.elements.scroller.scrollTop === this.observation.top
    )
      return;
    if (this.pendingTouchPrepend !== null && this.recoverPendingTouchPrepend(true)) return;
    this.invalidate();
    // Reader motion stays reader-owned during paging, including touch inertia.
    // Content commits and ResizeObserver handle prepend compensation separately.
    const scroll = this.readScroll();
    if (scroll !== null) {
      if (this.paging !== null) {
        if (this.paging.inFlightPrepend) {
          const scrollMoved =
            Math.abs(
              scroll.metrics.top - Math.min(this.paging.position.scrollTop, scroll.metrics.floor),
            ) > 0.5;
          if (scrollMoved) this.refreshPagingPosition(scroll.metrics);
        } else if (this.isPagingDisplaced(scroll.metrics)) {
          this.stopPreserving();
        }
      }
      this.events?.scroll(scroll);
    }
  };

  private readonly onScrollEnd = (event: Event): void => {
    if (
      event.target === this.elements?.scroller ||
      (event.target instanceof HTMLElement && event.target.hasAttribute("data-step-process-body"))
    )
      this.events?.scrollEnd();
  };

  private readonly onWindowTouchEnd = (event: Event): void => {
    if (
      typeof TouchEvent !== "undefined" &&
      event instanceof TouchEvent &&
      event.touches.length > 0
    )
      return;
    if (!this.touchActive && this.pendingTouchPrepend === null) return;
    this.touchActive = false;
    this.touchY = null;
    this.recoverPendingTouchPrepend(true);
  };

  private readonly onIntent = (event: Event): void => {
    if (event.type === "touchend" || event.type === "touchcancel") {
      this.onWindowTouchEnd(event);
      return;
    }
    if (event.type === "touchstart" || event.type === "touchmove") {
      this.sawTouch = true;
      this.touchActive = true;
      // Once the user starts a fresh touch or drags after a successful prepend,
      // never mistake their new gesture for a compositor snap-back.
      if (this.pendingTouchPrepend !== null && !this.pendingTouchPrepend.deferredUntilTouchEnd) {
        this.clearPendingTouchPrepend();
      }
    }
    const isWheel = event instanceof WheelEvent;
    if (event.target instanceof Element) {
      if (event.target.closest("[data-turn-navigation]")) return;
      if (
        !isWheel &&
        event.target.closest('[data-composer-seat], input, textarea, [contenteditable="true"]')
      )
        return;
    }
    if (isWheel && event.deltaY === 0) return;
    if (
      event.type === "keydown" &&
      (!(event instanceof KeyboardEvent) || !SCROLL_KEYS.has(event.key))
    )
      return;
    let older = isWheel
      ? event.deltaY < 0
      : event instanceof KeyboardEvent &&
        (["ArrowUp", "PageUp", "Home"].includes(event.key) ||
          (event.key === " " && event.shiftKey));
    if (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) {
      const y = event.touches[0]?.clientY;
      // Direction is unknown at touchstart. Wait for touchmove before releasing
      // an in-flight paging anchor (touch pointerdown arrives even earlier).
      if (event.type === "touchstart" || y === undefined || this.touchY === null) {
        this.touchY = y ?? null;
        return;
      }
      const deltaY = y - this.touchY;
      // Ignore horizontal movement or sub-2px finger tremor during upward drags.
      if (Math.abs(deltaY) < 2) return;
      this.touchY = y;
      older = deltaY > 0;
    }
    if (event instanceof PointerEvent && event.pointerType === "touch") return;
    // Inner scrollports (tool/code panels and multi-line composer editors) own
    // gestures in directions where they still have remaining scroll room.
    if (event.target instanceof Element) {
      for (
        let node: Element | null = event.target;
        node && node !== this.elements?.scroller;
        node = node.parentElement
      ) {
        if (
          node instanceof HTMLElement &&
          node.scrollHeight > node.clientHeight &&
          /auto|scroll/.test(getComputedStyle(node).overflowY)
        ) {
          if (isWheel) {
            const canScrollUp = event.deltaY < 0 && node.scrollTop > 0;
            const canScrollDown =
              event.deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1;
            if (canScrollUp || canScrollDown) return;
          } else if (older && node.scrollTop > 0) {
            older = false;
            break;
          }
        }
      }
    }
    // Keep an in-flight older-history prepend anchor alive across touch recoil,
    // rubber-band bounce, or upward gestures; intentional downward wheel or
    // non-paging gestures outside an in-flight touch prepend still release it.
    if (this.paging !== null && !older && !(this.paging.inFlightPrepend && !isWheel)) {
      this.stopPreserving();
      this.events?.interact();
    }
    if (older) this.events?.olderIntent();
  };
}

/**
 * Bind viewport resource ownership to the component's layout lifetime.
 * @returns one viewport owner and the element refs attached for this mount.
 */
export function useChatViewport(): {
  viewport: ChatViewport;
  listRef: RefObject<HTMLDivElement>;
  columnRef: RefObject<HTMLDivElement>;
} {
  const listRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [viewport] = useState(() => new ChatViewport());
  useLayoutEffect(() => {
    if (listRef.current === null || columnRef.current === null) return;
    viewport.attach(listRef.current, columnRef.current);
    return () => {
      viewport.detach();
    };
  }, [viewport]);
  return { viewport, listRef, columnRef };
}
