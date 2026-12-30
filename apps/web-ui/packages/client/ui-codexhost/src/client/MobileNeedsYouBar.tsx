/** Compact mobile-only cross-session quick jumper for background Sessions awaiting user input. */
import { useMemo, type ReactNode } from "react";
import { AltArrowRightIcon } from "@solar-icons/react/linear";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  StateDot,
  triggerMobileHapticSelection,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import css from "./MobileNeedsYouBar.module.css";

export interface PendingNeedsYouTarget {
  readonly sessionId: SessionId;
  readonly title: string;
}

export interface PendingNeedsYouSummary {
  readonly next: PendingNeedsYouTarget;
  readonly count: number;
  readonly targets: readonly PendingNeedsYouTarget[];
}

export interface MobileNeedsYouBarFace {
  readonly openSession: (sessionId: SessionId) => void;
}

/**
 * Select background Sessions (excluding the active main-view Session, blank drafts,
 * and archived Sessions) that currently have a pending user interaction, ordered
 * so repeated taps cycle cleanly through all pending Sessions.
 */
export function selectPendingNeedsYouSessions(
  sessions: SessionListState,
  statuses: SessionStatusSnapshot,
  archivedSessionIds: readonly SessionId[],
  currentSessionId: SessionId | undefined,
  untitledLabel: string,
): PendingNeedsYouSummary | undefined {
  const archived = archivedSessionIds.length > 0 ? new Set(archivedSessionIds) : undefined;
  const seen = new Set<SessionId>();
  const orderedIds: SessionId[] = [];

  for (const id of sessions.ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    orderedIds.push(id);
  }

  const extraIds: SessionId[] = [];
  for (const [id, status] of statuses) {
    if (status.pendingInteraction === undefined || seen.has(id)) continue;
    if (sessions.byId[id] === undefined) continue;
    seen.add(id);
    extraIds.push(id);
  }
  if (extraIds.length > 1) {
    extraIds.sort(
      (left, right) =>
        (sessions.byId[right]?.updatedAt ?? 0) - (sessions.byId[left]?.updatedAt ?? 0),
    );
  }
  orderedIds.push(...extraIds);

  const pendingRing: Array<PendingNeedsYouTarget & { readonly isCurrent: boolean }> = [];
  for (const id of orderedIds) {
    if (archived?.has(id)) continue;
    const summary = sessions.byId[id];
    if (summary === undefined || summary.blank) continue;
    if (statuses.get(id)?.pendingInteraction === undefined) continue;
    const title = summary.displayTitle.trim() || summary.title?.trim() || untitledLabel;
    const isCurrent = id === currentSessionId || (summary.retainedBy.mainView ?? 0) > 0;
    pendingRing.push({ sessionId: id, title, isCurrent });
  }

  const currentIndex = pendingRing.findIndex((item) => item.isCurrent);
  const rotated =
    currentIndex >= 0
      ? [...pendingRing.slice(currentIndex + 1), ...pendingRing.slice(0, currentIndex)]
      : pendingRing;
  const others: PendingNeedsYouTarget[] = rotated
    .filter((item) => !item.isCurrent)
    .map(({ sessionId, title }) => ({ sessionId, title }));

  const next = others[0];
  if (next === undefined) return undefined;
  return {
    next,
    count: others.length,
    targets: others,
  };
}

export function MobileNeedsYouBar({
  sessionId,
  useSessions,
  useSessionStatus,
  useWorkspaces,
  openSession,
  t,
}: PropsRuntime<"conversation.header.notice"> &
  MobileNeedsYouBarFace &
  PropsLocale<"codexhostImport">): ReactNode {
  const sessions = useSessions((state) => state);
  const statuses = useSessionStatus((state) => state);
  const archivedSessionIds = useWorkspaces((state) => state.archivedSessionIds);
  const untitledLabel = t("needsYou.untitled");

  const summary = useMemo(
    () =>
      selectPendingNeedsYouSessions(
        sessions,
        statuses,
        archivedSessionIds,
        sessionId,
        untitledLabel,
      ),
    [sessions, statuses, archivedSessionIds, sessionId, untitledLabel],
  );

  if (summary === undefined) return null;

  const ariaLabel =
    summary.count > 1
      ? t("needsYou.ariaMultiple", { count: summary.count, title: summary.next.title })
      : t("needsYou.ariaSingle", { title: summary.next.title });

  return (
    <div
      className={css.bar}
      role="region"
      aria-label={t("needsYou.label")}
      data-mobile-needs-you=""
      data-pending-count={summary.count}
    >
      <button
        type="button"
        className={css.pill}
        aria-label={ariaLabel}
        data-mobile-needs-you-target={summary.next.sessionId}
        onClick={() => {
          triggerMobileHapticSelection();
          openSession(summary.next.sessionId);
        }}
      >
        <StateDot state="warning" size={8} className={css.dot} />
        <span className={css.prefix}>{t("needsYou.label")}</span>
        <span className={css.separator} aria-hidden="true">
          ·
        </span>
        <span className={css.title}>{summary.next.title}</span>
        {summary.count > 1 && (
          <span className={css.count} aria-hidden="true">
            {summary.count}
          </span>
        )}
        <UiIcon icon={AltArrowRightIcon} size={15} className={css.chevron} />
      </button>
    </div>
  );
}
