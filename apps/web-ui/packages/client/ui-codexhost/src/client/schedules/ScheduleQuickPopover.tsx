/**
 * Compact header quick-entry popover (desktop MenuSurface, <=720px mobile BottomSheet)
 * for viewing, toggling, running, and creating schedules bound to the current thread or group.
 * Visual reference: AffectUI Profile Menu (MIT) hairline dividers & compact action rows.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  Add01Icon,
  Clock01Icon,
  Clock02Icon,
  Clock04Icon,
  PencilEdit01Icon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  BottomSheet,
  Button,
  MenuSurface,
  Switch,
  Tag,
  Tooltip,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePortalContainer,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ScheduleRecord, ScheduleTarget } from "@codexhost/shared-contracts/schedules";
import { formatNextRunTime, formatTriggerSummary } from "./format.ts";
import type { SchedulesStore } from "./store.ts";
import css from "./ScheduleQuickPopover.module.css";

const MOBILE_QUERY = "(max-width: 720px)";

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

export interface ScheduleQuickPopoverProps {
  readonly scope: "session" | "group";
  readonly schedules: readonly ScheduleRecord[];
  readonly schedulesStore: SchedulesStore;
  readonly presetTarget: ScheduleTarget;
  readonly defaultCwd?: string | undefined;
  readonly locale?: string | undefined;
  readonly onOpenAll: () => void;
  readonly variant?: "session-icon" | "group-header" | undefined;
  readonly t: TranslateNS<"codexhostSchedules">;
}

export function ScheduleQuickPopover({
  scope,
  schedules,
  schedulesStore,
  presetTarget,
  defaultCwd,
  locale,
  onOpenAll,
  variant = "session-icon",
  t,
}: ScheduleQuickPopoverProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const isMobile = useIsMobileViewport();
  const portalContainer = usePortalContainer();
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const state = useSyncExternalStore(
    schedulesStore.store.subscribe,
    schedulesStore.store.getSnapshot,
  );

  useEffect(() => {
    if (open) {
      setActionError(null);
      void schedulesStore.ensureLoaded().catch(() => undefined);
    }
  }, [open, schedulesStore]);

  const placement = useAnchoredPosition({
    open: open && !isMobile,
    anchorRef,
    panelRef: popoverRef,
    side: "bottom",
    align: "end",
    gap: 8,
    margin: 12,
  });

  useDismissOnOutsidePointer(anchorRef, open && !isMobile, setOpen, popoverRef);

  useEffect(() => {
    if (!open || isMobile) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, isMobile]);

  const activeCount = schedules.filter((item) => item.enabled && item.status === "active").length;
  const hasAutoPaused = schedules.some((item) => item.status === "auto_paused");
  const totalCount = schedules.length;

  const tooltipLabel =
    scope === "session"
      ? totalCount > 0
        ? t("quick.sessionTooltipCount", { count: String(totalCount) })
        : t("quick.sessionTooltip")
      : totalCount > 0
        ? t("quick.groupTooltipCount", { count: String(totalCount) })
        : t("quick.groupTooltip");

  const title = scope === "session" ? t("quick.sessionTitle") : t("quick.groupTitle");
  const emptyText = scope === "session" ? t("quick.emptySession") : t("quick.emptyGroup");
  const newLabel = scope === "session" ? t("quick.newSession") : t("quick.newGroup");

  const handleToggle = (schedule: ScheduleRecord, nextEnabled: boolean): void => {
    setActionError(null);
    void (
      nextEnabled ? schedulesStore.resume(schedule.id) : schedulesStore.pause(schedule.id)
    ).catch((error: unknown) => {
      setActionError(error instanceof Error ? error.message : String(error));
    });
  };

  const handleRunNow = (schedule: ScheduleRecord): void => {
    setActionError(null);
    void schedulesStore.runNow(schedule.id).catch((error: unknown) => {
      setActionError(error instanceof Error ? error.message : String(error));
    });
  };

  const handleCreate = (): void => {
    setOpen(false);
    schedulesStore.openCreateEditor({
      presetTarget,
      ...(defaultCwd ? { defaultCwd } : {}),
    });
  };

  const handleOpenAll = (): void => {
    setOpen(false);
    onOpenAll();
  };

  const renderBody = (): ReactNode => (
    <div className={css.panel}>
      {actionError !== null && (
        <div className={css.errorBanner} role="alert">
          {actionError}
        </div>
      )}
      {state.status === "unsupported" ? (
        <p className={css.emptyText}>{t("quick.unsupported")}</p>
      ) : schedules.length === 0 ? (
        <div className={css.emptyBox}>
          <UiIcon icon={Clock01Icon} size={18} className={css.emptyIcon} />
          <p className={css.emptyText}>{emptyText}</p>
        </div>
      ) : (
        <ul className={css.list}>
          {schedules.map((schedule) => {
            const busy = state.busyIds.has(schedule.id);
            const checked = schedule.enabled && schedule.status === "active";
            const triggerText = formatTriggerSummary(schedule.trigger, t, locale);
            const metaTitle = `${triggerText} (${schedule.trigger.timezone})`;
            const metaText =
              schedule.nextRunAt !== null
                ? t("card.nextRun", {
                    time: formatNextRunTime(schedule.nextRunAt, t, {
                      timezone: schedule.trigger.timezone,
                      locale,
                    }),
                  })
                : schedule.status === "paused"
                  ? t("status.paused")
                  : schedule.status === "completed"
                    ? t("status.completed")
                    : schedule.status === "auto_paused"
                      ? null
                      : t("card.nextRunNone");
            return (
              <li key={schedule.id} className={css.item}>
                <div className={css.itemMain} title={metaText === null ? metaTitle : undefined}>
                  <div className={css.itemTitleRow}>
                    <span className={css.itemName} title={schedule.name}>
                      {schedule.name}
                    </span>
                    {schedule.status === "auto_paused" && (
                      <Tag tone="warning">{t("status.auto_paused")}</Tag>
                    )}
                  </div>
                  {metaText !== null && (
                    <div className={clsx(css.itemMeta, css.tabular)} title={metaTitle}>
                      {metaText}
                    </div>
                  )}
                </div>
                <div className={css.itemControls}>
                  <Tooltip label={t("card.runNow")} side="top" portal>
                    <button
                      type="button"
                      className={css.miniActionBtn}
                      disabled={busy}
                      aria-label={t("card.runNow")}
                      onClick={() => handleRunNow(schedule)}
                    >
                      <UiIcon icon={PlayIcon} size={13} />
                    </button>
                  </Tooltip>
                  <Tooltip label={t("card.runs")} side="top" portal>
                    <button
                      type="button"
                      className={css.miniActionBtn}
                      aria-label={t("card.runs")}
                      onClick={() => {
                        setOpen(false);
                        schedulesStore.openRunsDrawer(schedule.id);
                      }}
                    >
                      <UiIcon icon={Clock02Icon} size={13} />
                    </button>
                  </Tooltip>
                  <Tooltip label={t("card.edit")} side="top" portal>
                    <button
                      type="button"
                      className={css.miniActionBtn}
                      aria-label={t("card.edit")}
                      onClick={() => {
                        setOpen(false);
                        schedulesStore.openEditEditor(schedule);
                      }}
                    >
                      <UiIcon icon={PencilEdit01Icon} size={13} />
                    </button>
                  </Tooltip>
                  <Switch
                    checked={checked}
                    disabled={busy || schedule.status === "completed"}
                    label={checked ? t("card.togglePause") : t("card.toggleEnable")}
                    onChange={(next) => handleToggle(schedule, next)}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className={css.footer}>
        {state.status !== "unsupported" && (
          <Button variant="outline" size="sm" className={css.createBtn} onClick={handleCreate}>
            <UiIcon icon={Add01Icon} size={13} />
            <span>{newLabel}</span>
          </Button>
        )}
        <Button variant="ghost" size="sm" className={css.manageAllBtn} onClick={handleOpenAll}>
          {t("quick.manageAll")}
        </Button>
      </div>
    </div>
  );

  return (
    <>
      <Tooltip label={tooltipLabel} side="bottom" align="end" portal>
        <button
          ref={anchorRef}
          type="button"
          className={clsx(
            variant === "group-header" ? css.groupTriggerBtn : css.sessionTriggerBtn,
            open && css.triggerBtnActive,
          )}
          aria-label={tooltipLabel}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-schedule-quick-trigger={scope}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((prev) => !prev);
          }}
        >
          <span className={css.iconWrap}>
            <UiIcon icon={Clock04Icon} size={variant === "group-header" ? 14 : 15} />
            {hasAutoPaused && <span className={css.warnDot} aria-hidden="true" />}
          </span>
          {variant === "group-header" && (
            <span className={css.groupTriggerLabel}>{t("panel")}</span>
          )}
          {activeCount > 0 && (
            <span className={css.countPill} data-schedule-active-count={String(activeCount)}>
              {String(activeCount)}
            </span>
          )}
        </button>
      </Tooltip>

      {open &&
        !isMobile &&
        createPortal(
          <MenuSurface
            ref={popoverRef}
            role="dialog"
            aria-label={title}
            material="solid"
            animateSide="bottom"
            animateAlign="end"
            className={css.popover}
            style={{
              position: "fixed",
              ...(placement ?? {}),
              visibility: placement !== null ? "visible" : "hidden",
            }}
          >
            <div className={css.popoverHeader}>
              <span className={css.popoverTitle}>{title}</span>
              {totalCount > 0 && <span className={css.headerCount}>{String(totalCount)}</span>}
            </div>
            {renderBody()}
          </MenuSurface>,
          portalContainer,
        )}

      {isMobile && (
        <BottomSheet
          open={open}
          onClose={() => setOpen(false)}
          title={title}
          dataSheet={`schedule-quick-${scope}`}
          header={
            <div className={css.sheetHeader}>
              <span className={css.popoverTitle}>{title}</span>
              {totalCount > 0 && <span className={css.headerCount}>{String(totalCount)}</span>}
            </div>
          }
        >
          <div className={css.sheetBody}>{renderBody()}</div>
        </BottomSheet>
      )}
    </>
  );
}
