import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RELATIVE_TIME_TICK_MS,
  SharedRelativeTimeClock,
} from "../src/client/rows/relative-time-clock.ts";

interface FakeDomEnv {
  setDocumentHidden: (hidden: boolean) => void;
  setShellWindowHidden: (hidden: boolean) => void;
  docListenerCount: (type: string) => number;
  winListenerCount: (type: string) => number;
  activeIntervals: () => number;
  restore: () => void;
}

function installFakeDomEnv(): FakeDomEnv {
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  let hidden = false;
  const attrs = new Set<string>();
  const docListeners = new Map<string, Set<EventListener>>();
  const winListeners = new Map<string, Set<EventListener>>();
  let intervalCount = 0;

  const add = (map: Map<string, Set<EventListener>>, type: string, listener: EventListener) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(listener);
  };
  const remove = (map: Map<string, Set<EventListener>>, type: string, listener: EventListener) => {
    map.get(type)?.delete(listener);
  };
  const dispatch = (map: Map<string, Set<EventListener>>, type: string) => {
    const event = new Event(type);
    for (const listener of [...(map.get(type) ?? [])]) {
      listener(event);
    }
  };

  const fakeDocument = {
    get hidden() {
      return hidden;
    },
    documentElement: {
      hasAttribute: (name: string) => attrs.has(name),
    },
    addEventListener: (type: string, listener: EventListener) => {
      add(docListeners, type, listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      remove(docListeners, type, listener);
    },
  };

  const fakeWindow = {
    setInterval: (fn: () => void, ms: number) => {
      intervalCount += 1;
      return globalThis.setInterval(fn, ms);
    },
    clearInterval: (id: ReturnType<typeof setInterval>) => {
      intervalCount = Math.max(0, intervalCount - 1);
      globalThis.clearInterval(id);
    },
    addEventListener: (type: string, listener: EventListener) => {
      add(winListeners, type, listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      remove(winListeners, type, listener);
    },
  };

  globalThis.document = fakeDocument as unknown as Document;
  globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

  return {
    setDocumentHidden(value: boolean) {
      hidden = value;
      dispatch(docListeners, "visibilitychange");
    },
    setShellWindowHidden(value: boolean) {
      if (value) attrs.add("data-codexhost-window-hidden");
      else attrs.delete("data-codexhost-window-hidden");
      dispatch(winListeners, "codexhost:window-hidden-change");
    },
    docListenerCount: (type: string) => docListeners.get(type)?.size ?? 0,
    winListenerCount: (type: string) => winListeners.get(type)?.size ?? 0,
    activeIntervals: () => intervalCount,
    restore() {
      if (prevDocument === undefined) delete (globalThis as { document?: Document }).document;
      else globalThis.document = prevDocument;
      if (prevWindow === undefined) delete (globalThis as { window?: Window }).window;
      else globalThis.window = prevWindow;
    },
  };
}

let env: FakeDomEnv | undefined;

afterEach(() => {
  vi.useRealTimers();
  env?.restore();
  env = undefined;
});

describe("SharedRelativeTimeClock", () => {
  it("pauses on hidden (document.hidden and shell window-hidden), refreshes on visibility restore, and cleans up after the last subscriber unmounts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    env = installFakeDomEnv();

    const clock = new SharedRelativeTimeClock();
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    const unsubA = clock.subscribe(listenerA);
    const unsubB = clock.subscribe(listenerB);
    expect(env.activeIntervals()).toBe(1);
    expect(env.docListenerCount("visibilitychange")).toBe(1);
    expect(env.winListenerCount("codexhost:window-hidden-change")).toBe(1);

    // Regular tick every 30s while visible.
    vi.advanceTimersByTime(RELATIVE_TIME_TICK_MS);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);
    expect(clock.getSnapshot()).toBe(1_000_000 + RELATIVE_TIME_TICK_MS);

    // Pause when document becomes hidden: timer stops and no ticks fire during hidden period.
    env.setDocumentHidden(true);
    expect(env.activeIntervals()).toBe(0);
    vi.advanceTimersByTime(RELATIVE_TIME_TICK_MS * 3);
    expect(listenerA).toHaveBeenCalledTimes(1);

    // Restore visibility: emits immediately with updated timestamp and restarts interval.
    env.setDocumentHidden(false);
    expect(listenerA).toHaveBeenCalledTimes(2);
    expect(listenerB).toHaveBeenCalledTimes(2);
    expect(clock.getSnapshot()).toBe(1_000_000 + RELATIVE_TIME_TICK_MS * 4);
    expect(env.activeIntervals()).toBe(1);

    // Pause on desktop shell occlusion/hide attribute and resume on clear.
    env.setShellWindowHidden(true);
    expect(env.activeIntervals()).toBe(0);
    vi.advanceTimersByTime(RELATIVE_TIME_TICK_MS * 2);
    expect(listenerA).toHaveBeenCalledTimes(2);

    env.setShellWindowHidden(false);
    expect(listenerA).toHaveBeenCalledTimes(3);
    expect(env.activeIntervals()).toBe(1);

    // Unsubscribing one subscriber keeps the shared timer alive; unsubscribing the last cleans everything up.
    unsubA();
    expect(env.activeIntervals()).toBe(1);
    expect(env.docListenerCount("visibilitychange")).toBe(1);
    expect(env.winListenerCount("codexhost:window-hidden-change")).toBe(1);

    unsubB();
    expect(env.activeIntervals()).toBe(0);
    expect(env.docListenerCount("visibilitychange")).toBe(0);
    expect(env.winListenerCount("codexhost:window-hidden-change")).toBe(0);
  });
});
