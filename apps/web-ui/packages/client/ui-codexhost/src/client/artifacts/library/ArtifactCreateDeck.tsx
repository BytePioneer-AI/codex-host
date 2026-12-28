/** Adaptive quick-create deck: lush showcase cards when the library is empty, compact horizontal tiles once populated. */
import { useMemo, type ReactNode } from "react";
import clsx from "clsx";
import { BrowserIcon, File02Icon, WorkflowSquare01Icon } from "@hugeicons/core-free-icons";
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactCreateDeck.module.css";

export interface ArtifactCreateDeckProps {
  readonly mode: "compact" | "showcase";
  readonly onCreate: (prompt: string) => void;
  readonly t: ArtifactsTranslate;
}

function ShowcaseMockup({
  kind,
  label,
}: {
  readonly kind: ArtifactKind;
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
          kind: "document" as ArtifactKind,
          icon: File02Icon,
          title: t("kind.document"),
          desc: t("library.createDocDesc"),
          prompt: t("library.createDocPrompt"),
        },
        {
          kind: "diagram" as ArtifactKind,
          icon: WorkflowSquare01Icon,
          title: t("kind.diagram"),
          desc: t("library.createDiagramDesc"),
          prompt: t("library.createDiagramPrompt"),
        },
        {
          kind: "web" as ArtifactKind,
          icon: BrowserIcon,
          title: t("kind.web"),
          desc: t("library.createWebDesc"),
          prompt: t("library.createWebPrompt"),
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
              key={entry.kind}
              type="button"
              className={css.showcaseCard}
              data-kind={entry.kind}
              onClick={() => onCreate(entry.prompt)}
            >
              <div className={css.showcaseHeader}>
                <div className={css.showcaseTitleRow}>
                  <span className={css.iconTile} data-kind={entry.kind} aria-hidden="true">
                    <UiIcon icon={entry.icon} size={15} />
                  </span>
                  <span className={css.showcaseTitle}>{entry.title}</span>
                </div>
                <span className={css.showcaseDesc}>{entry.desc}</span>
              </div>

              <div className={css.showcaseStage} data-kind={entry.kind}>
                <div className={css.showcaseCanvas}>
                  <ShowcaseMockup kind={entry.kind} label={entry.title} />
                </div>
              </div>
            </button>
          ) : (
            <button
              key={entry.kind}
              type="button"
              className={css.compactCard}
              data-kind={entry.kind}
              onClick={() => onCreate(entry.prompt)}
            >
              <span className={css.iconTileCompact} data-kind={entry.kind} aria-hidden="true">
                <UiIcon icon={entry.icon} size={16} />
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
