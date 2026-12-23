import { useSyncExternalStore } from "react";
import { AudioLines, LoaderCircle, Mic, MicOff, Volume2, VolumeX, X } from "lucide-react";
import { Button, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { RealtimeVoice } from "./realtime-voice.ts";
import css from "./RealtimeVoiceButton.module.css";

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
  const { phase, microphoneMuted, speakerMuted } = useSyncExternalStore(
    realtimeVoice.subscribe,
    realtimeVoice.snapshot,
  );
  if (!available && phase === "idle") return null;
  const connecting = phase === "connecting";
  const connected = phase === "connected";
  const label = t(connecting ? "realtimeVoice.connecting" : "realtimeVoice.start");
  const Icon = connecting ? LoaderCircle : AudioLines;
  const microphoneLabel = t(
    microphoneMuted ? "realtimeVoice.unmuteMicrophone" : "realtimeVoice.muteMicrophone",
  );
  const speakerLabel = t(
    speakerMuted ? "realtimeVoice.unmuteSpeaker" : "realtimeVoice.muteSpeaker",
  );
  const MicIcon = microphoneMuted ? MicOff : Mic;
  const SpeakerIcon = speakerMuted ? VolumeX : Volume2;
  return (
    <div className={css.controls}>
      {connected ? (
        <span
          className={css.indicator}
          data-phase="connected"
          role="img"
          aria-label={t("realtimeVoice.connected")}
        >
          <AudioLines size={16} strokeWidth={1.7} aria-hidden="true" />
        </span>
      ) : (
        <Tooltip portal side="top" label={label}>
          <Button
            size="sm"
            className={css.button}
            data-phase={phase}
            aria-label={label}
            onClick={() => toggleRealtimeVoice(sessionId)}
          >
            <Icon size={16} strokeWidth={1.7} aria-hidden="true" />
          </Button>
        </Tooltip>
      )}
      {connected && (
        <>
          <Tooltip portal side="top" label={speakerLabel}>
            <Button
              size="sm"
              variant={speakerMuted ? "tinted" : "ghost"}
              className={css.button}
              aria-label={speakerLabel}
              onClick={realtimeVoice.toggleSpeaker}
            >
              <SpeakerIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            </Button>
          </Tooltip>
          <Tooltip portal side="top" label={microphoneLabel}>
            <Button
              size="sm"
              variant={microphoneMuted ? "tinted" : "ghost"}
              className={css.button}
              aria-label={microphoneLabel}
              onClick={realtimeVoice.toggleMicrophone}
            >
              <MicIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            </Button>
          </Tooltip>
        </>
      )}
    </div>
  );
}

export function RealtimeVoiceEndAction({
  realtimeVoice,
  defaultAction,
  keepDefaultAction,
  className,
  t,
}: PropsRuntime<"conversation.input.emptyAction"> &
  PropsLocale<"codexhostImport"> &
  Pick<RealtimeVoiceFace, "realtimeVoice">) {
  const { phase } = useSyncExternalStore(realtimeVoice.subscribe, realtimeVoice.snapshot);
  if (phase !== "connected") return defaultAction;
  const label = t("realtimeVoice.stop");
  return (
    <>
      {keepDefaultAction && defaultAction}
      <Tooltip portal side="top" label={label}>
        <button
          type="button"
          className={className}
          data-primary-mode="end-voice"
          aria-label={label}
          onClick={realtimeVoice.stop}
        >
          <X size={16} strokeWidth={1.7} aria-hidden="true" />
        </button>
      </Tooltip>
    </>
  );
}
