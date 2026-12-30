/** Non-overlapping top action strip displayed whenever the active artifact has unsent annotation drafts. */
import type { ReactNode } from "react";
import { Plane3Icon } from "@solar-icons/react/linear";
import { Button, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactViewer.module.css";

export interface PendingDraftsBarProps {
  readonly pendingCount: number;
  readonly commentsOpen?: boolean | undefined;
  readonly sending?: boolean | undefined;
  readonly onReview: () => void;
  readonly onSend: () => Promise<void> | void;
  readonly t: ArtifactsTranslate;
}

export function PendingDraftsBar({
  pendingCount,
  commentsOpen = false,
  sending = false,
  onReview,
  onSend,
  t,
}: PendingDraftsBarProps): ReactNode {
  if (pendingCount <= 0) return null;

  return (
    <div
      className={css.pendingDraftsBar}
      role="status"
      data-artifact-pending-drafts-bar=""
      data-pending-count={pendingCount}
    >
      <div className={css.pendingDraftsLead}>
        <span className={css.pendingDraftsDot} aria-hidden="true" />
        <span className={css.pendingDraftsText}>
          {t("annotations.pendingBarSummary", { count: pendingCount })}
        </span>
      </div>
      <div className={css.pendingDraftsActions}>
        {!commentsOpen && (
          <Button
            variant="ghost"
            size="sm"
            className={css.pendingDraftsPillBtn}
            disabled={sending}
            data-artifact-pending-bar-review=""
            onClick={onReview}
          >
            {t("annotations.pendingBarReview")}
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          className={css.pendingDraftsPillBtn}
          disabled={sending}
          aria-busy={sending || undefined}
          data-artifact-pending-bar-send=""
          icon={<UiIcon icon={Plane3Icon} size={13} />}
          onClick={() => void onSend()}
        >
          {t("annotations.pendingBarSend")}
        </Button>
      </div>
    </div>
  );
}
