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
