/** Compact icon-triggered filter popover (Project + Status) for the Artifacts library toolbar. */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { FilterHorizontalIcon } from "@hugeicons/core-free-icons";
import {
  Checkbox,
  MenuSurface,
  Tooltip,
  UiIcon,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePortalContainer,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import {
  countActiveLibraryFilters,
  EMPTY_LIBRARY_FILTERS,
  type ArtifactLibraryFilters,
  type LibraryProjectOption,
} from "./library-filters.ts";
import css from "./ArtifactLibraryFilterPopover.module.css";

const POPOVER_EXIT_MS = 140;

export interface ArtifactLibraryFilterPopoverProps {
  readonly filters: ArtifactLibraryFilters;
  readonly projects: readonly LibraryProjectOption[];
  readonly onChange: (next: ArtifactLibraryFilters) => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactLibraryFilterPopover({
  filters,
  projects,
  onChange,
  t,
}: ArtifactLibraryFilterPopoverProps): ReactNode {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const portalContainer = usePortalContainer();
  const presence = usePresenceExit(open, POPOVER_EXIT_MS);

  const position = useAnchoredPosition({
    open: presence.mounted,
    anchorRef,
    panelRef,
    side: "bottom",
    align: "end",
    gap: 6,
    margin: 12,
  });

  useDismissOnOutsidePointer(anchorRef, open, setOpen, panelRef);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  const activeCount = countActiveLibraryFilters(filters);

  const toggleProject = (projectPath: string, checked: boolean): void => {
    const nextProjects = checked
      ? filters.projects.includes(projectPath)
        ? filters.projects
        : [...filters.projects, projectPath]
      : filters.projects.filter((entry) => entry !== projectPath);
    onChange({ ...filters, projects: nextProjects });
  };

  const popoverStyle: CSSProperties =
    position !== null ? position : { visibility: "hidden", left: 0, top: 0 };

  return (
    <>
      <Tooltip label={t("library.filterButton")} side="bottom" portal>
        <button
          ref={anchorRef}
          type="button"
          className={clsx(css.trigger, activeCount > 0 && css.triggerActive)}
          aria-label={t("library.filterButton")}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-artifacts-filter-trigger=""
          onClick={() => setOpen((prev) => !prev)}
        >
          <UiIcon icon={FilterHorizontalIcon} size={15} />
          {activeCount > 0 && (
            <span className={css.activeBadge} aria-label={String(activeCount)}>
              {activeCount}
            </span>
          )}
        </button>
      </Tooltip>

      {presence.mounted &&
        createPortal(
          <MenuSurface
            ref={panelRef}
            role="dialog"
            aria-label={t("library.filterButton")}
            material="solid"
            animateSide="bottom"
            animateAlign="end"
            leaving={presence.leaving}
            className={css.popover}
            style={popoverStyle}
            data-artifacts-filter-popover=""
          >
            <div className={css.popoverHeader}>
              <span className={css.popoverTitle}>{t("library.filterButton")}</span>
              <button
                type="button"
                className={css.clearButton}
                disabled={activeCount === 0}
                onClick={() => onChange(EMPTY_LIBRARY_FILTERS)}
              >
                {t("library.filterClearAll")}
              </button>
            </div>

            <div className={css.group}>
              <div className={css.groupHeader}>
                <span className={css.groupTitle}>{t("library.filterProject")}</span>
                <span className={css.groupCount}>{projects.length}</span>
              </div>
              {projects.length === 0 ? (
                <p className={css.emptyProjectHint}>{t("library.filterAllProjects")}</p>
              ) : (
                <div className={css.optionList}>
                  {projects.map((project) => (
                    <div key={project.path} className={css.optionRow}>
                      <Checkbox
                        size="sm"
                        truncate
                        checked={filters.projects.includes(project.path)}
                        label={project.label}
                        title={project.path}
                        className={css.optionCheckbox}
                        onChange={(checked) => toggleProject(project.path, checked)}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className={css.group}>
              <div className={css.groupHeader}>
                <span className={css.groupTitle}>{t("library.filterStatus")}</span>
                <span className={css.groupCount}>2</span>
              </div>
              <div className={css.optionList}>
                <div className={css.optionRow}>
                  <Checkbox
                    size="sm"
                    checked={filters.hasComments}
                    label={t("library.filterHasComments")}
                    className={css.optionCheckbox}
                    onChange={(checked) => onChange({ ...filters, hasComments: checked })}
                  />
                </div>
                <div className={css.optionRow}>
                  <Checkbox
                    size="sm"
                    checked={filters.hasShares}
                    label={t("library.filterHasShares")}
                    className={css.optionCheckbox}
                    onChange={(checked) => onChange({ ...filters, hasShares: checked })}
                  />
                </div>
              </div>
            </div>
          </MenuSurface>,
          portalContainer,
        )}
    </>
  );
}
