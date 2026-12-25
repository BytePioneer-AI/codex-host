import { HIBERNATE_IDLE_MS } from "../../shared/contracts.js";
import { pageAcceptsWebEvents, type ShellPage } from "./types.js";

export interface HibernateBlockers {
  visible: boolean;
  stopping: boolean;
  notifications: boolean;
  downloads: boolean;
  preview: boolean;
  sessionWindow: boolean;
  sidebar: boolean;
  memoryDraft: boolean;
  remote: boolean;
}

export type HibernateAction = "cancel" | "retry" | "destroy";

export function emptyHibernateBlockers(
  overrides: Partial<HibernateBlockers> = {},
): HibernateBlockers {
  return {
    visible: false,
    stopping: false,
    notifications: false,
    downloads: false,
    preview: false,
    sessionWindow: false,
    sidebar: false,
    memoryDraft: false,
    remote: false,
    ...overrides,
  };
}

/**
 * Manages the 5-minute hidden hibernation countdown.
 * Destroys the hidden main BrowserWindow only when the shell is on the local Web page
 * and no active blockers (including `memoryDraft`, downloads, notifications, or secondary windows) exist.
 */
export class HibernateTimer {
  private generation = 0;
  private timer: NodeJS.Timeout | null = null;
  private armed = false;

  constructor(private readonly idleMs = HIBERNATE_IDLE_MS) {}

  isArmed(): boolean {
    return this.armed;
  }

  cancel(): void {
    this.generation += 1;
    this.armed = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Arms a new generation without scheduling a real timer (for deterministic unit tests).
   */
  arm(): number {
    this.cancel();
    this.armed = true;
    return this.generation;
  }

  schedule(onExpire: (generation: number) => void): number {
    const generation = this.arm();
    this.timer = setTimeout(() => {
      this.timer = null;
      onExpire(generation);
    }, this.idleMs);
    return generation;
  }

  /**
   * Evaluates whether a scheduled expiration should destroy the main window, retry later, or cancel.
   */
  evaluateExpire(
    generation: number,
    page: ShellPage,
    blockers: HibernateBlockers,
  ): { action: HibernateAction; nextPage: ShellPage } {
    if (generation !== this.generation || !this.armed) {
      return { action: "cancel", nextPage: page };
    }
    if (blockers.visible || blockers.stopping || !pageAcceptsWebEvents(page)) {
      this.cancel();
      return { action: "cancel", nextPage: page };
    }
    if (
      page.kind !== "web" ||
      blockers.notifications ||
      blockers.downloads ||
      blockers.preview ||
      blockers.sessionWindow ||
      blockers.sidebar ||
      blockers.memoryDraft ||
      blockers.remote
    ) {
      return { action: "retry", nextPage: page };
    }
    this.cancel();
    return { action: "destroy", nextPage: { kind: "hibernated" } };
  }
}
