import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canWriteFollow,
  createFollowPolicyState,
  reduceFollowPolicy,
  type FollowPolicyAction,
} from "../src/chat-scroll/follow-policy.ts";
import { TailBounce } from "../src/chat-scroll/tail-bounce.ts";

/** A following transcript wired the way both chat scroll hooks wire it. */
function setup() {
  let policy = createFollowPolicyState({ initialMode: "following" });
  let top = 1000;
  const dispatch = (action: FollowPolicyAction): void => {
    policy = reduceFollowPolicy(policy, action);
  };
  const bounce = new TailBounce(
    () => dispatch({ type: "input-hold-start" }),
    () => dispatch({ type: "input-hold-end" }),
  );
  return {
    bounce,
    scroll(nextTop: number, floor: number): void {
      const metrics = { top: nextTop, floor, height: 600 };
      const direction = bounce.readScroll(metrics, top);
      top = nextTop;
      dispatch({ type: "scroll", cause: "reader", metrics, direction });
    },
    mode: () => policy.mode,
    writes: () => canWriteFollow(policy),
  };
}

describe("TailBounce", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("holds follow writes until the rebound rests, even when the reply outgrows it", () => {
    const chat = setup();
    chat.bounce.touchStart();
    chat.scroll(1080, 1000);
    expect(chat.bounce.isPastFloor).toBe(true);
    chat.bounce.touchEnd();
    expect(chat.writes()).toBe(false);

    // The floor grew past the rebounding offset, which still moves upward.
    chat.scroll(1040, 1100);
    vi.advanceTimersByTime(130);
    chat.scroll(1000, 1100);
    vi.advanceTimersByTime(130);
    expect(chat.mode()).toBe("following");
    expect(chat.writes()).toBe(false);

    vi.advanceTimersByTime(40);
    expect(chat.writes()).toBe(true);
  });

  it("holds follow writes when momentum runs past the floor without a finger", () => {
    const chat = setup();
    chat.scroll(1030, 1000);
    expect(chat.writes()).toBe(false);
    chat.scroll(1000, 1000);
    vi.advanceTimersByTime(160);
    expect(chat.writes()).toBe(true);
  });

  it("releases follow when the finger drags back from the bounce into history", () => {
    const chat = setup();
    chat.bounce.touchStart();
    chat.scroll(1050, 1000);
    chat.scroll(980, 1000);
    expect(chat.mode()).toBe("released");
    chat.bounce.touchEnd();
    chat.scroll(940, 1000);
    vi.advanceTimersByTime(200);
    expect(chat.mode()).toBe("released");
  });

  it("ends the hold with the finger when there was no bounce", () => {
    const chat = setup();
    chat.bounce.touchStart();
    chat.scroll(1001, 1000);
    chat.bounce.touchEnd();
    expect(chat.writes()).toBe(true);
  });
});
