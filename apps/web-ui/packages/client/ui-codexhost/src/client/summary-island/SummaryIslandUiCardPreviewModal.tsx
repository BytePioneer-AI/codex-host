/**
 * Fallback wide-stage modal (desktop) / BottomSheet (<= 640px mobile) for reviewing
 * and interacting with historical UI cards not currently mounted in the chat viewport.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { BottomSheet, IconCloseOutlineRegular, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import { UiCardView } from "../ui-cards/UiCardView.tsx";
import type { UiCardsStore } from "../ui-cards/ui-cards-store.ts";
import type { SummaryIslandUiCardsState } from "./ui-cards-section.ts";
import css from "./SummaryIslandUiCardPreviewModal.module.css";

const NARROW_BREAKPOINT_QUERY = "(max-width: 640px)";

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

export interface SummaryIslandUiCardPreviewModalProps {
  readonly uiCards: Pick<
    SummaryIslandUiCardsState,
    "previewCardId" | "previewTitle" | "onClosePreview"
  >;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly store?: UiCardsStore | undefined;
  readonly t: TranslateNS<"codexhostImport">;
}

export function SummaryIslandUiCardPreviewModal({
  uiCards,
  threadId,
  roomId,
  hostId,
  store,
  t,
}: SummaryIslandUiCardPreviewModalProps): ReactNode {
  const isNarrow = useIsNarrowViewport();
  const { previewCardId: cardId, previewTitle: title, onClosePreview: onClose } = uiCards;

  if (cardId === null) return null;

  const closeLabel = t("summaryIsland.uiCards.previewClose");
  const resolvedTitle = title.trim() || t("summaryIsland.uiCards.title");
  const content = (
    <div className={css.stage} data-summary-island-ui-card-preview={cardId}>
      <UiCardView
        cardId={cardId}
        threadId={threadId}
        roomId={roomId}
        hostId={hostId}
        store={store}
        forceExpanded
      />
    </div>
  );

  if (isNarrow) {
    return (
      <BottomSheet
        open
        title={resolvedTitle}
        onClose={onClose}
        className={css.sheet}
        bodyClassName={css.sheetBody}
        dataSheet="summary-island-ui-card-preview"
        header={
          <div className={css.sheetHeader}>
            <span className={css.sheetTitle}>{resolvedTitle}</span>
            <button
              type="button"
              className={css.sheetClose}
              aria-label={closeLabel}
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
        }
      >
        {content}
      </BottomSheet>
    );
  }

  return (
    <Modal
      open
      title={resolvedTitle}
      closeLabel={closeLabel}
      onClose={onClose}
      className={css.modal}
      contentClassName={css.modalContent}
    >
      {content}
    </Modal>
  );
}
