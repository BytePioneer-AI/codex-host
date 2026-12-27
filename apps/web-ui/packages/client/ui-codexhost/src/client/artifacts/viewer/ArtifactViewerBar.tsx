/** Symmetric three-segment top bar shared by sidebar, main stage, and mobile sheet. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  Clock02Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  LeftToRightListBulletIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactKind, ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Menu,
  observeComposition,
  SegmentedControl,
  Tooltip,
  UiIcon,
  type MenuEntry,
  type SegmentedControlOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import { artifactKindIcon } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactViewerBar.module.css";

export type ViewerLayoutTier = "wide" | "medium" | "narrow";

export interface ArtifactViewerBarProps {
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly activeVersion: number;
  readonly headVersion: number;
  readonly versions: readonly ArtifactVersionSummary[];
  readonly mode: ArtifactViewerMode;
  readonly layoutTier: ViewerLayoutTier;
  readonly compact: boolean;
  readonly isDeleted: boolean;
  readonly canEdit: boolean;
  readonly showOutlineToggle: boolean;
  readonly outlineOpen: boolean;
  readonly historyOpen: boolean;
  readonly exporting: boolean;
  readonly showBack?: boolean | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onModeChange: (mode: ArtifactViewerMode) => void;
  readonly onSelectVersion: (version: number) => void;
  readonly onRename: (nextTitle: string) => Promise<void>;
  readonly onToggleOutline: () => void;
  readonly onToggleHistory: () => void;
  readonly onExportMarkdown: () => void;
  readonly onCopyMarkdown: () => void;
  readonly onExportHtml: () => void;
  readonly onDelete: () => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactViewerBar({
  title,
  kind,
  activeVersion,
  headVersion,
  versions,
  mode,
  layoutTier,
  compact,
  isDeleted,
  canEdit,
  showOutlineToggle,
  outlineOpen,
  historyOpen,
  exporting,
  showBack,
  onBack,
  onModeChange,
  onSelectVersion,
  onRename,
  onToggleOutline,
  onToggleHistory,
  onExportMarkdown,
  onCopyMarkdown,
  onExportHtml,
  onDelete,
  t,
}: ArtifactViewerBarProps): ReactNode {
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(title);
  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    setTitleDraft(title);
  }, [title]);

  useEffect(() => {
    if (!renaming) return;
    const input = titleInputRef.current;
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
    if (trimmed.length === 0 || trimmed === title) {
      setTitleDraft(title);
      return;
    }
    await onRename(trimmed);
  };

  const modeOptions = useMemo<readonly SegmentedControlOption<ArtifactViewerMode>[]>(
    () => [
      { value: "read", label: t("mode.read") },
      {
        value: "compare",
        label: t("mode.compare"),
        disabled: headVersion < 2 && versions.length < 2,
      },
      { value: "edit", label: t("mode.edit"), disabled: !canEdit || isDeleted },
    ],
    [canEdit, headVersion, isDeleted, t, versions.length],
  );

  const versionItems = useMemo<readonly MenuEntry[]>(() => {
    const ordered =
      versions.length > 0
        ? [...versions].sort((a, b) => b.version - a.version)
        : [{ version: headVersion }];
    return ordered.map((item) => ({
      id: String(item.version),
      label:
        item.version === headVersion
          ? `${t("version.label", { version: item.version })} · ${t("history.current")}`
          : t("version.label", { version: item.version }),
    }));
  }, [headVersion, t, versions]);

  const exportItems = useMemo<readonly MenuEntry[]>(
    () => [
      {
        id: "export-md",
        label: t("action.exportMd"),
        icon: <UiIcon icon={Download01Icon} size={14} />,
        disabled: exporting,
      },
      {
        id: "copy-md",
        label: t("action.copyMarkdown"),
        icon: <UiIcon icon={Copy01Icon} size={14} />,
      },
      {
        id: "export-html",
        label: t("action.exportHtml"),
        icon: <UiIcon icon={Download01Icon} size={14} />,
        disabled: exporting,
      },
    ],
    [exporting, t],
  );

  const moreItems = useMemo<readonly MenuEntry[]>(() => {
    const items: MenuEntry[] = [];
    if (layoutTier === "narrow") {
      if (showOutlineToggle) {
        items.push({
          id: "outline",
          label: t("action.outline"),
          icon: <UiIcon icon={LeftToRightListBulletIcon} size={14} />,
        });
      }
      items.push(
        {
          id: "history",
          label: t("action.history"),
          icon: <UiIcon icon={Clock02Icon} size={14} />,
        },
        {
          id: "export-md",
          label: t("action.exportMd"),
          icon: <UiIcon icon={Download01Icon} size={14} />,
        },
        {
          id: "copy-md",
          label: t("action.copyMarkdown"),
          icon: <UiIcon icon={Copy01Icon} size={14} />,
        },
        {
          id: "export-html",
          label: t("action.exportHtml"),
          icon: <UiIcon icon={Download01Icon} size={14} />,
        },
        { type: "separator", id: "sep-narrow" },
      );
    }
    if (!isDeleted) {
      items.push(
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
    }
    return items;
  }, [isDeleted, layoutTier, showOutlineToggle, t]);

  const isNarrow = layoutTier === "narrow";

  return (
    <>
      <header
        className={clsx(css.bar, compact && !isNarrow && css.barCompact, isNarrow && css.barNarrow)}
        data-artifact-viewer-bar=""
      >
        <div className={css.left}>
          {showBack && onBack !== undefined && (
            <Tooltip label={t("action.back")} side="bottom">
              <Button
                variant="ghost"
                size="sm"
                aria-label={t("action.back")}
                icon={<UiIcon icon={ArrowLeft01Icon} size={15} />}
                onClick={onBack}
              />
            </Tooltip>
          )}
          <span className={css.kindIcon} aria-hidden="true">
            {artifactKindIcon(kind, 15)}
          </span>
          {renaming ? (
            <input
              ref={titleInputRef}
              type="text"
              className={css.titleInput}
              value={titleDraft}
              aria-label={t("action.rename")}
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
                  setTitleDraft(title);
                  setRenaming(false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className={css.titleButton}
              title={title}
              disabled={isDeleted}
              onClick={() => {
                if (!isDeleted) setRenaming(true);
              }}
            >
              {title}
            </button>
          )}

          <Menu
            open={versionMenuOpen}
            onClose={() => setVersionMenuOpen(false)}
            items={versionItems}
            selectedId={String(activeVersion)}
            align="start"
            portal
            compact
            onSelect={(id) => {
              const next = Number.parseInt(id, 10);
              if (Number.isInteger(next) && next >= 1) onSelectVersion(next);
            }}
            anchor={
              <Button
                variant="ghost"
                size="sm"
                className={css.versionTrigger}
                aria-label={t("version.menuLabel")}
                onClick={() => setVersionMenuOpen((prev) => !prev)}
              >
                <span>{t("version.label", { version: activeVersion })}</span>
                <UiIcon icon={ArrowDown01Icon} size={12} />
              </Button>
            }
          />
        </div>

        {!isNarrow && (
          <div className={css.center}>
            <SegmentedControl
              id="artifact-viewer-mode"
              label={t("mode.aria")}
              value={mode}
              options={modeOptions}
              onChange={onModeChange}
              className={css.modeControl}
            />
          </div>
        )}

        <div className={css.right}>
          {!isNarrow && showOutlineToggle && (
            <Tooltip label={t("action.outline")} side="bottom">
              <Button
                variant={outlineOpen ? "tinted" : "ghost"}
                size="sm"
                aria-label={t("action.outline")}
                aria-pressed={outlineOpen}
                icon={<UiIcon icon={LeftToRightListBulletIcon} size={15} />}
                onClick={onToggleOutline}
              />
            </Tooltip>
          )}

          {!isNarrow && (
            <Tooltip label={t("action.history")} side="bottom">
              <Button
                variant={historyOpen ? "tinted" : "ghost"}
                size="sm"
                aria-label={t("action.history")}
                aria-pressed={historyOpen}
                icon={<UiIcon icon={Clock02Icon} size={15} />}
                onClick={onToggleHistory}
              />
            </Tooltip>
          )}

          {!isNarrow && (
            <Menu
              open={exportMenuOpen}
              onClose={() => setExportMenuOpen(false)}
              items={exportItems}
              align="end"
              portal
              compact
              onSelect={(id) => {
                if (id === "export-md") onExportMarkdown();
                else if (id === "copy-md") onCopyMarkdown();
                else if (id === "export-html") onExportHtml();
              }}
              anchor={
                <Tooltip label={t("action.export")} side="bottom">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t("action.export")}
                    icon={<UiIcon icon={Download01Icon} size={15} />}
                    onClick={() => setExportMenuOpen((prev) => !prev)}
                  />
                </Tooltip>
              }
            />
          )}

          {moreItems.length > 0 && (
            <Menu
              open={moreMenuOpen}
              onClose={() => setMoreMenuOpen(false)}
              items={moreItems}
              align="end"
              portal
              compact
              onSelect={(id) => {
                if (id === "rename") setRenaming(true);
                else if (id === "delete") onDelete();
                else if (id === "outline") onToggleOutline();
                else if (id === "history") onToggleHistory();
                else if (id === "export-md") onExportMarkdown();
                else if (id === "copy-md") onCopyMarkdown();
                else if (id === "export-html") onExportHtml();
              }}
              anchor={
                <Tooltip label={t("action.more")} side="bottom">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t("action.more")}
                    icon={<UiIcon icon={MoreHorizontalIcon} size={15} />}
                    onClick={() => setMoreMenuOpen((prev) => !prev)}
                  />
                </Tooltip>
              }
            />
          )}
        </div>
      </header>

      {isNarrow && (
        <div className={css.narrowModeRow}>
          <SegmentedControl
            id="artifact-viewer-mode-narrow"
            label={t("mode.aria")}
            value={mode}
            options={modeOptions}
            onChange={onModeChange}
          />
        </div>
      )}
    </>
  );
}
