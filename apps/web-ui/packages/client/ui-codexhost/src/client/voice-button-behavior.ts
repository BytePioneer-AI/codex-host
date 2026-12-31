/** Small pure behavior helpers shared by the eager and lazy composer voice buttons. */
import type { VoiceInputState } from "./voice-input.ts";

export interface VoiceButtonVisibilityInput {
  readonly live: boolean;
  readonly hidden: boolean;
  readonly phase: VoiceInputState["phase"];
  readonly inCall?: boolean;
}

export function isVoiceButtonVisible({
  live,
  hidden,
  phase,
  inCall = false,
}: VoiceButtonVisibilityInput): boolean {
  return live || (!hidden && phase === "idle" && !inCall);
}

export type VoiceButtonClickAction = "start" | "show-setup";

export function resolveVoiceButtonClick(available: boolean): VoiceButtonClickAction {
  return available ? "start" : "show-setup";
}

export interface VoiceTriggerClickOptions {
  /** Last known availability from the cached voice status. */
  readonly available: boolean;
  /** False until the Host answered a status request at least once. */
  readonly loaded: boolean;
  readonly isLocked: () => boolean;
  readonly getCachedAvailable: () => boolean;
  readonly start: () => void;
  /** Resolves true when the Host answered, false when the request failed. */
  readonly refreshStatus: () => Promise<boolean>;
  readonly setSetupOpen: (update: boolean | ((open: boolean) => boolean)) => void;
  readonly setStatusError: (failed: boolean) => void;
}

/**
 * Handle a click on the composer voice trigger, including the first status
 * request. When the status is still unknown, wait for the refresh and continue
 * with the fresh result: start recording if the Host confirms availability,
 * open the setup guide if it is unavailable, or show a retryable error if the
 * request failed (unknown status never claims voice is unconfigured).
 */
export function runVoiceTriggerClick(options: VoiceTriggerClickOptions): void {
  const { available, loaded, setSetupOpen, setStatusError } = options;
  if (resolveVoiceButtonClick(available) === "start") {
    options.start();
    return;
  }
  if (loaded) {
    setSetupOpen((open) => !open);
    return;
  }
  const apply = (ok: boolean): void => {
    if (options.isLocked()) return;
    if (options.getCachedAvailable()) {
      setStatusError(false);
      options.start();
      return;
    }
    setStatusError(!ok);
    setSetupOpen(true);
  };
  void options.refreshStatus().then(apply, () => {
    apply(false);
  });
}
