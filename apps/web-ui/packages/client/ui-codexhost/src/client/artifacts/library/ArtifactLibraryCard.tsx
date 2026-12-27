/** Single-layer gallery card: clean neutral miniature preview on top, title & metadata footer below. */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowRight01Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactKind, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Menu,
  observeComposition,
  UiIcon,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactKindIcon, formatArtifactRelativeTime } from "../artifact-format.ts";
import kindCss from "../artifact-kind.module.css";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactMiniPaper } from "./ArtifactMiniPaper.tsx";
import css from "./ArtifactLibraryCard.module.css";

export interface ArtifactLibraryCardProps {
  readonly item: ArtifactSummary;
  readonly isTrash: boolean;
  readonly isBusy: boolean;
  readonly onOpen: (item: ArtifactSummary) => void;
  readonly onRename: (item: ArtifactSummary, nextTitle: string) => Promise<void>;
  readonly onDelete: (item: ArtifactSummary) => Promise<void>;
  readonly onRestore: (item: ArtifactSummary) => void;
  readonly onRequestPurge: (item: ArtifactSummary) => void;
  readonly t: ArtifactsTranslate;
}

function kindLabelKey(kind: ArtifactKind): "kind.document" | "kind.diagram" | "kind.web" {
  switch (kind) {
    case "diagram":
      return "kind.diagram";
    case "web":
      return "kind.web";
    case "document":
    default:
      return "kind.document";
  }
}

export const ArtifactLibraryCard = memo(function ArtifactLibraryCard({
  item,
  isTrash,
  isBusy,
  onOpen,
  onRename,
  onDelete,
  onRestore,
  onRequestPurge,
  t,
}: ArtifactLibraryCardProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(item.title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    setTitleDraft(item.title);
  }, [item.title]);

  useEffect(() => {
    if (!renaming) return;
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
    const guard = observeComposition(input.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [renaming]);

  const commitRename = async (): Promise<void> => {
    const trimmed = titleDraft.trim();
    setRenaming(false);
    if (trimmed.length === 0 || trimmed === item.title) {
      setTitleDraft(item.title);
      return;
    }
    await onRename(item, trimmed);
  };

  const menuItems = useMemo<readonly MenuEntry[]>(
    () => [
      { id: "open", label: t("action.open"), icon: <UiIcon icon={ArrowRight01Icon} size={14} /> },
      {
        id: "rename",
        label: t("action.rename"),
        icon: <UiIcon icon={PencilEdit01Icon} size={14} />,
      },
      { type: "separator", id: "sep-danger" },
      {
        id: "delete",
        label: t("action.delete"),
        icon: <UiIcon icon={Delete02Icon} size={14} />,
        danger: true,
      },
    ],
    [t],
  );

  const relativeTime = formatArtifactRelativeTime(item.updatedAt, t);
  const kindLabel = t(kindLabelKey(item.kind));

  const previewSection = (
    <div className={css.previewArea}>
      <ArtifactMiniPaper kind={item.kind} title={item.title} excerpt={item.excerpt} />
      <span className={css.kindChip} aria-hidden="true">
        <span className={clsx(kindCss.mark, css.kindChipIcon)} data-artifact-kind={item.kind}>
          {artifactKindIcon(item.kind, 11)}
        </span>
        <span>{kindLabel}</span>
      </span>
    </div>
  );

  const footerSection = (
    <div className={css.footer}>
      <div className={css.footerTop}>
        {renaming ? (
          <input
            ref={inputRef}
            type="text"
            className={css.renameInput}
            value={titleDraft}
            aria-label={t("action.rename")}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setTitleDraft(event.currentTarget.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(event) => {
              if (
                compositionRef.current?.guards(event.nativeEvent) ||
                event.nativeEvent.isComposing
              ) {
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                void commitRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setTitleDraft(item.title);
                setRenaming(false);
              }
            }}
          />
        ) : (
          <span className={css.title} title={item.title}>
            {item.title}
          </span>
        )}
      </div>

      <div className={css.metaRow}>
        <span className={css.versionBadge}>
          {t("version.label", { version: item.headVersion })}
        </span>
        {relativeTime.length > 0 && (
          <>
            <span className={css.sep} aria-hidden="true">
              &middot;
            </span>
            <span className={css.time}>{relativeTime}</span>
          </>
        )}
      </div>
    </div>
  );

  return (
    <article
      className={clsx(css.card, isTrash && css.cardTrashed)}
      data-artifact-kind={item.kind}
      data-artifact-library-item={item.id}
      data-menu-open={menuOpen ? "true" : undefined}
    >
      {isTrash || renaming ? (
        <div className={css.cardBody}>
          {previewSection}
          {footerSection}
        </div>
      ) : (
        <button
          type="button"
          className={clsx(css.cardBody, css.cardInteractive)}
          onClick={() => onOpen(item)}
        >
          {previewSection}
          {footerSection}
        </button>
      )}

      {!isTrash && !renaming && (
        <div className={css.moreWrap}>
          <Menu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            items={menuItems}
            align="end"
            portal
            compact
            onSelect={(id) => {
              if (id === "open") onOpen(item);
              else if (id === "rename") setRenaming(true);
              else if (id === "delete") void onDelete(item);
            }}
            anchor={
              <button
                type="button"
                className={css.moreButton}
                aria-label={t("library.cardMenu")}
                aria-expanded={menuOpen}
                disabled={isBusy}
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuOpen((prev) => !prev);
                }}
              >
                <UiIcon icon={MoreHorizontalIcon} size={15} />
              </button>
            }
          />
        </div>
      )}

      {isTrash && (
        <div className={css.trashFooter}>
          <Button
            variant="outline"
            size="sm"
            disabled={isBusy}
            icon={<UiIcon icon={RotateLeft01Icon} size={13} />}
            onClick={() => onRestore(item)}
          >
            {t("action.restore")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={isBusy}
            aria-label={t("action.purge")}
            icon={<UiIcon icon={Delete02Icon} size={14} />}
            onClick={() => onRequestPurge(item)}
          />
        </div>
      )}
    </article>
  );
});
