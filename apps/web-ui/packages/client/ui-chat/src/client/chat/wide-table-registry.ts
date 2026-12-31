/**
 * Lightweight wide-table viewport width publisher.
 *
 * Publishes `--dsh-chat-viewport-width` directly onto registered `.md-table-wide`
 * elements whenever the owning scrollport resizes so breakout markdown tables
 * can extend to the transcript's right edge without invalidating unrelated rows.
 */

export class WideTableRegistry {
  private readonly tables = new Set<HTMLElement>();
  private viewportWidth: number | null = null;

  readonly register = (element: HTMLElement): (() => void) => {
    this.tables.add(element);
    if (this.viewportWidth !== null) {
      const next = `${this.viewportWidth}px`;
      if (element.style.getPropertyValue("--dsh-chat-viewport-width") !== next) {
        element.style.setProperty("--dsh-chat-viewport-width", next);
      }
    }
    return () => {
      this.tables.delete(element);
      element.style.removeProperty("--dsh-chat-viewport-width");
    };
  };

  setViewportWidth(width: number): void {
    const rounded = Math.round(width);
    if (rounded <= 0 || rounded === this.viewportWidth) return;
    this.viewportWidth = rounded;
    const next = `${rounded}px`;
    for (const table of this.tables) {
      if (table.style.getPropertyValue("--dsh-chat-viewport-width") !== next) {
        table.style.setProperty("--dsh-chat-viewport-width", next);
      }
    }
  }

  clear(): void {
    for (const table of this.tables) {
      table.style.removeProperty("--dsh-chat-viewport-width");
    }
    this.tables.clear();
    this.viewportWidth = null;
  }
}
