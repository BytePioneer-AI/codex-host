/**
 * Run history drawer for a scheduled task.
 * Visual & interaction reference: Prompt Kit Chain of Thought (MIT) vertical step timeline
 * + TuffUI Checkpoint Timeline (MIT) clickable run-to-target navigation, styled exclusively
 * with CSS Modules and --dsw-* tokens.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  PauseCircle,
  Play,
  RefreshCw,
  SkipForward,
  X,
  XCircle,
} from "lucide-react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  Skeleton,
  Tag,
  type TagTone,
  useModalLayer,
  usePortalContainer,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleRunStatus,
} from "@codexhost/shared-contracts/schedules";
import { formatScheduleDuration, formatScheduleTimestamp } from "./format.ts";
import type { SchedulesLocaleKey } from "./locales.ts";
import type { SchedulesStore } from "./store.ts";
import css from "./ScheduleRunsDrawer.module.css";

const MOBILE_QUERY = "(max-width: 720px)";
const DRAWER_EXIT_MS = 200;

function useIsMobileViewport(): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(MOBILE_QUERY).matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(MOBILE_QUERY);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return matches;
}

export function runStatusTone(status: ScheduleRunStatus): TagTone {
  switch (status) {
    case "completed":
      return "success";
    case "completed_silent":
      return "neutral";
    case "running":
    case "queued":
      return "info";
    case "failed":
    case "interrupted":
      return "danger";
    case "skipped_missed":
    case "skipped_busy":
    case "skipped_target_gone":
      return "warning";
  }
}

export function runStatusLocaleKey(status: ScheduleRunStatus): SchedulesLocaleKey {
  return `runStatus.${status}` as SchedulesLocaleKey;
}

function RunStatusIcon({ status }: { readonly status: ScheduleRunStatus }): ReactNode {
  switch (status) {
    case "completed":
    case "completed_silent":
      return <CheckCircle2 size={14} strokeWidth={1.7} aria-hidden="true" />;
    case "failed":
    case "interrupted":
      return <XCircle size={14} strokeWidth={1.7} aria-hidden="true" />;
    case "running":
      return <Play size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "queued":
      return <Clock size={14} strokeWidth={1.7} aria-hidden="true" />;
    case "skipped_missed":
    case "skipped_busy":
    case "skipped_target_gone":
      return <SkipForward size={14} strokeWidth={1.7} aria-hidden="true" />;
    default:
      return <PauseCircle size={14} strokeWidth={1.7} aria-hidden="true" />;
  }
}

export interface ScheduleRunsDrawerProps {
  readonly schedule: ScheduleRecord | null;
  readonly schedulesStore: SchedulesStore;
  readonly locale?: string | undefined;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenGroup: (roomId: string) => void;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostSchedules">;
}

export function ScheduleRunsDrawer({
  schedule,
  schedulesStore,
  locale,
  onOpenThread,
  onOpenGroup,
  onClose,
  t,
}: ScheduleRunsDrawerProps): ReactNode {
  const open = schedule !== null;
  const isMobile = useIsMobileViewport();
  const portalContainer = usePortalContainer();
  const state = useSyncExternalStore(
    schedulesStore.store.subscribe,
    schedulesStore.store.getSnapshot,
  );
  const drawerRef = useRef<HTMLElement | null>(null);
  const { mounted, leaving } = usePresenceExit(open && !isMobile, DRAWER_EXIT_MS);
  const [lastSchedule, setLastSchedule] = useState<ScheduleRecord | null>(schedule);

  useEffect(() => {
    if (schedule !== null) setLastSchedule(schedule);
  }, [schedule]);

  const activeSchedule = schedule ?? lastSchedule;
  const bucket = activeSchedule ? state.runsByScheduleId[activeSchedule.id] : undefined;
  const runs: readonly ScheduleRunRecord[] = bucket?.runs ?? [];
  const loading = bucket?.status === "loading" && runs.length === 0;
  const refreshing = bucket?.status === "loading" && runs.length > 0;
  const error = bucket?.error ?? null;

  useModalLayer(drawerRef, open && !isMobile, onClose);

  const handleJump = (run: ScheduleRunRecord): void => {
    const threadId =
      run.deliveryRef?.threadId ??
      (activeSchedule?.target.kind === "thread"
        ? activeSchedule.target.threadId
        : activeSchedule?.target.kind === "new_thread"
          ? activeSchedule.target.boundThreadId
          : undefined);
    const roomId =
      run.deliveryRef?.roomId ??
      (activeSchedule?.target.kind === "group" ? activeSchedule.target.roomId : undefined);
    if (threadId) {
      onClose();
      onOpenThread(threadId);
    } else if (roomId) {
      onClose();
      onOpenGroup(roomId);
    }
  };

  const renderContent = (): ReactNode => {
    if (!activeSchedule) return null;
    if (loading) {
      return (
        <div className={css.loadingStack}>
          <Skeleton height={56} />
          <Skeleton height={56} />
          <Skeleton height={56} />
        </div>
      );
    }
    if (error && runs.length === 0) {
      return (
        <div className={css.stateBox} role="alert">
          <p className={css.stateText}>{t("runs.error", { message: error })}</p>
          <Button
            variant="outline"
            onClick={() => {
              void schedulesStore.loadRuns(activeSchedule.id).catch(() => undefined);
            }}
          >
            {t("page.error.retry")}
          </Button>
        </div>
      );
    }
    if (runs.length === 0) {
      return (
        <div className={css.stateBox}>
          <Clock size={22} strokeWidth={1.7} className={css.emptyIcon} aria-hidden="true" />
          <p className={css.stateText}>{t("runs.empty")}</p>
        </div>
      );
    }

    const tz = activeSchedule.trigger.timezone;
    return (
      <>
        {error !== null && (
          <div className={css.refreshErrorBanner} role="alert">
            <span className={css.refreshErrorText}>{t("runs.error", { message: error })}</span>
            <Button
              variant="outline"
              onClick={() => {
                void schedulesStore.loadRuns(activeSchedule.id).catch(() => undefined);
              }}
            >
              {t("page.error.retry")}
            </Button>
          </div>
        )}
        <ol className={css.timeline} data-schedule-runs-list="">
          {runs.map((run) => {
            const durationMs =
              run.finishedAt !== undefined && run.finishedAt >= run.startedAt
                ? run.finishedAt - run.startedAt
                : undefined;
            const hasThread = Boolean(run.deliveryRef?.threadId);
            const hasRoom = Boolean(run.deliveryRef?.roomId);
            const clickable = hasThread || hasRoom;
            const jumpLabel = hasThread
              ? t("runs.openThread")
              : hasRoom
                ? t("runs.openGroup")
                : undefined;

            const body = (
              <>
                <div className={css.rowHeader}>
                  <span className={css.runNumber}>#{String(run.runNumber)}</span>
                  <Tag tone={runStatusTone(run.status)}>{t(runStatusLocaleKey(run.status))}</Tag>
                  {run.occurrenceCount !== undefined && run.occurrenceCount > 1 && (
                    <span className={css.coalescedBadge}>
                      {t("runs.coalesced", { count: String(run.occurrenceCount) })}
                    </span>
                  )}
                  <span className={css.triggerBadge}>
                    {run.triggerKind === "manual" ? t("runs.manual") : t("runs.scheduled")}
                  </span>
                  {clickable && (
                    <span className={css.jumpHint}>
                      <span>{jumpLabel}</span>
                      <ArrowUpRight size={13} strokeWidth={1.7} aria-hidden="true" />
                    </span>
                  )}
                </div>
                <div className={css.metaRow}>
                  <span className={css.timestamp}>
                    {formatScheduleTimestamp(run.startedAt, { timezone: tz, locale })}
                  </span>
                  {durationMs !== undefined && (
                    <span className={css.duration}>
                      {t("runs.duration", { duration: formatScheduleDuration(durationMs) })}
                    </span>
                  )}
                </div>
                {run.summary && <p className={css.summary}>{run.summary}</p>}
                {run.error && <p className={css.errorText}>{run.error}</p>}
              </>
            );

            return (
              <li key={run.runId} className={css.timelineItem} data-run-status={run.status}>
                <span
                  className={clsx(
                    css.nodeDot,
                    (run.status === "completed" || run.status === "completed_silent") &&
                      css.nodeDotSuccess,
                    (run.status === "failed" || run.status === "interrupted") && css.nodeDotDanger,
                    (run.status === "running" || run.status === "queued") && css.nodeDotInfo,
                    (run.status === "skipped_missed" ||
                      run.status === "skipped_busy" ||
                      run.status === "skipped_target_gone") &&
                      css.nodeDotWarn,
                  )}
                  aria-hidden="true"
                >
                  <RunStatusIcon status={run.status} />
                </span>
                {clickable ? (
                  <button
                    type="button"
                    className={clsx(css.card, css.cardClickable)}
                    onClick={() => handleJump(run)}
                  >
                    {body}
                  </button>
                ) : (
                  <div className={css.card}>{body}</div>
                )}
              </li>
            );
          })}
        </ol>
      </>
    );
  };

  if (isMobile) {
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        title={t("runs.title")}
        dataSheet="schedule-runs"
        header={
          activeSchedule && (
            <div className={css.sheetHeader}>
              <div className={css.headerTitleBlock}>
                <h2 className={css.title}>{t("runs.title")}</h2>
                <p className={css.subtitle}>{activeSchedule.name}</p>
              </div>
              <Button
                variant="ghost"
                aria-label={t("runs.refresh")}
                disabled={refreshing}
                onClick={() => {
                  void schedulesStore.loadRuns(activeSchedule.id).catch(() => undefined);
                }}
              >
                <RefreshCw
                  size={15}
                  strokeWidth={1.7}
                  className={refreshing ? css.spinning : undefined}
                  aria-hidden="true"
                />
              </Button>
            </div>
          )
        }
      >
        <div className={css.sheetBody}>{renderContent()}</div>
      </BottomSheet>
    );
  }

  if (!mounted || !activeSchedule) return null;

  return createPortal(
    <div
      className={clsx(css.backdrop, leaving && css.backdropExiting)}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        ref={drawerRef}
        className={clsx(css.drawer, leaving && css.drawerExiting)}
        role="dialog"
        aria-modal="true"
        aria-label={t("runs.title")}
        data-schedule-runs-drawer=""
      >
        <header className={css.drawerHeader}>
          <div className={css.headerTitleBlock}>
            <h2 className={css.title}>{t("runs.title")}</h2>
            <p className={css.subtitle}>{activeSchedule.name}</p>
          </div>
          <div className={css.headerActions}>
            <button
              type="button"
              className={css.iconBtn}
              aria-label={t("runs.refresh")}
              disabled={refreshing}
              onClick={() => {
                void schedulesStore.loadRuns(activeSchedule.id).catch(() => undefined);
              }}
            >
              <RefreshCw
                size={15}
                strokeWidth={1.7}
                className={refreshing ? css.spinning : undefined}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              className={css.iconBtn}
              aria-label={t("runs.close")}
              onClick={onClose}
            >
              <X size={16} strokeWidth={1.7} aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className={css.drawerBody}>{renderContent()}</div>
      </aside>
    </div>,
    portalContainer,
  );
}
