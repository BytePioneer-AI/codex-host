/**
 * Guards row activation against inverted pointer event order.
 *
 * The macOS desktop shell's WKWebView can deliver `pointerup`/`mouseup` for a
 * press before its `pointerdown`/`mousedown` (WebKit bug 219670: async text
 * input context reorders mouse events). The browser then never synthesizes a
 * `click`, so a single sidebar click looks ignored. The guard flags an
 * "orphan" pointerup — one that arrives while no pointerdown is outstanding —
 * and only blesses the fallback once the same pointer's late pointerdown
 * shows up, which is the actual inverted-order signature. An orphaned up
 * without its late down (a drag released over the row, a stray secondary
 * button) never activates the row.
 */
export class InvertedClickGuard {
  /** Pointer id of a pointerdown still awaiting its pointerup. */
  private pendingDownId: number | undefined = undefined;
  /** Pointer id of an orphaned pointerup still awaiting its late pointerdown. */
  private orphanUpId: number | undefined = undefined;
  /** The late pointerdown of an inverted press has been observed. */
  private lateDownSeen = false;
  private activated = false;

  /**
   * A pointerdown arrived. Completes an inverted press when it matches a
   * pending orphan pointerup, otherwise records the press as pending.
   */
  down(pointerId: number): void {
    this.activated = false;
    if (this.orphanUpId === pointerId) {
      this.orphanUpId = undefined;
      this.lateDownSeen = true;
      return;
    }
    this.pendingDownId = pointerId;
  }

  /**
   * A pointerup arrived. Returns true only when it is orphaned (no matching
   * pointerdown preceded it), i.e. the press came through in inverted order.
   */
  orphanUp(pointerId: number): boolean {
    if (this.pendingDownId === pointerId) {
      this.pendingDownId = undefined;
      return false;
    }
    this.pendingDownId = undefined;
    this.orphanUpId = pointerId;
    this.lateDownSeen = false;
    return true;
  }

  /**
   * Whether the pending fallback may still activate the row: the orphan up
   * must have been followed by the same pointer's late pointerdown, and no
   * real click may have landed in the meantime.
   */
  needsFallback(): boolean {
    return !this.activated && this.lateDownSeen;
  }

  /** The row's real `click` fired: the fallback must stay inactive. */
  clicked(): void {
    this.activated = true;
  }

  /**
   * The fallback timer fired: atomically consume the pending orphan state and
   * report whether the fallback may activate. Consuming unconditionally —
   * even when the late pointerdown was never observed — is what keeps a
   * stale orphanUpId from making a later normal pointerdown be misread as
   * the late down of this press.
   */
  takeFallback(): boolean {
    const allowed = !this.activated && this.lateDownSeen;
    this.lateDownSeen = false;
    this.pendingDownId = undefined;
    this.orphanUpId = undefined;
    return allowed;
  }

  /**
   * A press released outside the row (its pointerup lands elsewhere) or the
   * pointer left the row: drop the pending pairing so the next inverted
   * press is not swallowed. An in-flight orphan-up fallback is unaffected.
   */
  abandonPress(): void {
    this.pendingDownId = undefined;
  }

  /**
   * The fallback timer fired: consume the inverted press so its state cannot
   * leak into the next press — a stale `lateDownSeen` would let a later
   * orphan-up-without-late-down still activate, and pending pairings would
   * keep subsequent inverted presses stuck.
   */
  consumeFallback(): void {
    this.lateDownSeen = false;
    this.pendingDownId = undefined;
    this.orphanUpId = undefined;
  }

  /**
   * The press was aborted (drag start, touch scrolling, `pointercancel`,
   * unmount): drop every pending pairing so the state machine never wedges.
   */
  cancel(): void {
    this.pendingDownId = undefined;
    this.orphanUpId = undefined;
    this.lateDownSeen = false;
  }
}
