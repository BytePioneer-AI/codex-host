/** Dismissible "Start from a template" row with four editorial colorful miniature preview cards. */
import { memo, type ReactNode } from "react";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactTemplateStrip.module.css";

export interface ArtifactTemplateStripProps {
  readonly creatingManual?: boolean | undefined;
  readonly onDismiss: () => void;
  readonly onCreateBlank: (kind: "document" | "diagram") => void;
  readonly onCreateDraft: (prompt: string) => void;
  readonly onOpenCreatePopover: () => void;
  readonly t: ArtifactsTranslate;
}

export const ArtifactTemplateStrip = memo(function ArtifactTemplateStrip({
  creatingManual = false,
  onDismiss,
  onCreateBlank,
  onCreateDraft,
  onOpenCreatePopover,
  t,
}: ArtifactTemplateStripProps): ReactNode {
  return (
    <section
      className={css.strip}
      aria-label={t("library.templatesTitle")}
      data-artifacts-template-strip=""
    >
      <div className={css.headingRow}>
        <h2 className={css.heading}>{t("library.templatesTitle")}</h2>
        <button
          type="button"
          className={css.dismissButton}
          aria-label={t("library.templatesDismiss")}
          data-artifacts-templates-dismiss=""
          onClick={onDismiss}
        >
          <UiIcon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      <div className={css.grid}>
        <button
          type="button"
          className={css.card}
          disabled={creatingManual}
          data-artifact-template="document"
          onClick={() => onCreateBlank("document")}
        >
          <div className={css.previewTray} aria-hidden="true">
            <div className={css.docMock}>
              <div className={css.docMockTop}>
                <span className={css.docMockPill} />
                <span className={css.docMockHeading} />
              </div>
              <span className={css.docMockSub} />
              <div className={css.docMockItems}>
                <span className={css.docMockRow}>
                  <span className={css.docDotEmerald} />
                  <span className={css.docMockBarLg} />
                </span>
                <span className={css.docMockRow}>
                  <span className={css.docDotBlue} />
                  <span className={css.docMockBarMd} />
                </span>
                <span className={css.docMockRow}>
                  <span className={css.docDotAmber} />
                  <span className={css.docMockBarSm} />
                </span>
              </div>
            </div>
          </div>
          <div className={css.caption}>
            <span className={css.cardTitle}>{t("library.templateDocTitle")}</span>
            <span className={css.cardSubtitle}>{t("library.templateDocSubtitle")}</span>
          </div>
        </button>

        <button
          type="button"
          className={css.card}
          disabled={creatingManual}
          data-artifact-template="whiteboard"
          onClick={() => onCreateBlank("diagram")}
        >
          <div className={css.previewTray} aria-hidden="true">
            <div className={css.boardMock}>
              <div className={css.boardRowTop}>
                <span className={css.boardNodePrimary}>
                  <span className={css.boardDotViolet} />
                  <span className={css.boardBar} />
                </span>
              </div>
              <span className={css.boardStem} />
              <div className={css.boardBranchBar} />
              <div className={css.boardRowBottom}>
                <span className={css.boardNodeBlue}>
                  <span className={css.boardDotBlue} />
                  <span className={css.boardBarShort} />
                </span>
                <span className={css.boardNodeEmerald}>
                  <span className={css.boardDotEmerald} />
                  <span className={css.boardBarShort} />
                </span>
              </div>
            </div>
          </div>
          <div className={css.caption}>
            <span className={css.cardTitle}>{t("library.templateWhiteboardTitle")}</span>
            <span className={css.cardSubtitle}>{t("library.templateWhiteboardSubtitle")}</span>
          </div>
        </button>

        <button
          type="button"
          className={css.card}
          data-artifact-template="web"
          onClick={() => onCreateDraft(t("library.createWebPrompt"))}
        >
          <div className={css.previewTray} aria-hidden="true">
            <div className={css.webMock}>
              <div className={css.webChrome}>
                <span className={css.webDotCoral} />
                <span className={css.webDotAmber} />
                <span className={css.webDotGreen} />
                <span className={css.webUrl} />
              </div>
              <div className={css.webBody}>
                <div className={css.webHero}>
                  <span className={css.webHeroTitle} />
                  <span className={css.webHeroSub} />
                </div>
                <div className={css.webColumns}>
                  <div className={css.webTile}>
                    <span className={css.webBarBlue} />
                    <span className={css.webBarMuted} />
                  </div>
                  <div className={css.webTile}>
                    <span className={css.webBarEmerald} />
                    <span className={css.webBarMuted} />
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div className={css.caption}>
            <span className={css.cardTitle}>{t("library.templateWebTitle")}</span>
            <span className={css.cardSubtitle}>{t("library.templateWebSubtitle")}</span>
          </div>
        </button>

        <button
          type="button"
          className={css.card}
          data-artifact-template="more"
          onClick={onOpenCreatePopover}
        >
          <div className={css.previewTray} aria-hidden="true">
            <div className={css.collageMock}>
              <div className={css.collageLeft}>
                <div className={css.collageFlow}>
                  <span className={css.collageChip} />
                  <span className={css.collageArrow} />
                  <span className={css.collageChipWide} />
                </div>
                <div className={css.collageTable}>
                  <span className={css.collageTableHead} />
                  <span className={css.collageTableRow} />
                  <span className={css.collageTableRowShort} />
                </div>
              </div>
              <div className={css.collageRight}>
                <span className={css.collagePosterOrb} />
                <span className={css.collagePosterLine} />
                <span className={css.collagePosterLineShort} />
              </div>
            </div>
          </div>
          <div className={css.caption}>
            <span className={css.cardTitle}>{t("library.templateMoreTitle")}</span>
            <span className={css.cardSubtitle}>{t("library.templateMoreSubtitle")}</span>
          </div>
        </button>
      </div>
    </section>
  );
});
