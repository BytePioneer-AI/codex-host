import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import {
  IconCloseOutlineMedium,
  IconMicrophoneOutlineMedium,
  IconStopFillMedium,
  shouldAutoFocusTextInput,
  StateDot,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { ComposerBlocks } from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  VOICE_LEVEL_BARS,
  type VoiceComposerActions,
  type VoiceInputState,
} from "./voice-input.ts";
import {
  canFinishVoiceClip,
  fallbackVoiceTranslate,
  getCachedVoiceStatusSnapshot,
  isVoiceLive,
  isVoicePhaseLive,
  refreshCachedVoiceStatus,
  resetCachedVoiceStatusForTest,
  resolveVoicePrimaryAction,
  retainVoiceStatusWatchers,
  subscribeCachedVoiceStatus,
  useCachedVoiceStatus,
  useVoiceState,
  useVoiceTray,
  VOICE_SHORTCUT_KEYS,
  VoiceTray,
  type CachedVoiceStatus,
  type VoiceInputLike,
  type VoicePrimaryAction,
} from "./voice-status-store.ts";
import css from "./VoiceInput.module.css";
import { isVoiceButtonVisible, runVoiceTriggerClick } from "./voice-button-behavior.ts";

export {
  fallbackVoiceTranslate,
  getCachedVoiceStatusSnapshot,
  isVoiceLive,
  isVoicePhaseLive,
  refreshCachedVoiceStatus,
  resetCachedVoiceStatusForTest,
  resolveVoicePrimaryAction,
  retainVoiceStatusWatchers,
  subscribeCachedVoiceStatus,
  useCachedVoiceStatus,
  useVoiceState,
  VOICE_SHORTCUT_KEYS,
  VoiceTray,
  type CachedVoiceStatus,
  type VoicePrimaryAction,
};

export interface VoiceInputFace {
  voice: VoiceInputLike;
  blocks: ComposerBlocks;
  tray: VoiceTray;
  openSettings: () => void;
}
export interface VoiceActivityFace {
  voice: VoiceInputLike;
  tray: VoiceTray;
}
export interface VoiceFace {
  voice: VoiceInputLike;
}
type Locale = PropsLocale<"codexhostImport">;

const isLive = isVoiceLive;

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function keepDesktopFocus(event: MouseEvent<HTMLButtonElement>): void {
  if (shouldAutoFocusTextInput()) event.preventDefault();
}

function blurFocusedComposerOnTouch(doc: Document): void {
  if (shouldAutoFocusTextInput()) return;
  const active = doc.activeElement;
  if (
    active !== null &&
    active.closest("[data-composer-input]") !== null &&
    typeof (active as HTMLElement).blur === "function"
  ) {
    (active as HTMLElement).blur();
  }
}

/** Idle entry, at its usual place left of the model selector. */
export function VoiceInputButton({
  voice,
  blocks,
  tray,
  sessionId,
  inputActions,
  useInput,
  useSession,
  openSettings,
  t,
}: PropsRuntime<"conversation.input.right"> & Locale & VoiceInputFace) {
  const state = useVoiceState(voice, sessionId);
  const voiceStatus = useCachedVoiceStatus();
  const available = voiceStatus.available;
  const [setupOpen, setSetupOpen] = useState(false);
  const [statusError, setStatusError] = useState(false);
  const [statusChecking, setStatusChecking] = useState(false);
  const stacked = useVoiceTray(tray, sessionId);
  const entryRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const live = isLive(state);
  const visible = isVoiceButtonVisible({
    live,
    hidden: voiceStatus.hideInputButton === true,
    phase: state.phase,
  });
  const block = useMemo(() => blocks.storeFor(sessionId), [blocks, sessionId]);
  const blocked = useSyncExternalStore(block.subscribe, block.getSnapshot) !== undefined;
  const busy = useInput((s) => s.phase !== "plain");
  const sessionLocked = useSession(
    (s) =>
      s.removed ||
      (s.subagent?.address.mode === "continuable" && s.subagent.parentAvailable !== true),
  );
  const locked = blocked || busy || sessionLocked;
  const lockedRef = useRef(locked);
  useLayoutEffect(() => {
    lockedRef.current = locked;
  }, [locked]);
  useLayoutEffect(() => {
    voice.setAudioFormat(voiceStatus.audioFormat);
  }, [voice, voiceStatus.audioFormat]);
  useLayoutEffect(() => voice.bind(sessionId, inputActions), [voice, sessionId, inputActions]);
  useLayoutEffect(() => {
    voice.syncBinding(sessionId, inputActions, locked, available);
  }, [voice, sessionId, inputActions, locked, available]);
  useLayoutEffect(() => {
    const action = resolveVoicePrimaryAction(voice, sessionId, state.phase);
    if (action === undefined) return;
    return inputActions.bindPrimaryAction(action);
  }, [voice, sessionId, inputActions, state.phase]);

  useLayoutEffect(() => {
    const entry = entryRef.current;
    const row = entry?.closest<HTMLElement>("[data-composer-toolbar]");
    if (!entry || !row || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const anchor = entry.getBoundingClientRect();
      // The stacked activity hides the standard controls. Their zero widths
      // cannot determine whether the inline recorder would fit.
      if (live && anchor.width === 0) return;
      const style = getComputedStyle(row);
      const available =
        row.getBoundingClientRect().width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const controls = row.querySelector<HTMLElement>("[data-toolbar-scroll]") ?? row;
      const widths = Array.from(
        controls.children,
        (child) => child.getBoundingClientRect().width,
      ).filter((width) => width > 0);
      const barWidth = parseFloat(getComputedStyle(entry).getPropertyValue("--voice-bar-width"));
      // Include every sibling, even controls before the microphone in the same
      // slot. Subtract the current entry width to stay stable during its transition.
      const needed =
        widths.reduce((sum, width) => sum + width, 0) +
        Math.max(0, widths.length - 1) * parseFloat(style.columnGap) +
        barWidth -
        anchor.width;
      tray.set(
        sessionId,
        row.closest("[data-phone]") !== null ||
          window.matchMedia("(max-width: 600px), (pointer: coarse)").matches ||
          needed > available,
      );
    };
    const resize = new ResizeObserver(measure);
    resize.observe(row);
    resize.observe(entry);
    const controls = row.querySelector<HTMLElement>("[data-toolbar-scroll]") ?? row;
    for (const child of controls.children) resize.observe(child);
    measure();
    return () => resize.disconnect();
  }, [tray, sessionId, visible, live]);

  useEffect(() => () => tray.delete(sessionId), [tray, sessionId]);
  useEffect(() => {
    if (voiceStatus.loaded) setStatusError(false);
  }, [voiceStatus.loaded]);
  useEffect(() => {
    if (available || live || voiceStatus.hideInputButton) {
      setSetupOpen(false);
      setStatusError(false);
    }
  }, [available, live, voiceStatus.hideInputButton]);
  useEffect(() => {
    if (!setupOpen) return;
    const closeOutside = (event: PointerEvent): void => {
      if (!entryRef.current?.contains(event.target as Node)) setSetupOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setSetupOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [setupOpen]);

  const handleTriggerClick = (): void => {
    runVoiceTriggerClick({
      available,
      loaded: voiceStatus.loaded,
      isLocked: () => lockedRef.current,
      getCachedAvailable: () => getCachedVoiceStatusSnapshot().available,
      start: () => {
        void voice.start(sessionId);
      },
      refreshStatus: () => {
        setStatusChecking(true);
        return refreshCachedVoiceStatus({ force: true }).finally(() => setStatusChecking(false));
      },
      setSetupOpen,
      setStatusError,
    });
  };

  if (!visible) return null;
  return (
    <span
      ref={entryRef}
      className={css.entry}
      data-composer-tray={stacked ? "stacked" : "inline"}
      data-live={live && !stacked ? "" : undefined}
      data-setup-open={setupOpen ? "" : undefined}
    >
      {live && !stacked ? (
        <VoiceRecorder
          voice={voice}
          sessionId={sessionId}
          state={state}
          locked={locked}
          layout="inline"
          t={t}
        />
      ) : (
        <Tooltip
          portal
          side="top"
          label={t("voice.label")}
          shortcutKeys={VOICE_SHORTCUT_KEYS}
          disabled={!available || locked}
        >
          <button
            ref={triggerRef}
            type="button"
            className={css.icon}
            aria-label={t("voice.label")}
            aria-expanded={available ? undefined : setupOpen}
            disabled={locked && available}
            onMouseDown={keepDesktopFocus}
            onClick={handleTriggerClick}
          >
            <IconMicrophoneOutlineMedium size={16} />
          </button>
        </Tooltip>
      )}
      {setupOpen && !available && voiceStatus.loaded && state.phase === "idle" && (
        <div
          className={css.setupPopover}
          role="dialog"
          aria-label={t("voice.setup.title")}
          data-voice-setup-popover
        >
          <div className={css.setupTitle}>{t("voice.setup.title")}</div>
          <p className={css.setupBody}>{t("voice.setup.body")}</p>
          <div className={css.setupActions}>
            <button
              type="button"
              className={css.primary}
              onClick={() => {
                setSetupOpen(false);
                openSettings();
              }}
            >
              {t("voice.setup.configure")}
            </button>
            <button
              type="button"
              className={css.quietButton}
              onClick={() => {
                setSetupOpen(false);
                triggerRef.current?.focus();
              }}
            >
              {t("voice.setup.dismiss")}
            </button>
          </div>
        </div>
      )}
      {setupOpen && !available && !voiceStatus.loaded && statusError && state.phase === "idle" && (
        <div
          className={css.setupPopover}
          role="alertdialog"
          aria-label={t("voice.status.errorTitle")}
          data-voice-status-error
        >
          <div className={css.setupTitle}>{t("voice.status.errorTitle")}</div>
          <p className={css.setupBody} role="alert">
            {t("voice.status.errorBody")}
          </p>
          <div className={css.setupActions}>
            <button
              type="button"
              className={css.primary}
              aria-busy={statusChecking}
              autoFocus
              onClick={handleTriggerClick}
            >
              {t("voice.tryAgain")}
            </button>
            <button
              type="button"
              className={css.quietButton}
              onClick={() => {
                setSetupOpen(false);
                setStatusError(false);
                triggerRef.current?.focus();
              }}
            >
              {t("voice.setup.dismiss")}
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

/**
 * Stacked recorder: while live, it expands across the toolbar before the main
 * submit action, which still transcribes and sends. Inline recording stays at
 * the microphone entry.
 */
export function VoiceActivity({
  voice,
  tray,
  sessionId,
  onActiveChange,
  t,
}: PropsRuntime<"conversation.input.activity"> & Locale & VoiceActivityFace) {
  const state = useVoiceState(voice, sessionId);
  const stacked = useVoiceTray(tray, sessionId);
  const active = stacked && isLive(state);
  useLayoutEffect(() => onActiveChange(active), [active, onActiveChange]);
  useLayoutEffect(() => () => onActiveChange(false), [onActiveChange]);
  if (!active) return null;
  return (
    <VoiceRecorder
      voice={voice}
      sessionId={sessionId}
      state={state}
      locked={false}
      layout="strip"
      t={t}
    />
  );
}

/**
 * Inline: the bar grows to the left and "Done" takes the microphone's own place.
 * Strip: cancel, level, timer and "Done" fill the toolbar; the main submit sends.
 */
export function VoiceRecorder({
  voice,
  sessionId,
  state,
  locked,
  layout,
  t,
}: Locale & {
  voice: VoiceInputLike;
  sessionId: string;
  state: VoiceInputState;
  locked: boolean;
  layout: "inline" | "strip";
}) {
  const canFinish = canFinishVoiceClip(state.phase);
  const levels = state.levels ?? [];
  const status = t(
    state.phase === "permission"
      ? "voice.permission"
      : state.slow
        ? "voice.slow"
        : "voice.transcribing",
  );
  return (
    <span
      className={layout === "inline" ? css.bar : css.strip}
      role="group"
      aria-label={t("voice.label")}
    >
      <Tooltip portal side="top" label={t("voice.cancel")} shortcutKeys={["Esc"]}>
        <button
          type="button"
          className={css.round}
          aria-label={t("voice.cancel")}
          onClick={() => voice.cancel(sessionId)}
        >
          <IconCloseOutlineMedium size={14} />
        </button>
      </Tooltip>
      <span className={css.meter}>
        {canFinish ? (
          state.phase === "paused" || state.silent ? (
            <span className={css.quiet} role="status">
              {t(state.phase === "paused" ? "voice.paused" : "voice.silent")}
            </span>
          ) : (
            <svg className={css.wave} viewBox="0 0 96 24" aria-hidden="true">
              {levels.every((level) => level < 0.02) ? (
                <path d="M2 12h92" />
              ) : (
                Array.from({ length: VOICE_LEVEL_BARS }, (_, index) => {
                  const level = levels[levels.length - VOICE_LEVEL_BARS + index] ?? 0;
                  const height = 1 + Math.round(level * 21);
                  const x = 2 + index * 4;
                  return <path key={index} d={`M${x} ${(24 - height) / 2}v${height}`} />;
                })
              )}
            </svg>
          )
        ) : (
          <span className={css.status} role="status" title={status}>
            <StateDot state="ongoing" size={12} inheritColor />
            <span className={css.statusText}>{status}</span>
          </span>
        )}
      </span>
      <span className={css.timer} role="timer">
        {clock(state.seconds)}
      </span>
      {layout === "inline" ? (
        <Tooltip portal side="top" label={t("voice.send")}>
          <button
            type="button"
            className={css.send}
            aria-label={t("voice.send")}
            disabled={locked || !canFinish}
            onMouseDown={keepDesktopFocus}
            onClick={(event) => {
              blurFocusedComposerOnTouch(event.currentTarget.ownerDocument);
              voice.send(sessionId);
            }}
          >
            <span className={css.sendFace}>
              <SendIcon />
            </span>
          </button>
        </Tooltip>
      ) : null}
      <Tooltip portal side="top" label={t("voice.stop")} shortcutKeys={VOICE_SHORTCUT_KEYS}>
        <button
          type="button"
          className={css.done}
          aria-label={t("voice.stop")}
          disabled={!canFinish}
          onMouseDown={keepDesktopFocus}
          onClick={(event) => {
            blurFocusedComposerOnTouch(event.currentTarget.ownerDocument);
            voice.stop(sessionId);
          }}
        >
          <span className={css.doneFace}>
            <IconStopFillMedium size={9} />
          </span>
        </button>
      </Tooltip>
    </span>
  );
}

function SendIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

/** Reusable voice trigger / inline recorder for non-slot composers (e.g. Group Chat). */
export function VoiceComposerTrigger({
  voice,
  targetId,
  actions,
  locked,
  stacked,
  t = fallbackVoiceTranslate,
}: {
  readonly voice: VoiceInputLike;
  readonly targetId: string;
  readonly actions: VoiceComposerActions;
  readonly locked: boolean;
  readonly stacked: boolean;
  readonly t?: TranslateNS<"codexhostImport"> | undefined;
}) {
  const state = useVoiceState(voice, targetId);
  const voiceStatus = useCachedVoiceStatus();
  const available = voiceStatus.available;
  const live = isVoiceLive(state);
  const visible = live || (available && state.phase === "idle");

  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useLayoutEffect(() => {
    voice.setAudioFormat(voiceStatus.audioFormat);
  }, [voice, voiceStatus.audioFormat]);
  useLayoutEffect(() => voice.bind(targetId, actionsRef.current), [voice, targetId]);
  useLayoutEffect(() => {
    voice.syncBinding(targetId, actions, locked, available);
  }, [voice, targetId, actions, locked, available]);

  if (!visible || (live && stacked)) return null;
  return (
    <span
      className={css.entry}
      data-composer-tray={stacked ? "stacked" : "inline"}
      data-live={live ? "" : undefined}
    >
      {live ? (
        <VoiceRecorder
          voice={voice}
          sessionId={targetId}
          state={state}
          locked={locked}
          layout="inline"
          t={t}
        />
      ) : (
        <Tooltip portal side="top" label={t("voice.label")} shortcutKeys={VOICE_SHORTCUT_KEYS}>
          <button
            type="button"
            className={css.icon}
            aria-label={t("voice.label")}
            data-group-voice-trigger=""
            disabled={locked}
            onMouseDown={keepDesktopFocus}
            onPointerEnter={() => voice.preload?.()}
            onFocus={() => voice.preload?.()}
            onClick={() => void voice.start(targetId)}
          >
            <IconMicrophoneOutlineMedium size={16} />
          </button>
        </Tooltip>
      )}
    </span>
  );
}

/** Reusable stacked recorder strip for compact / narrow composers. */
export function VoiceComposerStrip({
  voice,
  targetId,
  locked,
  t = fallbackVoiceTranslate,
}: {
  readonly voice: VoiceInputLike;
  readonly targetId: string;
  readonly locked: boolean;
  readonly t?: TranslateNS<"codexhostImport"> | undefined;
}) {
  const state = useVoiceState(voice, targetId);
  if (!isVoiceLive(state)) return null;
  return (
    <VoiceRecorder
      voice={voice}
      sessionId={targetId}
      state={state}
      locked={locked}
      layout="strip"
      t={t}
    />
  );
}

/** Standalone voice notice card/banner for non-slot composers (e.g. Group Chat). */
export function VoiceNoticePanel({
  voice,
  sessionId,
  t = fallbackVoiceTranslate,
}: {
  readonly voice: VoiceInputLike;
  readonly sessionId: string;
  readonly t?: TranslateNS<"codexhostImport"> | undefined;
}) {
  const state = useVoiceState(voice, sessionId);
  const discard = () => voice.discard(sessionId);
  if (state.phase === "cancelled") {
    return (
      <div className={css.notice} role="status">
        <p>{t("voice.cancelled", { time: clock(state.seconds) })}</p>
        <button type="button" className={css.primary} onClick={() => voice.undo(sessionId)}>
          {t("voice.undo")}
        </button>
        <CloseButton label={t("voice.discard")} onClick={discard} />
      </div>
    );
  }
  if (state.phase === "text") {
    return (
      <div className={css.card} role="region" aria-label={t("voice.label")}>
        <div className={css.cardHead}>
          <IconMicrophoneOutlineMedium size={14} />
          {t("voice.unplaced")}
        </div>
        <p className={css.cardText}>{state.text}</p>
        <div className={css.actions}>
          <button type="button" className={css.quietButton} onClick={discard}>
            {t("voice.discard")}
          </button>
          <button
            type="button"
            className={css.secondary}
            onClick={() => void navigator.clipboard.writeText(state.text ?? "").catch(() => {})}
          >
            {t("voice.copy")}
          </button>
          <button
            type="button"
            className={css.primary}
            onMouseDown={keepDesktopFocus}
            onClick={() => voice.insert(sessionId)}
          >
            {t("voice.insert")}
          </button>
        </div>
      </div>
    );
  }
  if (!state.error) return null;
  const error = state.error;
  const failed = state.phase === "failed";
  // A transcript failure keeps the audio: retry it unless the audio itself was the problem.
  const canRetry =
    failed && !["audio-empty", "audio-too-large", "audio-format", "audio-invalid"].includes(error);
  const severe = failed || error === "record-failed";
  return (
    <div className={css.notice} data-tone={severe ? "error" : undefined} role="alert">
      <p>{t(`voice.error.${error}`)}</p>
      {failed ? (
        <button
          type="button"
          className={canRetry ? css.secondary : css.primary}
          onClick={() => voice.rerecord(sessionId)}
        >
          {t("voice.rerecord")}
        </button>
      ) : null}
      {canRetry ? (
        <button type="button" className={css.primary} onClick={() => void voice.retry(sessionId)}>
          {t("voice.retry")}
        </button>
      ) : null}
      {error === "permission-denied" ||
      error === "shell-permission-denied" ||
      error === "no-microphone" ||
      error === "record-failed" ? (
        <button type="button" className={css.secondary} onClick={() => voice.rerecord(sessionId)}>
          {t("voice.tryAgain")}
        </button>
      ) : null}
      <CloseButton label={t("voice.discard")} onClick={discard} />
    </div>
  );
}

/** Errors, undo and unplaced results, inside the composer card above the draft. */
export function VoiceNotice({
  voice,
  sessionId,
  t,
}: PropsRuntime<"conversation.input.notice"> & Locale & VoiceFace) {
  return <VoiceNoticePanel voice={voice} sessionId={sessionId} t={t} />;
}

function CloseButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className={css.round} aria-label={label} onClick={onClick}>
      <IconCloseOutlineMedium size={14} />
    </button>
  );
}
