/** React-commit-driven movement and entry/exit fades for the sidebar's keyed rows. */
import { Component, createRef, type ReactNode, type RefObject, type UIEventHandler } from "react";
import css from "./AnimatedRows.module.css";
import { navigateSidebar, syncSidebarTabStop } from "./sidebar-keyboard.ts";

const ROW_FADE_MS = 100;
const ROW_GLIDE_MS = 200;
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
  scrollRef?: RefObject<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
}

interface RowPosition {
  element: HTMLElement;
  rect: DOMRect;
  opacity: number;
}

interface RowSnapshot {
  positions: Map<string, RowPosition>;
  removed: Map<string, RowPosition>;
  /** Viewport-space top of the anchor row before the commit, used to cancel scroll drift. */
  anchorViewportTop: number;
  anchorKey: string | null;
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

/**
 * Animates keyed sidebar rows only when their rendered membership or order changes.
 * Motion starts after the first pointer or keyboard input inside the mounted list.
 * The parent supplies a positioned container for the inert exit overlay.
 */
export class AnimatedRows extends Component<AnimatedRowsProps> {
  private armed = false;
  private readonly localList = createRef<HTMLDivElement>();
  private readonly overlay = createRef<HTMLDivElement>();
  private readonly movements = new Map<HTMLElement, Animation>();
  private readonly exits = new Map<string, { element: HTMLElement; animation: Animation }>();

  private get list(): RefObject<HTMLDivElement> {
    return this.props.scrollRef ?? this.localList;
  }

  override componentDidMount(): void {
    syncSidebarTabStop(this.list.current);
  }

  override getSnapshotBeforeUpdate(previous: AnimatedRowsProps): RowSnapshot | null {
    const list = this.list.current;
    if (
      sameRows(previous, this.props) ||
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

    const viewport = list.getBoundingClientRect();
    const nextKeys = new Set(this.props.rowKeys);
    if (!animate) {
      const anchor = this.findViewportAnchor(list, viewport, nextKeys);
      return {
        positions: new Map(),
        removed: new Map(),
        anchorViewportTop: anchor?.viewportTop ?? 0,
        anchorKey: anchor?.key ?? null,
        animate: false,
      };
    }

    const positions = this.readPositions();
    const removed = new Map<string, RowPosition>();
    for (const [key, row] of positions) {
      if (nextKeys.has(key) || !intersects(row.rect, viewport)) continue;
      const clone = row.element.cloneNode(true) as HTMLElement;
      clone.removeAttribute("data-row-key");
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
    return { positions, removed, anchorViewportTop, anchorKey, animate };
  }

  override componentDidUpdate(
    previous: AnimatedRowsProps,
    _state: unknown,
    snapshot: RowSnapshot | null,
  ): void {
    syncSidebarTabStop(this.list.current);
    if (snapshot === null) {
      if (
        !sameRows(previous, this.props) ||
        previous.resetKey !== this.props.resetKey ||
        previous.ready !== this.props.ready
      )
        this.clear();
      return;
    }

    this.cancelMovements();
    const list = this.list.current as HTMLDivElement;
    const overlay = this.overlay.current as HTMLDivElement;
    this.restoreScroll(snapshot, list);
    // Without motion (first interaction pending or reduced motion) the scroll
    // compensation above is the whole job: the rows settle where the commit
    // and the restored offset put them.
    if (!snapshot.animate) return;
    const viewport = list.getBoundingClientRect();
    const origin = overlay.getBoundingClientRect();
    const positions = this.readPositions();

    for (const [key, row] of positions) {
      this.removeExit(key);
      const previousRow = snapshot.positions.get(key);
      if (
        !intersects(row.rect, viewport) &&
        (previousRow === undefined || !intersects(previousRow.rect, viewport))
      )
        continue;
      if (previousRow === undefined) {
        this.move(row.element, [{ opacity: 0 }, { opacity: 1 }], ROW_FADE_MS);
        continue;
      }
      const dx = previousRow.rect.left - row.rect.left;
      const dy = previousRow.rect.top - row.rect.top;
      if (dx === 0 && dy === 0 && previousRow.opacity === 1) continue;
      this.move(
        row.element,
        [
          {
            transform: `translate(${String(dx)}px, ${String(dy)}px)`,
            opacity: previousRow.opacity,
          },
          { transform: "translate(0, 0)", opacity: 1 },
        ],
        ROW_GLIDE_MS,
      );
    }

    for (const [key, row] of snapshot.removed) {
      const { element } = row;
      this.removeExit(key);
      Object.assign(element.style, {
        position: "absolute",
        margin: "0",
        transform: "none",
        boxSizing: "border-box",
        left: `${String(row.rect.left - origin.left)}px`,
        top: `${String(row.rect.top - origin.top)}px`,
        width: `${String(row.rect.width)}px`,
        height: `${String(row.rect.height)}px`,
      });
      overlay.append(element);
      const animation = element.animate([{ opacity: row.opacity }, { opacity: 0 }], {
        duration: ROW_FADE_MS,
        easing: "ease-out",
        fill: "forwards",
      });
      this.exits.set(key, { element, animation });
      animation.onfinish = () => {
        this.removeExit(key);
      };
    }
  }

  override componentWillUnmount(): void {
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
    if (snapshot.anchorKey === null) return;
    const anchor = list.querySelector<HTMLElement>(
      `[data-row-key="${CSS.escape(snapshot.anchorKey)}"]`,
    );
    if (anchor === null) return;
    const delta =
      anchor.getBoundingClientRect().top -
      list.getBoundingClientRect().top -
      snapshot.anchorViewportTop;
    if (delta === 0) return;
    const max = list.scrollHeight - list.clientHeight;
    list.scrollTop = Math.min(Math.max(list.scrollTop + delta, 0), max);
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
    const list = this.list.current as HTMLDivElement;
    const rows = list.querySelectorAll<HTMLElement>("[data-row-key]");
    return new Map(
      Array.from(rows, (element) => [
        element.dataset.rowKey as string,
        {
          element,
          rect: element.getBoundingClientRect(),
          opacity: this.movements.has(element) ? Number(getComputedStyle(element).opacity) : 1,
        },
      ]),
    );
  }

  private move(element: HTMLElement, keyframes: Keyframe[], duration: number): void {
    const animation = element.animate(keyframes, { duration, easing: "ease-out" });
    this.movements.set(element, animation);
    animation.onfinish = () => {
      this.movements.delete(element);
      animation.cancel();
    };
  }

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
          className={this.props.className}
          role="tree"
          aria-label={this.props.label}
          onScroll={this.props.onScroll}
          onKeyDown={navigateSidebar}
          onFocusCapture={() => syncSidebarTabStop(this.list.current)}
          onPointerDownCapture={() => {
            this.armed = true;
          }}
          onKeyDownCapture={() => {
            this.armed = true;
          }}
        >
          {this.props.children}
        </div>
        <div ref={this.overlay} className={css.exits} aria-hidden="true" />
      </>
    );
  }
}
