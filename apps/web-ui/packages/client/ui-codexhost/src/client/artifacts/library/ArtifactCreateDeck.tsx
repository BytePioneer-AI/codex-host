/** Adaptive quick-create deck: lush showcase cards when the library is empty, compact horizontal tiles once populated. */
import { useMemo, type ReactNode } from "react";
import clsx from "clsx";
import {
  BrowserIcon,
  File02Icon,
  Image01Icon,
  PencilEdit02Icon,
  Table01Icon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactCreateDeck.module.css";

type CreateDeckCardId = "document" | "diagram" | "whiteboard" | "web" | "data" | "image";

export interface ArtifactCreateDeckProps {
  readonly mode: "compact" | "showcase";
  readonly onCreate: (prompt: string) => void;
  readonly t: ArtifactsTranslate;
}

function ShowcaseMockup({
  kind,
  label,
}: {
  readonly kind: CreateDeckCardId;
  readonly label: string;
}): ReactNode {
  if (kind === "document") {
    return (
      <div className={css.docSheet} aria-hidden="true">
        <span className={css.docAccentRule} />
        <span className={css.docHeading}>{label}</span>
        <span className={clsx(css.docLine, css.docLineWide)} />
        <span className={clsx(css.docLine, css.docLineFull)} />
        <span className={clsx(css.docLine, css.docLineMid)} />
        <span className={clsx(css.docLine, css.docLineShort)} />
      </div>
    );
  }

  if (kind === "diagram") {
    return (
      <div className={css.diagramBoard} aria-hidden="true">
        <div className={css.diagramTopRow}>
          <span className={css.diagramNode}>
            <span className={css.diagramNodeBar} />
            <span className={css.diagramNodeSub} />
          </span>
          <span className={css.diagramLinkH} />
          <span className={clsx(css.diagramNode, css.diagramNodeAccent)}>
            <span className={css.diagramNodeBar} />
            <span className={css.diagramNodeSub} />
          </span>
        </div>
        <span className={css.diagramLinkV} />
        <div className={css.diagramBottomRow}>
          <span className={clsx(css.diagramNode, css.diagramNodeWide)}>
            <span className={css.diagramNodeBar} />
            <span className={css.diagramNodeSub} />
          </span>
        </div>
      </div>
    );
  }

  if (kind === "whiteboard") {
    return (
      <div className={css.whiteboardBoard} aria-hidden="true">
        <div className={css.whiteboardRow}>
          <span className={clsx(css.whiteboardBlock, css.whiteboardBlockPrimary)}>
            <span className={css.whiteboardStroke} />
            <span className={css.whiteboardStrokeShort} />
          </span>
          <span className={css.whiteboardSketchLink}>
            <span className={css.whiteboardSketchDot} />
          </span>
          <span className={clsx(css.whiteboardBlock, css.whiteboardBlockSecondary)}>
            <span className={css.whiteboardStroke} />
            <span className={css.whiteboardStrokeShort} />
          </span>
        </div>
      </div>
    );
  }

  if (kind === "data") {
    return (
      <div className={css.dataSheet} aria-hidden="true">
        <div className={css.dataToolbar}>
          <span className={clsx(css.dataPill, css.dataPillActive)} />
          <span className={css.dataPill} />
          <span className={css.dataPillMuted} />
        </div>
        <div className={css.dataHeaderRow}>
          <span className={css.dataHeaderCell} />
          <span className={css.dataHeaderCell} />
          <span className={css.dataHeaderCell} />
        </div>
        <div className={css.dataBody}>
          <div className={css.dataRow}>
            <span className={css.dataCell} />
            <span className={clsx(css.dataCell, css.dataCellAccent)} />
            <span className={css.dataCellShort} />
          </div>
          <div className={clsx(css.dataRow, css.dataRowStripe)}>
            <span className={css.dataCell} />
            <span className={css.dataCellShort} />
            <span className={css.dataCell} />
          </div>
          <div className={css.dataRow}>
            <span className={css.dataCellShort} />
            <span className={css.dataCell} />
            <span className={clsx(css.dataCell, css.dataCellAccent)} />
          </div>
        </div>
      </div>
    );
  }

  if (kind === "image") {
    return (
      <div className={css.imageFrame} aria-hidden="true">
        <div className={css.imageArt}>
          <span className={css.imageSun} />
          <span className={css.imagePeakBack} />
          <span className={css.imagePeakFront} />
        </div>
      </div>
    );
  }

  return (
    <div className={css.webFrame} aria-hidden="true">
      <div className={css.webChrome}>
        <span className={clsx(css.webDot, css.webDotAccent)} />
        <span className={css.webDot} />
        <span className={css.webDot} />
      </div>
      <div className={css.webBody}>
        <span className={css.webHeading}>{label}</span>
        <span className={css.webCta} />
        <div className={css.webCards}>
          <span className={css.webCardBlock} />
          <span className={css.webCardBlock} />
          <span className={css.webCardBlock} />
        </div>
      </div>
    </div>
  );
}

export function ArtifactCreateDeck({ mode, onCreate, t }: ArtifactCreateDeckProps): ReactNode {
  const isShowcase = mode === "showcase";

  const entries = useMemo(
    () =>
      [
        {
          id: "document" as CreateDeckCardId,
          icon: File02Icon,
          title: t("library.createDocTitle"),
          desc: t("library.createDocDesc"),
          prompt: t("library.createDocPrompt"),
        },
        {
          id: "diagram" as CreateDeckCardId,
          icon: WorkflowSquare01Icon,
          title: t("library.createDiagramTitle"),
          desc: t("library.createDiagramDesc"),
          prompt: t("library.createDiagramPrompt"),
        },
        {
          id: "whiteboard" as CreateDeckCardId,
          icon: PencilEdit02Icon,
          title: t("library.createWhiteboardTitle"),
          desc: t("library.createWhiteboardDesc"),
          prompt: t("library.createWhiteboardPrompt"),
        },
        {
          id: "web" as CreateDeckCardId,
          icon: BrowserIcon,
          title: t("library.createWebTitle"),
          desc: t("library.createWebDesc"),
          prompt: t("library.createWebPrompt"),
        },
        {
          id: "data" as CreateDeckCardId,
          icon: Table01Icon,
          title: t("library.createDataTitle"),
          desc: t("library.createDataDesc"),
          prompt: t("library.createDataPrompt"),
        },
        {
          id: "image" as CreateDeckCardId,
          icon: Image01Icon,
          title: t("library.createImageTitle"),
          desc: t("library.createImageDesc"),
          prompt: t("library.createImagePrompt"),
        },
      ] as const,
    [t],
  );

  return (
    <section
      className={clsx(css.section, isShowcase && css.sectionShowcase)}
      aria-label={t("library.createHeading")}
      data-artifacts-create-deck={mode}
    >
      <div className={css.headingGroup}>
        <h2 className={clsx(css.heading, isShowcase && css.headingShowcase)}>
          {t("library.createHeading")}
        </h2>
        {isShowcase && <p className={css.subheading}>{t("library.createSubheading")}</p>}
      </div>

      <div className={clsx(css.grid, isShowcase && css.gridShowcase)}>
        {entries.map((entry) =>
          isShowcase ? (
            <button
              key={entry.id}
              type="button"
              className={css.showcaseCard}
              data-kind={entry.id}
              onClick={() => onCreate(entry.prompt)}
            >
              <div className={css.showcaseHeader}>
                <div className={css.showcaseTitleRow}>
                  <span className={css.iconTile} data-kind={entry.id} aria-hidden="true">
                    <UiIcon icon={entry.icon} size={15} />
                  </span>
                  <span className={css.showcaseTitle}>{entry.title}</span>
                </div>
                <span className={css.showcaseDesc}>{entry.desc}</span>
              </div>

              <div className={css.showcaseStage} data-kind={entry.id}>
                <div className={css.showcaseCanvas}>
                  <ShowcaseMockup kind={entry.id} label={entry.title} />
                </div>
              </div>
            </button>
          ) : (
            <button
              key={entry.id}
              type="button"
              className={css.compactCard}
              data-kind={entry.id}
              onClick={() => onCreate(entry.prompt)}
            >
              <span className={css.iconTileCompact} data-kind={entry.id} aria-hidden="true">
                <UiIcon icon={entry.icon} size={15} />
              </span>
              <span className={css.compactText}>
                <span className={css.compactTitle}>{entry.title}</span>
                <span className={css.compactDesc}>{entry.desc}</span>
              </span>
            </button>
          ),
        )}
      </div>
    </section>
  );
}
