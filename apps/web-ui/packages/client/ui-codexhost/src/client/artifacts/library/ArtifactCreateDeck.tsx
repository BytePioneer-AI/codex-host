/** Clean CodexHost original empty-state welcome board for an unpopulated Artifacts library. */
import { useMemo, type ReactNode } from "react";
import {
  BrowserIcon,
  File02Icon,
  FileEditIcon,
  Image01Icon,
  Layers01Icon,
  PencilEdit02Icon,
  Table01Icon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import { Button, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactCreateDeck.module.css";

export interface ArtifactCreateDeckProps {
  readonly creatingManual?: boolean | undefined;
  readonly onCreateBlank: (kind: "document" | "diagram") => void;
  readonly onCreateDraft: (prompt: string) => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactCreateDeck({
  creatingManual = false,
  onCreateBlank,
  onCreateDraft,
  t,
}: ArtifactCreateDeckProps): ReactNode {
  const agentTemplates = useMemo(
    () =>
      [
        {
          id: "document",
          icon: File02Icon,
          label: t("library.createDocTitle"),
          prompt: t("library.createDocPrompt"),
        },
        {
          id: "diagram",
          icon: WorkflowSquare01Icon,
          label: t("library.createDiagramTitle"),
          prompt: t("library.createDiagramPrompt"),
        },
        {
          id: "whiteboard",
          icon: PencilEdit02Icon,
          label: t("library.createWhiteboardTitle"),
          prompt: t("library.createWhiteboardPrompt"),
        },
        {
          id: "web",
          icon: BrowserIcon,
          label: t("library.createWebTitle"),
          prompt: t("library.createWebPrompt"),
        },
        {
          id: "data",
          icon: Table01Icon,
          label: t("library.createDataTitle"),
          prompt: t("library.createDataPrompt"),
        },
        {
          id: "image",
          icon: Image01Icon,
          label: t("library.createImageTitle"),
          prompt: t("library.createImagePrompt"),
        },
      ] as const,
    [t],
  );

  return (
    <section
      className={css.board}
      aria-label={t("library.emptyWelcomeTitle")}
      data-artifacts-create-deck="empty"
    >
      <div className={css.hero}>
        <span className={css.emblem} aria-hidden="true">
          <UiIcon icon={Layers01Icon} size={22} />
        </span>
        <h2 className={css.title}>{t("library.emptyWelcomeTitle")}</h2>
        <p className={css.hint}>{t("library.emptyWelcomeHint")}</p>

        <div className={css.manualActions}>
          <Button
            variant="primary"
            size="md"
            className={css.primaryAction}
            disabled={creatingManual}
            icon={<UiIcon icon={FileEditIcon} size={15} />}
            onClick={() => onCreateBlank("document")}
          >
            {t("library.newBlankDoc")}
          </Button>
          <Button
            variant="outline"
            size="md"
            className={css.secondaryAction}
            disabled={creatingManual}
            icon={<UiIcon icon={PencilEdit02Icon} size={15} />}
            onClick={() => onCreateBlank("diagram")}
          >
            {t("library.newBlankWhiteboard")}
          </Button>
        </div>
      </div>

      <div className={css.agentSection}>
        <span className={css.agentHeading}>{t("library.createHeading")}</span>
        <div className={css.chipRow}>
          {agentTemplates.map((item) => (
            <button
              key={item.id}
              type="button"
              className={css.chip}
              data-kind={item.id}
              onClick={() => onCreateDraft(item.prompt)}
            >
              <span className={css.chipIcon} aria-hidden="true">
                <UiIcon icon={item.icon} size={14} />
              </span>
              <span className={css.chipLabel}>{item.label}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
