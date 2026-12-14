import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSidebarPeekMachine,
  readSidebarPeekEnabled,
  SIDEBAR_PEEK_CLOSE_DELAY_MS,
  SIDEBAR_PEEK_OPEN_DELAY_MS,
  SIDEBAR_PEEK_STORAGE_KEY,
  writeSidebarPeekEnabled,
} from "../src/client/sidebar-peek.ts";

describe("sidebar hover peek state machine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens after 120ms hover delay and cancels when pointer leaves early", () => {
    const changes: boolean[] = [];
    const machine = createSidebarPeekMachine({
      onChange: (snapshot) => changes.push(snapshot.open),
    });
    machine.setEnabled(true);

    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS - 1);
    expect(machine.getSnapshot().open).toBe(false);

    // Leaving before 120ms cancels pending open.
    machine.pointerLeave();
    vi.advanceTimersByTime(500);
    expect(machine.getSnapshot().open).toBe(false);
    expect(changes).toEqual([]);

    // Re-entering and dwelling full 120ms opens the peek overlay.
    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(true);
    expect(changes).toEqual([true]);

    machine.dispose();
  });

  it("auto-closes 300ms after leaving and cancels close if pointer re-enters in time", () => {
    const machine = createSidebarPeekMachine();
    machine.setEnabled(true);

    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(true);

    // Leave, wait 299ms -> still open.
    machine.pointerLeave();
    vi.advanceTimersByTime(SIDEBAR_PEEK_CLOSE_DELAY_MS - 1);
    expect(machine.getSnapshot().open).toBe(true);

    // Re-enter surface before 300ms -> cancels auto-close.
    machine.pointerEnterSurface();
    vi.advanceTimersByTime(500);
    expect(machine.getSnapshot().open).toBe(true);

    // Leave and wait full 300ms -> closes.
    machine.pointerLeave();
    vi.advanceTimersByTime(SIDEBAR_PEEK_CLOSE_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(false);

    machine.dispose();
  });

  it("locks peek open during context menu, focused search/rename input, and session drag", () => {
    const machine = createSidebarPeekMachine();
    machine.setEnabled(true);

    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(true);

    // Activate context-menu lock and move pointer outside -> must stay open indefinitely.
    machine.setLock("context-menu", true);
    machine.pointerLeave();
    vi.advanceTimersByTime(2000);
    expect(machine.getSnapshot().open).toBe(true);
    expect(machine.getSnapshot().locked).toBe(true);

    // Add overlapping focus-input (rename dialog) and session-drag locks.
    machine.setLock("focus-input", true);
    machine.setLock("session-drag", true);

    // Releasing only context-menu still keeps peek locked.
    machine.setLock("context-menu", false);
    vi.advanceTimersByTime(1000);
    expect(machine.getSnapshot().open).toBe(true);
    expect(machine.getSnapshot().locked).toBe(true);

    // Releasing focus-input still keeps peek locked by session-drag.
    machine.setLock("focus-input", false);
    vi.advanceTimersByTime(1000);
    expect(machine.getSnapshot().open).toBe(true);

    // Releasing the final lock while pointer is outside resumes normal 300ms close delay.
    machine.setLock("session-drag", false, { pointerInside: false });
    expect(machine.getSnapshot().locked).toBe(false);
    expect(machine.getSnapshot().open).toBe(true);
    vi.advanceTimersByTime(SIDEBAR_PEEK_CLOSE_DELAY_MS - 1);
    expect(machine.getSnapshot().open).toBe(true);
    vi.advanceTimersByTime(1);
    expect(machine.getSnapshot().open).toBe(false);

    machine.dispose();
  });

  it("stays open after unlocking if the pointer is still inside the peek surface", () => {
    const machine = createSidebarPeekMachine();
    machine.setEnabled(true);

    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    machine.setLock("focus-input", true);
    machine.pointerLeave();
    vi.advanceTimersByTime(500);
    expect(machine.getSnapshot().open).toBe(true);

    // Unlock while reporting pointerInside: true -> stays open until pointer actually leaves.
    machine.setLock("focus-input", false, { pointerInside: true });
    vi.advanceTimersByTime(1000);
    expect(machine.getSnapshot().open).toBe(true);

    machine.pointerLeave();
    vi.advanceTimersByTime(SIDEBAR_PEEK_CLOSE_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(false);

    machine.dispose();
  });

  it("closes immediately on Escape and session switch, and does not open when disabled", () => {
    const machine = createSidebarPeekMachine();

    // Disabled by default (e.g. expanded sidebar, phone drawer, or user toggled off).
    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(500);
    expect(machine.getSnapshot().open).toBe(false);
    expect(machine.handleEscape()).toBe(false);

    // Enable, open, then Escape closes immediately.
    machine.setEnabled(true);
    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(true);

    expect(machine.handleEscape()).toBe(true);
    expect(machine.getSnapshot().open).toBe(false);

    // Re-open, then closeImmediate (session switch / split drop) closes immediately.
    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    expect(machine.getSnapshot().open).toBe(true);

    machine.closeImmediate();
    expect(machine.getSnapshot().open).toBe(false);

    // Re-open, then disabling closes immediately and clears locks.
    machine.pointerEnterTrigger();
    vi.advanceTimersByTime(SIDEBAR_PEEK_OPEN_DELAY_MS);
    machine.setLock("context-menu", true);
    machine.setEnabled(false);
    expect(machine.getSnapshot().open).toBe(false);
    expect(machine.getSnapshot().locked).toBe(false);

    machine.dispose();
  });

  it("persists Hover Peek preference to storage with default enabled", () => {
    const store = new Map<string, string>();
    const storage: Pick<Storage, "getItem" | "setItem"> = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value);
      },
    };

    expect(readSidebarPeekEnabled(storage)).toBe(true);

    writeSidebarPeekEnabled(false, storage);
    expect(store.get(SIDEBAR_PEEK_STORAGE_KEY)).toBe("false");
    expect(readSidebarPeekEnabled(storage)).toBe(false);

    writeSidebarPeekEnabled(true, storage);
    expect(store.get(SIDEBAR_PEEK_STORAGE_KEY)).toBe("true");
    expect(readSidebarPeekEnabled(storage)).toBe(true);
  });
});
