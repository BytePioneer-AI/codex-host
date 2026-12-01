/**
 * Guards row activation against inverted pointer event order.
 *
 * The macOS desktop shell's WKWebView can deliver `pointerup`/`mouseup` for a
 * press before its `pointerdown`/`mousedown` (WebKit bug 219670: async text
 * input context reorders mouse events). The browser then never synthesizes a
 * `click`, so a single sidebar click looks ignored. The guard flags an
 * "orphan" pointerup — one that arrives while no pointerdown is outstanding —
 * so the row can activate through a short fallback instead of relying on
 * `click` alone.
 */
export class InvertedClickGuard {
  private expectingUp = false;
  private activated = false;

  /** A pointerdown arrived: the matching pointerup should now be expected. */
  down(): void {
    this.expectingUp = true;
    this.activated = false;
  }

  /**
   * A pointerup arrived. Returns true when it is orphaned (no pointerdown
   * preceded it), i.e. the press came through in inverted order and no
   * `click` will follow.
   */
  orphanUp(): boolean {
    if (this.expectingUp) {
      this.expectingUp = false;
      return false;
    }
    return true;
  }

  /** The row's real `click` fired: the fallback must stay inactive. */
  clicked(): void {
    this.activated = true;
  }

  /** Whether the pending fallback may still activate the row. */
  needsFallback(): boolean {
    return !this.activated;
  }
}
