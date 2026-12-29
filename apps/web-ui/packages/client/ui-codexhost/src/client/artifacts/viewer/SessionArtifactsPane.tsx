/** Right-sidebar session artifacts list pane shown when no specific artifact is selected. */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Comment01Icon,
  Layers01Icon,
  Share01Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  SearchField,
  Skeleton,
  SlidingTabs,
  UiIcon,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  artifactFormatExtensionBadge,
  artifactKindIcon,
  formatArtifactRelativeTime,
} from "../artifact-format.ts";
import kindCss from "../artifact-kind.module.css";
import { sanitizeWebExcerpt, stripDuplicateTitlePrefix } from "../library/ArtifactMiniPaper.tsx";
import type { ArtifactsTranslate } from "../locales.ts";
import { filterArtifactsByQuery, type SessionArtifactsScope } from "../session-binding.ts";
import { useSessionArtifacts } from "../use-session-artifacts.ts";
import css from "./SessionArtifactsPane.module.css";

const SEARCH_VISIBLE_THRESHOLD = 8;

export interface SessionArtifactsPaneProps {
  readonly sessionId: string;
  readonly projectPath?: string | undefined;
  readonly onSelectArtifact: (item: ArtifactSummary) => void;
  readonly onOpenLibrary: () => void;
  readonly t: ArtifactsTranslate;
}

export function SessionArtifactsPane({
  sessionId,
  projectPath,
  onSelectArtifact,
  onOpenLibrary,
  t,
}: SessionArtifactsPaneProps): ReactNode {
  const [scope, setScope] = useState<SessionArtifactsScope>("session");
  const [query, setQuery] = useState("");

  const hasProject = Boolean(projectPath?.trim());

  useEffect(() => {
    if (!hasProject && scope === "project") {
      setScope("session");
    }
  }, [hasProject, scope]);

  useEffect(() => {
    setQuery("");
  }, [scope, sessionId]);

  const scopeOptions = useMemo<readonly SlidingTabOption<SessionArtifactsScope>[]>(() => {
    const opts: SlidingTabOption<SessionArtifactsScope>[] = [
      { value: "session", label: t("pane.scopeSession") },
    ];
    if (hasProject) {
      opts.push({ value: "project", label: t("pane.scopeProject") });
    }
    opts.push({ value: "all", label: t("pane.scopeAll") });
    return opts;
  }, [hasProject, t]);

  const { items, loading } = useSessionArtifacts({
    scope,
    sessionId,
    projectPath,
    enabled: true,
  });

  const showSearch = items.length >= SEARCH_VISIBLE_THRESHOLD;
  const filteredItems = useMemo(
    () => (showSearch ? filterArtifactsByQuery(items, query) : items),
    [items, query, showSearch],
  );

  const emptyTitle =
    query.trim().length > 0
      ? t("library.noMatch")
      : scope === "session"
        ? t("pane.emptySession")
        : scope === "project"
          ? t("pane.emptyProject")
          : t("pane.emptyAll");

  const emptyHint =
    query.trim().length > 0
      ? t("library.noMatchHint")
      : scope === "session"
        ? t("pane.emptySessionHint")
        : scope === "project"
          ? t("pane.emptyProjectHint")
          : t("pane.emptyAllHint");

  return (
    <div className={css.root} data-session-artifacts-pane="" data-scope={scope}>
      <header className={css.header}>
        <SlidingTabs
          variant="tray"
          size="sm"
          kind="tabs"
          aria-label={t("pane.scopeAria")}
          value={scope}
          options={scopeOptions}
          onChange={setScope}
          className={css.scopeTabs}
        />
        {!loading && (
          <span className={css.countBadge} data-pane-artifacts-count={String(filteredItems.length)}>
            {String(filteredItems.length)}
          </span>
        )}
      </header>

      {showSearch && (
        <div className={css.searchRow}>
          <SearchField
            className={css.searchField}
            value={query}
            onChange={setQuery}
            onClear={() => setQuery("")}
            placeholder={t("pane.filterPlaceholder")}
            clearLabel={t("library.searchClear")}
            aria-label={t("pane.filterPlaceholder")}
          />
        </div>
      )}

      <div className={css.body}>
        {loading ? (
          <div className={css.loadingList}>
            <Skeleton height={62} className={css.skeletonRow} />
            <Skeleton height={62} className={css.skeletonRow} />
            <Skeleton height={62} className={css.skeletonRow} />
          </div>
        ) : filteredItems.length === 0 ? (
          <div className={css.emptyBox}>
            <span className={css.emptyIcon} aria-hidden="true">
              <UiIcon icon={Layers01Icon} size={18} />
            </span>
            <p className={css.emptyTitle}>{emptyTitle}</p>
            <p className={css.emptyHint}>{emptyHint}</p>
          </div>
        ) : (
          <div className={css.list} role="list">
            {filteredItems.map((item) => {
              const kindLabel = t(`kind.${item.kind}`);
              const formatBadge = artifactFormatExtensionBadge(item.entryPath);
              const timeText = formatArtifactRelativeTime(item.updatedAt, t);
              const rawExcerpt =
                item.kind === "web" ? sanitizeWebExcerpt(item.excerpt) : item.excerpt;
              const cleanExcerpt = stripDuplicateTitlePrefix(rawExcerpt, item.title);
              const activeShareCount = (item.shares ?? []).length;
              const sentCommentCount = item.sentCommentCount ?? 0;

              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className={css.row}
                  data-pane-artifact-item={item.id}
                  onClick={() => onSelectArtifact(item)}
                >
                  <span className={css.rowIcon} data-kind={item.kind} aria-hidden="true">
                    {artifactKindIcon(item.kind, 15)}
                  </span>
                  <span className={css.rowMain}>
                    <span className={css.rowTitle} title={item.title}>
                      {item.title}
                    </span>
                    <span className={css.rowMeta}>
                      <span className={css.rowKind}>{kindLabel}</span>
                      {formatBadge !== null && (
                        <span
                          className={kindCss.formatBadge}
                          data-artifact-format-badge={formatBadge}
                        >
                          {formatBadge}
                        </span>
                      )}
                      <span className={css.metaSep} aria-hidden="true">
                        ·
                      </span>
                      <span className={css.rowVersion}>
                        {t("version.label", { version: item.headVersion })}
                      </span>
                      {timeText.length > 0 && (
                        <>
                          <span className={css.metaSep} aria-hidden="true">
                            ·
                          </span>
                          <span className={css.rowTime}>{timeText}</span>
                        </>
                      )}
                      {(activeShareCount > 0 || sentCommentCount > 0) && (
                        <span className={css.rowBadges}>
                          {activeShareCount > 0 && (
                            <span className={css.statusBadge} title={t("share.title")}>
                              <UiIcon icon={Share01Icon} size={10} />
                            </span>
                          )}
                          {sentCommentCount > 0 && (
                            <span className={css.commentBadge} title={t("annotations.title")}>
                              <UiIcon icon={Comment01Icon} size={10} />
                              <span>{sentCommentCount}</span>
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                    {cleanExcerpt.length > 0 && (
                      <span className={css.rowExcerpt} title={cleanExcerpt}>
                        {cleanExcerpt}
                      </span>
                    )}
                  </span>
                  <span className={css.rowChevron} aria-hidden="true">
                    <UiIcon icon={ArrowRight01Icon} size={14} />
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <footer className={css.footer}>
        <Button variant="ghost" size="sm" className={css.libraryBtn} onClick={onOpenLibrary}>
          <span>{t("session.openLibrary")}</span>
          <UiIcon icon={ArrowUpRight01Icon} size={13} />
        </Button>
      </footer>
    </div>
  );
}
