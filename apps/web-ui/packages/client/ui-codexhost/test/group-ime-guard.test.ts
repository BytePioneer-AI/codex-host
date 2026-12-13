import { describe, expect, it } from "vitest";
import {
  createImeGuard,
  DEFAULT_POST_COMPOSITION_WINDOW_MS,
} from "../src/client/groups/ime-guard.ts";

describe("createImeGuard", () => {
  it("detects native and React isComposing or legacy keyCode 229 signals", () => {
    const guard = createImeGuard({ now: () => 1_000 });

    expect(guard.isComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(guard.isComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(guard.isComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(guard.isComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(guard.isComposing({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  });

  it("blocks late Enter keydown inside the post-compositionend window and releases after", () => {
    let now = 1_000;
    const guard = createImeGuard({ now: () => now });
    const plainEnter = { nativeEvent: { isComposing: false, keyCode: 13 } };

    guard.onCompositionStart();
    expect(guard.isActiveComposition()).toBe(true);
    expect(guard.isComposing(plainEnter)).toBe(true);

    guard.onCompositionEnd();
    expect(guard.isActiveComposition()).toBe(false);
    now = 1_000 + DEFAULT_POST_COMPOSITION_WINDOW_MS - 1;
    expect(guard.isComposing(plainEnter)).toBe(true);

    now = 1_000 + DEFAULT_POST_COMPOSITION_WINDOW_MS;
    expect(guard.isComposing(plainEnter)).toBe(false);
  });

  it("clears stale composition state on blur, reset, and restarted composition", () => {
    let now = 2_000;
    const guard = createImeGuard({ now: () => now });
    const plainEnter = { nativeEvent: { isComposing: false, keyCode: 13 } };

    guard.onCompositionStart();
    expect(guard.isActiveComposition()).toBe(true);
    guard.onBlur();
    expect(guard.isActiveComposition()).toBe(false);
    expect(guard.isComposing(plainEnter)).toBe(false);

    guard.onCompositionStart();
    guard.onCompositionEnd();
    expect(guard.isComposing(plainEnter)).toBe(true);
    guard.reset();
    expect(guard.isComposing(plainEnter)).toBe(false);

    guard.onCompositionStart();
    guard.onCompositionEnd();
    now = 2_010;
    guard.onCompositionStart();
    guard.onBlur();
    expect(guard.isComposing(plainEnter)).toBe(false);
  });
});
