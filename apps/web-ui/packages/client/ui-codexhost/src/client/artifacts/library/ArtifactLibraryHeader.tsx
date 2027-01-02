/** Minimalist top bar and dual-sided perspective/kind filter strip for the Artifacts library. */
import { memo, useMemo, type ReactNode } from "react";
import clsx from "clsx";
import {
  AltArrowLeftIcon,
  CheckSquareIcon,
  FolderWithFilesIcon,
  Grid2x2Icon,
  ListUnorderedIcon,
  SettingsIcon,
  TrashBinTrashIcon,
} from "@solar-icons/react/linear";
import { Button, SearchField, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { PanelCloseButton } from "../../PanelCloseButton.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import type { LibraryGroupBy } from "../session-binding.ts";
import { ArtifactCreatePopover } from "./ArtifactCreatePopover.tsx";
import { ArtifactLibraryFilterPopover } from "./ArtifactLibraryFilterPopover.tsx";
import { ArtifactRollingNumber } from "./ArtifactRollingNumber.tsx";
import type {
  ArtifactLibraryFilters,
  LibraryLayoutMode,
  LibraryProjectOption,
} from "./library-filters.ts";
import type { LibraryKindTab, LibraryTab } from "./use-artifacts-library.ts";
import css from "./ArtifactsLibraryPage.module.css";

export type LibraryViewMode = LibraryGroupBy | "book";
export type SpecificArtifactKind = Exclude<LibraryKindTab, "all">;

const KIND_PILLS: readonly SpecificArtifactKind[] = ["document", "diagram", "web", "data", "image"];

export interface ArtifactLibraryHeaderProps {
  readonly isTrash: boolean;
  readonly loading: boolean;
  readonly totalCount: number;
  readonly tab: LibraryTab;
  readonly viewMode: LibraryViewMode;
  readonly layout: LibraryLayoutMode;
  readonly query: string;
  readonly filters: ArtifactLibraryFilters;
  readonly availableProjects: readonly LibraryProjectOption[];
  readonly multiSelectMode: boolean;
  readonly createPopoverOpen: boolean;
  readonly creatingManual: boolean;
  readonly templatesDismissed: boolean;
  readonly onQueryChange: (next: string) => void;
  readonly onToggleTrash: () => void;
  readonly onBackFromTrash: () => void;
  readonly onViewModeChange: (next: LibraryViewMode) => void;
  readonly onKindToggle: (kind: SpecificArtifactKind) => void;
  readonly onFiltersChange: (next: ArtifactLibraryFilters) => void;
  readonly onToggleMultiSelect: () => void;
  readonly onLayoutChange: (next: LibraryLayoutMode) => void;
  readonly onCreatePopoverOpenChange: (open: boolean) => void;
  readonly onShowTemplates: () => void;
  readonly onCreateBlank: (kind: "document" | "diagram", customTitle?: string) => void;
  readonly onCreateDraft: (prompt: string) => void;
  readonly onOpenPolicyModal?: (() => void) | undefined;
  readonly onOpenScanModal?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly t: ArtifactsTranslate;
}

export const ArtifactLibraryHeader = memo(function ArtifactLibraryHeader({
  isTrash,
  loading,
  totalCount,
  tab,
  viewMode,
  layout,
  query,
  filters,
  availableProjects,
  multiSelectMode,
  createPopoverOpen,
  creatingManual,
  templatesDismissed,
  onQueryChange,
  onToggleTrash,
  onBackFromTrash,
  onViewModeChange,
  onKindToggle,
  onFiltersChange,
  onToggleMultiSelect,
  onLayoutChange,
  onCreatePopoverOpenChange,
  onShowTemplates,
  onCreateBlank,
  onCreateDraft,
  onOpenPolicyModal,
  onOpenScanModal,
  onClose,
  t,
}: ArtifactLibraryHeaderProps): ReactNode {
  const perspectiveOptions = useMemo<
    readonly { readonly value: LibraryViewMode; readonly label: string }[]
  >(
    () => [
      { value: "flat", label: t("library.groupByFlat") },
      { value: "project", label: t("library.groupByProject") },
      { value: "session", label: t("library.groupBySession") },
      { value: "book", label: t("library.groupByBook") },
    ],
    [t],
  );

  return (
    <>
      <header className={css.header} data-window-drag>
        <div className={css.headerTitle}>
          <h1 className={css.title}>{isTrash ? t("kind.trash") : t("library.title")}</h1>
          {!loading && totalCount > 0 && (
            <span className={css.countBadge} data-artifacts-total-count="">
              <ArtifactRollingNumber value={totalCount} />
            </span>
          )}
        </div>

        <div className={css.headerActions}>
          <SearchField
            className={css.searchField}
            value={query}
            onChange={onQueryChange}
            onClear={() => onQueryChange("")}
            placeholder={t("library.searchPlaceholder")}
            clearLabel={t("library.searchClear")}
            aria-label={t("library.searchPlaceholder")}
          />

          <ArtifactCreatePopover
            open={createPopoverOpen}
            onOpenChange={onCreatePopoverOpenChange}
            creatingManual={creatingManual}
            templatesDismissed={templatesDismissed}
            onShowTemplates={onShowTemplates}
            onCreateBlank={onCreateBlank}
            onCreateDraft={onCreateDraft}
            t={t}
          />

          {onOpenScanModal !== undefined && (
            <Tooltip label={t("scan.buttonLabel")} side="bottom" portal>
              <button
                type="button"
                className={css.iconButton}
                aria-label={t("scan.buttonLabel")}
                data-artifacts-scan-sessions=""
                onClick={onOpenScanModal}
              >
                <UiIcon icon={FolderWithFilesIcon} size={16} />
              </button>
            </Tooltip>
          )}

          {onOpenPolicyModal !== undefined && (
            <Tooltip label={t("policy.buttonLabel")} side="bottom" portal>
              <button
                type="button"
                className={css.iconButton}
                aria-label={t("policy.buttonLabel")}
                data-artifacts-agent-policy=""
                onClick={onOpenPolicyModal}
              >
                <UiIcon icon={SettingsIcon} size={16} />
              </button>
            </Tooltip>
          )}

          <Tooltip label={t("kind.trash")} side="bottom" portal>
            <button
              type="button"
              className={clsx(css.iconButton, isTrash && css.iconButtonActive)}
              aria-label={t("kind.trash")}
              aria-pressed={isTrash}
              data-artifacts-trash-toggle=""
              onClick={onToggleTrash}
            >
              <UiIcon icon={TrashBinTrashIcon} size={16} />
            </button>
          </Tooltip>

          {onClose !== undefined && (
            <PanelCloseButton label={t("action.close")} onClose={onClose} />
          )}
        </div>
      </header>

      <div className={css.toolbar}>
        <div className={css.toolbarLeft}>
          {isTrash ? (
            <Button
              size="sm"
              variant="ghost"
              className={css.backFromTrash}
              icon={<UiIcon icon={AltArrowLeftIcon} size={14} />}
              onClick={onBackFromTrash}
            >
              {t("library.backToGallery")}
            </Button>
          ) : (
            <nav className={css.filterNav} aria-label={t("library.filterAria")}>
              <div className={css.pillSegment} role="group" aria-label={t("library.groupByAria")}>
                {perspectiveOptions.map((option) => {
                  const active =
                    option.value === "flat"
                      ? viewMode === "flat" && tab === "all"
                      : viewMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      className={clsx(css.filterPill, active && css.filterPillActive)}
                      aria-pressed={active}
                      data-library-perspective={option.value}
                      onClick={() => onViewModeChange(option.value)}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>

              <span className={css.barDivider} aria-hidden="true" />

              <div className={css.pillSegment} role="group" aria-label={t("library.filterAria")}>
                {KIND_PILLS.map((kind) => {
                  const active = tab === kind;
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={clsx(css.filterPill, active && css.filterPillActive)}
                      aria-pressed={active}
                      data-library-kind={kind}
                      onClick={() => onKindToggle(kind)}
                    >
                      {t(`kind.${kind}`)}
                    </button>
                  );
                })}
              </div>
            </nav>
          )}
        </div>

        <div className={css.toolbarRight}>
          {!isTrash && (
            <>
              <ArtifactLibraryFilterPopover
                filters={filters}
                projects={availableProjects}
                onChange={onFiltersChange}
                t={t}
              />

              <Tooltip label={t("library.multiSelect")} side="bottom" portal>
                <button
                  type="button"
                  className={clsx(css.iconButton, multiSelectMode && css.iconButtonActive)}
                  aria-label={t("library.multiSelect")}
                  aria-pressed={multiSelectMode}
                  data-artifacts-multiselect-toggle=""
                  onClick={onToggleMultiSelect}
                >
                  <UiIcon icon={CheckSquareIcon} size={15} />
                </button>
              </Tooltip>

              <span className={css.barDivider} aria-hidden="true" />
            </>
          )}

          <div
            className={css.layoutGroup}
            role="group"
            aria-label={t("library.layoutAria")}
            data-artifacts-layout-switcher=""
          >
            <Tooltip label={t("library.layoutGrid")} side="bottom" portal>
              <button
                type="button"
                className={clsx(css.iconButton, layout === "grid" && css.iconButtonActive)}
                aria-label={t("library.layoutGrid")}
                aria-pressed={layout === "grid"}
                data-library-layout="grid"
                onClick={() => onLayoutChange("grid")}
              >
                <UiIcon icon={Grid2x2Icon} size={15} />
              </button>
            </Tooltip>
            <Tooltip label={t("library.layoutList")} side="bottom" portal>
              <button
                type="button"
                className={clsx(css.iconButton, layout === "list" && css.iconButtonActive)}
                aria-label={t("library.layoutList")}
                aria-pressed={layout === "list"}
                data-library-layout="list"
                onClick={() => onLayoutChange("list")}
              >
                <UiIcon icon={ListUnorderedIcon} size={15} />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
    </>
  );
});
