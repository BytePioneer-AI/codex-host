/**
 * Interactive Cards section builder, shared FloatingSummaryIsland label factory,
 * and reveal-with-fallback-preview hooks for 1-on-1 Sessions and Group Chat.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { summarizeUiCardSubmission, type UiCardRecord } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { remoteSessionHostIdOf } from "../groups/derive.ts";
import {
  roomCardScopeKey,
  threadCardScopeKey,
  uiCardsStore,
  useRoomUiCards,
  useThreadUiCards,
} from "../ui-cards/ui-cards-store.ts";
import type { FloatingSummaryIslandLabels } from "./FloatingSummaryIsland.tsx";
import type { SummaryIslandUiCardItem, SummaryIslandUiCardsSectionData } from "./model.ts";

const DRAFT_PREFIX = "draft-";
const READONLY_PREFIX = "readonly:";

function parseCardTimestamp(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function summaryOfUiCard(card: UiCardRecord): string | undefined {
  if (card.status === "submitted") {
    const text = summarizeUiCardSubmission(card)?.trim();
    return text ? text : undefined;
  }
  if (card.status === "dismissed") {
    const reason = card.dismissedReason?.trim();
    return reason ? reason : undefined;
  }
  const description = card.payload.description?.trim();
  return description ? description : undefined;
}

function compareUiCardItems(left: SummaryIslandUiCardItem, right: SummaryIslandUiCardItem): number {
  const leftPendingBlocking = left.status === "pending" && !left.passive ? 0 : 1;
  const rightPendingBlocking = right.status === "pending" && !right.passive ? 0 : 1;
  if (leftPendingBlocking !== rightPendingBlocking) {
    return leftPendingBlocking - rightPendingBlocking;
  }
  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }
  return left.cardId.localeCompare(right.cardId);
}

/**
 * Derive the Interactive Cards summary section for the Floating Summary Island.
 * Returns `null` when no cards exist in the scope so empty sections stay hidden.
 * Pending blocking cards are pinned first; all others sort newest `updatedAt` first.
 */
export function buildSummaryIslandUiCardsSection(
  cards: readonly UiCardRecord[],
): SummaryIslandUiCardsSectionData | null {
  if (cards.length === 0) return null;

  let pendingCount = 0;
  const items: SummaryIslandUiCardItem[] = [];

  for (const card of cards) {
    const passive = card.interactionMode === "passive";
    if (card.status === "pending" && !passive) {
      pendingCount += 1;
    }
    const summary = summaryOfUiCard(card);
    items.push({
      cardId: card.cardId,
      title: card.payload.title,
      cardKind: card.kind,
      status: card.status,
      passive,
      ...(summary !== undefined ? { summary } : {}),
      updatedAt: parseCardTimestamp(card.updatedAt) || parseCardTimestamp(card.createdAt),
    });
  }

  items.sort(compareUiCardItems);

  return {
    kind: "ui-cards",
    items,
    pendingCount,
    totalCount: items.length,
  };
}

/** Shared localized label bundle for `FloatingSummaryIsland` across 1:1 and Group Chat. */
export function createSummaryIslandLabels(
  t: TranslateNS<"codexhostImport">,
): FloatingSummaryIslandLabels {
  return {
    regionLabel: t("summaryIsland.regionLabel"),
    memoryTitle: t("summaryIsland.memoryTitle"),
    memoryEmpty: t("summaryIsland.memoryEmpty"),
    subagentsTitle: t("summaryIsland.subagentsTitle"),
    formatSubagentsWorking: (count) =>
      t("summaryIsland.subagentsWorking", { count: String(count) }),
    formatSubagentsDone: (count) => t("summaryIsland.subagentsDone", { count: String(count) }),
    formatSubagentsSidechats: (count) =>
      t(count === 1 ? "summaryIsland.subagentsSidechatOne" : "summaryIsland.subagentsSidechats", {
        count: String(count),
      }),
    uiCardsTitle: t("summaryIsland.uiCards.title"),
    formatUiCardsPendingCount: (count) =>
      t("summaryIsland.uiCards.pendingCount", { count: String(count) }),
    formatUiCardsShowAll: (count) => t("summaryIsland.uiCards.showAll", { count: String(count) }),
    uiCardsShowLess: t("summaryIsland.uiCards.showLess"),
    subsessionsTitle: t("summaryIsland.subsessionsTitle"),
    subsessionRunning: t("summaryIsland.subsessionRunning"),
    subsessionNeedsYou: t("summaryIsland.subsessionNeedsYou"),
    changesTitle: t("summaryIsland.changesTitle"),
    formatChangesCount: (count) =>
      t(count === 1 ? "summaryIsland.changesCountOne" : "summaryIsland.changesCount", {
        count: String(count),
      }),
  };
}

export interface SummaryIslandUiCardsState {
  readonly section: SummaryIslandUiCardsSectionData | null;
  readonly previewCardId: string | null;
  readonly previewTitle: string;
  readonly onSelectUiCard: (cardId: string) => void;
  readonly onClosePreview: () => void;
}

/**
 * Reveal a mounted interactive card in the timeline or fall back to wide-stage
 * modal/sheet preview when the card lives outside the loaded history window.
 */
export function useSummaryIslandUiCardActions(
  scopeKey: string,
  cards: readonly UiCardRecord[],
): Omit<SummaryIslandUiCardsState, "section"> {
  const [previewCardId, setPreviewCardId] = useState<string | null>(null);

  useEffect(() => {
    setPreviewCardId(null);
  }, [scopeKey]);

  const onSelectUiCard = useCallback(
    (cardId: string) => {
      if (!scopeKey) return;
      const revealed = uiCardsStore.revealCard(scopeKey, cardId);
      if (!revealed) {
        setPreviewCardId(cardId);
      }
    },
    [scopeKey],
  );

  const onClosePreview = useCallback(() => {
    setPreviewCardId(null);
  }, []);

  const previewTitle = useMemo(() => {
    if (previewCardId === null) return "";
    return cards.find((card) => card.cardId === previewCardId)?.payload.title ?? "";
  }, [cards, previewCardId]);

  return {
    previewCardId,
    previewTitle,
    onSelectUiCard,
    onClosePreview,
  };
}

export function resolveThreadUiCardsHostId(
  threadId: string | undefined,
  remoteHostId?: string | undefined,
): string | undefined {
  if (remoteHostId !== undefined && remoteHostId !== "local") return remoteHostId;
  return threadId !== undefined ? remoteSessionHostIdOf(threadId) : undefined;
}

/** Subscribe to 1-on-1 thread UI cards and expose island section + reveal/preview actions. */
export function useThreadSummaryUiCards(
  threadId: string | undefined,
  hostId?: string | undefined,
): SummaryIslandUiCardsState {
  const eligibleId =
    threadId !== undefined &&
    threadId.length > 0 &&
    !threadId.startsWith(DRAFT_PREFIX) &&
    !threadId.startsWith(READONLY_PREFIX)
      ? threadId
      : undefined;
  const resolvedHostId = eligibleId !== undefined ? hostId : undefined;
  const { cards } = useThreadUiCards(eligibleId, resolvedHostId);
  const section = useMemo(() => buildSummaryIslandUiCardsSection(cards), [cards]);
  const scopeKey = eligibleId !== undefined ? threadCardScopeKey(eligibleId) : "";
  const actions = useSummaryIslandUiCardActions(scopeKey, cards);
  return { section, ...actions };
}

/** Subscribe to Group Chat room UI cards and expose island section + reveal/preview actions. */
export function useGroupSummaryUiCards(
  roomId: string | undefined,
  hostId?: string | undefined,
): SummaryIslandUiCardsState {
  const { cards } = useRoomUiCards(roomId, hostId);
  const section = useMemo(() => buildSummaryIslandUiCardsSection(cards), [cards]);
  const scopeKey = roomId ? roomCardScopeKey(roomId) : "";
  const actions = useSummaryIslandUiCardActions(scopeKey, cards);
  return { section, ...actions };
}
