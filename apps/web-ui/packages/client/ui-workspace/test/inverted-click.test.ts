import assert from "node:assert/strict";
import { it } from "node:test";
import { InvertedClickGuard } from "../src/client/rows/inverted-click.ts";

it("treats a normal down-then-up press as clickable and keeps the fallback idle", () => {
  const guard = new InvertedClickGuard();
  guard.down(1);
  assert.equal(guard.orphanUp(1), false);
  guard.clicked();
  assert.equal(guard.needsFallback(), false);
});

it("flags the orphaned pointerup that the desktop shell delivers before pointerdown", () => {
  const guard = new InvertedClickGuard();
  // Observed order: pointerup/mouseup first, pointerdown/mousedown ~2 ms later.
  assert.equal(guard.orphanUp(1), true);
  guard.down(1);
  assert.equal(guard.needsFallback(), true);
});

it("does not activate the fallback until the same pointer's late pointerdown confirms the inverted order", () => {
  const guard = new InvertedClickGuard();
  // An orphan up without its late down: a press released over the row after
  // being pressed elsewhere, or a stray secondary-button release.
  assert.equal(guard.orphanUp(1), true);
  assert.equal(guard.needsFallback(), false);
  // Even after the fallback timer fires, nothing activates and no state leaks.
  guard.consumeFallback();
  assert.equal(guard.needsFallback(), false);
});

it("ignores a late pointerdown of a different pointer", () => {
  const guard = new InvertedClickGuard();
  assert.equal(guard.orphanUp(1), true);
  guard.down(2);
  assert.equal(guard.needsFallback(), false);
});

it("does not flag repeated normal presses as inverted", () => {
  const guard = new InvertedClickGuard();
  for (let i = 0; i < 3; i++) {
    guard.down(1);
    assert.equal(guard.orphanUp(1), false);
    guard.clicked();
    assert.equal(guard.needsFallback(), false);
  }
});

it("recovers after the fallback fires: the next inverted press is not swallowed", () => {
  const guard = new InvertedClickGuard();
  assert.equal(guard.orphanUp(1), true);
  guard.down(1);
  assert.equal(guard.needsFallback(), true);
  guard.consumeFallback();
  // A second inverted press must still be detected after the first fired.
  assert.equal(guard.orphanUp(1), true);
  guard.down(1);
  assert.equal(guard.needsFallback(), true);
});

it("a stale pending pairing does not wedge the state machine", () => {
  const guard = new InvertedClickGuard();
  guard.down(1); // pointerup never seen (released outside the row)
  guard.down(1); // the next press re-records the pairing
  assert.equal(guard.orphanUp(1), false);
  // pointercancel drops everything.
  guard.cancel();
  assert.equal(guard.orphanUp(1), true);
  guard.cancel();
  assert.equal(guard.needsFallback(), false);
});

it("stops a pending fallback once the real click arrives", () => {
  const guard = new InvertedClickGuard();
  assert.equal(guard.orphanUp(1), true);
  guard.down(1);
  guard.clicked();
  assert.equal(guard.needsFallback(), false);
});

it("takeFallback consumes the orphan state even when the fallback is not allowed", () => {
  const guard = new InvertedClickGuard();
  // An orphan up whose late down never arrives: the timer must clear the
  // orphan state anyway, or a later normal down is misread as the late down.
  assert.equal(guard.orphanUp(1), true);
  assert.equal(guard.takeFallback(), false);
  guard.down(1);
  // A fresh press pairs normally; no stale orphan state remains.
  assert.equal(guard.orphanUp(1), false);
  assert.equal(guard.takeFallback(), false);
});

it("takeFallback activates exactly once for a confirmed inverted press", () => {
  const guard = new InvertedClickGuard();
  assert.equal(guard.orphanUp(1), true);
  guard.down(1);
  assert.equal(guard.takeFallback(), true);
  // Consumed: firing the timer again must not activate twice.
  assert.equal(guard.takeFallback(), false);
});

it("abandonPress drops the pending down without touching an orphan fallback", () => {
  const guard = new InvertedClickGuard();
  guard.down(1); // released outside the row
  guard.abandonPress();
  // The orphan-up fallback is unaffected: no stale pendingDownId remains.
  assert.equal(guard.orphanUp(1), true);
  guard.down(1);
  assert.equal(guard.needsFallback(), true);
});

it("a body down released on an in-row control does not swallow the next inverted click", () => {
  const guard = new InvertedClickGuard();
  // Press on the row body, release on an in-row control: Rows.tsx skips the
  // control's pointerup but clears the pending pairing (abandonPress) —
  // onPointerLeave does not fire and clicked() never clears it.
  guard.down(1);
  guard.abandonPress(); // control-release skip path
  // The next inverted click on the same pointer must still be detected.
  assert.equal(guard.orphanUp(1), true);
  guard.down(1); // late down confirms the inverted order
  assert.equal(guard.takeFallback(), true);
});
