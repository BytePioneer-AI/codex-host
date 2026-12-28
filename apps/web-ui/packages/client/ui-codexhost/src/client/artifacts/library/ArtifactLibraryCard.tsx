/** Gallery card with top-anchored luminous preview canvas, frosted format/version capsule, and compact bottom info bar. */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  BookOpen01Icon,
  Comment01Icon,
  Delete02Icon,
  FolderLinksIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
  Share01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Menu,
  observeComposition,
  UiIcon,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  artifactFormatExtensionBadge,
  artifactKindIcon,
  formatArtifactRelativeTime,
} from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactMiniPaper } from "./ArtifactMiniPaper.tsx";
import css from "./ArtifactLibraryCard.module.css";

export interface ArtifactLibraryCardProps {
  readonly item: ArtifactSummary;
  readonly isTrash: boolean;
  readonly isBusy: boolean;
  readonly isUpdated?: boolean | undefined;
  readonly multiSelectMode?: boolean | undefined;
  readonly selected?: boolean | undefined;
  readonly onToggleSelect?: ((item: ArtifactSummary) => void) | undefined;
  readonly onOpen: (item: ArtifactSummary) => void;
  readonly onOpenInBook?: ((item: ArtifactSummary) => void) | undefined;
  readonly onOpenOriginSession?: ((item: ArtifactSummary) => void) | undefined;
  readonly onRename: (item: ArtifactSummary, nextTitle: string) => Promise<void>;
  readonly onDelete: (item: ArtifactSummary) => Promise<void>;
  readonly onRestore: (item: ArtifactSummary) => void;
  readonly onRequestPurge: (item: ArtifactSummary) => void;
  readonly t: ArtifactsTranslate;
}

export const ArtifactLibraryCard = memo(function ArtifactLibraryCard({
  item,
  isTrash,
  isBusy,
  isUpdated = false,
  multiSelectMode = false,
  selected = false,
  onToggleSelect,
  onOpen,
  onOpenInBook,
  onOpenOriginSession,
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

  const menuItems = useMemo<readonly MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      { id: "open", label: t("action.open"), icon: <UiIcon icon={ArrowRight01Icon} size={14} /> },
    ];
    if (onOpenInBook !== undefined) {
      entries.push({
        id: "open-book",
        label: t("library.openProjectBook"),
        icon: <UiIcon icon={BookOpen01Icon} size={14} />,
      });
    }
    if (onOpenOriginSession !== undefined) {
      entries.push({
        id: "open-origin",
        label: t("action.goToOriginSession"),
        icon: <UiIcon icon={ArrowUpRight01Icon} size={14} />,
      });
    }
    entries.push(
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
    );
    return entries;
  }, [onOpenInBook, onOpenOriginSession, t]);

  const relativeTime = formatArtifactRelativeTime(item.updatedAt, t);
  const kindLabel = t(`kind.${item.kind}`);
  const formatBadge = artifactFormatExtensionBadge(item.entryPath);
  const activeShareCount = (item.shares ?? []).length;
  const sentCommentCount = item.sentCommentCount ?? 0;
  const workspaceSyncPath =
    !isTrash && item.workspaceSyncPath !== null && item.workspaceSyncPath.trim().length > 0
      ? item.workspaceSyncPath.trim()
      : null;

  const previewSection = (
    <div className={css.previewStage}>
      <div className={css.previewMat}>
        <span className={css.previewAura} aria-hidden="true" />
        <span className={css.previewDotGrid} aria-hidden="true" />
        <span className={css.previewHolo} aria-hidden="true" />
        <div className={css.previewPaper}>
          <ArtifactMiniPaper
            artifactId={item.id}
            version={item.headVersion}
            entryPath={item.entryPath}
            kind={item.kind}
            title={item.title}
            excerpt={item.excerpt}
            totalBytes={item.totalBytes}
            t={t}
          />
        </div>
        <span className={css.formatVersionPill}>
          {isUpdated && !isTrash && (
            <span className={css.updatedDot} aria-hidden="true" data-artifact-updated-dot="" />
          )}
          {formatBadge !== null && (
            <>
              <span className={css.pillFormat} data-artifact-format-badge={formatBadge}>
                {formatBadge}
              </span>
              <span className={css.pillSep} aria-hidden="true">
                ·
              </span>
            </>
          )}
          <span className={css.pillVersion}>
            {t("version.label", { version: item.headVersion })}
          </span>
        </span>
      </div>
    </div>
  );

  const footerSection = (
    <div className={css.footer}>
      <div
        className={clsx(
          css.titleRow,
          !isTrash && !multiSelectMode && !renaming && css.titleRowWithMenu,
        )}
      >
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
        <div className={css.metaLeft}>
          <span className={css.kindMark} data-kind={item.kind}>
            {artifactKindIcon(item.kind, 12)}
            <span>{kindLabel}</span>
          </span>
          {workspaceSyncPath !== null && (
            <span className={css.syncPathChip} title={workspaceSyncPath} data-artifact-sync-path="">
              <UiIcon icon={FolderLinksIcon} size={10} />
              <span className={css.syncPathText}>{workspaceSyncPath}</span>
            </span>
          )}
          {activeShareCount > 0 && (
            <span className={css.statusBadge} title={t("share.title")}>
              <UiIcon icon={Share01Icon} size={11} />
            </span>
          )}
          {sentCommentCount > 0 && (
            <span className={css.commentBadge} title={t("annotations.title")}>
              <UiIcon icon={Comment01Icon} size={11} />
              <span>{sentCommentCount}</span>
            </span>
          )}
        </div>
        {relativeTime.length > 0 && <span className={css.time}>{relativeTime}</span>}
      </div>
    </div>
  );

  return (
    <article
      className={clsx(
        css.card,
        isTrash && css.cardTrashed,
        multiSelectMode && !isTrash && css.cardSelecting,
        !isTrash && selected && css.cardSelected,
      )}
      data-artifact-card-id={item.id}
      data-artifact-kind={item.kind}
      data-artifact-library-item={item.id}
      data-menu-open={menuOpen ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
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
          aria-pressed={multiSelectMode ? selected : undefined}
          onClick={() => {
            if (multiSelectMode) onToggleSelect?.(item);
            else onOpen(item);
          }}
        >
          {previewSection}
          {footerSection}
        </button>
      )}

      {!isTrash && !renaming && onToggleSelect !== undefined && (
        <button
          type="button"
          className={clsx(
            css.selectCorner,
            (multiSelectMode || selected) && css.selectCornerVisible,
          )}
          aria-label={t("library.multiSelect")}
          aria-pressed={selected}
          disabled={isBusy}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect(item);
          }}
        >
          <span
            className={clsx(css.selectBox, selected && css.selectBoxChecked)}
            aria-hidden="true"
            data-selected={selected ? "true" : undefined}
          >
            {selected && <UiIcon icon={Tick02Icon} size={11} strokeWidth={2.5} />}
          </span>
        </button>
      )}

      {!isTrash && !renaming && !multiSelectMode && (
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
              else if (id === "open-book") onOpenInBook?.(item);
              else if (id === "open-origin") onOpenOriginSession?.(item);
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
            icon={<UiIcon icon={ArrowTurnBackwardIcon} size={13} />}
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
