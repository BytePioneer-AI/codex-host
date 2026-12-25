/**
 * Lightweight 32px anchor bar shown above the composer only when the active
 * conversation/room has pending UI Card(s) and all of them have scrolled out of view.
 */
import { memo, useEffect, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowUp01Icon } from "@hugeicons/core-free-icons";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { StateDot, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { remoteSessionHostIdOf } from "../groups/derive.ts";
import { useUiCardsTranslate, type UiCardsTranslate } from "./ui-card-labels.ts";
import {
  roomCardScopeKey,
  threadCardScopeKey,
  uiCardsStore,
  useOffscreenPendingCards,
  type OffscreenPendingCard,
  type UiCardsStore,
} from "./ui-cards-store.ts";
import css from "./PendingCardDock.module.css";

export interface PendingCardDockBarProps {
  readonly cards: readonly OffscreenPendingCard[];
  readonly onLocate?: ((card: OffscreenPendingCard) => void) | undefined;
  readonly t: UiCardsTranslate;
  readonly className?: string | undefined;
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
    if (target.scrollIntoView) {
      target.scrollIntoView();
    } else {
      onLocate?.(target);
    }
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
          <UiIcon icon={ArrowUp01Icon} size={13} />
        </span>
      </button>
    </div>
  );
});

const DRAFT_PREFIX = "draft-";
const READONLY_PREFIX = "readonly:";

/** `conversation.input.dock` slot entry for 1:1 chat pending cards. */
export const ChatPendingCardDock = memo(function ChatPendingCardDock({
  sessionId,
  t,
}: PropsRuntime<"conversation.input.dock"> & PropsLocale<"codexhostImport">): ReactNode {
  const eligible =
    Boolean(sessionId) &&
    !sessionId.startsWith(DRAFT_PREFIX) &&
    !sessionId.startsWith(READONLY_PREFIX);
  const hostId = eligible ? remoteSessionHostIdOf(sessionId) : undefined;
  const scopeKey = eligible ? threadCardScopeKey(sessionId) : "";

  useEffect(() => {
    if (!eligible) return;
    uiCardsStore.ensureScopeLoaded("thread", sessionId, hostId);
  }, [eligible, hostId, sessionId]);

  const offscreen = useOffscreenPendingCards(scopeKey);
  if (!eligible || offscreen.length === 0) return null;

  return <PendingCardDockBar cards={offscreen} t={t} />;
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
