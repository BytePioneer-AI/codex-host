// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NativeKeyboardFollower,
  type NativeKeyboardBridge,
  type NativeKeyboardEvent,
} from "../src/native-keyboard/follower.ts";
import type { KeyboardDismissRegion } from "../src/native-keyboard/surface.ts";

interface StartedAnimation {
  readonly keyframes: unknown;
  readonly options: unknown;
}

interface Configured {
  readonly follow: boolean;
  readonly dismissRegion: KeyboardDismissRegion | null;
}

const started = new WeakMap<Element, StartedAnimation[]>();

class RecordingResizeObserver {
  static current: RecordingResizeObserver | null = null;

  readonly observed: Element[] = [];
  observeCalls = 0;
  disconnected = false;

  constructor(private readonly callback: ResizeObserverCallback) {
    RecordingResizeObserver.current = this;
  }

  observe(target: Element): void {
    this.observeCalls += 1;
    if (!this.observed.includes(target)) this.observed.push(target);
  }

  unobserve(target: Element): void {
    const index = this.observed.indexOf(target);
    if (index >= 0) this.observed.splice(index, 1);
  }

  disconnect(): void {
    this.disconnected = true;
    this.observed.splice(0);
  }

  notify(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function box(top: number, height: number, width = 390): DOMRect {
  return {
    x: 0,
    y: top,
    width,
    height,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    toJSON() {
      return {};
    },
  } as DOMRect;
}

function installAnimate(): void {
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    writable: true,
    value(keyframes: unknown, options: unknown) {
      const list = started.get(this) ?? [];
      list.push({ keyframes, options });
      started.set(this, list);
      return {
        startTime: null,
        cancel() {},
        finished: Promise.resolve(),
      };
    },
  });
}

describe("native keyboard follower", () => {
  let pageHeight = 800;
  let reducedMotion = false;
  let stop: (() => void) | undefined;

  afterEach(() => {
    stop?.();
    stop = undefined;
    reducedMotion = false;
    pageHeight = 800;
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    RecordingResizeObserver.current = null;
    Reflect.deleteProperty(HTMLElement.prototype, "animate");
    Reflect.deleteProperty(document.documentElement, "clientHeight");
  });

  function mount(markup: string): {
    readonly emit: (event: NativeKeyboardEvent) => void;
    readonly configured: Configured[];
    readonly observer: RecordingResizeObserver;
  } {
    installAnimate();
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      get: () => pageHeight,
    });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: reducedMotion && query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false;
        },
      }),
    });
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);

    document.body.innerHTML = markup;
    const configured: Configured[] = [];
    let listener: ((event: NativeKeyboardEvent) => void) | null = null;
    const bridge: NativeKeyboardBridge = {
      version: 1,
      configure(options) {
        configured.push(options);
      },
      settled() {},
      onEvent(next) {
        listener = next;
        return () => {
          listener = null;
        };
      },
    };
    stop = new NativeKeyboardFollower(bridge, window).install();
    const observer = RecordingResizeObserver.current;
    if (observer === null) throw new Error("missing resize observer");
    return {
      configured,
      observer,
      emit(event) {
        listener?.(event);
      },
    };
  }

  it("watches the composer and transcript, and refreshes the dismiss region when they resize", () => {
    const { configured, observer } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    const callsAfterInstall = observer.observeCalls;

    field.focus();

    expect(observer.observed).toEqual([document.documentElement, composer, transcript]);
    expect(configured.at(-1)?.dismissRegion).toMatchObject({ height: 500 });
    const callsAfterFocus = observer.observeCalls;
    expect(callsAfterFocus).toBeGreaterThan(callsAfterInstall);

    field.focus();
    expect(observer.observeCalls).toBe(callsAfterFocus);

    place(transcript, 0, 420);
    place(composer, 420, 240);
    observer.notify();

    expect(configured.at(-1)?.dismissRegion).toMatchObject({ height: 420 });
    expect(observer.disconnected).toBe(false);
  });

  it("keeps a keyboard drag in place when the transcript resizes during the motion", () => {
    const { configured, emit, observer } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    field.focus();
    const published = configured.length;

    emit({ type: "track", viewHeight: pageHeight, inset: 200, layout: 0, at: 1_000 });
    expect(composer.style.translate).toBe("0 -200.00px");

    place(transcript, 0, 420);
    place(composer, 420, 240);
    observer.notify();

    expect(composer.style.translate).toBe("0 -200.00px");
    expect(configured).toHaveLength(published);
    expect(configured.at(-1)?.dismissRegion).toMatchObject({ height: 500 });
  });

  it("skips the settle correction when reduced motion is requested", () => {
    const composer = openAndSettle(true);
    expect(started.get(composer)).toBeUndefined();
    expect(composer.style.translate).toBe("");
  });

  it("plays the settle correction when the user has not requested reduced motion", () => {
    const composer = openAndSettle(false);
    expect(started.get(composer)).toEqual([
      {
        keyframes: { translate: ["0 -300.00px", "0 0.00px"] },
        options: { duration: 140, easing: "ease-out" },
      },
    ]);
  });

  it("still replays the keyboard path when reduced motion is requested", () => {
    reducedMotion = true;
    const { emit } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    field.focus();
    emit({ type: "prepare", viewHeight: pageHeight, from: 0, to: 300, layout: 0 });
    emit({
      type: "move",
      viewHeight: pageHeight,
      startedAt: Date.now(),
      duration: 300,
      insets: [0, 150, 300],
    });

    const animations = started.get(composer) ?? [];
    expect(animations.length).toBeGreaterThan(0);
    for (const animation of animations) {
      expect(animation.options).not.toMatchObject({ duration: 140 });
    }
  });

  it("observes the transcript resolved when a hero composer becomes a conversation", () => {
    const { emit, observer } = mount(`
      <div data-conversation-content data-content-phase="hero">
        <div id="host" data-conversation-scroll-host>
          <div id="transcript" data-conversation-scroll></div>
          <div id="composer" data-composer-seat><textarea id="field"></textarea></div>
        </div>
      </div>
    `);
    const host = required("#host");
    const field = required<HTMLTextAreaElement>("#field");
    field.focus();
    expect(observer.observed).toEqual([document.documentElement, host]);

    host.closest("[data-conversation-content]")?.setAttribute("data-content-phase", "thread");
    emit({ type: "prepare", viewHeight: pageHeight, from: 0, to: 300, layout: 0 });

    expect(observer.observed).toEqual([
      document.documentElement,
      required("#composer"),
      required("#transcript"),
    ]);
    expect(observer.observed).not.toContain(host);
  });

  it("drops composer and transcript observations when the surface changes and on uninstall", () => {
    const { observer } = mount(`${groupMarkup("-a")}${groupMarkup("-b")}`);
    const first = groupParts("-a");
    const second = groupParts("-b");
    place(first.transcript, 0, 500);
    place(first.composer, 500, 160);
    place(second.transcript, 0, 400);
    place(second.composer, 400, 160);
    first.field.focus();
    expect(observer.observed).toContain(first.composer);

    second.field.focus();
    expect(observer.observed).toEqual([
      document.documentElement,
      second.composer,
      second.transcript,
    ]);
    expect(observer.observed).not.toContain(first.composer);
    expect(observer.observed).not.toContain(first.transcript);

    stop?.();
    stop = undefined;
    expect(observer.disconnected).toBe(true);
    expect(observer.observed).toEqual([]);
  });

  it("moves an already-open keyboard by the full growth and keeps the learned slack", () => {
    const { emit } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    field.focus();
    learnHiddenToOpenSlack(emit, field);

    const grown = OPEN_INSET + 35;
    emit({ type: "prepare", viewHeight: 800, from: OPEN_INSET, to: grown, layout: OPEN_INSET });
    emit(moveBetween(800, OPEN_INSET, grown));
    expect(composer.style.translate).toBe("0 -35.00px");

    place(field, anchorTop(OPEN_ANCHOR_BOTTOM - 35), 40);
    pageHeight = 800 - grown;
    emit({ type: "rest", viewHeight: 800, inset: grown });

    emit({ type: "prepare", viewHeight: pageHeight, from: 0, to: OPEN_INSET, layout: 0 });
    emit(moveBetween(pageHeight, 0, OPEN_INSET));
    expect(composer.style.translate).toBe(travelled(OPEN_INSET - SAFE_AREA_SLACK));
  });

  it("keeps learned slack when an open keyboard shrinks without hiding", () => {
    const { emit } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    field.focus();
    learnHiddenToOpenSlack(emit, field);

    const shrunk = 300;
    emit({ type: "prepare", viewHeight: 800, from: OPEN_INSET, to: shrunk, layout: shrunk });
    place(field, anchorTop(OPEN_ANCHOR_BOTTOM + (OPEN_INSET - shrunk)), 40);
    pageHeight = 800 - shrunk;
    window.dispatchEvent(new Event("resize"));

    emit({ type: "prepare", viewHeight: pageHeight, from: 0, to: OPEN_INSET, layout: 0 });
    emit(moveBetween(pageHeight, 0, OPEN_INSET));
    expect(composer.style.translate).toBe(travelled(OPEN_INSET - SAFE_AREA_SLACK));
  });

  it("learns slack from a hide and applies it across the next open", () => {
    const { emit } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    field.focus();
    learnHiddenToOpenSlack(emit, field);

    const nextSlack = 10;
    emit({ type: "prepare", viewHeight: 800, from: OPEN_INSET, to: 0, layout: 0 });
    place(field, anchorTop(OPEN_ANCHOR_BOTTOM + (OPEN_INSET - nextSlack)), 40);
    pageHeight = 800;
    window.dispatchEvent(new Event("resize"));
    emit({ type: "rest", viewHeight: 800, inset: 0 });

    emit({ type: "prepare", viewHeight: pageHeight, from: 0, to: OPEN_INSET, layout: 0 });
    emit(moveBetween(pageHeight, 0, OPEN_INSET));
    expect(composer.style.translate).toBe(travelled(OPEN_INSET - nextSlack));
  });

  function learnHiddenToOpenSlack(
    emit: (event: NativeKeyboardEvent) => void,
    field: HTMLElement,
  ): void {
    pageHeight = 800;
    place(field, anchorTop(HIDDEN_ANCHOR_BOTTOM), 40);
    emit({ type: "prepare", viewHeight: 800, from: 0, to: OPEN_INSET, layout: 0 });
    place(field, anchorTop(OPEN_ANCHOR_BOTTOM), 40);
    pageHeight = 800 - OPEN_INSET;
    emit({ type: "rest", viewHeight: 800, inset: OPEN_INSET });
  }

  function openAndSettle(reduced: boolean): HTMLElement {
    reducedMotion = reduced;
    const { emit } = mount(groupMarkup(""));
    const { composer, transcript, field } = groupParts("");
    place(transcript, 0, 500);
    place(composer, 500, 160);
    place(field, 520, 40);
    field.focus();
    emit({ type: "prepare", viewHeight: pageHeight, from: 0, to: 300, layout: 0 });
    pageHeight = 500;
    emit({ type: "rest", viewHeight: 800, inset: 300 });
    return composer;
  }
});

function groupMarkup(suffix: string): string {
  return `
    <div data-group-chat-page>
      <div data-group-virtualized>
        <div id="transcript${suffix}" data-group-timeline-scroll></div>
      </div>
      <div id="composer${suffix}"><textarea id="field${suffix}"></textarea></div>
    </div>
  `;
}

function groupParts(suffix: string): {
  readonly composer: HTMLElement;
  readonly transcript: HTMLElement;
  readonly field: HTMLTextAreaElement;
} {
  return {
    composer: required(`#composer${suffix}`),
    transcript: required(`#transcript${suffix}`),
    field: required(`#field${suffix}`),
  };
}

function required<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (element === null) throw new Error(`missing ${selector}`);
  return element;
}

function place(element: HTMLElement, top: number, height: number): void {
  element.getBoundingClientRect = () => box(top, height);
}

/** Keyboard inset used by the slack regressions. Safe area leaves the composer 7px short of it. */
const OPEN_INSET = 336;
const SAFE_AREA_SLACK = 7;
const HIDDEN_ANCHOR_BOTTOM = 560;
const OPEN_ANCHOR_BOTTOM = HIDDEN_ANCHOR_BOTTOM - (OPEN_INSET - SAFE_AREA_SLACK);

function anchorTop(bottom: number): number {
  return bottom - 40;
}

function travelled(px: number): string {
  return `0 ${(-px).toFixed(2)}px`;
}

function moveBetween(viewHeight: number, from: number, to: number): NativeKeyboardEvent {
  return {
    type: "move",
    viewHeight,
    startedAt: Date.now(),
    duration: 200,
    insets: [from, to],
  };
}
