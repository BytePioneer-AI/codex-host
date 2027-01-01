import { useSyncExternalStore } from "react";
import {
  Button,
  IconCloseOutlineRegular,
  IconMicrophoneOffOutlineRegular,
  IconMicrophoneOutlineRegular,
  IconRefreshOutlineRegular,
  IconSoundwaveOutlineRegular,
  IconVolumeOffOutlineRegular,
  IconVolumeOnOutlineRegular,
  StateDot,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { LazyVoiceInput } from "../voice-input-loader.ts";
import {
  isRealtimeVoiceActive,
  type RealtimeVoice,
  type RealtimeVoiceState,
} from "./realtime-voice.ts";
import css from "./RealtimeVoiceButton.module.css";

export type RealtimeVoiceFace = {
  realtimeVoice: RealtimeVoice;
  toggleRealtimeVoice: (sessionId: SessionId) => void;
};

type RealtimeVoiceButtonFace = RealtimeVoiceFace & {
  canUseRealtimeVoice: (sessionId: SessionId) => boolean;
  voice: LazyVoiceInput;
};

export function useRealtimeVoice(
  realtimeVoice: RealtimeVoice,
  sessionId: SessionId,
): RealtimeVoiceState {
  return useSyncExternalStore(realtimeVoice.subscribe, () => realtimeVoice.snapshot(sessionId));
}

export function RealtimeVoiceStatus({
  realtimeVoice,
  sessionId,
  t,
}: PropsRuntime<"conversation.input.notice"> &
  PropsLocale<"codexhostImport"> &
  Pick<RealtimeVoiceFace, "realtimeVoice">) {
  const { phase } = useRealtimeVoice(realtimeVoice, sessionId);
  const status = {
    idle: "",
    connecting: t("realtimeVoice.connectingStatus"),
    connected: t("realtimeVoice.connected"),
    ending: t("realtimeVoice.ending"),
    stopFailed: t("realtimeVoice.retryStop"),
  }[phase];
  return (
    <span className={css.status} role="status" aria-live="polite" aria-atomic="true">
      {status}
    </span>
  );
}

export function RealtimeVoiceButton({
  realtimeVoice,
  voice,
  canUseRealtimeVoice,
  toggleRealtimeVoice,
  sessionId,
  useSessions,
  t,
}: PropsRuntime<"conversation.input.right"> &
  PropsLocale<"codexhostImport"> &
  RealtimeVoiceButtonFace) {
  const available = useSessions(() => canUseRealtimeVoice(sessionId));
  const capturing = useSyncExternalStore(voice.subscribeCapture, voice.isCapturing);
  const state = useRealtimeVoice(realtimeVoice, sessionId);
  if (!available && state.phase === "idle") return null;
  return (
    <RealtimeVoiceControls
      realtimeVoice={realtimeVoice}
      toggleRealtimeVoice={toggleRealtimeVoice}
      sessionId={sessionId}
      state={state}
      startDisabled={capturing}
      t={t}
    />
  );
}

export function RealtimeVoiceControls({
  realtimeVoice,
  toggleRealtimeVoice,
  sessionId,
  state,
  startDisabled,
  t,
}: RealtimeVoiceFace &
  PropsLocale<"codexhostImport"> & {
    sessionId: SessionId;
    state: RealtimeVoiceState;
    startDisabled?: boolean;
  }) {
  const { phase, microphoneMuted, speakerMuted } = state;
  const connecting = phase === "connecting";
  const connected = phase === "connected";
  const label = t(
    phase === "stopFailed"
      ? "realtimeVoice.retryStop"
      : phase === "ending"
        ? "realtimeVoice.ending"
        : connecting
          ? "realtimeVoice.connecting"
          : "realtimeVoice.start",
  );
  const ActionIcon =
    phase === "stopFailed"
      ? IconRefreshOutlineRegular
      : connecting
        ? IconCloseOutlineRegular
        : IconSoundwaveOutlineRegular;
  const microphoneLabel = t(
    microphoneMuted ? "realtimeVoice.unmuteMicrophone" : "realtimeVoice.muteMicrophone",
  );
  const speakerLabel = t(
    speakerMuted ? "realtimeVoice.unmuteSpeaker" : "realtimeVoice.muteSpeaker",
  );
  const MicIcon = microphoneMuted ? IconMicrophoneOffOutlineRegular : IconMicrophoneOutlineRegular;
  const SpeakerIcon = speakerMuted ? IconVolumeOffOutlineRegular : IconVolumeOnOutlineRegular;
  return (
    <div
      className={css.controls}
      data-realtime-voice={phase}
      data-call={isRealtimeVoiceActive(state) || undefined}
    >
      {connecting && (
        <span className={css.indicator} aria-hidden="true">
          <StateDot state="ongoing" size={16} inheritColor />
        </span>
      )}
      {connected ? (
        <span className={css.indicator} role="img" aria-label={t("realtimeVoice.connected")}>
          <span className={css.wave} aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </span>
        </span>
      ) : (
        <Tooltip portal side="top" label={label}>
          <Button
            size="sm"
            className={css.button}
            data-phase={phase}
            variant="ghost"
            aria-label={label}
            disabled={phase === "ending" || (phase === "idle" && startDisabled)}
            onClick={() => toggleRealtimeVoice(sessionId)}
          >
            {phase === "ending" ? (
              <StateDot state="ongoing" size={16} inheritColor />
            ) : (
              <ActionIcon size={16} />
            )}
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
              aria-label={t("realtimeVoice.muteSpeaker")}
              aria-pressed={speakerMuted}
              onClick={() => realtimeVoice.toggleSpeaker(sessionId)}
            >
              <SpeakerIcon size={16} />
            </Button>
          </Tooltip>
          <Tooltip portal side="top" label={microphoneLabel}>
            <Button
              size="sm"
              variant={microphoneMuted ? "tinted" : "ghost"}
              className={css.button}
              aria-label={t("realtimeVoice.muteMicrophone")}
              aria-pressed={microphoneMuted}
              onClick={() => realtimeVoice.toggleMicrophone(sessionId)}
            >
              <MicIcon size={16} />
            </Button>
          </Tooltip>
        </>
      )}
    </div>
  );
}

export function RealtimeVoiceEndAction({
  realtimeVoice,
  sessionId,
  defaultAction,
  keepDefaultAction,
  className,
  t,
}: PropsRuntime<"conversation.input.emptyAction"> &
  PropsLocale<"codexhostImport"> &
  Pick<RealtimeVoiceFace, "realtimeVoice">) {
  const { phase } = useRealtimeVoice(realtimeVoice, sessionId);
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
          onClick={() => realtimeVoice.stopSession(sessionId)}
        >
          <IconCloseOutlineRegular size={16} />
        </button>
      </Tooltip>
    </>
  );
}
