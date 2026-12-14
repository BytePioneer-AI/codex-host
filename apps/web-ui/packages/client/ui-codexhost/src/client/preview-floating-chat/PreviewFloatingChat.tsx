/**
 * Fullscreen Preview Floating Chat:
 * Renders a frosted-glass bottom-center capsule and expandable compact conversation drawer
 * while the right sidebar is shown in desktop fullscreen mode.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type {
  SessionBinding,
  SessionEventWindow,
  SessionSnapshot,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconPaperPlaneOutlineRegular,
  IconStopFillRegular,
  MarkdownText,
  Tooltip,
  isDarwinDesktop,
  topModal,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import { useImeGuard } from "../groups/ime-guard.ts";
import { PREVIEW_FLOATING_CHAT_LOCALE_NS, previewFloatingChatMarkdownLabels } from "./locales.ts";
import {
  DESKTOP_MIN_VIEWPORT_WIDTH,
  EMPTY_SESSION_COMPOSER_STATE,
  INITIAL_PREVIEW_FLOATING_CHAT_STATE,
  PREVIEW_QUOTE_ASK_EVENT,
  advanceUnreadBaseline,
  appendQuoteChip,
  createQuoteChip,
  extractCompactSessionFeed,
  extractQueuedNextTurnMessages,
  formatComposedPrompt,
  formatModDotHint,
  isModDotShortcut,
  isPreviewFloatingChatEligible,
  parsePreviewQuoteDetail,
  removeQuoteChip,
  resolveEscapeBackoff,
  resolvePreviewFloatingChatMode,
  resolvePreviewFloatingChatStatus,
  restoreFailedSessionComposerState,
  selectCapsuleHeadline,
  toggleCapsuleHidden,
  type PreviewFloatingChatState,
  type SessionComposerState,
  type UnreadBaselineState,
} from "./model.ts";
import css from "./PreviewFloatingChat.module.css";

export interface PreviewFloatingChatInjected {
  readonly rightbarExpanded?: HostObservable<boolean> | undefined;
  readonly rightbarMountedSession?: HostObservable<SessionId | undefined> | undefined;
  readonly getSessionBinding: (sessionId: SessionId) => SessionBinding | undefined;
  readonly sendMessage: (sessionId: SessionId, text: string) => Promise<void>;
  readonly stopSession: (sessionId: SessionId) => Promise<void>;
  readonly markSessionRead?: ((sessionId: SessionId) => void) | undefined;
}

export type PreviewFloatingChatProps = PropsRuntime<"shell.overlay"> &
  InjectFace<PreviewFloatingChatInjected> &
  PropsLocale<typeof PREVIEW_FLOATING_CHAT_LOCALE_NS>;

const EMPTY_EVENT_WINDOW: SessionEventWindow = Object.freeze({
  entries: Object.freeze([]),
  hasMore: false,
  revision: 0,
  change: Object.freeze({ kind: "replace", entries: Object.freeze([]) }),
});

const noopUnsubscribe = (): void => {};

function isMacPlatform(): boolean {
  if (isDarwinDesktop()) return true;
  if (typeof document !== "undefined" && document.documentElement.dataset.platform === "darwin") {
    return true;
  }
  if (typeof navigator !== "undefined") {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
}

/** Clean monochrome SVG icon for hiding the floating capsule (minimize to corner). */
function IconHideCapsule({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3.25 11.5H12.75" />
      <path d="M8 3.25V8.75" />
      <path d="M5.5 6.5L8 9L10.5 6.5" />
    </svg>
  );
}

/** Clean monochrome SVG icon for the bottom-right restore floater. */
function IconFloatingChatBubble({ size = 16 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 4.25C3 3.42157 3.67157 2.75 4.5 2.75H11.5C12.3284 2.75 13 3.42157 13 4.25V9.25C13 10.0784 12.3284 10.75 11.5 10.75H6.6L3.75 13.1V10.75H4.5C3.67157 10.75 3 10.0784 3 9.25V4.25Z" />
      <path d="M5.75 6H10.25" />
      <path d="M5.75 8.15H8.5" />
    </svg>
  );
}

interface FramePresentationState {
  readonly rightbarFullscreen: boolean;
  readonly isPhone: boolean;
}

function readFramePresentation(frame: HTMLElement | null): FramePresentationState {
  if (typeof window === "undefined") {
    return { rightbarFullscreen: false, isPhone: false };
  }
  const target = frame ?? document.querySelector<HTMLElement>('[data-cx-region="app"]');
  const hasFullscreenAttr = target?.hasAttribute("data-rightbar-fullscreen") === true;
  const hasPhoneAttr = target?.hasAttribute("data-phone") === true;
  const isNarrowPhone = window.innerWidth < DESKTOP_MIN_VIEWPORT_WIDTH;
  return {
    rightbarFullscreen: hasFullscreenAttr,
    isPhone: hasPhoneAttr || isNarrowPhone,
  };
}

function useOptionalObservable<T>(source: HostObservable<T> | undefined, fallback: T): T {
  return useSyncExternalStore(
    useCallback((listener) => (source ? source.subscribe(listener) : noopUnsubscribe), [source]),
    useCallback(() => (source ? source.getSnapshot() : fallback), [source, fallback]),
    useCallback(() => fallback, [fallback]),
  );
}

export function PreviewFloatingChat({
  useSessions,
  useSessionStatus,
  rightbarExpanded,
  rightbarMountedSession,
  getSessionBinding,
  sendMessage,
  stopSession,
  markSessionRead,
  t,
}: PreviewFloatingChatProps): ReactNode {
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const quoteSeqRef = useRef(0);
  const shouldStickBottomRef = useRef(true);

  const portalContainer = usePortalContainer();
  const isMac = useMemo(() => isMacPlatform(), []);
  const modDotHint = useMemo(() => formatModDotHint(isMac), [isMac]);
  const markdownLabels = useMemo(() => previewFloatingChatMarkdownLabels(t), [t]);

  const sidebarExpanded = useOptionalObservable(rightbarExpanded, true);
  const mountedSessionId = useOptionalObservable<SessionId | undefined>(
    rightbarMountedSession,
    undefined,
  );
  const fallbackMainSessionId = useSessions(
    (state) => Object.values(state.byId).find((item) => (item.retainedBy.mainView ?? 0) > 0)?.id,
  );
  const activeSessionId = mountedSessionId ?? fallbackMainSessionId;
  const activeSessionIdRef = useRef<SessionId | undefined>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const sessionSummary = useSessions((state) =>
    activeSessionId === undefined ? undefined : state.byId[activeSessionId],
  );
  const sessionStatus = useSessionStatus((map) =>
    activeSessionId === undefined ? undefined : map.get(activeSessionId),
  );

  // Track AppFrame's `data-rightbar-fullscreen` and `data-phone` attributes reactively.
  const [frameState, setFrameState] = useState<FramePresentationState>(() =>
    readFramePresentation(null),
  );
  useEffect(() => {
    const resolveFrame = (): HTMLElement | null =>
      probeRef.current?.closest<HTMLElement>('[data-cx-region="app"]') ??
      document.querySelector<HTMLElement>('[data-cx-region="app"]');
    const frame = resolveFrame();
    const sync = (): void => {
      const next = readFramePresentation(resolveFrame());
      setFrameState((prev) =>
        prev.rightbarFullscreen === next.rightbarFullscreen && prev.isPhone === next.isPhone
          ? prev
          : next,
      );
    };
    sync();
    let observer: MutationObserver | undefined;
    if (frame !== null && typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(sync);
      observer.observe(frame, {
        attributes: true,
        attributeFilter: ["data-rightbar-fullscreen", "data-phone"],
      });
    }
    window.addEventListener("resize", sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [sidebarExpanded]);

  // Subscribe to the active session's live lifecycle snapshot and event window.
  const binding = activeSessionId === undefined ? undefined : getSessionBinding(activeSessionId);
  const sessionSnapshot = useSyncExternalStore<SessionSnapshot | undefined>(
    useCallback(
      (listener) => (binding ? binding.session.subscribe(listener) : noopUnsubscribe),
      [binding],
    ),
    useCallback(() => binding?.session.getSnapshot(), [binding]),
    useCallback(() => undefined, []),
  );
  const eventWindow = useSyncExternalStore<SessionEventWindow>(
    useCallback(
      (listener) => (binding ? binding.eventSource.subscribe(listener) : noopUnsubscribe),
      [binding],
    ),
    useCallback(() => binding?.eventSource.getSnapshot() ?? EMPTY_EVENT_WINDOW, [binding]),
    useCallback(() => EMPTY_EVENT_WINDOW, []),
  );
  const inboxFace = useMemo(() => binding?.session.projections?.faceOf("inbox"), [binding]);
  const inboxSnapshot = useSyncExternalStore<unknown>(
    useCallback(
      (listener) => (inboxFace ? inboxFace.subscribe(listener) : noopUnsubscribe),
      [inboxFace],
    ),
    useCallback(() => inboxFace?.getSnapshot(), [inboxFace]),
    useCallback(() => undefined, []),
  );

  const [uiState, setUiState] = useState<PreviewFloatingChatState>(
    INITIAL_PREVIEW_FLOATING_CHAT_STATE,
  );
  const [composerBySession, setComposerBySession] = useState<
    Readonly<Record<string, SessionComposerState>>
  >(() => ({}));
  const [localUnread, setLocalUnread] = useState(false);
  const [focusRequestToken, setFocusRequestToken] = useState(0);

  const sessionComposer =
    activeSessionId !== undefined
      ? (composerBySession[activeSessionId] ?? EMPTY_SESSION_COMPOSER_STATE)
      : EMPTY_SESSION_COMPOSER_STATE;
  const { draft, quotes, submitting, stopping, error: composerError } = sessionComposer;

  const updateSessionComposer = useCallback(
    (sessionId: string, updater: (current: SessionComposerState) => SessionComposerState) => {
      setComposerBySession((prev) => {
        const current = prev[sessionId] ?? EMPTY_SESSION_COMPOSER_STATE;
        const next = updater(current);
        if (next === current) return prev;
        return { ...prev, [sessionId]: next };
      });
    },
    [],
  );

  const imeGuard = useImeGuard(activeSessionId);

  const visibilityInput = useMemo(
    () => ({
      rightbarShown: sidebarExpanded && frameState.rightbarFullscreen,
      rightbarFullscreen: frameState.rightbarFullscreen,
      isPhone: frameState.isPhone,
      activeSessionId,
      sessionRemoved: sessionSnapshot?.removed,
    }),
    [
      sidebarExpanded,
      frameState.rightbarFullscreen,
      frameState.isPhone,
      activeSessionId,
      sessionSnapshot?.removed,
    ],
  );

  const eligible = isPreviewFloatingChatEligible(visibilityInput);
  const mode = resolvePreviewFloatingChatMode(visibilityInput, uiState);

  // Collapse drawer when leaving fullscreen preview mode so re-entry starts compact.
  useEffect(() => {
    if (!eligible) {
      setUiState((prev) => (prev.expanded ? { ...prev, expanded: false } : prev));
    }
  }, [eligible]);

  // Reset scroll pin when switching sessions.
  useEffect(() => {
    shouldStickBottomRef.current = true;
  }, [activeSessionId]);

  const queuedNextTurn = useMemo(
    () => extractQueuedNextTurnMessages(inboxSnapshot),
    [inboxSnapshot],
  );

  const feed = useMemo(
    () =>
      extractCompactSessionFeed(
        eventWindow.entries,
        sessionSnapshot?.pendingSubmissions,
        sessionSnapshot?.lastAgentError ?? null,
        sessionSnapshot?.promptError?.error.message ?? null,
        undefined,
        queuedNextTurn,
      ),
    [
      eventWindow,
      sessionSnapshot?.pendingSubmissions,
      sessionSnapshot?.lastAgentError,
      sessionSnapshot?.promptError,
      queuedNextTurn,
    ],
  );

  const running =
    sessionSnapshot?.running ?? sessionStatus?.running ?? sessionSummary?.running ?? false;

  // Detect new assistant updates arriving while the drawer is collapsed or hidden.
  const unreadBaselineRef = useRef<UnreadBaselineState>({
    sessionId: activeSessionId,
    lastAssistantId: undefined,
    prevRunning: running,
  });
  useEffect(() => {
    const latestAssistant = [...feed.messages]
      .reverse()
      .find((item) => item.role === "assistant" && !item.streaming);
    const { baseline, unreadChange } = advanceUnreadBaseline(unreadBaselineRef.current, {
      sessionId: activeSessionId,
      latestAssistantId: latestAssistant?.id,
      running,
      mode,
    });
    unreadBaselineRef.current = baseline;
    if (unreadChange === "mark") {
      setLocalUnread(true);
    } else if (unreadChange === "clear") {
      setLocalUnread(false);
    }
  }, [activeSessionId, feed.messages, running, mode]);

  // Clear unread indicators once expanded.
  useEffect(() => {
    if (mode === "expanded") {
      setLocalUnread(false);
      if (activeSessionId !== undefined && sessionStatus?.completionUnread) {
        markSessionRead?.(activeSessionId);
      }
    }
  }, [mode, activeSessionId, sessionStatus?.completionUnread, markSessionRead]);

  // Auto-focus composer when requested (e.g., on quote-ask or clicking capsule).
  useEffect(() => {
    if (mode !== "expanded" || focusRequestToken === 0) return;
    const frameId = requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [mode, focusRequestToken]);

  // Auto-resize composer textarea cleanly.
  useEffect(() => {
    const el = textareaRef.current;
    if (el === null) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(96, Math.max(24, el.scrollHeight))}px`;
  }, [draft, mode]);

  // Keep compact feed pinned to latest message when user has not scrolled up.
  useEffect(() => {
    if (mode !== "expanded") return;
    const container = feedRef.current;
    if (container === null || !shouldStickBottomRef.current) return;
    container.scrollTop = container.scrollHeight;
  }, [mode, feed.messages, running]);

  const handleFeedScroll = useCallback(() => {
    const container = feedRef.current;
    if (container === null) return;
    const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    shouldStickBottomRef.current = distanceToBottom < 36;
  }, []);

  // Cross-panel quote channel: `codexhost:preview-quote-ask`.
  useEffect(() => {
    const onQuoteAsk = (event: Event): void => {
      if (!eligible || activeSessionId === undefined) return;
      const detail = parsePreviewQuoteDetail((event as CustomEvent<unknown>).detail);
      if (detail === null) return;
      if (detail.sessionId !== undefined && detail.sessionId !== activeSessionId) return;
      quoteSeqRef.current += 1;
      const chip = createQuoteChip(detail, `quote-${quoteSeqRef.current}`, t("quote.fallback"));
      if (chip === null) return;
      event.preventDefault();
      updateSessionComposer(activeSessionId, (current) => ({
        ...current,
        quotes: appendQuoteChip(current.quotes, chip),
      }));
      setUiState((prev) => ({
        ...prev,
        hidden: false,
        expanded: true,
      }));
      shouldStickBottomRef.current = true;
      setFocusRequestToken((token) => token + 1);
    };
    window.addEventListener(PREVIEW_QUOTE_ASK_EVENT, onQuoteAsk);
    return () => window.removeEventListener(PREVIEW_QUOTE_ASK_EVENT, onQuoteAsk);
  }, [activeSessionId, eligible, t, updateSessionComposer]);

  // Capture-phase keyboard handler: Mod+. toggles capsule visibility; two-layer Escape backoff.
  useEffect(() => {
    if (!eligible) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (imeGuard.isComposing(event)) return;
      const foreground = topModal(document);
      if (foreground !== undefined && !rootRef.current?.contains(foreground)) {
        return;
      }

      if (isModDotShortcut(event, isMac)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setUiState((prev) => toggleCapsuleHidden(prev));
        return;
      }

      if (resolveEscapeBackoff(mode, event) === "collapse-drawer") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setUiState((prev) => (prev.expanded ? { ...prev, expanded: false } : prev));
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [eligible, mode, isMac, imeGuard]);

  const handleToggleExpand = useCallback(() => {
    setUiState((prev) => {
      const nextExpanded = !prev.expanded;
      if (nextExpanded) {
        shouldStickBottomRef.current = true;
        setFocusRequestToken((token) => token + 1);
      }
      return {
        ...prev,
        hidden: false,
        expanded: nextExpanded,
      };
    });
  }, []);

  const handleCollapse = useCallback(() => {
    setUiState((prev) => (prev.expanded ? { ...prev, expanded: false } : prev));
  }, []);

  const handleToggleHide = useCallback(() => {
    setUiState((prev) => toggleCapsuleHidden(prev));
  }, []);

  const handleRemoveQuote = useCallback(
    (id: string) => {
      if (activeSessionId === undefined) return;
      updateSessionComposer(activeSessionId, (current) => ({
        ...current,
        quotes: removeQuoteChip(current.quotes, id),
      }));
    },
    [activeSessionId, updateSessionComposer],
  );

  const composedPreviewText = useMemo(() => formatComposedPrompt(quotes, draft), [quotes, draft]);
  const canSend = activeSessionId !== undefined && composedPreviewText.length > 0 && !submitting;

  const handleSend = useCallback(async () => {
    const targetSessionId = activeSessionId;
    if (targetSessionId === undefined || submitting) return;
    const textToSend = formatComposedPrompt(quotes, draft);
    if (textToSend.length === 0) return;

    const prevDraft = draft;
    const prevQuotes = quotes;
    updateSessionComposer(targetSessionId, (current) => ({
      ...current,
      submitting: true,
      error: null,
      draft: "",
      quotes: [],
    }));
    if (activeSessionIdRef.current === targetSessionId) {
      shouldStickBottomRef.current = true;
    }

    try {
      await sendMessage(targetSessionId, textToSend);
    } catch (error) {
      const errorMessage =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : t("composer.sendError");
      updateSessionComposer(targetSessionId, (current) =>
        restoreFailedSessionComposerState(current, prevDraft, prevQuotes, errorMessage),
      );
    } finally {
      updateSessionComposer(targetSessionId, (current) => ({
        ...current,
        submitting: false,
      }));
    }
  }, [activeSessionId, submitting, quotes, draft, sendMessage, t, updateSessionComposer]);

  const handleStop = useCallback(async () => {
    const targetSessionId = activeSessionId;
    if (targetSessionId === undefined || stopping) return;
    updateSessionComposer(targetSessionId, (current) => ({
      ...current,
      stopping: true,
      error: null,
    }));
    try {
      await stopSession(targetSessionId);
    } catch (error) {
      const errorMessage =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : t("composer.stopError");
      updateSessionComposer(targetSessionId, (current) => ({
        ...current,
        error: errorMessage,
      }));
    } finally {
      updateSessionComposer(targetSessionId, (current) => ({
        ...current,
        stopping: false,
      }));
    }
  }, [activeSessionId, stopping, stopSession, t, updateSessionComposer]);

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }
      if (imeGuard.isComposing(event)) {
        return;
      }
      event.preventDefault();
      void handleSend();
    },
    [imeGuard, handleSend],
  );

  const unread = localUnread || sessionStatus?.completionUnread === true;
  const status = resolvePreviewFloatingChatStatus({
    running,
    hasError: feed.hasError || composerError !== null,
    unread,
  });

  const sessionTitle =
    sessionSummary?.displayTitle?.trim() ||
    sessionSummary?.title?.trim() ||
    t("capsule.defaultTitle");

  const activeToolLabel = feed.activeToolName
    ? t("capsule.toolActivity", { tool: feed.activeToolName })
    : undefined;

  const capsuleHeadline = selectCapsuleHeadline({
    sessionTitle,
    latestProgressSummary: feed.latestProgressSummary,
    running,
    activeToolLabel,
    runningFallback: t("capsule.runningFallback"),
    defaultTitle: t("capsule.defaultTitle"),
  });

  const statusText =
    status === "running"
      ? t("status.running")
      : status === "error"
        ? t("status.error")
        : status === "unread"
          ? t("status.unread")
          : t("status.idle");

  const hideTooltipLabel = `${t("capsule.hide")} (${modDotHint})`;
  const restoreTooltipLabel = `${t("capsule.restore")} (${modDotHint})`;

  const overlayContent =
    mode === "absent" ? null : mode === "hidden" ? (
      <div ref={rootRef} className={css.restoreAnchor} data-preview-floating-chat="hidden">
        <Tooltip label={restoreTooltipLabel} side="top" portal>
          <button
            type="button"
            className={css.restoreButton}
            aria-label={restoreTooltipLabel}
            onClick={handleToggleHide}
          >
            <IconFloatingChatBubble size={16} />
            <span
              className={`${css.statusDot} ${css.restoreDot}`}
              data-status={status}
              aria-hidden="true"
            />
          </button>
        </Tooltip>
      </div>
    ) : (
      <div
        ref={rootRef}
        className={css.anchor}
        role="region"
        aria-label={t("region.label")}
        data-preview-floating-chat={mode}
      >
        {mode === "expanded" ? (
          <div className={css.drawer} data-preview-floating-chat-drawer>
            <div className={css.drawerHeader}>
              <button
                type="button"
                className={css.drawerTitleButton}
                aria-expanded="true"
                aria-label={t("capsule.collapse")}
                onClick={handleCollapse}
              >
                <span className={css.statusDot} data-status={status} aria-hidden="true" />
                <span className={css.drawerTitle} title={sessionTitle}>
                  {sessionTitle}
                </span>
                <span className={css.drawerStatusPill} data-status={status}>
                  {statusText}
                </span>
              </button>
              <div className={css.drawerHeaderActions}>
                <Tooltip label={t("capsule.collapse")} side="top" portal>
                  <button
                    type="button"
                    className={css.iconButton}
                    aria-label={t("capsule.collapse")}
                    onClick={handleCollapse}
                  >
                    <IconChevronDownOutlineRegular size={14} />
                  </button>
                </Tooltip>
                <Tooltip label={hideTooltipLabel} side="top" portal>
                  <button
                    type="button"
                    className={css.iconButton}
                    aria-label={hideTooltipLabel}
                    onClick={handleToggleHide}
                  >
                    <IconHideCapsule size={14} />
                  </button>
                </Tooltip>
              </div>
            </div>

            <div ref={feedRef} className={css.feed} onScroll={handleFeedScroll}>
              {feed.messages.length === 0 && !running ? (
                <div className={css.emptyState}>{t("drawer.empty")}</div>
              ) : (
                feed.messages.map((item) => (
                  <div key={item.id} className={css.messageRow} data-role={item.role}>
                    <div className={css.messageMeta}>
                      <span>
                        {item.role === "user"
                          ? t("drawer.role.user")
                          : item.role === "error"
                            ? t("drawer.role.error")
                            : t("drawer.role.assistant")}
                      </span>
                      {item.queued ? (
                        <span>{t("drawer.queued")}</span>
                      ) : (
                        item.pending && <span>{t("drawer.pending")}</span>
                      )}
                      {item.streaming && <span>{t("drawer.streaming")}</span>}
                    </div>
                    {item.role === "user" ? (
                      <div className={css.userBubble}>{item.text}</div>
                    ) : item.role === "error" ? (
                      <div className={css.errorBubble}>{item.text}</div>
                    ) : (
                      <div className={css.assistantBubble}>
                        <MarkdownText
                          text={item.text}
                          streaming={item.streaming === true}
                          breaks
                          variant="compact"
                          labels={markdownLabels}
                        />
                      </div>
                    )}
                  </div>
                ))
              )}

              {running && !feed.messages.some((item) => item.streaming) && (
                <div className={css.liveRow}>
                  <span className={css.statusDot} data-status="running" aria-hidden="true" />
                  <span className={css.liveRowText}>
                    {activeToolLabel ?? feed.latestProgressSummary ?? t("capsule.runningFallback")}
                  </span>
                </div>
              )}

              {feed.lastErrorMessage &&
                !feed.messages.some(
                  (item) => item.role === "error" && item.text === feed.lastErrorMessage,
                ) && <div className={css.errorBubble}>{feed.lastErrorMessage}</div>}
            </div>

            <div className={css.composerArea}>
              {quotes.length > 0 && (
                <div className={css.quoteStrip} data-preview-floating-chat-quotes>
                  {quotes.map((chip) => {
                    const tooltipParts: string[] = [];
                    if (chip.fullLocation) tooltipParts.push(chip.fullLocation);
                    if (chip.annotation) tooltipParts.push(chip.annotation);
                    if (chip.preview) tooltipParts.push(chip.preview);
                    const chipTooltip = tooltipParts.join("\n") || chip.label;
                    return (
                      <span
                        key={chip.id}
                        className={
                          chip.annotationPreview
                            ? `${css.quoteChip} ${css.quoteChipAnnotated}`
                            : css.quoteChip
                        }
                        data-annotated={chip.annotationPreview ? "true" : undefined}
                        title={chipTooltip}
                      >
                        <IconCodeOutlineRegular size={12} className={css.quoteChipIcon} />
                        <span className={css.quoteChipLabel}>{chip.label}</span>
                        {chip.annotationPreview && (
                          <>
                            <span className={css.quoteChipDivider} aria-hidden="true" />
                            <span className={css.quoteChipNote}>{chip.annotationPreview}</span>
                          </>
                        )}
                        <button
                          type="button"
                          className={css.quoteChipRemove}
                          aria-label={t("quote.remove", { label: chip.label })}
                          onClick={() => handleRemoveQuote(chip.id)}
                        >
                          <IconCloseOutlineRegular size={10} />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              {composerError !== null && (
                <div className={css.composerError} role="alert">
                  {composerError}
                </div>
              )}
              <div className={css.composerCard}>
                <div className={css.composerRow}>
                  <textarea
                    ref={textareaRef}
                    rows={1}
                    className={css.textarea}
                    value={draft}
                    placeholder={t("composer.placeholder")}
                    aria-label={t("composer.inputLabel")}
                    onChange={(event) => {
                      if (activeSessionId === undefined) return;
                      const nextDraft = event.target.value;
                      updateSessionComposer(activeSessionId, (current) => ({
                        ...current,
                        draft: nextDraft,
                      }));
                    }}
                    onKeyDown={handleTextareaKeyDown}
                    onCompositionStart={() => imeGuard.onCompositionStart()}
                    onCompositionEnd={() => imeGuard.onCompositionEnd()}
                    onBlur={() => imeGuard.onBlur()}
                  />
                  <div className={css.composerActions}>
                    {running && (
                      <Tooltip label={t("composer.stop")} side="top" portal>
                        <button
                          type="button"
                          className={css.stopButton}
                          aria-label={t("composer.stop")}
                          disabled={stopping}
                          onClick={() => void handleStop()}
                        >
                          <IconStopFillRegular size={12} />
                        </button>
                      </Tooltip>
                    )}
                    {(!running || composedPreviewText.length > 0) && (
                      <Tooltip label={t("composer.send")} side="top" portal>
                        <button
                          type="button"
                          className={css.sendButton}
                          aria-label={t("composer.send")}
                          disabled={!canSend}
                          onClick={() => void handleSend()}
                        >
                          <IconPaperPlaneOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className={css.capsule} data-preview-floating-chat-capsule>
            <button
              type="button"
              className={css.capsuleMain}
              aria-expanded={false}
              aria-label={t("capsule.expand")}
              onClick={handleToggleExpand}
            >
              <span className={css.statusDot} data-status={status} aria-hidden="true" />
              <span className={css.capsuleTextGroup}>
                <span className={css.capsuleTitle}>{capsuleHeadline}</span>
                {quotes.length > 0 && <span className={css.capsuleBadge}>{quotes.length}</span>}
              </span>
              <span className={css.capsuleChevron} aria-hidden="true">
                <IconChevronUpOutlineRegular size={14} />
              </span>
            </button>

            <span className={css.capsuleDivider} aria-hidden="true" />

            <Tooltip label={hideTooltipLabel} side="top" portal>
              <button
                type="button"
                className={css.iconButton}
                aria-label={hideTooltipLabel}
                onClick={handleToggleHide}
              >
                <IconHideCapsule size={14} />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    );

  return (
    <>
      <span ref={probeRef} hidden />
      {overlayContent !== null && createPortal(overlayContent, portalContainer)}
    </>
  );
}
