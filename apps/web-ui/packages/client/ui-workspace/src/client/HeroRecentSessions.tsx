/**
 * Compact "Continue where you left off" resume strip rendered below the
 * blank-session Hero composer. Reuses the existing Session and Workspace
 * client stores (no additional backend requests) and renders nothing when no
 * historical top-level Sessions exist.
 */
import { useMemo } from "react";
import { relativeTime } from "@deepseek-ai/dsh-client-ui-primitives";
import type { HeroRecentSessionsProps } from "./contract/slots.ts";
import { selectHeroRecentSessions } from "./hero-recent-sessions.ts";
import { useRelativeTimeText } from "./rows/relative-time-clock.ts";
import css from "./HeroRecentSessions.module.css";

function HeroRelativeTime({
  updatedAt,
  t,
}: {
  updatedAt: number;
  t: HeroRecentSessionsProps["t"];
}) {
  const label = useRelativeTimeText((now) => {
    const { unit, n } = relativeTime(updatedAt, now);
    return unit === "now" ? t("time.now") : t("time.ago", { t: t(`time.${unit}`, { n }) });
  });
  return <span className={css.time}>{label}</span>;
}

/**
 * Render up to 3 recent historical Sessions below the Hero composer.
 * Returns `null` when there are no eligible historical Sessions.
 */
export function HeroRecentSessions(props: HeroRecentSessionsProps) {
  const enabled = props.useHeroRecentPreferences(
    (snapshot) => snapshot.value?.showHeroRecentSessions ?? true,
  );
  return enabled ? <HeroRecentSessionsList {...props} /> : null;
}

function HeroRecentSessionsList({
  useSessions,
  useWorkspaces,
  openSession,
  renderSlot,
  t,
}: HeroRecentSessionsProps) {
  const list = useSessions((snapshot) => snapshot);
  const workspaces = useWorkspaces((snapshot) => snapshot);
  const defaultWorkspaceName = t("workspace.defaultName");

  const items = useMemo(
    () =>
      selectHeroRecentSessions(
        list,
        workspaces.items,
        workspaces.archivedSessionIds,
        defaultWorkspaceName,
      ),
    [list, workspaces.items, workspaces.archivedSessionIds, defaultWorkspaceName],
  );

  if (items.length === 0) return null;

  return (
    <section className={css.section} aria-label={t("heroRecent.heading")}>
      <div className={css.inner}>
        <h2 className={css.heading}>{t("heroRecent.heading")}</h2>
        <ul className={css.list}>
          {items.map((item) => {
            const label = item.title || t("session.untitled");
            return (
              <li key={item.id} className={css.item}>
                <button
                  type="button"
                  className={css.row}
                  data-hero-recent-session={item.id}
                  onClick={() => {
                    openSession(item.id);
                  }}
                >
                  <span className={css.icon} aria-hidden="true">
                    {renderSlot("workspace.hero.recent.identity", { sessionId: item.id })}
                  </span>
                  <span className={css.title}>{label}</span>
                  <span className={css.meta}>
                    {item.projectName !== undefined && (
                      <span className={css.project}>{item.projectName}</span>
                    )}
                    <HeroRelativeTime updatedAt={item.updatedAt} t={t} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
