/**
 * Unified UI Card entry component shared by 1:1 chat (`conversation.chat.node`)
 * and Group Chat timeline (`GroupTimelineRow`).
 * Tracks viewport visibility via IntersectionObserver for `PendingCardDock`.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  summarizeUiCardSubmission,
  type UiCardCompareMode,
  type UiCardDecideSubmission,
  type UiCardHtmlSubmission,
  type UiCardRecord,
  type UiCardSpecSubmission,
} from "@codexhost/shared-contracts";
import { DecisionCardBody, resolveInitialCompareMode } from "./DecisionCardBody.tsx";
import { HtmlCardBody, HtmlCardHeaderActions } from "./HtmlCardBody.tsx";
import { SpecCardBody, SpecCardHeaderActions } from "./SpecCardBody.tsx";
import {
  buildDecisionLabels,
  buildHtmlCardLabels,
  buildShellLabels,
  buildSpecCardLabels,
  useUiCardsTranslate,
  type UiCardsTranslate,
} from "./ui-card-labels.ts";
import {
  roomCardScopeKey,
  threadCardScopeKey,
  uiCardsStore,
  useUiCard,
  type UiCardsStore,
} from "./ui-cards-store.ts";
import { UiCardShell } from "./UiCardShell.tsx";
import css from "./UiCardView.module.css";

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
  if (card.status === "dismissed") return true;
  if (card.status === "submitted" && card.interactionMode === "blocking") return true;
  return false;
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
  const t = useUiCardsTranslate(providedT);
  const entry = useUiCard(cardId, hostId, store);
  const card = entry.card;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    forceExpanded ? false : card ? shouldCollapseByDefault(card) : false,
  );
  const prevStatusRef = useRef<UiCardRecord["status"] | undefined>(card?.status);

  // Auto-collapse when a blocking card transitions into submitted or dismissed.
  useEffect(() => {
    if (forceExpanded) {
      setCollapsed(false);
      return;
    }
    const nextStatus = card?.status;
    if (nextStatus === undefined) return;
    if (prevStatusRef.current === undefined) {
      setCollapsed(shouldCollapseByDefault(card));
    } else if (prevStatusRef.current !== nextStatus) {
      if (
        nextStatus === "dismissed" ||
        (nextStatus === "submitted" && card.interactionMode === "blocking")
      ) {
        setCollapsed(true);
      } else if (nextStatus === "pending") {
        setCollapsed(false);
      }
    }
    prevStatusRef.current = nextStatus;
  }, [card, forceExpanded]);

  // Compare mode for `decide` cards.
  const [compareMode, setCompareMode] = useState<UiCardCompareMode>(() =>
    card?.payload.kind === "decide" ? resolveInitialCompareMode(card.payload) : "swipe",
  );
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
  const [htmlFullscreenOpen, setHtmlFullscreenOpen] = useState(false);
  const [htmlOverflowing, setHtmlOverflowing] = useState(false);

  const scopeKey = resolveScopeKey(card, threadId, roomId);
  const isPending = card?.status === "pending";

  // Report viewport intersection of pending cards to UiCardsStore for PendingCardDock.
  useEffect(() => {
    if (!scopeKey || !isPending) return;
    const scrollIntoView = (): void => {
      rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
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
  }, [cardId, isPending, scopeKey, store]);

  const shellLabels = useMemo(() => buildShellLabels(t), [t]);
  const decisionLabels = useMemo(() => buildDecisionLabels(t), [t]);
  const htmlLabels = useMemo(() => buildHtmlCardLabels(t), [t]);
  const specLabels = useMemo(() => buildSpecCardLabels(t), [t]);

  const handleDecideSubmit = useCallback(
    (submission: UiCardDecideSubmission) => {
      void store.submitCard(cardId, submission, hostId);
    },
    [cardId, hostId, store],
  );

  const handleHtmlSubmit = useCallback(
    (submission: UiCardHtmlSubmission) => {
      void store.submitCard(cardId, submission, hostId);
    },
    [cardId, hostId, store],
  );

  const handleSpecSubmit = useCallback(
    (submission: UiCardSpecSubmission) => {
      void store.submitCard(cardId, submission, hostId);
    },
    [cardId, hostId, store],
  );

  const handleDismiss = useCallback(
    (reason?: string) => {
      void store.dismissCard(cardId, reason, hostId);
    },
    [cardId, hostId, store],
  );

  const handleRetry = useCallback(() => {
    store.clearCardError(cardId);
    store.refreshCard(cardId, hostId);
  }, [cardId, hostId, store]);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((current) => !current);
  }, []);

  if (entry.status === "loading" || (entry.status === "idle" && card === null)) {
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

  const summaryText =
    card.status === "dismissed"
      ? card.dismissedReason?.trim()
        ? t("uiCards.summary.dismissedWithReason", { reason: card.dismissedReason.trim() })
        : t("uiCards.status.dismissed")
      : card.status === "submitted"
        ? summarizeUiCardSubmission(card)
        : undefined;

  const headerActions =
    card.payload.kind === "html" ? (
      <HtmlCardHeaderActions
        canReset={card.status === "pending" && !entry.submitting}
        overflowing={htmlOverflowing}
        onReset={() => setHtmlResetKey((k) => k + 1)}
        onOpenFullscreen={() => setHtmlFullscreenOpen(true)}
        labels={htmlLabels}
      />
    ) : card.payload.kind === "spec" && card.payload.interactionMode === "passive" ? (
      <SpecCardHeaderActions
        canReset={card.status === "pending" && !entry.submitting}
        onReset={() => setSpecResetKey((k) => k + 1)}
        labels={specLabels}
      />
    ) : undefined;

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
        onToggleCollapsed={
          card.status === "submitted" || card.status === "dismissed" ? toggleCollapsed : undefined
        }
        summaryText={summaryText}
        recipientLabel={recipientLabel}
        error={entry.error}
        onRetry={entry.error ? handleRetry : undefined}
        headerActions={headerActions}
        labels={shellLabels}
      >
        {card.payload.kind === "decide" ? (
          <DecisionCardBody
            payload={card.payload}
            status={card.status}
            submission={card.submission?.kind === "decide" ? card.submission : undefined}
            submitting={entry.submitting}
            hostId={hostId}
            mode={compareMode}
            onModeChange={setCompareMode}
            onSubmit={handleDecideSubmit}
            onDismiss={() => handleDismiss()}
            labels={decisionLabels}
          />
        ) : card.payload.kind === "spec" ? (
          <SpecCardBody
            key={card.cardId}
            payload={card.payload}
            status={card.status}
            submission={card.submission?.kind === "spec" ? card.submission : undefined}
            submitting={entry.submitting}
            resetKey={specResetKey}
            onSubmit={handleSpecSubmit}
            onDismiss={() => handleDismiss()}
            labels={specLabels}
          />
        ) : (
          <HtmlCardBody
            payload={card.payload}
            status={card.status}
            submission={card.submission?.kind === "html" ? card.submission : undefined}
            resetKey={htmlResetKey}
            fullscreenOpen={htmlFullscreenOpen}
            onCloseFullscreen={() => setHtmlFullscreenOpen(false)}
            onOverflowChange={setHtmlOverflowing}
            onSubmit={handleHtmlSubmit}
            onDismiss={handleDismiss}
            labels={htmlLabels}
          />
        )}
      </UiCardShell>
    </div>
  );
});
