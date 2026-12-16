import assert from "node:assert/strict";
import { it } from "node:test";
import {
  exceededTouchWorkspaceMoveTolerance,
  TOUCH_WORKSPACE_MOVE_TOLERANCE_PX,
  touchWorkspaceDropHalf,
} from "../src/client/rows/use-touch-workspace-drag.ts";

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
