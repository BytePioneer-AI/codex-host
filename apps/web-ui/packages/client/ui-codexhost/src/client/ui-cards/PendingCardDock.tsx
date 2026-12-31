/**
 * Lightweight 32px anchor bar shown above the composer only when the active
 * conversation/room has pending UI Card(s) and all of them have scrolled out of view.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AltArrowUpIcon } from "@solar-icons/react/linear";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { StateDot, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { remoteSessionHostIdOf } from "../groups/derive.ts";
import { SummaryIslandUiCardPreviewModal } from "../summary-island/SummaryIslandUiCardPreviewModal.tsx";
import { useUiCardsTranslate, type UiCardsTranslate } from "./ui-card-labels.ts";
import {
  roomCardScopeKey,
  threadCardScopeKey,
  uiCardsStore,
  useOffscreenPendingCards,
  useUiCard,
  type OffscreenPendingCard,
  type UiCardsStore,
} from "./ui-cards-store.ts";
import css from "./PendingCardDock.module.css";

const UI_CARD_MESSAGE_ID_PREFIX = "ui-card:";

export interface ChatPendingCardDockRevealRequest {
  readonly sessionId: SessionId;
  readonly messageId?: string | undefined;
  readonly query: string;
  readonly snippet: string;
}

export interface ChatPendingCardDockInjected {
  readonly revealMessage?: ((request: ChatPendingCardDockRevealRequest) => void) | undefined;
}

export interface PendingCardDockBarProps {
  readonly cards: readonly OffscreenPendingCard[];
  readonly onLocate?: ((card: OffscreenPendingCard) => void) | undefined;
  readonly t: UiCardsTranslate;
  readonly className?: string | undefined;
}

/**
 * Place the preferred locate target at index 0 while preserving all offscreen cards:
 * 1. Latest pending card present in the currently loaded chat window (`loadedCardIndexById`).
 * 2. Otherwise the newest unloaded pending card (by timestamp when provided, breaking ties by later order).
 */
export function prioritizeOffscreenPendingCards(
  cards: readonly OffscreenPendingCard[],
  loadedCardIndexById: ReadonlyMap<string, number>,
  getCardTimestamp?: (cardId: string) => number,
): readonly OffscreenPendingCard[] {
  if (cards.length <= 1) return cards;

  let bestLoadedArrayIdx = -1;
  let bestLoadedOrderIdx = -1;
  for (let i = 0; i < cards.length; i += 1) {
    const orderIdx = loadedCardIndexById.get(cards[i]!.cardId);
    if (orderIdx !== undefined && orderIdx >= bestLoadedOrderIdx) {
      bestLoadedOrderIdx = orderIdx;
      bestLoadedArrayIdx = i;
    }
  }

  let chosenIdx = bestLoadedArrayIdx;
  if (chosenIdx < 0) {
    let bestTs = -Infinity;
    for (let i = 0; i < cards.length; i += 1) {
      const ts = getCardTimestamp ? getCardTimestamp(cards[i]!.cardId) : 0;
      if (ts >= bestTs) {
        bestTs = ts;
        chosenIdx = i;
      }
    }
  }

  if (chosenIdx <= 0) return cards;
  const chosen = cards[chosenIdx]!;
  return [chosen, ...cards.filter((_, index) => index !== chosenIdx)];
}

export const PendingCardDockBar = memo(function PendingCardDockBar({
  cards,
  onLocate,
  t,
  className,
}: PendingCardDockBarProps): ReactNode {
  if (cards.length === 0) return null;
  const target = cards[0]!;
  const label =
    cards.length === 1
      ? t("uiCards.dock.pendingSingle", { title: target.title })
      : t("uiCards.dock.pendingMultiple", { count: String(cards.length) });

  const handleClick = (): void => {
    if (onLocate) {
      onLocate(target);
      return;
    }
    target.scrollIntoView?.();
  };

  return (
    <div className={clsx(css.root, className)} data-ui-cards-pending-dock="">
      <button
        type="button"
        className={css.bar}
        onClick={handleClick}
        aria-label={t("uiCards.dock.locateAria", { title: target.title })}
      >
        <StateDot state="warning" size={8} className={css.dot} />
        <span className={css.label}>{label}</span>
        <span className={css.action}>
          <span>{t("uiCards.dock.locate")}</span>
          <UiIcon icon={AltArrowUpIcon} size={13} />
        </span>
      </button>
    </div>
  );
});

const DRAFT_PREFIX = "draft-";
const READONLY_PREFIX = "readonly:";

export type ChatPendingCardDockProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<"codexhostImport"> &
  ChatPendingCardDockInjected & {
    readonly store?: UiCardsStore | undefined;
  };

function cardTimestampOf(store: UiCardsStore, cardId: string): number {
  const card = store.getCardSnapshot(cardId).card;
  if (!card) return 0;
  const updated = Date.parse(card.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(card.createdAt);
  return Number.isFinite(created) ? created : 0;
}

/** `conversation.input.dock` slot entry for 1:1 chat pending cards. */
export const ChatPendingCardDock = memo(function ChatPendingCardDock({
  sessionId,
  useChat,
  revealMessage,
  store = uiCardsStore,
  t,
}: ChatPendingCardDockProps): ReactNode {
  const eligible =
    Boolean(sessionId) &&
    !sessionId.startsWith(DRAFT_PREFIX) &&
    !sessionId.startsWith(READONLY_PREFIX);
  const hostId = eligible ? remoteSessionHostIdOf(sessionId) : undefined;
  const scopeKey = eligible ? threadCardScopeKey(sessionId) : "";

  const nodeStore = useChat((s) => s.nodes);
  const order = useChat((s) => s.order);

  const loadedCardIndexById = useMemo(() => {
    const map = new Map<string, number>();
    if (!eligible) return map;
    for (let i = 0; i < order.length; i += 1) {
      const node = nodeStore.get(order[i]!);
      if (node !== undefined && (node.kind as string) === "ui-card") {
        const cardId = (node.data as { readonly cardId?: unknown } | undefined)?.cardId;
        if (typeof cardId === "string" && cardId.length > 0) {
          map.set(cardId, i);
        }
      }
    }
    return map;
  }, [eligible, nodeStore, order]);

  const loadedCardIndexRef = useRef(loadedCardIndexById);
  loadedCardIndexRef.current = loadedCardIndexById;
  const revealMessageRef = useRef(revealMessage);
  revealMessageRef.current = revealMessage;

  useEffect(() => {
    if (!eligible) return;
    store.ensureScopeLoaded("thread", sessionId, hostId);
  }, [eligible, hostId, sessionId, store]);

  useEffect(() => {
    if (!eligible || !scopeKey) return;
    return store.registerScopeLocator(scopeKey, (cardId) => {
      if (store.revealMountedCard(cardId)) {
        return true;
      }
      if (!loadedCardIndexRef.current.has(cardId)) {
        return false;
      }
      const reveal = revealMessageRef.current;
      if (!reveal) {
        return false;
      }
      store.markPendingReveal(cardId);
      reveal({
        sessionId,
        messageId: `${UI_CARD_MESSAGE_ID_PREFIX}${cardId}`,
        query: "",
        snippet: "",
      });
      return true;
    });
  }, [eligible, scopeKey, sessionId, store]);

  const [fallbackCard, setFallbackCard] = useState<{
    readonly cardId: string;
    readonly title: string;
  } | null>(null);

  useEffect(() => {
    setFallbackCard(null);
  }, [scopeKey]);

  const fallbackEntry = useUiCard(fallbackCard?.cardId ?? "", hostId, store);
  useEffect(() => {
    if (
      fallbackCard !== null &&
      fallbackEntry.card !== null &&
      fallbackEntry.card.status !== "pending"
    ) {
      setFallbackCard(null);
    }
  }, [fallbackCard, fallbackEntry.card]);

  const offscreen = useOffscreenPendingCards(scopeKey, store);
  const prioritizedOffscreen = useMemo(
    () =>
      prioritizeOffscreenPendingCards(offscreen, loadedCardIndexById, (cardId) =>
        cardTimestampOf(store, cardId),
      ),
    [loadedCardIndexById, offscreen, store],
  );

  const handleLocate = useCallback(
    (card: OffscreenPendingCard) => {
      if (!scopeKey) return;
      if (store.revealCard(scopeKey, card.cardId)) {
        return;
      }
      setFallbackCard({ cardId: card.cardId, title: card.title });
    },
    [scopeKey, store],
  );

  const handleCloseFallback = useCallback(() => {
    setFallbackCard(null);
  }, []);

  if (!eligible || (prioritizedOffscreen.length === 0 && fallbackCard === null)) {
    return null;
  }

  return (
    <>
      {prioritizedOffscreen.length > 0 && (
        <PendingCardDockBar cards={prioritizedOffscreen} onLocate={handleLocate} t={t} />
      )}
      {fallbackCard !== null && (
        <SummaryIslandUiCardPreviewModal
          uiCards={{
            previewCardId: fallbackCard.cardId,
            previewTitle: fallbackCard.title,
            onClosePreview: handleCloseFallback,
          }}
          threadId={sessionId}
          hostId={hostId}
          store={store}
          t={t}
        />
      )}
    </>
  );
});

/** Lightweight 32px dock rendered above the Group Chat composer when pending cards scroll out of view. */
export const GroupPendingCardDock = memo(function GroupPendingCardDock({
  roomId,
  hostId,
  onLocateCard,
  store = uiCardsStore,
  className,
}: {
  readonly roomId: string;
  readonly hostId?: string | undefined;
  readonly onLocateCard?: ((cardId: string) => void) | undefined;
  readonly store?: UiCardsStore | undefined;
  readonly className?: string | undefined;
}): ReactNode {
  const t = useUiCardsTranslate();
  const scopeKey = roomId ? roomCardScopeKey(roomId) : "";

  useEffect(() => {
    if (!roomId) return;
    store.ensureScopeLoaded("room", roomId, hostId);
  }, [hostId, roomId, store]);

  const offscreen = useOffscreenPendingCards(scopeKey, store);
  if (offscreen.length === 0) return null;

  return (
    <PendingCardDockBar
      cards={offscreen}
      onLocate={onLocateCard ? (card) => onLocateCard(card.cardId) : undefined}
      t={t}
      className={clsx(css.groupDock, className)}
    />
  );
});
