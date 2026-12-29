/**
 * Unified UI Card entry component shared by 1:1 chat (`conversation.chat.node`)
 * and Group Chat timeline (`GroupTimelineRow`).
 * Manages unified wide-stage expansion (Modal on desktop, BottomSheet on <= 640px),
 * shared store-backed draft sync across inline and stage instances, smooth reveal
 * highlight registration (`registerCardReveal`), and viewport visibility tracking.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowExpand01Icon,
  ArrowUpRight01Icon,
  BookmarkAdd01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  summarizeUiCardSubmission,
  type UiCardCompareMode,
  type UiCardDecideSubmission,
  type UiCardHtmlSubmission,
  type UiCardRecord,
  type UiCardSpecState,
  type UiCardSpecSubmission,
} from "@codexhost/shared-contracts";
import {
  BottomSheet,
  Button,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  StateDot,
  Tag,
  UiIcon,
  useRegisterLoadingSurface,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore } from "../artifacts/artifacts-store.ts";
import { useArtifactsTranslate } from "../artifacts/entry/GroupArtifactEvents.tsx";
import { promotedUiCardsStore, usePromotedUiCard } from "../artifacts/promote-store.ts";
import { DecisionCardBody, resolveInitialCompareMode } from "./DecisionCardBody.tsx";
import { HtmlCardBody } from "./HtmlCardBody.tsx";
import { SpecCardBody } from "./SpecCardBody.tsx";
import {
  buildDecisionLabels,
  buildHtmlCardLabels,
  buildShellLabels,
  buildSpecCardLabels,
  useUiCardsLocaleVersion,
  useUiCardsTranslate,
  type UiCardsTranslate,
} from "./ui-card-labels.ts";
import {
  roomCardScopeKey,
  threadCardScopeKey,
  uiCardsStore,
  useUiCard,
  useUiCardDraft,
  type UiCardDecideDraft,
  type UiCardsStore,
} from "./ui-cards-store.ts";
import { UiCardShell } from "./UiCardShell.tsx";
import css from "./UiCardView.module.css";

const NARROW_BREAKPOINT_QUERY = "(max-width: 640px)";
const REVEAL_HIGHLIGHT_MS = 1200;

export interface UiCardViewProps {
  readonly cardId: string;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly recipientName?: string | undefined;
  readonly fallbackTitle?: string | undefined;
  readonly fallbackSummary?: string | undefined;
  /** When true (e.g. inside wide-stage preview modal), start expanded and suppress auto-collapse. */
  readonly forceExpanded?: boolean | undefined;
  readonly t?: UiCardsTranslate | undefined;
  readonly store?: UiCardsStore | undefined;
  readonly className?: string | undefined;
}

function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_BREAKPOINT_QUERY).matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(NARROW_BREAKPOINT_QUERY);
    const onChange = (): void => setNarrow(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return narrow;
}

function resolveScopeKey(
  card: UiCardRecord | null,
  threadId?: string,
  roomId?: string,
): string | null {
  if (roomId) return roomCardScopeKey(roomId);
  if (threadId) return threadCardScopeKey(threadId);
  if (!card) return null;
  return card.scope.kind === "group"
    ? roomCardScopeKey(card.scope.roomId)
    : threadCardScopeKey(card.scope.threadId);
}

function shouldCollapseByDefault(card: UiCardRecord): boolean {
  return card.status === "dismissed";
}

export const UiCardView = memo(function UiCardView({
  cardId,
  threadId,
  roomId,
  hostId,
  recipientName,
  fallbackTitle,
  fallbackSummary,
  forceExpanded = false,
  t: providedT,
  store = uiCardsStore,
  className,
}: UiCardViewProps): ReactNode {
  const localeVersion = useUiCardsLocaleVersion();
  const t = useUiCardsTranslate(providedT);
  const tArt = useArtifactsTranslate();
  const entry = useUiCard(cardId, hostId, store);
  const draft = useUiCardDraft(cardId, store);
  const card = entry.card;
  const isHtmlCard = card?.payload.kind === "html";
  const promoted = usePromotedUiCard(cardId, isHtmlCard, hostId);
  const isNarrow = useIsNarrowViewport();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const revealedOpenRef = useRef(false);
  const [highlighted, setHighlighted] = useState(false);
  const [stageModalOpen, setStageModalOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    forceExpanded ? false : card ? shouldCollapseByDefault(card) : false,
  );
  const prevStatusRef = useRef<{
    cardId: string;
    status: UiCardRecord["status"] | undefined;
  }>({ cardId, status: card?.status });

  useEffect(() => {
    revealedOpenRef.current = false;
  }, [cardId]);

  // Collapse dismissed cards by default while keeping submitted cards expanded; close active wide stage on completion.
  useEffect(() => {
    if (forceExpanded) {
      setCollapsed(false);
      return;
    }
    const nextStatus = card?.status;
    if (nextStatus === undefined) {
      if (prevStatusRef.current.cardId !== cardId) {
        prevStatusRef.current = { cardId, status: undefined };
      }
      return;
    }
    const prevStatus =
      prevStatusRef.current.cardId === cardId ? prevStatusRef.current.status : undefined;
    if (prevStatus === undefined) {
      setCollapsed(revealedOpenRef.current ? false : shouldCollapseByDefault(card));
    } else if (prevStatus !== nextStatus) {
      if (nextStatus === "dismissed") {
        setCollapsed(true);
        if (prevStatus === "pending") {
          setStageModalOpen(false);
        }
      } else if (nextStatus === "submitted") {
        if (prevStatus === "pending") {
          setStageModalOpen(false);
        }
      } else if (nextStatus === "pending") {
        setCollapsed(false);
      }
    }
    prevStatusRef.current = { cardId, status: nextStatus };
  }, [card, cardId, forceExpanded]);

  // Compare modes for inline and wide-stage `decide` views.
  const [compareMode, setCompareMode] = useState<UiCardCompareMode>(() =>
    card?.payload.kind === "decide" ? resolveInitialCompareMode(card.payload) : "swipe",
  );
  const [stageCompareMode, setStageCompareMode] = useState<UiCardCompareMode>("side");
  const initializedModeCardIdRef = useRef<string | null>(
    card?.payload.kind === "decide" ? card.cardId : null,
  );
  useEffect(() => {
    if (card?.payload.kind === "decide" && initializedModeCardIdRef.current !== card.cardId) {
      initializedModeCardIdRef.current = card.cardId;
      setCompareMode(resolveInitialCompareMode(card.payload));
    }
  }, [card]);

  // HTML & Spec card toolbar state.
  const [htmlResetKey, setHtmlResetKey] = useState(0);
  const [specResetKey, setSpecResetKey] = useState(0);
  const [htmlOverflowing, setHtmlOverflowing] = useState(false);

  const scopeKey = resolveScopeKey(card, threadId, roomId);
  const isPending = card?.status === "pending";

  // Register inline card reveal handler for dock/summary-island navigation & highlight pulse.
  useEffect(() => {
    if (forceExpanded) return;
    const reveal = (): void => {
      revealedOpenRef.current = true;
      setCollapsed(false);
      setHighlighted(true);
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlighted(false);
      }, REVEAL_HIGHLIGHT_MS);
      window.requestAnimationFrame(() => {
        rootRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      });
    };
    const unregister = store.registerCardReveal(cardId, reveal);
    return () => {
      unregister();
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [cardId, forceExpanded, store]);

  // Report viewport intersection of inline pending cards to UiCardsStore for PendingCardDock.
  useEffect(() => {
    if (forceExpanded || !scopeKey || !isPending) return;
    const scrollIntoView = (): void => {
      rootRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    };
    const unregister = store.registerCardVisibility(cardId, scopeKey, scrollIntoView, true);
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      return unregister;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (!latest) return;
        store.setCardVisibility(cardId, latest.isIntersecting);
      },
      { threshold: 0.08 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      unregister();
    };
  }, [cardId, forceExpanded, isPending, scopeKey, store]);

  const shellLabels = useMemo(() => buildShellLabels(t), [localeVersion, t]);
  const decisionLabels = useMemo(() => buildDecisionLabels(t), [localeVersion, t]);
  const htmlLabels = useMemo(() => buildHtmlCardLabels(t), [localeVersion, t]);
  const specLabels = useMemo(() => buildSpecCardLabels(t), [localeVersion, t]);

  const handleDecideDraftChange = useCallback(
    (nextDraft: UiCardDecideDraft) => {
      store.setCardDraft(cardId, nextDraft);
    },
    [cardId, store],
  );

  const handleSpecDraftChange = useCallback(
    (nextState: UiCardSpecState) => {
      store.setCardDraft(cardId, { kind: "spec", state: nextState });
    },
    [cardId, store],
  );

  const handleHtmlDraftChange = useCallback(
    (nextState: unknown, options?: { readonly notify?: boolean }) => {
      store.setCardDraft(cardId, { kind: "html", state: nextState }, options);
    },
    [cardId, store],
  );

  const handleDecideSubmit = useCallback(
    (submission: UiCardDecideSubmission) => {
      void store.submitCard(cardId, submission, hostId).then((updated) => {
        if (updated) setStageModalOpen(false);
      });
    },
    [cardId, hostId, store],
  );

  const handleHtmlSubmit = useCallback(
    (submission: UiCardHtmlSubmission) => {
      void store.submitCard(cardId, submission, hostId).then((updated) => {
        if (updated) setStageModalOpen(false);
      });
    },
    [cardId, hostId, store],
  );

  const handleSpecSubmit = useCallback(
    (submission: UiCardSpecSubmission) => {
      void store.submitCard(cardId, submission, hostId).then((updated) => {
        if (updated) setStageModalOpen(false);
      });
    },
    [cardId, hostId, store],
  );

  const handleDismiss = useCallback(
    (reason?: string) => {
      void store.dismissCard(cardId, reason, hostId).then((updated) => {
        if (updated) setStageModalOpen(false);
      });
    },
    [cardId, hostId, store],
  );

  const handleCancelCard = useCallback(() => {
    if (entry.submitting) return;
    handleDismiss();
  }, [entry.submitting, handleDismiss]);

  const handleRetry = useCallback(() => {
    store.clearCardError(cardId);
    store.refreshCard(cardId, hostId);
  }, [cardId, hostId, store]);

  const handleReset = useCallback(() => {
    store.clearCardDraft(cardId);
    if (card?.payload.kind === "html") {
      setHtmlResetKey((k) => k + 1);
    } else if (card?.payload.kind === "spec") {
      setSpecResetKey((k) => k + 1);
    }
  }, [card?.payload.kind, cardId, store]);

  const handleOpenStage = useCallback(() => {
    if (card?.payload.kind === "decide") {
      setStageCompareMode("side");
    }
    setStageModalOpen(true);
  }, [card?.payload.kind]);

  const handleCloseStage = useCallback(() => {
    setStageModalOpen(false);
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((current) => !current);
  }, []);

  const handlePromoteHtmlCard = useCallback(() => {
    if (!isHtmlCard || card === null) return;
    if (promoted.artifact !== null) {
      artifactsStore.openArtifact({
        artifactId: promoted.artifact.id,
        hostId,
        sessionId: threadId,
        mode: "read",
      });
      return;
    }
    void promotedUiCardsStore.promote(cardId, card.payload.title, hostId);
  }, [card, cardId, hostId, isHtmlCard, promoted.artifact, threadId]);

  const isCardLoading = entry.status === "loading" || (entry.status === "idle" && card === null);
  useRegisterLoadingSurface(cardId, isCardLoading);

  if (isCardLoading) {
    return (
      <div ref={rootRef} className={clsx(css.wrapper, className)}>
        <UiCardShell
          cardId={cardId}
          title={fallbackTitle ?? ""}
          status="loading"
          collapsed={false}
          labels={shellLabels}
        />
      </div>
    );
  }

  if (card === null) {
    return (
      <div ref={rootRef} className={clsx(css.wrapper, className)}>
        <UiCardShell
          cardId={cardId}
          title={fallbackTitle || t("uiCards.fallbackTitle")}
          description={fallbackSummary}
          status="expired"
          collapsed={false}
          error={entry.error ?? t("uiCards.notFound")}
          onRetry={handleRetry}
          labels={shellLabels}
        />
      </div>
    );
  }

  const effectiveRecipientName =
    recipientName ||
    (card.scope.kind === "group" ? card.scope.senderName || card.scope.senderHandle : undefined);
  const recipientLabel =
    effectiveRecipientName !== undefined && effectiveRecipientName.trim().length > 0
      ? t("uiCards.group.replyTarget", { name: effectiveRecipientName.trim() })
      : undefined;

  const submittedSummary =
    card.status === "submitted" ? summarizeUiCardSubmission(card).trim() : "";
  const adoptedLabel = t("uiCards.decide.adopted");
  const summaryText =
    card.status === "dismissed"
      ? card.dismissedReason?.trim()
        ? t("uiCards.summary.dismissedWithReason", { reason: card.dismissedReason.trim() })
        : t("uiCards.status.dismissed")
      : card.status === "submitted"
        ? submittedSummary && submittedSummary !== card.payload.title.trim()
          ? `${adoptedLabel} · ${submittedSummary}`
          : adoptedLabel
        : undefined;

  const canReset =
    card.status === "pending" &&
    !entry.submitting &&
    (card.payload.kind === "html" ||
      (card.payload.kind === "spec" && card.payload.interactionMode === "passive"));
  const canHostCancel =
    card.payload.kind === "html" &&
    card.interactionMode === "blocking" &&
    card.status === "pending";
  const resetLabel = card.payload.kind === "html" ? htmlLabels.reset : specLabels.reset;
  const expandLabel = t("uiCards.actions.expandStage");
  const emphasizeExpand = card.payload.kind === "html" && htmlOverflowing;

  const decideDraft = draft?.kind === "decide" ? draft : undefined;
  const specDraftState = draft?.kind === "spec" ? draft.state : undefined;
  const htmlDraftState = draft?.kind === "html" ? draft.state : undefined;

  const promoteActionButton = isHtmlCard ? (
    <Button
      variant="ghost"
      size="sm"
      className={css.promoteBtn}
      disabled={promoted.promoting}
      icon={
        <UiIcon
          icon={promoted.artifact !== null ? ArrowUpRight01Icon : BookmarkAdd01Icon}
          size={13}
        />
      }
      data-ui-card-promote={promoted.artifact !== null ? "promoted" : "ready"}
      onClick={handlePromoteHtmlCard}
    >
      {promoted.artifact !== null ? tArt("promote.viewArtifact") : tArt("promote.saveAsArtifact")}
    </Button>
  ) : null;

  const headerActions =
    canReset || !forceExpanded || isHtmlCard ? (
      <div className={css.headerActionGroup}>
        {promoteActionButton}
        {canReset && (
          <Button
            variant="ghost"
            size="sm"
            className={css.iconActionBtn}
            title={resetLabel}
            aria-label={resetLabel}
            onClick={handleReset}
          >
            <UiIcon icon={RefreshIcon} size={14} />
          </Button>
        )}
        {!forceExpanded && (
          <Button
            variant={emphasizeExpand ? "tinted" : "ghost"}
            size="sm"
            className={css.iconActionBtn}
            data-emphasized={emphasizeExpand ? "true" : undefined}
            title={expandLabel}
            aria-label={expandLabel}
            onClick={handleOpenStage}
          >
            <UiIcon icon={ArrowExpand01Icon} size={14} />
          </Button>
        )}
      </div>
    ) : undefined;

  const stageStatusTag =
    card.status === "submitted" ? (
      <Tag tone="success">{shellLabels.submittedReadonly}</Tag>
    ) : card.status === "dismissed" ? (
      <Tag tone="neutral">{shellLabels.dismissed}</Tag>
    ) : null;

  const renderCardBody = (inStage: boolean): ReactNode => {
    if (card.payload.kind === "decide") {
      return (
        <DecisionCardBody
          payload={card.payload}
          status={card.status}
          submission={card.submission?.kind === "decide" ? card.submission : undefined}
          submitting={entry.submitting}
          hostId={hostId}
          mode={inStage ? stageCompareMode : compareMode}
          inStage={inStage}
          onModeChange={inStage ? setStageCompareMode : setCompareMode}
          draft={decideDraft}
          onDraftChange={handleDecideDraftChange}
          onSubmit={handleDecideSubmit}
          onDismiss={() => handleDismiss()}
          labels={decisionLabels}
        />
      );
    }
    if (card.payload.kind === "spec") {
      return (
        <SpecCardBody
          key={card.cardId}
          payload={card.payload}
          status={card.status}
          submission={card.submission?.kind === "spec" ? card.submission : undefined}
          submitting={entry.submitting}
          resetKey={specResetKey}
          draftState={specDraftState}
          onDraftChange={handleSpecDraftChange}
          onSubmit={handleSpecSubmit}
          onDismiss={() => handleDismiss()}
          labels={specLabels}
        />
      );
    }
    return (
      <HtmlCardBody
        payload={card.payload}
        status={card.status}
        submission={card.submission?.kind === "html" ? card.submission : undefined}
        draftState={htmlDraftState}
        onDraftStateChange={handleHtmlDraftChange}
        resetKey={htmlResetKey}
        suspendedInStage={!inStage && stageModalOpen}
        fillContainer={inStage}
        onOverflowChange={inStage ? undefined : setHtmlOverflowing}
        onSubmit={handleHtmlSubmit}
        onDismiss={handleDismiss}
        labels={htmlLabels}
      />
    );
  };

  const stageErrorBanner = entry.error ? (
    <div className={css.stageErrorBanner} role="alert">
      <div className={css.stageErrorContent}>
        <IconWarningOutlineRegular size={14} className={css.stageErrorIcon} />
        <span className={css.stageErrorText}>{entry.error}</span>
      </div>
      <Button variant="ghost" size="sm" className={css.stageRetryBtn} onClick={handleRetry}>
        {shellLabels.retry}
      </Button>
    </div>
  ) : null;

  const stageFooter = canHostCancel ? (
    <div
      className={clsx(css.stageFooter, isNarrow && css.stageFooterSheet)}
      data-ui-card-stage-footer={entry.submitting ? "submitting" : "pending"}
    >
      <div className={css.stageStatusMeta}>
        {entry.submitting ? (
          <>
            <StateDot state="ongoing" size={10} />
            <span>{shellLabels.submitting}</span>
          </>
        ) : (
          <>
            <span className={css.stagePendingDot} aria-hidden="true" />
            <span>{shellLabels.waitingForConfirm}</span>
            {recipientLabel && (
              <>
                <span className={css.stageStatusSep} aria-hidden="true">
                  ·
                </span>
                <span className={css.stageStatusRecipient}>{recipientLabel}</span>
              </>
            )}
          </>
        )}
      </div>
      <Button
        variant="ghost"
        size="sm"
        className={css.stageCancelBtn}
        disabled={entry.submitting}
        data-ui-card-stage-cancel=""
        onClick={entry.submitting ? undefined : handleCancelCard}
      >
        {shellLabels.cancel}
      </Button>
    </div>
  ) : null;

  return (
    <div ref={rootRef} className={clsx(css.wrapper, className)} data-ui-card-wrapper={card.cardId}>
      <UiCardShell
        cardId={card.cardId}
        title={card.payload.title}
        description={card.payload.description}
        status={card.status}
        passive={card.interactionMode === "passive"}
        submitting={entry.submitting}
        collapsed={collapsed}
        highlighted={highlighted}
        onToggleCollapsed={
          card.status === "submitted" || card.status === "dismissed" ? toggleCollapsed : undefined
        }
        summaryText={summaryText}
        recipientLabel={recipientLabel}
        error={entry.error}
        onRetry={entry.error ? handleRetry : undefined}
        onCancel={canHostCancel ? handleCancelCard : undefined}
        headerActions={headerActions}
        labels={shellLabels}
      >
        {renderCardBody(false)}
      </UiCardShell>

      {stageModalOpen &&
        !forceExpanded &&
        (isNarrow ? (
          <BottomSheet
            open
            title={card.payload.title}
            onClose={handleCloseStage}
            className={css.stageSheet}
            bodyClassName={clsx(
              css.stageSheetBody,
              card.payload.kind === "html" && css.stageSheetBodyHtml,
            )}
            header={
              <div className={css.stageSheetHeader}>
                <div className={css.stageTitleBlock}>
                  <div className={css.stageTitleLine}>
                    <span className={css.stageTitle}>{card.payload.title}</span>
                    {stageStatusTag}
                  </div>
                  {card.payload.description && (
                    <p className={css.stageDescription}>{card.payload.description}</p>
                  )}
                </div>
                <div className={css.stageHeaderActions}>
                  {canReset && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={css.stageActionBtn}
                      title={resetLabel}
                      aria-label={resetLabel}
                      onClick={handleReset}
                    >
                      <UiIcon icon={RefreshIcon} size={14} />
                    </Button>
                  )}
                  <button
                    type="button"
                    className={css.stageCloseBtn}
                    aria-label={t("close")}
                    onClick={handleCloseStage}
                  >
                    <IconCloseOutlineRegular size={14} />
                  </button>
                </div>
              </div>
            }
          >
            {stageErrorBanner}
            <div
              className={clsx(
                css.stageBodyInner,
                card.payload.kind === "html" && css.stageBodyHtmlFill,
              )}
              data-submitting={entry.submitting ? "true" : undefined}
            >
              {renderCardBody(true)}
            </div>
            {stageFooter}
          </BottomSheet>
        ) : (
          <Modal
            open
            headless
            title={card.payload.title}
            onClose={handleCloseStage}
            className={css.stageModal}
          >
            <div className={css.stageModalHeader}>
              <div className={css.stageTitleBlock}>
                <div className={css.stageTitleLine}>
                  <h2 className={css.stageTitle}>{card.payload.title}</h2>
                  {stageStatusTag}
                </div>
                {card.payload.description && (
                  <p className={css.stageDescription}>{card.payload.description}</p>
                )}
              </div>
              <div className={css.stageHeaderActions}>
                {canReset && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className={css.stageActionBtn}
                    title={resetLabel}
                    aria-label={resetLabel}
                    onClick={handleReset}
                  >
                    <UiIcon icon={RefreshIcon} size={14} />
                  </Button>
                )}
                <button
                  type="button"
                  className={css.stageCloseBtn}
                  aria-label={t("close")}
                  onClick={handleCloseStage}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              </div>
            </div>
            {stageErrorBanner}
            <div
              className={clsx(
                css.stageModalBody,
                card.payload.kind === "html" && css.stageModalBodyHtml,
              )}
              data-submitting={entry.submitting ? "true" : undefined}
            >
              {renderCardBody(true)}
            </div>
            {stageFooter}
          </Modal>
        ))}
    </div>
  );
});
