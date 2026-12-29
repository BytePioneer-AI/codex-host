/** Lightweight three-segment viewer bar with Artifact Switcher, Share, Annotations, History, and kind-aware Export. */
import { useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight02Icon,
  ArrowUpRight01Icon,
  Comment01Icon,
  Download01Icon,
  GitCompareIcon,
  LeftToRightListBulletIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
  Share01Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import type {
  ArtifactKind,
  ArtifactSummary,
  ArtifactVersionSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Menu,
  SlidingTabs,
  Tooltip,
  UiIcon,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactBarTitle } from "./ArtifactBarTitle.tsx";
import { classifyDocumentEntry } from "./artifact-binary-reader.ts";
import { extractProjectName } from "./document-editorial.ts";
import {
  buildExportMenuItems,
  buildOverflowMenuItems,
  buildVersionMenuItems,
} from "./viewer-bar-menus.ts";
import css from "./ArtifactViewerBar.module.css";

export type ViewerLayoutTier = "wide" | "medium" | "narrow";

export interface ArtifactViewerBarProps {
  readonly artifactId: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly entryPath: string;
  readonly projectPath?: string | null | undefined;
  readonly activeVersion: number;
  readonly headVersion: number;
  readonly compareFromVersion: number;
  readonly compareToVersion: number;
  readonly versions: readonly ArtifactVersionSummary[];
  readonly switcherItems?: readonly ArtifactSummary[] | undefined;
  readonly mode: ArtifactViewerMode;
  readonly layoutTier: ViewerLayoutTier;
  readonly surface: "sidebar" | "main" | "sheet";
  readonly disableWindowDrag?: boolean | undefined;
  readonly isDeleted: boolean;
  readonly canEdit: boolean;
  readonly showEditTab?: boolean | undefined;
  readonly canCompare?: boolean | undefined;
  readonly showOutlineToggle: boolean;
  readonly outlineOpen: boolean;
  readonly historyOpen: boolean;
  readonly commentsOpen: boolean;
  readonly commentsCount: number;
  readonly shareOpen: boolean;
  readonly exporting: boolean;
  readonly canOpenLocal?: boolean | undefined;
  readonly showBindWorkspace?: boolean | undefined;
  readonly leadingSlot?: ReactNode | undefined;
  readonly showBack?: boolean | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly originSessionTitle?: string | undefined;
  readonly onOpenOriginSession?: (() => void) | undefined;
  readonly onSwitchArtifact?: ((artifactId: string) => void) | undefined;
  readonly onModeChange: (mode: ArtifactViewerMode) => void;
  readonly onSelectVersion: (version: number) => void;
  readonly onChangeCompareVersions: (from: number, to: number) => void;
  readonly onRename: (nextTitle: string) => Promise<void>;
  readonly onToggleOutline: () => void;
  readonly onToggleHistory: () => void;
  readonly onToggleComments: () => void;
  readonly onToggleShare: (anchorEl: HTMLElement | null) => void;
  readonly onBindWorkspace?: (() => void) | undefined;
  readonly onOpenLocal?: (() => void) | undefined;
  readonly onRevealLocal?: (() => void) | undefined;
  readonly onExportDocx?: (() => void) | undefined;
  readonly onExportPdf?: (() => void) | undefined;
  readonly onExportMarkdown: () => void;
  readonly onCopyMarkdown: () => void;
  readonly onExportHtml: () => void;
  readonly onExportZip: () => void;
  readonly onExportDiagramMmd: () => void;
  readonly onExportDiagramSvg: () => void;
  readonly onExportDiagramPng: () => void;
  readonly onDownloadOriginal?: (() => void) | undefined;
  readonly onDelete: () => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactViewerBar({
  artifactId,
  title,
  kind,
  entryPath,
  projectPath,
  activeVersion,
  headVersion,
  compareFromVersion,
  compareToVersion,
  versions,
  switcherItems,
  mode,
  layoutTier,
  surface,
  disableWindowDrag = false,
  isDeleted,
  canEdit,
  showEditTab,
  canCompare = true,
  showOutlineToggle,
  outlineOpen,
  historyOpen,
  commentsOpen,
  commentsCount,
  shareOpen,
  exporting,
  canOpenLocal = false,
  showBindWorkspace = false,
  leadingSlot,
  showBack,
  onBack,
  originSessionTitle,
  onOpenOriginSession,
  onSwitchArtifact,
  onModeChange,
  onSelectVersion,
  onChangeCompareVersions,
  onRename,
  onToggleOutline,
  onToggleHistory,
  onToggleComments,
  onToggleShare,
  onBindWorkspace,
  onOpenLocal,
  onRevealLocal,
  onExportDocx,
  onExportPdf,
  onExportMarkdown,
  onCopyMarkdown,
  onExportHtml,
  onExportZip,
  onExportDiagramMmd,
  onExportDiagramSvg,
  onExportDiagramPng,
  onDownloadOriginal,
  onDelete,
  t,
}: ArtifactViewerBarProps): ReactNode {
  const shareBtnWrapRef = useRef<HTMLSpanElement | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const [compareFromMenuOpen, setCompareFromMenuOpen] = useState(false);
  const [compareToMenuOpen, setCompareToMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const isNarrow = layoutTier === "narrow";
  const isCompact = surface === "sidebar";
  const showWordButtons = surface === "main" && layoutTier === "wide";
  const iconOnlyModes = isCompact && !isNarrow;

  const isMarkdownEditTab =
    showEditTab ?? (kind === "document" && classifyDocumentEntry(entryPath) === "markdown");
  const compareDisabled = !canCompare || (headVersion < 2 && versions.length < 2);

  const modeOptions = useMemo<readonly SlidingTabOption<ArtifactViewerMode>[]>(() => {
    const readOption: SlidingTabOption<ArtifactViewerMode> = iconOnlyModes
      ? {
          value: "read",
          icon: <UiIcon icon={ViewIcon} size={14} />,
          title: t("mode.read"),
          ariaLabel: t("mode.read"),
        }
      : {
          value: "read",
          label: t("mode.read"),
          ...(showWordButtons ? { icon: <UiIcon icon={ViewIcon} size={13} /> } : {}),
        };
    const compareOption: SlidingTabOption<ArtifactViewerMode> = iconOnlyModes
      ? {
          value: "compare",
          icon: <UiIcon icon={GitCompareIcon} size={14} />,
          title: t("mode.compare"),
          ariaLabel: t("mode.compare"),
          disabled: compareDisabled,
        }
      : {
          value: "compare",
          label: t("mode.compare"),
          ...(showWordButtons ? { icon: <UiIcon icon={GitCompareIcon} size={13} /> } : {}),
          disabled: compareDisabled,
        };
    const base: SlidingTabOption<ArtifactViewerMode>[] = [readOption];
    if (canCompare) {
      base.push(compareOption);
    }
    if (isMarkdownEditTab) {
      base.push(
        iconOnlyModes
          ? {
              value: "edit",
              icon: <UiIcon icon={PencilEdit01Icon} size={14} />,
              title: t("mode.edit"),
              ariaLabel: t("mode.edit"),
              disabled: !canEdit || isDeleted,
            }
          : {
              value: "edit",
              label: t("mode.edit"),
              ...(showWordButtons ? { icon: <UiIcon icon={PencilEdit01Icon} size={13} /> } : {}),
              disabled: !canEdit || isDeleted,
            },
      );
    }
    return base;
  }, [
    canCompare,
    canEdit,
    compareDisabled,
    iconOnlyModes,
    isDeleted,
    isMarkdownEditTab,
    showWordButtons,
    t,
  ]);

  const versionItems = useMemo(
    () => buildVersionMenuItems(versions, headVersion, t, { includeHistoryAction: true }),
    [headVersion, t, versions],
  );
  const compareVersionItems = useMemo(
    () => buildVersionMenuItems(versions, headVersion, t, { includeHistoryAction: false }),
    [headVersion, t, versions],
  );
  const projectName = useMemo(() => extractProjectName(projectPath), [projectPath]);
  const exportItems = useMemo(
    () =>
      buildExportMenuItems(kind, entryPath, exporting, t, {
        showBindWorkspace: showBindWorkspace && !isDeleted && onBindWorkspace !== undefined,
        projectName,
        canOpenLocal: canOpenLocal && onOpenLocal !== undefined,
      }),
    [
      canOpenLocal,
      entryPath,
      exporting,
      isDeleted,
      kind,
      onBindWorkspace,
      onOpenLocal,
      projectName,
      showBindWorkspace,
      t,
    ],
  );

  const moreItems = useMemo(
    () =>
      buildOverflowMenuItems({
        isNarrow,
        isDeleted,
        showOutlineToggle,
        canOpenOriginSession: onOpenOriginSession !== undefined,
        commentsCount,
        exportItems,
        t,
      }),
    [commentsCount, exportItems, isDeleted, isNarrow, onOpenOriginSession, showOutlineToggle, t],
  );

  const handleExportSelect = (id: string): void => {
    if (id === "open-local") onOpenLocal?.();
    else if (id === "reveal-local") onRevealLocal?.();
    else if (id === "export-docx") onExportDocx?.();
    else if (id === "export-pdf") onExportPdf?.();
    else if (id === "export-md") onExportMarkdown();
    else if (id === "copy-md") onCopyMarkdown();
    else if (id === "export-html") onExportHtml();
    else if (id === "export-zip") onExportZip();
    else if (id === "export-mmd") onExportDiagramMmd();
    else if (id === "export-svg") onExportDiagramSvg();
    else if (id === "export-png") onExportDiagramPng();
    else if (id === "download-original") onDownloadOriginal?.();
    else if (id === "bind-workspace") onBindWorkspace?.();
  };

  const backLabel = surface === "sidebar" ? t("session.backToList") : t("library.backToGallery");
  const originSessionTooltip =
    originSessionTitle && originSessionTitle.length > 0
      ? t("action.goToOriginSessionTooltip", { title: originSessionTitle })
      : t("action.goToOriginSession");
  return (
    <>
      <header
        className={clsx(
          css.bar,
          isCompact && !isNarrow && css.barCompact,
          isNarrow && css.barNarrow,
          surface === "main" && css.barMain,
        )}
        data-artifact-viewer-bar=""
        data-window-drag={(surface === "main" && !disableWindowDrag) || undefined}
      >
        <div className={css.left}>
          {leadingSlot}
          {showBack && onBack !== undefined && (
            <Tooltip label={backLabel} side="bottom">
              <Button
                variant="ghost"
                size="sm"
                className={clsx(css.barButton, css.iconButton)}
                aria-label={backLabel}
                icon={<UiIcon icon={ArrowLeft01Icon} size={15} />}
                onClick={onBack}
              />
            </Tooltip>
          )}

          {!isNarrow && showOutlineToggle && (
            <Tooltip label={t("action.outline")} side="bottom">
              <Button
                variant={outlineOpen ? "tinted" : "ghost"}
                size="sm"
                className={clsx(css.barButton, css.iconButton)}
                aria-label={t("action.outline")}
                aria-pressed={outlineOpen}
                icon={<UiIcon icon={LeftToRightListBulletIcon} size={15} />}
                onClick={onToggleOutline}
              />
            </Tooltip>
          )}

          <ArtifactBarTitle
            artifactId={artifactId}
            title={title}
            kind={kind}
            entryPath={entryPath}
            surface={surface}
            isDeleted={isDeleted}
            renaming={renaming}
            switcherItems={switcherItems}
            onSwitchArtifact={onSwitchArtifact}
            onStartRename={() => setRenaming(true)}
            onCancelRename={() => setRenaming(false)}
            onCommitRename={async (nextTitle) => {
              setRenaming(false);
              await onRename(nextTitle);
            }}
            t={t}
          />

          {mode === "compare" ? (
            <div className={css.comparePair} data-artifact-compare-version-pair="">
              <Menu
                open={compareFromMenuOpen}
                onClose={() => setCompareFromMenuOpen(false)}
                items={compareVersionItems}
                selectedId={String(compareFromVersion)}
                align="start"
                portal
                dense
                onSelect={(id) => {
                  const nextFrom = Number.parseInt(id, 10);
                  if (!Number.isInteger(nextFrom) || nextFrom < 1) return;
                  if (nextFrom === compareToVersion) {
                    onChangeCompareVersions(nextFrom, compareFromVersion);
                  } else {
                    onChangeCompareVersions(nextFrom, compareToVersion);
                  }
                }}
                anchor={
                  <Button
                    variant="ghost"
                    size="sm"
                    className={clsx(css.barButton, css.versionTrigger)}
                    aria-label={t("compare.selectFrom")}
                    data-compare-version-trigger="from"
                    onClick={() => setCompareFromMenuOpen((prev) => !prev)}
                  >
                    <span>{t("version.label", { version: compareFromVersion })}</span>
                    <UiIcon icon={ArrowDown01Icon} size={11} />
                  </Button>
                }
              />
              <span className={css.compareArrow} aria-hidden="true">
                <UiIcon icon={ArrowRight02Icon} size={12} />
              </span>
              <Menu
                open={compareToMenuOpen}
                onClose={() => setCompareToMenuOpen(false)}
                items={compareVersionItems}
                selectedId={String(compareToVersion)}
                align="start"
                portal
                dense
                onSelect={(id) => {
                  const nextTo = Number.parseInt(id, 10);
                  if (!Number.isInteger(nextTo) || nextTo < 1) return;
                  if (nextTo === compareFromVersion) {
                    onChangeCompareVersions(compareToVersion, nextTo);
                  } else {
                    onChangeCompareVersions(compareFromVersion, nextTo);
                  }
                }}
                anchor={
                  <Button
                    variant="ghost"
                    size="sm"
                    className={clsx(css.barButton, css.versionTrigger, css.versionTriggerTarget)}
                    aria-label={t("compare.selectTo")}
                    data-compare-version-trigger="to"
                    onClick={() => setCompareToMenuOpen((prev) => !prev)}
                  >
                    <span>{t("version.label", { version: compareToVersion })}</span>
                    <UiIcon icon={ArrowDown01Icon} size={11} />
                  </Button>
                }
              />
            </div>
          ) : (
            <Menu
              open={versionMenuOpen}
              onClose={() => setVersionMenuOpen(false)}
              items={versionItems}
              selectedId={String(activeVersion)}
              align="start"
              portal
              dense
              onSelect={(id) => {
                if (id === "open-history") {
                  onToggleHistory();
                  return;
                }
                const next = Number.parseInt(id, 10);
                if (Number.isInteger(next) && next >= 1) onSelectVersion(next);
              }}
              anchor={
                <Button
                  variant={historyOpen ? "tinted" : "ghost"}
                  size="sm"
                  className={clsx(
                    css.barButton,
                    css.versionTrigger,
                    historyOpen && css.versionTriggerTarget,
                  )}
                  aria-label={t("version.menuLabel")}
                  onClick={() => setVersionMenuOpen((prev) => !prev)}
                >
                  <span>{t("version.label", { version: activeVersion })}</span>
                  <UiIcon icon={ArrowDown01Icon} size={11} />
                </Button>
              }
            />
          )}
        </div>

        {!isNarrow && (
          <div className={css.center}>
            <SlidingTabs
              variant="tray"
              size="sm"
              kind="tabs"
              aria-label={t("mode.aria")}
              value={mode}
              options={modeOptions}
              onChange={onModeChange}
              className={css.modeControl}
            />
          </div>
        )}

        <div className={css.right}>
          {!isNarrow && onOpenOriginSession !== undefined && (
            <Tooltip label={originSessionTooltip} side="bottom">
              <Button
                variant="ghost"
                size="sm"
                className={clsx(css.barButton, !showWordButtons && css.iconButton)}
                aria-label={originSessionTooltip}
                data-artifact-open-origin-session=""
                icon={<UiIcon icon={ArrowUpRight01Icon} size={14} />}
                onClick={onOpenOriginSession}
              >
                {showWordButtons ? t("action.goToOriginSession") : undefined}
              </Button>
            </Tooltip>
          )}
          {!isNarrow && (
            <Tooltip label={t("annotations.title")} side="bottom">
              <Button
                variant={commentsOpen ? "tinted" : "ghost"}
                size="sm"
                className={clsx(
                  css.barButton,
                  !showWordButtons && commentsCount === 0 && css.iconButton,
                )}
                aria-label={t("annotations.title")}
                aria-pressed={commentsOpen}
                icon={<UiIcon icon={Comment01Icon} size={14} />}
                onClick={onToggleComments}
              >
                {commentsCount > 0 ? (
                  <span className={css.commentCount}>{commentsCount}</span>
                ) : showWordButtons ? (
                  t("annotations.title")
                ) : undefined}
              </Button>
            </Tooltip>
          )}

          {!isNarrow && !isDeleted && (
            <span ref={shareBtnWrapRef}>
              <Tooltip label={t("share.button")} side="bottom">
                <Button
                  variant={shareOpen ? "tinted" : "ghost"}
                  size="sm"
                  className={clsx(css.barButton, !showWordButtons && css.iconButton)}
                  aria-label={t("share.button")}
                  aria-expanded={shareOpen}
                  icon={<UiIcon icon={Share01Icon} size={14} />}
                  onClick={() => onToggleShare(shareBtnWrapRef.current)}
                >
                  {showWordButtons ? t("share.button") : undefined}
                </Button>
              </Tooltip>
            </span>
          )}

          {!isNarrow && (
            <Menu
              open={exportMenuOpen}
              onClose={() => setExportMenuOpen(false)}
              items={exportItems}
              align="end"
              portal
              dense
              onSelect={handleExportSelect}
              anchor={
                <Tooltip label={t("action.export")} side="bottom">
                  <Button
                    variant="ghost"
                    size="sm"
                    className={clsx(css.barButton, !showWordButtons && css.iconButton)}
                    aria-label={t("action.export")}
                    icon={<UiIcon icon={Download01Icon} size={14} />}
                    onClick={() => setExportMenuOpen((prev) => !prev)}
                  >
                    {showWordButtons ? t("action.export") : undefined}
                  </Button>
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
              dense
              onSelect={(id) => {
                if (id === "open-origin-session") onOpenOriginSession?.();
                else if (id === "rename") setRenaming(true);
                else if (id === "delete") onDelete();
                else if (id === "outline") onToggleOutline();
                else if (id === "history") onToggleHistory();
                else if (id === "comments") onToggleComments();
                else if (id === "share") onToggleShare(shareBtnWrapRef.current);
                else handleExportSelect(id);
              }}
              anchor={
                <Tooltip label={t("action.more")} side="bottom">
                  <Button
                    variant="ghost"
                    size="sm"
                    className={clsx(css.barButton, css.iconButton)}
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
          <SlidingTabs
            variant="tray"
            size="sm"
            kind="tabs"
            fullWidth
            aria-label={t("mode.aria")}
            value={mode}
            options={modeOptions}
            onChange={onModeChange}
          />
        </div>
      )}
    </>
  );
}
