/**
 * Visuals of a touch reorder: the held item follows the finger while the others
 * slide aside to show where it would land. It works on the DOM directly, from
 * geometry measured once, so a moving finger neither renders nor reads layout.
 */

/** Insert position a touch drag resolves to. */
export interface TouchDropSlot {
  readonly id: string;
  readonly half: "before" | "after";
}

/** One sibling that can trade places, in list order. */
export interface TouchReorderItem {
  readonly id: string;
  readonly element: HTMLElement;
}

/** The held item and everything it can trade places with, including itself. */
export interface TouchReorderItems {
  readonly source: string;
  readonly items: readonly TouchReorderItem[];
}

interface Box {
  readonly top: number;
  readonly height: number;
}

/** Overlap past a neighbor's middle before places change, so a resting finger cannot flicker. */
const SWAP_HYSTERESIS_PX = 4;
/** Farthest the held item leaves the list, however far the finger goes. */
const OVERSHOOT_PX = 32;
/** Match `--dsw-duration-normal` and `--dsw-ease-snappy`, which the stylesheet moves the items with. */
const SETTLE_MS = 200;
const SETTLE_EASING = "cubic-bezier(0.2, 0.9, 0.28, 1)";
/** How long a dropped item waits in its new place for an order the Host confirms. */
const CONFIRM_MS = 2000;

const bottomOf = (box: Box): number => box.top + box.height;

/** Place the held item takes: it passes a neighbor when its leading edge crosses the middle. */
export function touchReorderIndex(
  boxes: readonly Box[],
  source: number,
  offset: number,
  current: number,
): number {
  const held = boxes[source]!;
  const middle = (index: number): number => boxes[index]!.top + boxes[index]!.height / 2;
  let index = source;
  if (offset > 0) {
    const edge = bottomOf(held) + offset;
    while (index + 1 < boxes.length) {
      const slack = index + 1 <= current ? -SWAP_HYSTERESIS_PX : SWAP_HYSTERESIS_PX;
      if (edge <= middle(index + 1) + slack) break;
      index += 1;
    }
  } else {
    const edge = held.top + offset;
    while (index > 0) {
      const slack = index - 1 >= current ? SWAP_HYSTERESIS_PX : -SWAP_HYSTERESIS_PX;
      if (edge >= middle(index - 1) + slack) break;
      index -= 1;
    }
  }
  return index;
}

/**
 * Distance each item moves from its current place once the held one rests at `index`.
 * The gaps stay where they are in the sequence: one can hold a row that does not take
 * part, such as a pin of another Host.
 */
export function touchReorderOffsets(
  boxes: readonly Box[],
  source: number,
  index: number,
): readonly number[] {
  const order = boxes.map((_, at) => at);
  order.splice(index, 0, ...order.splice(source, 1));
  const offsets = boxes.map(() => 0);
  let top = boxes[0]!.top;
  for (const [place, at] of order.entries()) {
    offsets[at] = top - boxes[at]!.top;
    const following = boxes[place + 1];
    if (following !== undefined) top += boxes[at]!.height + following.top - bottomOf(boxes[place]!);
  }
  return offsets;
}

/** Keep the held item inside the list, giving way progressively past either end. */
export function touchReorderOffset(boxes: readonly Box[], source: number, wanted: number): number {
  const held = boxes[source]!;
  const min = boxes[0]!.top - held.top;
  const max = bottomOf(boxes[boxes.length - 1]!) - bottomOf(held);
  const inside = Math.min(Math.max(wanted, min), max);
  const past = wanted - inside;
  return inside + (past * OVERSHOOT_PX) / (Math.abs(past) + OVERSHOOT_PX);
}

/** Lift shown in each sidebar list, so the list can keep it in step with its commits. */
const lifts = new WeakMap<Element, TouchReorderLift>();

export function touchReorderLiftIn(list: Element | null): TouchReorderLift | undefined {
  return list === null ? undefined : lifts.get(list);
}

export class TouchReorderLift {
  private readonly collect: () => TouchReorderItems | null;
  private readonly scroller: HTMLElement | null;
  private readonly list: Element | null;
  private items: readonly TouchReorderItem[] = [];
  private boxes: readonly Box[] = [];
  private source = -1;
  private index = -1;
  /** Viewport top of the items' container when the scroller is at 0. */
  private origin = 0;
  /** Distance from the held item's top to the finger. */
  private grab = 0;
  private clientY: number;
  private phase: "held" | "dropped" | "settling" | "done" = "held";
  private timer: number | undefined;
  /** Where the held item was drawn right before the list committed new rows. */
  private drawnTop: number | null = null;

  constructor(
    collect: () => TouchReorderItems | null,
    scroller: HTMLElement | null,
    clientY: number,
  ) {
    this.collect = collect;
    this.scroller = scroller;
    this.clientY = clientY;
    if (!this.measure()) {
      this.phase = "done";
      this.list = null;
      return;
    }
    this.list = this.held.closest('[role="tree"]');
    if (this.list !== null) {
      const earlier = lifts.get(this.list);
      if (earlier !== undefined) {
        // It may still hold an ancestor of this item away from its place.
        earlier.clear();
        this.measure();
      }
      lifts.set(this.list, this);
    }
    this.grab = clientY - this.restingTop();
    this.show();
  }

  /** Follow the finger. Returns whether the item changed places. */
  move(clientY: number): boolean {
    this.clientY = clientY;
    if (this.phase !== "held") return false;
    const wanted = clientY - this.grab - this.restingTop();
    const offset = touchReorderOffset(this.boxes, this.source, wanted);
    this.held.style.transform = `translate3d(0, ${offset}px, 0)`;
    const index = touchReorderIndex(this.boxes, this.source, offset, this.index);
    if (index === this.index) return false;
    this.index = index;
    this.shift(index);
    return true;
  }

  /** Where the item would land, or null while it is over its own place. */
  slot(): TouchDropSlot | null {
    if (this.phase !== "held" || this.index === this.source) return null;
    return {
      id: this.items[this.index]!.id,
      half: this.index > this.source ? "after" : "before",
    };
  }

  /** Rest in the new place until the list renders the order, or return if it never does. */
  drop(): void {
    if (this.phase !== "held") return;
    this.phase = "dropped";
    this.rest(this.index);
    this.timer = window.setTimeout(() => this.cancel(), CONFIRM_MS);
  }

  /** Return everything to its own place. */
  cancel(): void {
    if (this.phase === "done") return;
    this.phase = "settling";
    window.clearTimeout(this.timer);
    this.rest(this.source);
    this.timer = window.setTimeout(() => this.clear(), SETTLE_MS);
  }

  /** Remove every trace at once. */
  clear(): void {
    window.clearTimeout(this.timer);
    this.phase = "done";
    if (this.list !== null && lifts.get(this.list) === this) lifts.delete(this.list);
    this.strip();
  }

  /** The list is about to commit other rows or another order. */
  beforeRowsCommit(): void {
    if (this.phase !== "done") this.drawnTop = this.held.getBoundingClientRect().top;
  }

  /** The list committed them; its own measurements must see the items where they belong. */
  afterRowsCommit(): void {
    const drawnTop = this.drawnTop;
    this.drawnTop = null;
    if (this.phase === "done" || drawnTop === null) return;
    if (this.phase === "held") {
      const before = this.items;
      const target = before[this.index]!.id;
      if (!this.measure()) {
        this.clear();
        return;
      }
      const kept = new Set(this.items.map(({ element }) => element));
      this.strip(before.filter(({ element }) => !kept.has(element)));
      const index = this.items.findIndex(({ id }) => id === target);
      if (index !== -1) this.index = index;
      this.show();
      this.shift(this.index);
      this.move(this.clientY);
      return;
    }
    if (this.phase === "dropped") {
      // Another part of the list changed; the new order is still on its way.
      const now = this.collect()?.items;
      if (now?.length === this.items.length && now.every(({ id }, at) => id === this.items[at]!.id))
        return;
    }
    const held = this.held;
    this.clear();
    if (!held.isConnected || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const distance = drawnTop - held.getBoundingClientRect().top;
    if (Math.abs(distance) < 1) return;
    held.dataset.touchLifted = "landing";
    const landing = held.animate(
      [{ transform: `translate3d(0, ${distance}px, 0)` }, { transform: "none" }],
      { duration: SETTLE_MS, easing: SETTLE_EASING },
    );
    const finish = (): void => {
      if (held.dataset.touchLifted === "landing") delete held.dataset.touchLifted;
    };
    landing.onfinish = finish;
    landing.oncancel = finish;
  }

  private get held(): HTMLElement {
    return this.items[this.source]!.element;
  }

  /** Viewport top of the held item's own place at the current scroll offset. */
  private restingTop(): number {
    return this.origin - (this.scroller?.scrollTop ?? 0) + this.boxes[this.source]!.top;
  }

  /**
   * Read the layout places. `offsetTop` leaves out transforms, so rows that are
   * still gliding from an earlier change are measured where they end up.
   */
  private measure(): boolean {
    const collected = this.collect();
    const source = collected?.items.findIndex(({ id }) => id === collected.source) ?? -1;
    if (collected === null || source === -1) return false;
    const container = collected.items[source]!.element.parentElement;
    if (container === null) return false;
    const inside = collected.items[source]!.element.offsetParent === container;
    const base = inside ? -container.clientTop : container.offsetTop;
    this.items = collected.items;
    this.boxes = collected.items.map(({ element }) => ({
      top: element.offsetTop - base,
      height: element.offsetHeight,
    }));
    this.source = source;
    this.index = source;
    this.origin = container.getBoundingClientRect().top + (this.scroller?.scrollTop ?? 0);
    return true;
  }

  private show(): void {
    for (const [index, { element }] of this.items.entries()) {
      if (index === this.source) element.dataset.touchLifted = "held";
      else element.dataset.touchMakesWay = "";
    }
  }

  private shift(index: number): void {
    const offsets = touchReorderOffsets(this.boxes, this.source, index);
    for (const [at, { element }] of this.items.entries()) {
      if (at === this.source) continue;
      element.style.transform = offsets[at] === 0 ? "" : `translate3d(0, ${offsets[at]}px, 0)`;
    }
  }

  private rest(index: number): void {
    this.held.dataset.touchLifted = "settling";
    const offset = touchReorderOffsets(this.boxes, this.source, index)[this.source]!;
    this.held.style.transform = `translate3d(0, ${offset}px, 0)`;
    this.shift(index);
  }

  private strip(items = this.items): void {
    for (const { element } of items) {
      element.style.transform = "";
      delete element.dataset.touchLifted;
      delete element.dataset.touchMakesWay;
    }
  }
}
