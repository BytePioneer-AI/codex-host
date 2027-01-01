/**
 * Minimal eager voice trigger and slot guards: keeps the idle microphone button
 * and composer/shortcut bindings eager while loading the recorder waveform and
 * notice/error UI chunks only when recording or a voice notice activates.
 */
import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  IconCloseOutlineRegular,
  IconMicrophoneOutlineRegular,
  shouldAutoFocusTextInput,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { InputTriggerServiceContract } from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import type { VoiceActivityFace, VoiceFace, VoiceInputFace } from "./VoiceInput.tsx";
import {
  getCachedVoiceStatusSnapshot,
  isVoiceLive,
  refreshCachedVoiceStatus,
  resolveVoicePrimaryAction,
  useCachedVoiceStatus,
  useVoiceState,
  useVoiceTray,
  VOICE_SHORTCUT_KEYS,
} from "./voice-status-store.ts";
import css from "./VoiceInput.module.css";
import { isVoiceButtonVisible, runVoiceTriggerClick } from "./voice-button-behavior.ts";
import {
  RealtimeVoiceControls,
  useRealtimeVoice,
  type RealtimeVoiceFace,
} from "./codex-realtime-voice/RealtimeVoiceButton.tsx";
import {
  isRealtimeVoiceActive,
  type RealtimeVoice,
} from "./codex-realtime-voice/realtime-voice.ts";

const NON_RETRYABLE_AUDIO_ERRORS = new Set([
  "audio-empty",
  "audio-too-large",
  "audio-format",
  "audio-invalid",
]);

let voiceModulePromise: Promise<typeof import("./VoiceInput.tsx")> | null = null;
let loadedVoiceRecorder = createLazyVoiceRecorder();
let loadedVoiceNoticePanel = createLazyVoiceNoticePanel();

function loadVoiceModule(): Promise<typeof import("./VoiceInput.tsx")> {
  if (voiceModulePromise === null) {
    voiceModulePromise = import("./VoiceInput.tsx").catch((error: unknown) => {
      voiceModulePromise = null;
      loadedVoiceRecorder = createLazyVoiceRecorder();
      loadedVoiceNoticePanel = createLazyVoiceNoticePanel();
      throw error;
    });
  }
  return voiceModulePromise;
}

function createLazyVoiceRecorder() {
  return lazy(async () => ({
    default: (await loadVoiceModule()).VoiceRecorder,
  }));
}

function createLazyVoiceNoticePanel() {
  return lazy(async () => ({
    default: (await loadVoiceModule()).VoiceNoticePanel,
  }));
}

function resetVoiceLazyComponents(): void {
  voiceModulePromise = null;
  loadedVoiceRecorder = createLazyVoiceRecorder();
  loadedVoiceNoticePanel = createLazyVoiceNoticePanel();
}

export function getLazyVoiceRecorderForTest() {
  return loadedVoiceRecorder;
}

export function getLazyVoiceNoticePanelForTest() {
  return loadedVoiceNoticePanel;
}

export function handleVoiceModuleLoadFailureForTest(): void {
  resetVoiceLazyComponents();
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

interface VoiceLazyBoundaryProps {
  readonly resetKey: string;
  readonly onError?: (error: unknown) => void;
  readonly fallback?: ReactNode;
  readonly children: ReactNode | ((attempt: number) => ReactNode);
}

interface VoiceLazyBoundaryState {
  readonly failed: boolean;
  readonly resetKey: string;
  readonly attempt: number;
}

/**
 * Local isolation boundary so a transient dynamic-chunk or voice UI render error
 * never escapes into the slot boundary and permanently abdicates `codexhost.voice`.
 */
export class VoiceLazyBoundary extends Component<VoiceLazyBoundaryProps, VoiceLazyBoundaryState> {
  override state: VoiceLazyBoundaryState = {
    failed: false,
    resetKey: this.props.resetKey,
    attempt: 0,
  };

  static getDerivedStateFromError(): Partial<VoiceLazyBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: VoiceLazyBoundaryProps,
    state: VoiceLazyBoundaryState,
  ): Partial<VoiceLazyBoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return {
        resetKey: props.resetKey,
        ...(state.failed ? { failed: false, attempt: state.attempt + 1 } : {}),
      };
    }
    return null;
  }

  override componentDidCatch(error: unknown): void {
    console.error("Voice control render failed:", error);
    this.props.onError?.(error);
  }

  override render(): ReactNode {
    if (this.state.failed) return this.props.fallback ?? null;
    return typeof this.props.children === "function"
      ? this.props.children(this.state.attempt)
      : this.props.children;
  }
}

/**
 * Eager notice fallback rendered when the lazy `VoiceInput.tsx` chunk fails to load
 * or crashes, ensuring users can still copy, insert, discard, or retry active notices.
 */
export function VoiceNoticeFallback({
  voice,
  sessionId,
  t,
}: Locale & {
  readonly voice: VoiceInputLike;
  readonly sessionId: string;
}): ReactNode {
  const state = useVoiceState(voice, sessionId);
  const discard = () => voice.discard(sessionId);
  if (state.phase === "cancelled") {
    return (
      <div className={css.notice} role="status">
        <p>{t("voice.cancelled", { time: clock(state.seconds) })}</p>
        <button type="button" className={css.primary} onClick={() => voice.undo(sessionId)}>
          {t("voice.undo")}
        </button>
        <button
          type="button"
          className={css.round}
          aria-label={t("voice.discard")}
          onClick={discard}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>
    );
  }
  if (state.phase === "text") {
    return (
      <div className={css.card} role="region" aria-label={t("voice.label")}>
        <div className={css.cardHead}>
          <IconMicrophoneOutlineRegular size={14} />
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
            onClick={() => void navigator.clipboard?.writeText(state.text ?? "").catch(() => {})}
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
  const canRetry = failed && !NON_RETRYABLE_AUDIO_ERRORS.has(error);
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
      <button type="button" className={css.round} aria-label={t("voice.discard")} onClick={discard}>
        <IconCloseOutlineRegular size={14} />
      </button>
    </div>
  );
}

type Locale = PropsLocale<"codexhostImport">;

function keepDesktopFocus(event: MouseEvent<HTMLButtonElement>): void {
  if (shouldAutoFocusTextInput()) event.preventDefault();
}

export interface VoiceButtonFace extends VoiceInputFace {
  realtimeVoice: RealtimeVoice;
  registerSource?: InputTriggerServiceContract["registerSource"];
}

export function LazyVoiceInputButton({
  voice,
  realtimeVoice,
  blocks,
  tray,
  sessionId,
  inputActions,
  useInput,
  useSession,
  openSettings,
  t,
}: PropsRuntime<"conversation.input.right"> & Locale & VoiceButtonFace): ReactNode {
  const state = useVoiceState(voice, sessionId);
  const voiceStatus = useCachedVoiceStatus();
  const available = voiceStatus.available;
  const [setupOpen, setSetupOpen] = useState(false);
  const [statusError, setStatusError] = useState(false);
  const [statusChecking, setStatusChecking] = useState(false);
  const stacked = useVoiceTray(tray, sessionId);
  const entryRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const live = isVoiceLive(state);
  const inCall = isRealtimeVoiceActive(useRealtimeVoice(realtimeVoice, sessionId));
  const visible = isVoiceButtonVisible({
    live,
    hidden: voiceStatus.hideInputButton === true,
    phase: state.phase,
    inCall,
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
      if (live && anchor.width === 0) return;
      const style = getComputedStyle(row);
      const availableWidth =
        row.getBoundingClientRect().width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const controls = row.querySelector<HTMLElement>("[data-toolbar-scroll]") ?? row;
      const widths = Array.from(
        controls.children,
        (child) => child.getBoundingClientRect().width,
      ).filter((width) => width > 0);
      const barWidth = parseFloat(getComputedStyle(entry).getPropertyValue("--voice-bar-width"));
      const needed =
        widths.reduce((sum, width) => sum + width, 0) +
        Math.max(0, widths.length - 1) * parseFloat(style.columnGap) +
        barWidth -
        anchor.width;
      tray.set(
        sessionId,
        row.hasAttribute("data-phone-toolbar") ||
          row.closest("[data-phone]") !== null ||
          window.matchMedia("(max-width: 600px), (pointer: coarse)").matches ||
          needed > availableWidth,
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
    if (available || live || inCall || voiceStatus.hideInputButton) {
      setSetupOpen(false);
      setStatusError(false);
    }
  }, [available, live, inCall, voiceStatus.hideInputButton]);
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
      data-toolbar-fixed={!live ? "voice" : undefined}
      data-composer-tray={stacked ? "stacked" : "inline"}
      data-live={live && !stacked ? "" : undefined}
      data-setup-open={setupOpen ? "" : undefined}
    >
      {live && !stacked ? (
        <VoiceLazyBoundary
          resetKey={`${sessionId}:${state.phase}`}
          onError={() => {
            if (isVoiceLive(voice.getSnapshot(sessionId))) voice.cancel(sessionId);
          }}
        >
          {() => {
            const Recorder = loadedVoiceRecorder;
            return (
              <Suspense fallback={null}>
                <Recorder
                  voice={voice}
                  sessionId={sessionId}
                  state={state}
                  locked={locked}
                  layout="inline"
                  t={t}
                />
              </Suspense>
            );
          }}
        </VoiceLazyBoundary>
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
            onPointerEnter={() => voice.preload?.()}
            onFocus={() => voice.preload?.()}
            onClick={handleTriggerClick}
          >
            <IconMicrophoneOutlineRegular size={16} />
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

const compactVoiceQuery = "(max-width: 600px), (pointer: coarse)";

function subscribeCompactVoice(listener: () => void): () => void {
  const query = window.matchMedia(compactVoiceQuery);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export function ComposerVoiceActivity({
  voice,
  tray,
  realtimeVoice,
  toggleRealtimeVoice,
  sessionId,
  phone,
  onActiveChange,
  t,
}: PropsRuntime<"conversation.input.activity"> &
  Locale &
  VoiceActivityFace &
  RealtimeVoiceFace): ReactNode {
  const state = useVoiceState(voice, sessionId);
  const stacked = useVoiceTray(tray, sessionId);
  const call = useRealtimeVoice(realtimeVoice, sessionId);
  const compact = useSyncExternalStore(
    subscribeCompactVoice,
    () => window.matchMedia(compactVoiceQuery).matches,
  );
  const showCall = (phone || compact) && isRealtimeVoiceActive(call);
  const showRecorder = stacked && isVoiceLive(state);
  const active = showCall || showRecorder;
  useLayoutEffect(() => onActiveChange(active), [active, onActiveChange]);
  useLayoutEffect(() => () => onActiveChange(false), [onActiveChange]);
  if (showCall) {
    return (
      <RealtimeVoiceControls
        realtimeVoice={realtimeVoice}
        toggleRealtimeVoice={toggleRealtimeVoice}
        sessionId={sessionId}
        state={call}
        t={t}
      />
    );
  }
  if (!showRecorder) return null;
  return (
    <VoiceLazyBoundary
      resetKey={`${sessionId}:${state.phase}`}
      onError={() => {
        if (isVoiceLive(voice.getSnapshot(sessionId))) voice.cancel(sessionId);
      }}
    >
      {() => {
        const Recorder = loadedVoiceRecorder;
        return (
          <Suspense fallback={null}>
            <Recorder
              voice={voice}
              sessionId={sessionId}
              state={state}
              locked={false}
              layout="strip"
              t={t}
            />
          </Suspense>
        );
      }}
    </VoiceLazyBoundary>
  );
}

export function LazyVoiceNotice({
  voice,
  sessionId,
  t,
}: PropsRuntime<"conversation.input.notice"> & Locale & VoiceFace): ReactNode {
  const state = useVoiceState(voice, sessionId);
  const hasNotice = state.phase === "cancelled" || state.phase === "text" || Boolean(state.error);
  if (!hasNotice) return null;
  return (
    <VoiceLazyBoundary
      resetKey={`${sessionId}:${state.phase}:${state.error ?? ""}`}
      fallback={<VoiceNoticeFallback voice={voice} sessionId={sessionId} t={t} />}
    >
      {() => {
        const NoticePanel = loadedVoiceNoticePanel;
        return (
          <Suspense fallback={null}>
            <NoticePanel voice={voice} sessionId={sessionId} t={t} />
          </Suspense>
        );
      }}
    </VoiceLazyBoundary>
  );
}
