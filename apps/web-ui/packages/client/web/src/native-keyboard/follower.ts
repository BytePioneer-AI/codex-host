/**
 * Moves the composer and transcript together with the iOS software keyboard.
 *
 * The shell keeps the web view at the larger of the two layouts while the keyboard moves and
 * resizes it once, when the affected strip is covered. In between, the page replays the
 * keyboard's own path as `translate` offsets and drops them in the frame the resize lands in,
 * so the swap to the final layout does not show.
 * @module @deepseek-ai/dsh-client-web/src/native-keyboard/follower
 */
import { offsetAt, remainingOffsets, type KeyboardPath, type KeyboardTravel } from "./motion.ts";
import {
  floatingControls,
  keyboardDismissRegion,
  resolveKeyboardSurface,
  tallestChild,
  type KeyboardDismissRegion,
  type KeyboardSurface,
} from "./surface.ts";

export type NativeKeyboardEvent = { readonly viewHeight: number } & (
  | {
      readonly type: "prepare";
      readonly from: number;
      readonly to: number;
      readonly layout: number;
    }
  | ({ readonly type: "move" } & KeyboardPath)
  | {
      readonly type: "track";
      readonly inset: number;
      readonly layout: number;
      /** Shell clock in ms; only differences mean anything. */
      readonly at: number;
    }
  | { readonly type: "rest"; readonly inset: number }
);

/** `window.__codexhostNativeKeyboard`, injected by iOS shells that can follow. */
export interface NativeKeyboardBridge {
  readonly version: 1;
  configure(options: {
    readonly follow: boolean;
    readonly dismissRegion: KeyboardDismissRegion | null;
  }): void;
  settled(): void;
  onEvent(listener: (event: NativeKeyboardEvent) => void): () => void;
}

/** Where things are on screen, offsets included. */
interface Shown {
  /** Bottom edge of the composer. */
  readonly anchor: number;
  /** Position of the transcript's rows; only differences matter. */
  readonly content: number;
  readonly atBottom: boolean;
}

interface Travels {
  /** Bottom edge of the composer without offsets. */
  readonly anchor: number;
  readonly composer: KeyboardTravel;
  readonly transcript: KeyboardTravel;
}

/** One trip of the keyboard, by animation or under a finger, until the page is at rest again. */
interface Motion {
  /** Inset the web view is laid out for meanwhile. */
  readonly layout: number;
  /** What was on screen with the keyboard at `from`. */
  readonly before: Shown;
  readonly from: number;
  /** Where the keyboard is heading, or is held. */
  to: number;
  dragging: boolean;
  /** Known once the layout for the motion is in place. */
  travels: Travels | null;
  path: KeyboardPath | null;
}

const LAYOUT_TOLERANCE_PX = 1.5;
/** Same reach as the transcript's own tail-follow. */
const AT_BOTTOM_PX = 4;
/** The next step never came: give up rather than leave the page shifted. */
const STEP_TIMEOUT_MS = 600;
const CORRECTION_MS = 140;
/** Age of a dragged keyboard's position by the time the page shows it. */
const DRAG_LATENCY_MS = 20;

function verticalOffset(element: HTMLElement): number {
  const offset = Number.parseFloat(getComputedStyle(element).translate.split(" ")[1] ?? "0");
  return Number.isFinite(offset) ? offset : 0;
}

function translateY(offset: number): string {
  return `0 ${offset.toFixed(2)}px`;
}

export class NativeKeyboardFollower {
  private field: EventTarget | null = null;
  private surface: KeyboardSurface | null = null;
  private motion: Motion | null = null;
  private viewHeight = 0;
  /** Inset the web view last rested at. */
  private restInset = 0;
  /** How much less than the keyboard a composer travels, because it sheds safe-area padding. */
  private readonly slack = new Map<KeyboardSurface["kind"], number>();
  /** The composer and what floats above it. */
  private docked: readonly HTMLElement[] = [];
  /** Elements carrying an offset in their style. */
  private readonly shifted = new Set<HTMLElement>();
  private animations: Animation[] = [];
  private spacer: HTMLElement | null = null;
  private timer: number | undefined;
  /** Last reported position of a dragged keyboard. */
  private dragged = { inset: 0, at: 0 };
  private configured = "";
  private layoutObserver: ResizeObserver | null = null;
  /** `documentElement`, plus the current surface's composer and transcript. */
  private layoutTargets: readonly HTMLElement[] = [];

  constructor(
    private readonly bridge: NativeKeyboardBridge,
    private readonly win: Window,
  ) {}

  /** Attach to the page. @returns Detaches and restores the page. */
  install(): () => void {
    const { win } = this;
    const onFocusIn = (event: FocusEvent): void => {
      this.adopt(event.target);
    };
    const onBlur = (): void => {
      // Focus went into an iframe, whose fields the page cannot place.
      if (win.document.activeElement instanceof HTMLIFrameElement) this.adopt(null);
    };
    const onResize = (): void => {
      this.layoutChanged();
    };
    const unsubscribe = this.bridge.onEvent((event) => {
      this.handle(event);
    });
    win.document.addEventListener("focusin", onFocusIn);
    win.addEventListener("blur", onBlur);
    win.addEventListener("resize", onResize);
    // WebKit paints the new layout a frame ahead of the resize event. A wrapping draft grows the
    // composer and shrinks the transcript without changing the page's outer size.
    const observer = new ResizeObserver(onResize);
    this.layoutObserver = observer;
    this.observeLayout();
    return () => {
      unsubscribe();
      win.document.removeEventListener("focusin", onFocusIn);
      win.removeEventListener("blur", onBlur);
      win.removeEventListener("resize", onResize);
      observer.disconnect();
      this.layoutObserver = null;
      this.layoutTargets = [];
      this.finish();
    };
  }

  /** Focus moved: tell the shell, ahead of the keyboard, whether the page can follow. */
  private adopt(field: EventTarget | null): void {
    const surface = resolveKeyboardSurface(field, this.win.innerHeight);
    if (surface?.composer !== this.surface?.composer) this.finish();
    this.field = field;
    this.surface = surface;
    this.observeLayout();
    this.configureSurface();
  }

  /** Watch the page, and the composer and transcript that decide the dismiss region. */
  private observeLayout(): void {
    const observer = this.layoutObserver;
    if (observer === null) return;
    const targets: HTMLElement[] = [];
    for (const element of [
      this.win.document.documentElement,
      this.surface?.composer,
      this.surface?.transcript,
    ]) {
      if (element != null && !targets.includes(element)) targets.push(element);
    }
    const previous = this.layoutTargets;
    if (
      targets.length === previous.length &&
      targets.every((element, index) => element === previous[index])
    ) {
      return;
    }
    for (const element of previous) observer.unobserve(element);
    for (const element of targets) observer.observe(element);
    this.layoutTargets = targets;
  }

  private configureSurface(): void {
    const options = {
      follow: this.surface !== null,
      dismissRegion: keyboardDismissRegion(this.surface),
    };
    const key = JSON.stringify(options);
    if (key === this.configured) return;
    this.configured = key;
    this.bridge.configure(options);
  }

  private handle(event: NativeKeyboardEvent): void {
    this.viewHeight = event.viewHeight;
    switch (event.type) {
      case "prepare":
        this.prepare(event.from, event.to, event.layout);
        break;
      case "move":
        if (this.motion === null) break;
        this.motion.path = event;
        this.play(this.motion);
        break;
      case "track":
        this.track(event.inset, event.layout, event.at);
        break;
      case "rest":
        this.restInset = event.inset;
        // Otherwise the resize it announces is still on its way.
        if (this.motion !== null && this.hasLayout(event.inset) && !this.settle()) this.finish();
        if (this.motion === null) this.configureSurface();
        break;
    }
  }

  private hasLayout(inset: number): boolean {
    // `innerHeight` only changes with the resize event, a frame after the layout does.
    const { clientHeight } = this.win.document.documentElement;
    return Math.abs(this.viewHeight - clientHeight - inset) <= LAYOUT_TOLERANCE_PX;
  }

  private layoutChanged(): void {
    const { motion } = this;
    if (motion === null || this.settle()) {
      this.configureSurface();
      return;
    }
    if (!this.hasLayout(motion.layout)) this.finish();
    else if (motion.travels === null) this.place(motion);
  }

  // --- The trip ------------------------------------------------------------

  /** The keyboard is about to move, and the web view is about to get the layout for it. */
  private prepare(from: number, to: number, layout: number): void {
    const { motion } = this;
    this.giveUpAfter(STEP_TIMEOUT_MS);
    const unplacedDrag = motion?.dragging === true && motion.travels === null;
    if (motion === null || motion.layout !== layout || unplacedDrag) {
      this.begin(from, to, layout, false);
      return;
    }
    // Turned around, or let go by the finger.
    motion.to = to;
    motion.path = null;
    if (motion.dragging && to === layout) this.releaseScrollRange(motion, from);
    motion.dragging = false;
  }

  private begin(from: number, to: number, layout: number, dragging: boolean): void {
    // Focus can slip into an iframe without an event reaching this document.
    const { activeElement } = this.win.document;
    if (to > from && activeElement !== this.field) this.adopt(activeElement);
    // The first message turns a centered composer into a docked one.
    if (this.surface?.kind === "hero" || this.surface?.composer?.isConnected === false) {
      this.surface = resolveKeyboardSurface(this.field, this.win.innerHeight);
      this.observeLayout();
    }
    const { surface } = this;
    if (surface === null) return;
    const before = this.shown(surface);
    this.clearOffsets();
    this.removeSpacer();
    const { composer, transcript } = surface;
    this.docked = [
      ...(composer === undefined ? [] : [composer]),
      ...(transcript === undefined ? [] : floatingControls(transcript)),
    ];
    const motion = { layout, before, from, to, dragging, travels: null, path: null };
    this.motion = motion;
    if (dragging) this.keepScrollRange(from - layout);
    if (this.hasLayout(layout)) this.place(motion);
  }

  /** The layout for the motion is in place: work out the distances and hide the change. */
  private place(motion: Motion): void {
    const { surface } = this;
    if (surface === null) return;
    const { layout, before, from, to } = motion;
    const anchor = this.anchorBottom(surface);
    let composer = 0;
    let transcript = 0;
    if (from > layout) {
      // Everything starts out displaced from the taller layout.
      const distance = from - layout;
      const travel = anchor - before.anchor;
      const scrolled = -(surface.transcript?.scrollTop ?? 0) - before.content;
      // Safe-area slack is only the gap between a hidden keyboard and a shown one.
      if (from === this.restInset && layout === 0 && from > 0) {
        this.learnSlack(surface, distance, travel);
      }
      composer = travel / distance;
      // A transcript pinned to the bottom re-pins itself above the composer: keep them together.
      if (scrolled >= 1 && !motion.dragging) transcript = Math.min(scrolled / distance, composer);
    } else if (to > layout) {
      const distance = to - layout;
      const travel = this.expectedTravel(surface, distance, layout);
      composer = travel / distance;
      if (before.atBottom) transcript = this.pushedBy(surface, distance, travel) / distance;
    }
    motion.travels = {
      anchor,
      composer: { layout, ratio: composer },
      transcript: { layout, ratio: transcript },
    };
    this.hold(motion.travels, motion.dragging ? to : from);
    this.play(motion);
  }

  /** Replay the keyboard's path, once both the path and the distances are known. */
  private play(motion: Motion): void {
    const { path, travels } = motion;
    if (path === null || travels === null) return;
    const now = this.win.performance.now();
    const elapsed = Date.now() - path.startedAt;
    const moving = this.moving(travels).map(([element, travel]) => ({
      element,
      travel,
      shown: verticalOffset(element),
    }));
    this.cancelAnimations();
    for (const { element, travel, shown } of moving) {
      const { duration, offsets } = remainingOffsets(path, travel, shown, elapsed);
      // Takes over by itself when the animation ends.
      this.shift(element, offsetAt(travel, motion.to));
      const animation = element.animate(
        offsets.map((offset) => ({ translate: translateY(offset) })),
        // Hold the first offset until the timeline reaches the new animation's start time.
        { duration, fill: "backwards" },
      );
      // The timeline's own clock stands still between frames, up to a frame off.
      animation.startTime = now;
      this.animations.push(animation);
    }
    this.giveUpAfter(path.duration - elapsed + STEP_TIMEOUT_MS);
    if (motion.to !== motion.layout) this.reportSettled(motion, path);
  }

  /** Let the shell resize the web view once nothing in it moves any more. */
  private reportSettled(motion: Motion, path: KeyboardPath): void {
    // The frame without the animations has to be on screen first. Dropping them in the same frame
    // as the resize shows the new layout with the old offsets for an instant.
    const nextFrame = (): void => {
      this.win.requestAnimationFrame(() => {
        if (this.motion === motion && motion.path === path) this.bridge.settled();
      });
    };
    void Promise.all(this.animations.map((animation) => animation.finished)).then(
      nextFrame,
      () => undefined,
    );
  }

  /** Swap the offsets for the final layout within this frame. @returns whether it is in place. */
  private settle(): boolean {
    const { docked, motion, surface } = this;
    if (motion === null || surface === null || motion.dragging) return false;
    const { layout, to, travels } = motion;
    if (travels === null || to === layout || !this.hasLayout(to)) return false;
    this.finish();
    if (surface.transcript !== undefined) {
      surface.transcript.scrollTop -= offsetAt(travels.transcript, to);
    }
    const anchor = this.anchorBottom(surface);
    // A resize while the keyboard stays open is not a new safe-area measurement.
    if (layout === 0 && to > 0) this.learnSlack(surface, to - layout, travels.anchor - anchor);
    const correction = travels.anchor + offsetAt(travels.composer, to) - anchor;
    if (Math.abs(correction) < 1) return true;
    // The keyboard path stays in step with UIKit. This correction is only a settle polish.
    if (this.win.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return true;
    for (const element of docked) {
      const frames = { translate: [translateY(correction), translateY(0)] };
      this.animations.push(
        element.animate(frames, { duration: CORRECTION_MS, easing: "ease-out" }),
      );
    }
    return true;
  }

  /**
   * Distance the composer covers when the keyboard moves `distance` px past `layout`.
   * Slack is shed only on the span that starts at the hidden layout. `offsetAt` is linear
   * across that whole span, so a later growth keeps the previously learned slack.
   */
  private expectedTravel(surface: KeyboardSurface, distance: number, layout: number): number {
    const share = surface.kind === "hero" ? distance / 2 : distance;
    const slack = layout === 0 ? (this.slack.get(surface.kind) ?? 0) : 0;
    return Math.max(0, share - slack);
  }

  private learnSlack(surface: KeyboardSurface, distance: number, travel: number): void {
    this.slack.set(surface.kind, (surface.kind === "hero" ? distance / 2 : distance) - travel);
  }

  /** A transcript shorter than the page moves only as far as the composer pushes it. */
  private pushedBy(surface: KeyboardSurface, distance: number, travel: number): number {
    const { transcript } = surface;
    if (transcript === undefined) return 0;
    const height = tallestChild(transcript)?.offsetHeight ?? 0;
    const room = transcript.clientHeight - distance;
    return Math.min(travel, Math.max(0, height - room - transcript.scrollTop));
  }

  // --- Finger dragging the keyboard ----------------------------------------

  private track(inset: number, layout: number, at: number): void {
    const last = this.dragged;
    this.dragged = { inset, at };
    const { motion } = this;
    if (motion?.dragging !== true) {
      this.giveUpAfter(STEP_TIMEOUT_MS);
      this.begin(this.restInset, inset, layout, true);
      return;
    }
    const { travels } = motion;
    motion.to = inset;
    if (travels === null) return;
    const speed = (inset - last.inset) / Math.max(4, at - last.at);
    const ahead = inset + speed * DRAG_LATENCY_MS;
    this.hold(travels, Math.min(Math.max(ahead, layout), this.restInset));
    // The finger can also stop on the keyboard, for as long as it likes.
    this.win.clearTimeout(this.timer);
    this.timer = this.win.setTimeout(() => {
      if (this.motion === motion && motion.dragging) this.hold(travels, inset);
    }, 2 * DRAG_LATENCY_MS);
  }

  /**
   * The taller layout ends the scroll range earlier, and clamping it would fight the finger that
   * is scrolling right now. Keep the range until the finger is gone.
   */
  private keepScrollRange(distance: number): void {
    const { transcript } = this.surface ?? {};
    this.spacer = transcript === undefined ? null : tallestChild(transcript);
    if (this.spacer !== null) this.spacer.style.marginBottom = `${String(distance)}px`;
  }

  /** Give the extra range up, and have the rows glide to where that puts them. */
  private releaseScrollRange(motion: Motion, held: number): void {
    const { transcript } = this.surface ?? {};
    const { travels } = motion;
    const distance = held - motion.layout;
    if (transcript === undefined || travels === null || distance < 1) return;
    const { scrollTop } = transcript;
    this.removeSpacer();
    const scrolled = scrollTop - transcript.scrollTop;
    if (scrolled < 1) return;
    motion.travels = {
      ...travels,
      transcript: { layout: motion.layout, ratio: scrolled / distance },
    };
    this.hold(motion.travels, held);
  }

  // --- Shared --------------------------------------------------------------

  /** Everything that has to leave its place in the layout, and how. */
  private moving(travels: Travels): (readonly [HTMLElement, KeyboardTravel])[] {
    const { transcript } = this.surface ?? {};
    const moving = this.docked.map((element) => [element, travels.composer] as const);
    // An offset gives the scroller a new layer, which ends a drag or a fling in it.
    if (transcript === undefined || travels.transcript.ratio === 0) return moving;
    return [...moving, [transcript, travels.transcript]];
  }

  /** Keep the page where it belongs with the keyboard at `inset`. */
  private hold(travels: Travels, inset: number): void {
    this.cancelAnimations();
    for (const [element, travel] of this.moving(travels)) {
      this.shift(element, offsetAt(travel, inset));
    }
  }

  private shift(element: HTMLElement, offset: number): void {
    this.shifted.add(element);
    element.style.translate = translateY(offset);
  }

  private shown(surface: KeyboardSurface): Shown {
    const { transcript } = surface;
    const anchor = this.anchorBottom(surface);
    if (transcript === undefined) return { anchor, content: 0, atBottom: false };
    const { clientHeight, scrollHeight, scrollTop } = transcript;
    return {
      anchor,
      content: verticalOffset(transcript) - scrollTop,
      atBottom: scrollHeight - clientHeight - scrollTop <= AT_BOTTOM_PX,
    };
  }

  private anchorBottom(surface: KeyboardSurface): number {
    const anchor = surface.anchor?.isConnected === true ? surface.anchor : surface.composer;
    return anchor?.getBoundingClientRect().bottom ?? 0;
  }

  private giveUpAfter(delay: number): void {
    this.win.clearTimeout(this.timer);
    this.timer = this.win.setTimeout(
      () => {
        this.finish();
      },
      Math.max(0, delay),
    );
  }

  private finish(): void {
    this.win.clearTimeout(this.timer);
    this.motion = null;
    this.clearOffsets();
    this.removeSpacer();
  }

  private cancelAnimations(): void {
    for (const animation of this.animations.splice(0)) animation.cancel();
  }

  private clearOffsets(): void {
    this.cancelAnimations();
    for (const element of this.shifted) element.style.removeProperty("translate");
    this.shifted.clear();
  }

  private removeSpacer(): void {
    this.spacer?.style.removeProperty("margin-bottom");
    this.spacer = null;
  }
}
