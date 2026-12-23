import { useSyncExternalStore } from "react";
import { AudioLines, PhoneOff } from "lucide-react";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { RealtimeVoice } from "./realtime-voice.ts";
import css from "./VoiceInput.module.css";

export type RealtimeVoiceFace = {
  realtimeVoice: RealtimeVoice;
  canUseRealtimeVoice: (
    sessionId: PropsRuntime<"conversation.input.right">["sessionId"],
  ) => boolean;
  toggleRealtimeVoice: (sessionId: PropsRuntime<"conversation.input.right">["sessionId"]) => void;
};

export function RealtimeVoiceButton({
  realtimeVoice,
  canUseRealtimeVoice,
  toggleRealtimeVoice,
  sessionId,
  useSessions,
  t,
}: PropsRuntime<"conversation.input.right"> & PropsLocale<"codexhostImport"> & RealtimeVoiceFace) {
  const available = useSessions(() => canUseRealtimeVoice(sessionId));
  const phase = useSyncExternalStore(realtimeVoice.subscribe, realtimeVoice.snapshot);
  if (!available && phase === "idle") return null;
  const active = phase !== "idle";
  const label = t(
    phase === "connecting"
      ? "realtimeVoice.connecting"
      : active
        ? "realtimeVoice.stop"
        : "realtimeVoice.start",
  );
  const Icon = active ? PhoneOff : AudioLines;
  return (
    <Tooltip portal side="top" label={label}>
      <button
        type="button"
        className={css.icon}
        aria-label={label}
        aria-pressed={active}
        onClick={() => toggleRealtimeVoice(sessionId)}
      >
        <Icon size={16} strokeWidth={1.7} />
      </button>
    </Tooltip>
  );
}
