import assert from "node:assert/strict";
import { it } from "node:test";
import {
  exceededRowPressTolerance,
  ROW_LONG_PRESS_MOVE_TOLERANCE_PX,
} from "../src/client/rows/row-long-press.ts";
import {
  touchReorderIndex,
  touchReorderOffset,
  touchReorderOffsets,
} from "../src/client/rows/touch-reorder-lift.ts";
import {
  shouldSuppressTouchDragClick,
  startsNewTouchGesture,
} from "../src/client/rows/use-touch-workspace-drag.ts";

it("lets keyboard or assistive activation through while suppressing the swipe click once", () => {
  let pending = true;
  const consume = () => {
    const suppressed = pending;
    pending = false;
    return suppressed;
  };
  assert.equal(shouldSuppressTouchDragClick({ detail: 0 }, consume), false);
  assert.equal(shouldSuppressTouchDragClick({ detail: 1 }, consume), true);
  assert.equal(shouldSuppressTouchDragClick({ detail: 1 }, consume), false);
});

it("drops a stale click guard only on a fresh primary press", () => {
  // A short swipe that scrolled never delivered a click, so the guard is stale:
  // the next primary press starts a new gesture and must not need a second tap.
  assert.equal(
    startsNewTouchGesture({ isPrimary: true, button: 0 }, { active: false, pending: false }),
    true,
  );
  // A real drag's own click arrives before any new press, so a press while a
  // drag is active or a press is still pending keeps the guard.
  assert.equal(
    startsNewTouchGesture({ isPrimary: true, button: 0 }, { active: true, pending: false }),
    false,
  );
  assert.equal(
    startsNewTouchGesture({ isPrimary: true, button: 0 }, { active: false, pending: true }),
    false,
  );
  // Non-primary fingers and secondary buttons are not a new gesture.
  assert.equal(
    startsNewTouchGesture({ isPrimary: false, button: 0 }, { active: false, pending: false }),
    false,
  );
  assert.equal(
    startsNewTouchGesture({ isPrimary: true, button: 2 }, { active: false, pending: false }),
    false,
  );
});

it("keeps presses within the touch tolerance pending and yields larger movement to scrolling", () => {
  assert.equal(
    exceededRowPressTolerance({
      startX: 10,
      startY: 10,
      clientX: 10 + ROW_LONG_PRESS_MOVE_TOLERANCE_PX,
      clientY: 10,
    }),
    false,
  );
  assert.equal(
    exceededRowPressTolerance({
      startX: 10,
      startY: 10,
      clientX: 18,
      clientY: 18,
    }),
    true,
  );
});

const rows = [0, 46, 92, 138].map((top) => ({ top, height: 44 }));

it("trades places once the held row's leading edge passes a neighbor's middle", () => {
  assert.equal(touchReorderIndex(rows, 1, 27, 1), 1);
  assert.equal(touchReorderIndex(rows, 1, 29, 1), 2);
  assert.equal(touchReorderIndex(rows, 1, 90, 2), 3);
  assert.equal(touchReorderIndex(rows, 1, -29, 1), 0);
  // A finger resting on the line keeps the place it already took.
  assert.equal(touchReorderIndex(rows, 1, 23, 2), 2);
  assert.equal(touchReorderIndex(rows, 1, 19, 2), 1);
  assert.equal(touchReorderIndex(rows, 1, -23, 0), 0);
});

it("moves only the rows between the old and new place, by the held row's space", () => {
  assert.deepEqual(touchReorderOffsets(rows, 1, 3), [0, 92, -46, -46]);
  assert.deepEqual(touchReorderOffsets(rows, 2, 0), [46, 46, -92, 0]);
  // A project with its threads unfolded is taller than the one it passes.
  const uneven = [
    { top: 0, height: 180 },
    { top: 181, height: 44 },
  ];
  assert.deepEqual(touchReorderOffsets(uneven, 0, 1), [45, -181]);
  assert.deepEqual(touchReorderOffsets(uneven, 1, 0), [45, -181]);
  // A row that cannot trade places sits between the first two and is not covered.
  const interrupted = [0, 92, 138].map((top) => ({ top, height: 44 }));
  assert.deepEqual(touchReorderOffsets(interrupted, 0, 2), [138, -92, -46]);
  assert.deepEqual(touchReorderOffsets(interrupted, 2, 0), [92, 46, -138]);
});

it("holds the row back progressively past either end of the list", () => {
  assert.equal(touchReorderOffset(rows, 1, 60), 60);
  const past = touchReorderOffset(rows, 1, 192);
  assert.ok(past > 92 && past < 92 + 32);
  assert.ok(touchReorderOffset(rows, 1, -2000) > -46 - 32);
});
