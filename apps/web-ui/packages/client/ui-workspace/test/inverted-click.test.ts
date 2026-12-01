import assert from "node:assert/strict";
import { it } from "node:test";
import { InvertedClickGuard } from "../src/client/rows/inverted-click.ts";

it("treats a normal down-then-up press as clickable and keeps the fallback idle", () => {
  const guard = new InvertedClickGuard();
  guard.down();
  assert.equal(guard.orphanUp(), false);
  guard.clicked();
  assert.equal(guard.needsFallback(), false);
});

it("flags the orphaned pointerup that the desktop shell delivers before pointerdown", () => {
  const guard = new InvertedClickGuard();
  // Observed order: pointerup/mouseup first, pointerdown/mousedown ~2 ms later.
  assert.equal(guard.orphanUp(), true);
  guard.down();
  assert.equal(guard.needsFallback(), true);
});

it("does not flag repeated normal presses as inverted", () => {
  const guard = new InvertedClickGuard();
  for (let i = 0; i < 3; i++) {
    guard.down();
    assert.equal(guard.orphanUp(), false);
    guard.clicked();
    assert.equal(guard.needsFallback(), false);
  }
});

it("stops a pending fallback once the real click arrives", () => {
  const guard = new InvertedClickGuard();
  guard.orphanUp();
  guard.down();
  guard.clicked();
  assert.equal(guard.needsFallback(), false);
});
