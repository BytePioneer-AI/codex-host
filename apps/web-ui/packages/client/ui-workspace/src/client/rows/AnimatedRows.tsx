/** React-commit-driven movement, entry/exit fades, and glide hover highlight for sidebar keyed rows. */
import {
  Component,
  createRef,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  type UIEventHandler,
} from "react";
import clsx from "clsx";
import css from "./AnimatedRows.module.css";
import { installRowLongPress } from "./row-long-press.ts";
import longPressCss from "./row-long-press.module.css";
import {
  isPointerInHoverGraceZone,
  resolveHoveredRowAtPoint,
  type HoverPoint,
} from "./sidebar-hover.ts";
import {
  focusSidebarTabStop,
  navigateSidebar,
  scheduleSidebarTabStop,
} from "./sidebar-keyboard.ts";
import { touchReorderLiftIn } from "./touch-reorder-lift.ts";

const ROW_ENTER_MS = 190;
const ROW_EXIT_MS = 135;
const ROW_GLIDE_MS = 225;
const HOVER_GRACE_HIDE_MS = 90;
const SCROLL_HOVER_SETTLE_MS = 120;
const MAX_RADIUS_CACHE_ENTRIES = 64;
const NON_ROW_INTERACTIVE_SELECTOR = "button, a, input, [role='button'], [role='heading']";
const ROW_ENTER_STAGGER_MS = 16;
const MAX_ENTER_STAGGER_ITEMS = 5;
const SPRING_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const EXIT_EASING = "cubic-bezier(0.4, 0, 1, 1)";
/** Skip full-list FLIP measurement when the list is large or a batch expansion changes many rows at once. */
export const MAX_FLIP_ANIMATED_ROWS = 80;
export const MAX_FLIP_DELTA_ROWS = 24;

export function shouldAnimateFlip(previousCount: number, nextCount: number): boolean {
  return (
    Math.max(previousCount, nextCount) <= MAX_FLIP_ANIMATED_ROWS &&
    Math.abs(nextCount - previousCount) <= MAX_FLIP_DELTA_ROWS
  );
}

interface AnimatedRowsProps {
  children: ReactNode;
  className: string;
  label: string;
  /** Unique DOM-order keys matching the rendered data-row-key attributes. */
  rowKeys: readonly string[];
  ready: boolean;
  /** Changes that replace the view or reveal hidden rows settle immediately. */
  resetKey: string;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onScroll?: UIEventHandler<HTMLDivElement>;
}

interface RowPosition {
  element: HTMLElement;
  rect: DOMRect;
  opacity: number;
}

interface GlideGeometry {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly radius: string;
}

type GlideSource = "pointer" | "focus" | null;

function sameGlideGeometry(a: GlideGeometry | null, b: GlideGeometry): boolean {
  return (
    a !== null && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.radius === b.radius
  );
}

interface RowSnapshot {
  positions: Map<string, RowPosition>;
  removed: Map<string, RowPosition>;
  /** Viewport-space top of the anchor row before the commit, used to cancel scroll drift. */
  anchorViewportTop: number;
  anchorKey: string | null;
  /** Scroll offset before the commit, used to recognize commit-induced scroll events. */
  scrollTop: number;
  /** False before the first interaction or under prefers-reduced-motion: scroll still compensates, motion does not run. */
  animate: boolean;
}

function sameRows(previous: AnimatedRowsProps, next: AnimatedRowsProps): boolean {
  return (
    previous.rowKeys.length === next.rowKeys.length &&
    previous.rowKeys.every((key, index) => key === next.rowKeys[index])
  );
}

function intersects(row: DOMRect, viewport: DOMRect): boolean {
  return (
    row.bottom > viewport.top &&
    row.top < viewport.bottom &&
    row.right > viewport.left &&
    row.left < viewport.right
  );
}

function isHoverPointer(pointerType: string): boolean {
  if (pointerType === "mouse") return true;
  if (pointerType === "pen") {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(hover: hover)").matches
    );
  }
  return false;
}

/**
 * Animates keyed sidebar rows only when their rendered membership or order changes.
 * Motion starts after the first pointer or keyboard input inside the mounted list.
 * The parent supplies a positioned container for the inert exit overlay.
 */
export class AnimatedRows extends Component<AnimatedRowsProps> {
  private armed = false;
  private readonly localList = createRef<HTMLDivElement>();
  private readonly content = createRef<HTMLDivElement>();
  private readonly overlay = createRef<HTMLDivElement>();
  private readonly glidePill = createRef<HTMLDivElement>();
  private readonly movements = new Map<HTMLElement, Animation>();
  private readonly exits = new Map<string, { element: HTMLElement; animation: Animation }>();
  private readonly radiusCache = new Map<string, string>();
  private hoveredRow: HTMLElement | null = null;
  private glideTarget: HTMLElement | null = null;
  private glideSource: GlideSource = null;
  private glideVisible = false;
  private glideGeometry: GlideGeometry | null = null;
  private lastPointer: HoverPoint | null = null;
  private hoverSyncFrame: number | null = null;
  private pointerMoveFrame: number | null = null;
  private pendingPointerTarget: Element | null = null;
  private scrollHoverTimer: ReturnType<typeof setTimeout> | null = null;
  private graceHideTimer: ReturnType<typeof setTimeout> | null = null;
  private compensatedScrollTop: number | null = null;
  private uninstallLongPress: (() => void) | null = null;

  private get list(): RefObject<HTMLDivElement | null> {
    return this.props.scrollRef ?? this.localList;
  }

  override componentDidMount(): void {
    scheduleSidebarTabStop(this.list.current);
    if (this.list.current !== null)
      this.uninstallLongPress = installRowLongPress(this.list.current);
    window.addEventListener("blur", this.clearPointerAndHideGlide);
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
  }

  override getSnapshotBeforeUpdate(previous: AnimatedRowsProps): RowSnapshot | null {
    const list = this.list.current;
    if (sameRows(previous, this.props)) return null;
    const lift = touchReorderLiftIn(list);
    if (lift !== undefined) {
      // It has the rows out of their places and brings them back itself; positions
      // read here would pass for scroll drift and movement of the list's own.
      lift.beforeRowsCommit();
      return null;
    }
    if (
      previous.resetKey !== this.props.resetKey ||
      !previous.ready ||
      !this.props.ready ||
      list === null
    )
      return null;

    // Scroll compensation is decoupled from the motion effects: it also runs
    // before the first interaction, under prefers-reduced-motion, and above the
    // FLIP size threshold, where a height change above the viewport would
    // otherwise jump the list because native scroll anchoring is disabled for
    // the browser's own drift.
    const animate =
      this.armed &&
      typeof list.animate === "function" &&
      shouldAnimateFlip(previous.rowKeys.length, this.props.rowKeys.length) &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const scrollTop = list.scrollTop;
    const viewport = list.getBoundingClientRect();
    const nextKeys = new Set(this.props.rowKeys);
    if (!animate) {
      const anchor = this.findViewportAnchor(list, viewport, nextKeys);
      return {
        positions: new Map(),
        removed: new Map(),
        anchorViewportTop: anchor?.viewportTop ?? 0,
        anchorKey: anchor?.key ?? null,
        scrollTop,
        animate: false,
      };
    }

    const positions = this.readPositions();
    const removed = new Map<string, RowPosition>();
    for (const [key, row] of positions) {
      if (nextKeys.has(key) || !intersects(row.rect, viewport)) continue;
      const clone = row.element.cloneNode(true) as HTMLElement;
      clone.removeAttribute("data-row-key");
      clone.removeAttribute("data-hovered");
      clone.inert = true;
      clone.style.setProperty(
        "--dsh-workspace-indent",
        getComputedStyle(row.element).getPropertyValue("--dsh-workspace-indent"),
      );
      removed.set(key, { ...row, element: clone });
    }
    // Anchor on the first surviving row that intersects the viewport, so a row
    // clipped at the top edge can still hold its place and the scroll offset
    // can be restored before the movement animation reads the new positions.
    // Rows carrying an in-flight glide are skipped: their rect includes the
    // animation's transform offset, which would tilt the compensation. Without
    // this, a height change above the viewport (for example the same thread
    // expanding in another section) slides every row in view, and WebKit's own
    // scroll anchoring only sometimes corrects it.
    let anchorKey: string | null = null;
    let anchorViewportTop = 0;
    for (const [key, row] of positions) {
      if (!nextKeys.has(key) || this.movements.has(row.element)) continue;
      if (!intersects(row.rect, viewport)) continue;
      anchorKey = key;
      anchorViewportTop = row.rect.top - viewport.top;
      break;
    }
    return { positions, removed, anchorViewportTop, anchorKey, scrollTop, animate };
  }

  override componentDidUpdate(
    previous: AnimatedRowsProps,
    _state: unknown,
    snapshot: RowSnapshot | null,
  ): void {
    scheduleSidebarTabStop(this.list.current);
    const resetChanged = previous.resetKey !== this.props.resetKey;
    const rowsChanged = !sameRows(previous, this.props);
    const listChanged = rowsChanged || resetChanged;
    if (rowsChanged) touchReorderLiftIn(this.list.current)?.afterRowsCommit();
    if (snapshot === null) {
      if (rowsChanged || resetChanged || previous.ready !== this.props.ready) this.clear();
      if (listChanged) this.reconcileGlideAfterCommit(this.movements, resetChanged);
      return;
    }

    this.cancelMovements();
    const list = this.list.current;
    const overlay = this.overlay.current;
    if (list === null) return;
    this.restoreScroll(snapshot, list);
    // Without motion (first interaction pending or reduced motion) the scroll
    // compensation above is the whole job: reconcile hover in place at the
    // settled layout geometry and return.
    if (!snapshot.animate || overlay === null) {
      if (listChanged) this.reconcileGlideAfterCommit(this.movements, resetChanged);
      return;
    }
    const viewport = list.getBoundingClientRect();
    const origin = overlay.getBoundingClientRect();
    const positions = this.readPositions();

    const pendingMoves: Array<{
      element: HTMLElement;
      keyframes: Keyframe[];
      duration: number;
      delay: number;
    }> = [];
    const movingElements = new Set<HTMLElement>();
    let enterIndex = 0;
    for (const [key, row] of positions) {
      this.removeExit(key);
      const previousRow = snapshot.positions.get(key);
      if (
        !intersects(row.rect, viewport) &&
        (previousRow === undefined || !intersects(previousRow.rect, viewport))
      )
        continue;
      if (previousRow === undefined) {
        const delay = Math.min(enterIndex, MAX_ENTER_STAGGER_ITEMS) * ROW_ENTER_STAGGER_MS;
        enterIndex += 1;
        movingElements.add(row.element);
        pendingMoves.push({
          element: row.element,
          keyframes: [
            { opacity: 0, transform: "translate3d(0, -6px, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
          duration: ROW_ENTER_MS,
          delay,
        });
        continue;
      }
      const dx = Math.round(previousRow.rect.left - row.rect.left);
      const dy = Math.round(previousRow.rect.top - row.rect.top);
      if (dx === 0 && dy === 0 && previousRow.opacity === 1) continue;
      movingElements.add(row.element);
      pendingMoves.push({
        element: row.element,
        keyframes: [
          {
            transform: `translate3d(${String(dx)}px, ${String(dy)}px, 0)`,
            opacity: previousRow.opacity,
          },
          { transform: "translate3d(0, 0, 0)", opacity: 1 },
        ],
        duration: ROW_GLIDE_MS,
        delay: 0,
      });
    }

    // Re-hit-test the stationary pointer synchronously at the settled post-commit
    // layout geometry BEFORE FLIP transforms are applied: stationary rows keep
    // data-hovered="true" and the active glide pill untouched in place, while
    // rows entering FLIP motion cleanly yield until their animation settles.
    if (listChanged) this.reconcileGlideAfterCommit(movingElements, resetChanged);

    for (const pending of pendingMoves) {
      this.move(pending.element, pending.keyframes, pending.duration, pending.delay);
    }

    for (const [key, row] of snapshot.removed) {
      const { element } = row;
      this.removeExit(key);
      Object.assign(element.style, {
        position: "absolute",
        margin: "0",
        transform: "none",
        boxSizing: "border-box",
        left: `${String(Math.round(row.rect.left - origin.left))}px`,
        top: `${String(Math.round(row.rect.top - origin.top))}px`,
        width: `${String(Math.round(row.rect.width))}px`,
        height: `${String(Math.round(row.rect.height))}px`,
      });
      overlay.append(element);
      try {
        const animation = element.animate(
          [
            { opacity: row.opacity, transform: "translate3d(0, 0, 0)" },
            { opacity: 0, transform: "translate3d(0, -4px, 0)" },
          ],
          {
            duration: ROW_EXIT_MS,
            easing: EXIT_EASING,
            fill: "forwards",
          },
        );
        this.exits.set(key, { element, animation });
        animation.onfinish = () => {
          this.removeExit(key);
        };
      } catch {
        element.remove();
      }
    }
  }

  override componentWillUnmount(): void {
    this.uninstallLongPress?.();
    window.removeEventListener("blur", this.clearPointerAndHideGlide);
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.clearPointerAndHideGlide();
    this.radiusCache.clear();
    this.clear();
  }

  /**
   * Re-applies the scroll offset the commit displaced, before the movement
   * animation reads the new positions. The compensation compares the anchor
   * row's viewport-space tops on both sides of the commit: the browser may
   * clamp scrollTop while committing (a collapse can shrink the content below
   * the current offset), and that clamp already moved the anchor back —
   * compensating from content coordinates would correct the clamp a second
   * time and slide the anchor row out of view.
   */
  private restoreScroll(snapshot: RowSnapshot, list: HTMLDivElement): void {
    if (snapshot.anchorKey !== null) {
      const anchor = list.querySelector<HTMLElement>(
        `[data-row-key="${CSS.escape(snapshot.anchorKey)}"]`,
      );
      if (anchor !== null) {
        const delta =
          anchor.getBoundingClientRect().top -
          list.getBoundingClientRect().top -
          snapshot.anchorViewportTop;
        if (delta !== 0) {
          const max = Math.max(0, list.scrollHeight - list.clientHeight);
          list.scrollTop = Math.min(Math.max(list.scrollTop + delta, 0), max);
        }
      }
    }
    if (list.scrollTop !== snapshot.scrollTop) {
      this.compensatedScrollTop = list.scrollTop;
    }
  }

  /** Stop at the first surviving row intersecting the viewport instead of measuring every row in a large list. */
  private findViewportAnchor(
    list: HTMLDivElement,
    viewport: DOMRect,
    nextKeys: ReadonlySet<string>,
  ): { key: string; viewportTop: number } | null {
    const rows = list.querySelectorAll<HTMLElement>("[data-row-key]");
    for (const element of rows) {
      const key = element.dataset.rowKey;
      if (key === undefined || !nextKeys.has(key) || this.movements.has(element)) continue;
      const rect = element.getBoundingClientRect();
      if (intersects(rect, viewport)) {
        return { key, viewportTop: rect.top - viewport.top };
      }
    }
    return null;
  }

  private readPositions(): Map<string, RowPosition> {
    const list = this.list.current;
    if (list === null) return new Map();
    const rows = list.querySelectorAll<HTMLElement>("[data-row-key]");
    return new Map(
      Array.from(rows, (element) => {
        const parsedOpacity = this.movements.has(element)
          ? Number(getComputedStyle(element).opacity)
          : 1;
        return [
          element.dataset.rowKey as string,
          {
            element,
            rect: element.getBoundingClientRect(),
            opacity: Number.isFinite(parsedOpacity) ? parsedOpacity : 1,
          },
        ];
      }),
    );
  }

  private move(element: HTMLElement, keyframes: Keyframe[], duration: number, delay = 0): void {
    let animation: Animation;
    try {
      animation = element.animate(keyframes, {
        duration,
        delay,
        easing: SPRING_EASING,
        fill: delay > 0 ? "backwards" : "none",
      });
    } catch {
      return;
    }
    this.movements.set(element, animation);
    animation.onfinish = () => {
      this.movements.delete(element);
      animation.cancel();
      if (this.movements.size === 0 && this.hoveredRow === null && this.scrollHoverTimer === null) {
        this.scheduleHoverSync();
      }
    };
  }

  private setHoveredRow(row: HTMLElement | null): void {
    if (this.hoveredRow === row) return;
    if (this.hoveredRow !== null) delete this.hoveredRow.dataset.hovered;
    this.hoveredRow = row;
    if (row !== null) row.dataset.hovered = "true";
  }

  private cancelHoverSync(): void {
    if (this.hoverSyncFrame !== null) {
      cancelAnimationFrame(this.hoverSyncFrame);
      this.hoverSyncFrame = null;
    }
  }

  private cancelPointerMoveSync(): void {
    this.pendingPointerTarget = null;
    if (this.pointerMoveFrame !== null) {
      cancelAnimationFrame(this.pointerMoveFrame);
      this.pointerMoveFrame = null;
    }
  }

  private cancelScrollHoverSync(): void {
    if (this.scrollHoverTimer !== null) {
      clearTimeout(this.scrollHoverTimer);
      this.scrollHoverTimer = null;
    }
  }

  private scheduleScrollHoverSync(): void {
    if (this.lastPointer === null || document.hidden) return;
    this.cancelScrollHoverSync();
    this.scrollHoverTimer = setTimeout(() => {
      this.scrollHoverTimer = null;
      this.syncHoverAtLastPointer(this.movements, false);
    }, SCROLL_HOVER_SETTLE_MS);
  }

  private cancelGraceHide(): void {
    if (this.graceHideTimer !== null) {
      clearTimeout(this.graceHideTimer);
      this.graceHideTimer = null;
    }
  }

  private scheduleGraceHide(): void {
    if (this.graceHideTimer !== null) return;
    this.graceHideTimer = setTimeout(() => {
      this.graceHideTimer = null;
      if (this.hoveredRow !== null || this.glideVisible) this.hideGlide();
    }, HOVER_GRACE_HIDE_MS);
  }

  private scheduleHoverSync(allowGrace = false): void {
    if (this.lastPointer === null || document.hidden) return;
    this.cancelHoverSync();
    this.hoverSyncFrame = requestAnimationFrame(() => {
      this.hoverSyncFrame = null;
      this.syncHoverAtLastPointer(this.movements, allowGrace);
    });
  }

  private reconcileGlideAfterCommit(
    blockedRows: Pick<ReadonlySet<HTMLElement>, "has"> = this.movements,
    resetChanged = false,
  ): void {
    if (resetChanged) {
      this.cancelScrollHoverSync();
      this.radiusCache.clear();
    }
    if (this.lastPointer !== null) {
      if (this.scrollHoverTimer !== null) return;
      this.syncHoverAtLastPointer(blockedRows, !resetChanged, resetChanged);
      return;
    }
    if (this.glideSource === "focus") {
      const target = this.glideTarget;
      const list = this.list.current;
      if (
        resetChanged ||
        target === null ||
        list === null ||
        !target.isConnected ||
        !list.contains(target) ||
        blockedRows.has(target)
      ) {
        this.hideGlide();
      } else {
        this.positionGlide(target, "focus", blockedRows);
      }
      return;
    }
    if (this.hoveredRow !== null || this.glideVisible) {
      this.hideGlide();
    }
  }

  private syncHoverAtLastPointer(
    blockedRows: Pick<ReadonlySet<HTMLElement>, "has"> = this.movements,
    allowGrace = false,
    resetChanged = false,
  ): void {
    if (this.lastPointer === null || document.hidden) return;
    const list = this.list.current;
    const row = resolveHoveredRowAtPoint(list, this.lastPointer, blockedRows);
    if (row === null) {
      if (
        allowGrace &&
        list !== null &&
        this.hoveredRow !== null &&
        !blockedRows.has(this.hoveredRow) &&
        typeof document.elementFromPoint === "function"
      ) {
        const hit = document.elementFromPoint(this.lastPointer.x, this.lastPointer.y);
        if (
          hit !== null &&
          list.contains(hit) &&
          hit.closest(NON_ROW_INTERACTIVE_SELECTOR) === null &&
          isPointerInHoverGraceZone(list, this.hoveredRow, this.lastPointer)
        ) {
          this.scheduleGraceHide();
          return;
        }
      }
      if (this.hoveredRow !== null || this.glideVisible) this.hideGlide();
      return;
    }
    this.cancelGraceHide();
    if (
      resetChanged &&
      row !== this.hoveredRow &&
      (this.hoveredRow !== null || this.glideVisible)
    ) {
      this.hideGlide();
    }
    this.positionGlide(row, "pointer", blockedRows);
  }

  private handleVisibilityChange = (): void => {
    if (document.hidden) this.clearPointerAndHideGlide();
  };

  private clearPointerAndHideGlide = (): void => {
    this.lastPointer = null;
    this.compensatedScrollTop = null;
    this.cancelScrollHoverSync();
    this.hideGlide();
  };

  private hideGlide = (): void => {
    this.cancelHoverSync();
    this.cancelPointerMoveSync();
    this.cancelGraceHide();
    this.setHoveredRow(null);
    this.glideTarget = null;
    this.glideSource = null;
    this.glideVisible = false;
    this.glideGeometry = null;
    const list = this.list.current;
    const pill = this.glidePill.current;
    if (list !== null && list.dataset.glideActive !== undefined) {
      delete list.dataset.glideActive;
    }
    if (pill !== null) {
      if (pill.dataset.visible !== undefined) delete pill.dataset.visible;
      if (pill.dataset.instant !== undefined) delete pill.dataset.instant;
    }
  };

  private readRowBorderRadius(row: HTMLElement): string {
    const inlineRadius = row.style.borderRadius;
    if (inlineRadius !== "") return inlineRadius;
    const className = row.className;
    if (typeof className !== "string" || className === "") {
      return getComputedStyle(row).borderRadius;
    }
    const cacheKey = `${row.tagName}|${className}`;
    const cached = this.radiusCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const radius = getComputedStyle(row).borderRadius;
    if (this.radiusCache.size >= MAX_RADIUS_CACHE_ENTRIES) {
      this.radiusCache.clear();
    }
    this.radiusCache.set(cacheKey, radius);
    return radius;
  }

  private positionGlide(
    row: HTMLElement | null,
    source: Exclude<GlideSource, null>,
    blockedRows: Pick<ReadonlySet<HTMLElement>, "has"> = this.movements,
  ): void {
    const list = this.list.current;
    const content = this.content.current;
    const pill = this.glidePill.current;
    if (list === null || content === null || pill === null || row === null || !list.contains(row)) {
      this.hideGlide();
      return;
    }
    const key = row.dataset.rowKey;
    if (key === undefined || key === "empty" || key.startsWith("empty:")) {
      this.hideGlide();
      return;
    }
    if (blockedRows.has(row)) return;

    const contentRect = content.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.width <= 0 || rowRect.height <= 0) {
      this.hideGlide();
      return;
    }
    const geometry: GlideGeometry = {
      x: Math.round(rowRect.left - contentRect.left),
      y: Math.round(rowRect.top - contentRect.top),
      w: Math.round(rowRect.width),
      h: Math.round(rowRect.height),
      radius: this.readRowBorderRadius(row),
    };

    if (
      this.glideTarget === row &&
      this.glideVisible &&
      sameGlideGeometry(this.glideGeometry, geometry)
    ) {
      this.glideSource = source;
      if (source === "pointer") this.setHoveredRow(row);
      return;
    }

    const applyGeometry = (): void => {
      pill.style.setProperty("--row-glide-x", `${geometry.x}px`);
      pill.style.setProperty("--row-glide-y", `${geometry.y}px`);
      pill.style.setProperty("--row-glide-w", `${geometry.w}px`);
      pill.style.setProperty("--row-glide-h", `${geometry.h}px`);
      if (geometry.radius !== "" && geometry.radius !== "0px") {
        pill.style.setProperty("--row-glide-radius", geometry.radius);
      } else {
        pill.style.removeProperty("--row-glide-radius");
      }
      this.glideGeometry = geometry;
    };

    this.glideTarget = row;
    this.glideSource = source;
    if (!this.glideVisible) {
      pill.dataset.instant = "true";
      applyGeometry();
      void pill.offsetWidth;
      delete pill.dataset.instant;
      this.glideVisible = true;
    } else if (!sameGlideGeometry(this.glideGeometry, geometry)) {
      applyGeometry();
    }
    if (source === "pointer") this.setHoveredRow(row);
    if (list.dataset.glideActive !== "true") list.dataset.glideActive = "true";
    if (pill.dataset.visible !== "true") pill.dataset.visible = "true";
  }

  private handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!isHoverPointer(event.pointerType)) {
      this.lastPointer = null;
      this.cancelScrollHoverSync();
      this.cancelPointerMoveSync();
      return;
    }
    if (event.buttons !== 0) return;
    if (
      this.scrollHoverTimer !== null &&
      this.lastPointer !== null &&
      event.clientX === this.lastPointer.x &&
      event.clientY === this.lastPointer.y
    ) {
      return;
    }
    this.cancelScrollHoverSync();
    this.lastPointer = { x: event.clientX, y: event.clientY };
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest<HTMLElement>("[data-row-key]") ?? null;
    if (
      row !== null &&
      row === this.glideTarget &&
      this.glideVisible &&
      this.glideSource === "pointer" &&
      this.hoveredRow === row
    ) {
      this.cancelPointerMoveSync();
      this.cancelGraceHide();
      return;
    }
    if (
      row === null &&
      this.hoveredRow === null &&
      !this.glideVisible &&
      this.graceHideTimer === null
    ) {
      this.cancelPointerMoveSync();
      return;
    }
    this.pendingPointerTarget = target;
    if (this.pointerMoveFrame === null) {
      if (typeof requestAnimationFrame === "function") {
        this.pointerMoveFrame = requestAnimationFrame(() => {
          this.pointerMoveFrame = null;
          this.flushPointerMove();
        });
      } else {
        this.flushPointerMove();
      }
    }
  };

  private flushPointerMove(): void {
    const target = this.pendingPointerTarget;
    this.pendingPointerTarget = null;
    if (this.lastPointer === null || document.hidden) return;
    const list = this.list.current;
    if (target !== null && !target.isConnected) {
      this.syncHoverAtLastPointer(this.movements, true);
      return;
    }
    const row = target?.closest<HTMLElement>("[data-row-key]") ?? null;
    if (row === null || list === null || !list.contains(row)) {
      if (
        list !== null &&
        this.hoveredRow !== null &&
        target !== null &&
        list.contains(target) &&
        target.closest(NON_ROW_INTERACTIVE_SELECTOR) === null &&
        isPointerInHoverGraceZone(list, this.hoveredRow, this.lastPointer)
      ) {
        this.scheduleGraceHide();
        return;
      }
      if (this.hoveredRow !== null || this.glideVisible) this.hideGlide();
      return;
    }
    const key = row.dataset.rowKey;
    if (key === undefined || key === "empty" || key.startsWith("empty:")) {
      if (this.hoveredRow !== null || this.glideVisible) this.hideGlide();
      return;
    }
    if (this.movements.has(row)) {
      if (this.hoveredRow !== null || this.glideVisible) this.hideGlide();
      return;
    }
    this.cancelGraceHide();
    if (
      row === this.glideTarget &&
      this.glideVisible &&
      this.glideSource === "pointer" &&
      this.hoveredRow === row
    ) {
      return;
    }
    this.positionGlide(row, "pointer");
  }

  private handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    const compensatedScrollTop = this.compensatedScrollTop;
    this.compensatedScrollTop = null;
    if (
      compensatedScrollTop !== null &&
      this.list.current !== null &&
      Math.abs(this.list.current.scrollTop - compensatedScrollTop) <= 0.5
    ) {
      if (this.lastPointer !== null && this.scrollHoverTimer === null) {
        this.syncHoverAtLastPointer();
      }
      this.props.onScroll?.(event);
      return;
    }
    if (this.lastPointer !== null) {
      this.cancelPointerMoveSync();
      if (
        this.glideSource !== "focus" &&
        (this.hoveredRow !== null ||
          this.glideVisible ||
          this.hoverSyncFrame !== null ||
          this.graceHideTimer !== null)
      ) {
        this.hideGlide();
      }
      this.scheduleScrollHoverSync();
    }
    this.props.onScroll?.(event);
  };

  private handlePointerDownCapture = (event: PointerEvent<HTMLDivElement>): void => {
    this.armed = true;
    this.cancelScrollHoverSync();
    this.cancelPointerMoveSync();
    if (!isHoverPointer(event.pointerType)) {
      this.lastPointer = null;
      if (this.hoveredRow !== null || this.glideVisible) this.hideGlide();
      return;
    }
    this.lastPointer = { x: event.clientX, y: event.clientY };
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest<HTMLElement>("[data-row-key]") ?? null;
    if (row !== null && this.list.current?.contains(row)) this.cancelGraceHide();
    if (this.hoveredRow !== null && this.hoveredRow !== row) this.setHoveredRow(null);
  };

  private handleFocusCapture = (event: FocusEvent<HTMLDivElement>): void => {
    focusSidebarTabStop(this.list.current, event.target);
    const target = event.target instanceof HTMLElement ? event.target : null;
    const row = target?.closest<HTMLElement>("[data-row-key]") ?? null;
    if (row === null) return;
    let focusVisible = false;
    try {
      focusVisible =
        row.matches(":focus-visible") || (target !== null && target.matches(":focus-visible"));
    } catch {
      focusVisible = false;
    }
    if (focusVisible) {
      this.cancelScrollHoverSync();
      this.cancelPointerMoveSync();
      this.cancelGraceHide();
      this.lastPointer = null;
      this.positionGlide(row, "focus");
      this.setHoveredRow(null);
    }
  };

  private handleBlurCapture = (event: FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    if (next !== null && this.list.current?.contains(next)) return;
    if (this.glideSource === "focus" || this.lastPointer === null) {
      this.hideGlide();
    }
  };

  private cancelMovements(): void {
    for (const animation of this.movements.values()) {
      animation.onfinish = null;
      animation.cancel();
    }
    this.movements.clear();
  }

  private removeExit(key: string): void {
    const exit = this.exits.get(key);
    if (exit === undefined) return;
    exit.animation.onfinish = null;
    exit.animation.cancel();
    exit.element.remove();
    this.exits.delete(key);
  }

  private clear(): void {
    this.cancelMovements();
    for (const key of this.exits.keys()) this.removeExit(key);
  }

  override render(): ReactNode {
    return (
      <>
        <div
          ref={this.list}
          className={clsx(this.props.className, longPressCss.rows)}
          role="tree"
          aria-label={this.props.label}
          onScroll={this.handleScroll}
          onKeyDown={navigateSidebar}
          onPointerMove={this.handlePointerMove}
          onPointerLeave={this.clearPointerAndHideGlide}
          onDragStartCapture={this.clearPointerAndHideGlide}
          onFocusCapture={this.handleFocusCapture}
          onBlurCapture={this.handleBlurCapture}
          onPointerDownCapture={this.handlePointerDownCapture}
          onKeyDownCapture={() => {
            this.armed = true;
            this.lastPointer = null;
          }}
        >
          <div ref={this.content} className={css.content}>
            <div ref={this.glidePill} className={css.glidePill} aria-hidden="true" />
            {this.props.children}
          </div>
        </div>
        <div ref={this.overlay} className={css.exits} aria-hidden="true" />
      </>
    );
  }
}
