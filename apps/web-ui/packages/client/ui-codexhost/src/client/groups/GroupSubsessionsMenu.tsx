/**
 * Tri-state Group Chat header subsessions control + Popover list:
 * - Never delegated (`totalCount === 0`): renders nothing
 * - Active (`runningCount + needsYouCount > 0`): compact dynamic status pill
 * - Idle history (`totalCount > 0 && activeCount === 0`): restrained icon-only button
 */
import { memo, useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Menu, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatGroupRelativeTimeMs,
  type GroupDelegatedThreadStatus,
  type GroupRoomDelegatedThreadsSummary,
} from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import css from "./GroupSubsessionsMenu.module.css";

export interface GroupSubsessionsMenuProps {
  readonly roomId: string;
  readonly summary: GroupRoomDelegatedThreadsSummary;
  readonly onOpenSubsession: (threadId: SessionId) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function SubsessionsBranchIcon(): ReactNode {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="4.5" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="11.75" cy="8" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M4.5 5.25v5.5M4.5 5.75c0 1.45 1.15 2.25 2.85 2.25H10"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function statusPillClass(status: GroupDelegatedThreadStatus): string {
  switch (status) {
    case "needsYou":
      return css.statusNeedsYou;
    case "running":
      return css.statusRunning;
    case "failed":
      return css.statusFailed;
    case "completed":
      return css.statusCompleted;
  }
}

function statusDotClass(status: GroupDelegatedThreadStatus): string {
  switch (status) {
    case "needsYou":
      return css.dotNeedsYou;
    case "running":
      return css.dotRunning;
    case "failed":
      return css.dotFailed;
    case "completed":
      return css.dotCompleted;
  }
}

export const GroupSubsessionsMenu = memo(function GroupSubsessionsMenu({
  roomId,
  summary,
  onOpenSubsession,
  t,
}: GroupSubsessionsMenuProps): ReactNode {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [roomId]);

  useEffect(() => {
    if (summary.totalCount === 0 && open) {
      setOpen(false);
    }
  }, [summary.totalCount, open]);

  if (summary.totalCount === 0) return null;

  const isActive = summary.activeCount > 0;
  const hasWarning = summary.needsYouCount > 0;
  const activeLabel =
    summary.needsYouCount > 0 && summary.runningCount > 0
      ? t("subsessions.badgeMixed", {
          needsYou: String(summary.needsYouCount),
          running: String(summary.runningCount),
        })
      : summary.needsYouCount > 0
        ? t("subsessions.badgeNeedsYou", { count: String(summary.needsYouCount) })
        : t("subsessions.badgeRunning", { count: String(summary.runningCount) });

  const tooltipLabel = isActive
    ? t("subsessions.activeTooltip", { count: String(summary.totalCount) })
    : t("subsessions.historyTooltip", { count: String(summary.totalCount) });

  const now = Date.now();

  const anchor = isActive ? (
    <Tooltip label={tooltipLabel} side="bottom" align="end">
      <button
        type="button"
        className={clsx(
          css.activePill,
          hasWarning && css.activePillWarning,
          open && css.activePillOpen,
        )}
        aria-label={activeLabel}
        aria-expanded={open}
        data-group-subsessions-trigger="active"
        data-subsessions-tone={hasWarning ? "warning" : "running"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span
          className={clsx(
            css.triggerDot,
            hasWarning ? css.triggerDotWarning : css.triggerDotRunning,
          )}
          aria-hidden="true"
        />
        <span className={css.triggerLabel}>{activeLabel}</span>
        <span className={css.triggerCompactCount}>{summary.activeCount}</span>
      </button>
    </Tooltip>
  ) : (
    <Tooltip label={tooltipLabel} side="bottom" align="end">
      <button
        type="button"
        className={clsx(css.idleBtn, open && css.idleBtnOpen)}
        aria-label={tooltipLabel}
        aria-expanded={open}
        data-group-subsessions-trigger="idle"
        onClick={() => setOpen((prev) => !prev)}
      >
        <SubsessionsBranchIcon />
      </button>
    </Tooltip>
  );

  return (
    <Menu open={open} onClose={() => setOpen(false)} align="end" portal anchor={anchor}>
      <div
        className={css.popover}
        data-group-subsessions-popover=""
        onClick={(event) => event.stopPropagation()}
      >
        <div className={css.popoverHeader}>
          <span className={css.popoverTitle}>{t("subsessions.title")}</span>
          <span className={css.popoverMeta}>{summary.totalCount}</span>
        </div>
        <div className={css.list} role="list" data-group-subsessions-list="">
          {summary.items.map((item) => {
            const statusText = t(`subsessions.status.${item.status}`);
            const delegatedByLabel = t("subsessions.delegatedBy", { name: item.displayName });
            return (
              <button
                key={item.threadId}
                type="button"
                role="listitem"
                className={css.item}
                data-group-subsession-item={item.threadId}
                data-subsession-status={item.status}
                onClick={() => {
                  setOpen(false);
                  onOpenSubsession(item.threadId);
                }}
              >
                <MemberAvatar member={item.member} size={22} />
                <span className={css.itemBody}>
                  <span className={css.itemTitle} title={item.title}>
                    {item.title}
                  </span>
                  <span className={css.itemMeta}>
                    <span className={css.memberName} title={delegatedByLabel}>
                      {delegatedByLabel}
                    </span>
                    <span className={css.metaSep} aria-hidden="true">
                      ·
                    </span>
                    <span className={css.itemTime}>
                      {formatGroupRelativeTimeMs(item.updatedAt, now, t)}
                    </span>
                  </span>
                </span>
                <span className={clsx(css.statusBadge, statusPillClass(item.status))}>
                  <span
                    className={clsx(css.statusDot, statusDotClass(item.status))}
                    aria-hidden="true"
                  />
                  <span>{statusText}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </Menu>
  );
});
