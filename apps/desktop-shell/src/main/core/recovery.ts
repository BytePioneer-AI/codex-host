import { RECOVERY_MAX_RELOADS, RECOVERY_WINDOW_MS } from "../../shared/contracts.js";
import { classifyNavigation } from "./security.js";
import type { ShellPage, ShellStatus } from "./types.js";

export const CRASH_LOOP_ERROR_MESSAGE =
  "The WebView renderer process terminated repeatedly. Click Retry to reload.";

export type RecoveryAction =
  | { type: "ignore" }
  | { type: "reload_current_web" }
  | { type: "navigate_web_login"; url: string }
  | { type: "restart_web" }
  | { type: "reload_loading"; status: ShellStatus }
  | { type: "reload_onboarding" }
  | { type: "trip_circuit_breaker"; message: string };

/**
 * 60-second sliding-window circuit breaker for renderer process crashes (`render-process-gone`).
 * Allows up to 3 automatic recoveries within 60 seconds; ignores hibernated/dormant pages.
 */
export class WebContentRecovery {
  private readonly recentTerminations: number[] = [];
  private circuitTripped = false;

  constructor(
    private readonly windowMs = RECOVERY_WINDOW_MS,
    private readonly maxRecoveries = RECOVERY_MAX_RELOADS,
  ) {}

  isTripped(): boolean {
    return this.circuitTripped;
  }

  reset(): void {
    this.recentTerminations.length = 0;
    this.circuitTripped = false;
  }

  clearTripped(): void {
    this.circuitTripped = false;
  }

  decide(
    page: ShellPage,
    homeLogin: string | null,
    activeOrigin: string | null,
    currentUrl: string | null,
    nowMs = Date.now(),
  ): RecoveryAction {
    if (page.kind === "dormant" || page.kind === "hibernated") {
      return { type: "ignore" };
    }
    if (this.circuitTripped) {
      return { type: "ignore" };
    }

    while (
      this.recentTerminations.length > 0 &&
      nowMs - this.recentTerminations[0] >= this.windowMs
    ) {
      this.recentTerminations.shift();
    }

    if (this.recentTerminations.length >= this.maxRecoveries) {
      this.circuitTripped = true;
      return {
        type: "trip_circuit_breaker",
        message: CRASH_LOOP_ERROR_MESSAGE,
      };
    }

    this.recentTerminations.push(nowMs);

    if (page.kind === "web") {
      if (currentUrl && classifyNavigation(currentUrl, homeLogin, activeOrigin) === "web") {
        return { type: "reload_current_web" };
      }
      if (homeLogin) {
        return { type: "navigate_web_login", url: homeLogin };
      }
      return { type: "restart_web" };
    }

    if (page.kind === "loading") {
      return { type: "reload_loading", status: page.status };
    }

    return { type: "reload_onboarding" };
  }
}
