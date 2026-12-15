import assert from "node:assert/strict";
import { it } from "node:test";
import {
  exceededTouchWorkspaceMoveTolerance,
  startsNewTouchGesture,
  TOUCH_WORKSPACE_MOVE_TOLERANCE_PX,
  touchWorkspaceDropHalf,
} from "../src/client/rows/use-touch-workspace-drag.ts";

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
    exceededTouchWorkspaceMoveTolerance({
      startX: 10,
      startY: 10,
      clientX: 10 + TOUCH_WORKSPACE_MOVE_TOLERANCE_PX,
      clientY: 10,
    }),
    false,
  );
  assert.equal(
    exceededTouchWorkspaceMoveTolerance({
      startX: 10,
      startY: 10,
      clientX: 16,
      clientY: 18,
    }),
    true,
  );
});

it("maps the Workspace row midpoint to before and after insertion halves", () => {
  const rect = { top: 100, height: 44 };
  assert.equal(touchWorkspaceDropHalf(rect, 121.9), "before");
  assert.equal(touchWorkspaceDropHalf(rect, 122), "after");
});
