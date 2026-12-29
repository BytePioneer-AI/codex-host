/** Collapsible project/session group section supporting both gallery grid and compact list layouts. */
import { memo, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  BookOpen01Icon,
  Folder01Icon,
  MessageMultiple02Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { Button, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import type { ArtifactLibraryGroup } from "../session-binding.ts";
import type { LibraryLayoutMode } from "./library-filters.ts";
import { PROJECT_BOOK_UNLINKED_KEY, normalizeBookProjectKey } from "./project-book-tree.ts";
import css from "./ArtifactsLibraryPage.module.css";

export interface ArtifactGroupSectionProps {
  readonly group: ArtifactLibraryGroup;
  readonly layout: LibraryLayoutMode;
  readonly collapsed: boolean;
  readonly onToggleCollapse: (groupKey: string) => void;
  readonly onOpenSession?: ((sessionId: string) => void) | undefined;
  readonly onOpenProjectBook?:
    ((projectKey: string, firstArtifactId: string | null) => void) | undefined;
  readonly renderItem: (item: ArtifactSummary) => ReactNode;
  readonly t: ArtifactsTranslate;
}

export const ArtifactGroupSection = memo(function ArtifactGroupSection({
  group,
  layout,
  collapsed,
  onToggleCollapse,
  onOpenSession,
  onOpenProjectBook,
  renderItem,
  t,
}: ArtifactGroupSectionProps): ReactNode {
  const toggleLabel = collapsed ? t("library.groupExpand") : t("library.groupCollapse");

  return (
    <section
      className={css.groupSection}
      data-artifact-group={group.key}
      data-artifact-group-kind={group.kind}
      data-collapsed={collapsed ? "true" : undefined}
    >
      <div className={css.groupHeader}>
        <button
          type="button"
          className={css.groupToggle}
          aria-expanded={!collapsed}
          aria-label={`${toggleLabel}: ${group.title}`}
          onClick={() => onToggleCollapse(group.key)}
        >
          <span className={clsx(css.groupChevron, collapsed && css.groupChevronCollapsed)}>
            <UiIcon icon={ArrowDown01Icon} size={13} />
          </span>
          <span className={css.groupIcon} aria-hidden="true">
            <UiIcon
              icon={group.kind === "session" ? MessageMultiple02Icon : Folder01Icon}
              size={14}
            />
          </span>
          <span
            className={clsx(
              css.groupTitle,
              (group.isDeletedSession || group.isUnlinked) && css.groupTitleMuted,
            )}
            title={group.subtitle && group.kind === "project" ? group.subtitle : group.title}
          >
            {group.title}
          </span>
          <span className={css.groupCount}>{String(group.count)}</span>
          {group.kind === "session" && group.subtitle !== undefined && (
            <>
              <span className={css.groupSep} aria-hidden="true">
                ·
              </span>
              <span className={css.groupSubtitle} title={group.subtitle}>
                {group.subtitle}
              </span>
            </>
          )}
        </button>

        {group.kind === "session" &&
          group.sessionId !== undefined &&
          onOpenSession !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              className={css.groupOpenSessionBtn}
              icon={<UiIcon icon={ArrowUpRight01Icon} size={13} />}
              onClick={() => onOpenSession(group.sessionId!)}
            >
              {t("library.openSession")}
            </Button>
          )}

        {group.kind === "project" && onOpenProjectBook !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            className={css.groupOpenBookBtn}
            icon={<UiIcon icon={BookOpen01Icon} size={13} />}
            onClick={() => {
              const targetProjectKey = group.isUnlinked
                ? PROJECT_BOOK_UNLINKED_KEY
                : normalizeBookProjectKey(group.subtitle ?? group.items[0]?.projectPath);
              onOpenProjectBook(targetProjectKey, group.items[0]?.id ?? null);
            }}
          >
            {t("library.openProjectBook")}
          </Button>
        )}
      </div>

      <div
        className={clsx(css.groupGridWrap, collapsed && css.groupGridWrapCollapsed)}
        aria-hidden={collapsed || undefined}
      >
        <div className={css.groupGridInner}>
          {layout === "list" ? (
            <div className={css.list} data-artifacts-gallery-list="">
              {group.items.map(renderItem)}
            </div>
          ) : (
            <div className={css.grid} data-artifacts-gallery-grid="">
              {group.items.map(renderItem)}
            </div>
          )}
        </div>
      </div>
    </section>
  );
});
