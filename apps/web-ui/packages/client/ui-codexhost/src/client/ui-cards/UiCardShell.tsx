/**
 * Gallery-inspired single-surface shell for all V1a UI Cards.
 * Supports all 8 lifecycle states: loading, pending, submitting, submitted (collapsed),
 * readonly (expanded review), dismissed, expired, and inline error.
 */
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconWarningOutlineRegular,
  Skeleton,
  StateDot,
  TextShimmer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { UiCardStatus } from "@codexhost/shared-contracts";
import css from "./UiCardShell.module.css";

const COLLAPSE_UNMOUNT_DELAY_MS = 220;

export interface UiCardShellLabels {
  readonly loading: string;
  readonly submitting: string;
  readonly pendingBadge: string;
  readonly submittedReadonly: string;
  readonly dismissed: string;
  readonly expired: string;
  readonly expandReview: string;
  readonly expandView: string;
  readonly collapse: string;
  readonly retry: string;
}

export interface UiCardShellProps {
  readonly cardId: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly status: UiCardStatus | "loading";
  readonly passive?: boolean | undefined;
  readonly submitting?: boolean | undefined;
  readonly collapsed: boolean;
  readonly onToggleCollapsed?: (() => void) | undefined;
  readonly summaryText?: string | undefined;
  readonly recipientLabel?: string | undefined;
  readonly error?: string | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly headerCenter?: ReactNode | undefined;
  readonly headerActions?: ReactNode | undefined;
  readonly labels: UiCardShellLabels;
  readonly children?: ReactNode | undefined;
  readonly className?: string | undefined;
}

export function UiCardShell({
  cardId,
  title,
  description,
  status,
  passive = false,
  submitting = false,
  collapsed,
  onToggleCollapsed,
  summaryText,
  recipientLabel,
  error,
  onRetry,
  headerCenter,
  headerActions,
  labels,
  children,
  className,
}: UiCardShellProps): ReactNode {
  // Keep body mounted briefly during grid collapse animation, then unmount (releasing iframes).
  const [bodyMounted, setBodyMounted] = useState(!collapsed);

  useEffect(() => {
    if (!collapsed) {
      setBodyMounted(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setBodyMounted(false);
    }, COLLAPSE_UNMOUNT_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [collapsed]);

  const isLoading = status === "loading";
  const isPending = status === "pending";
  const isSubmitted = status === "submitted";
  const isDismissed = status === "dismissed";
  const isExpired = status === "expired";
  const isCollapsible = (isSubmitted || isDismissed) && onToggleCollapsed !== undefined;

  if (isLoading) {
    return (
      <section
        className={clsx(css.card, css.loadingCard, className)}
        data-ui-card={cardId}
        data-ui-card-shell=""
        data-ui-card-status="loading"
        aria-busy="true"
        aria-label={title || labels.loading}
      >
        <header className={css.header}>
          <div className={css.loadingLead}>
            <StateDot state="ongoing" size={14} />
            <TextShimmer active className={css.loadingLabel}>
              {title ? `${title} · ${labels.loading}` : labels.loading}
            </TextShimmer>
          </div>
        </header>
        <div className={css.skeletonBody}>
          <Skeleton height={220} radius="var(--dsw-radius-lg)" />
          <div className={css.skeletonRows}>
            <Skeleton height={40} radius="var(--dsw-radius-md)" />
            <Skeleton height={40} radius="var(--dsw-radius-md)" />
          </div>
        </div>
      </section>
    );
  }

  if (isCollapsible && collapsed && !bodyMounted) {
    return (
      <div
        className={clsx(css.collapsedBar, className)}
        data-ui-card={cardId}
        data-ui-card-status={status}
        data-ui-card-collapsed="true"
      >
        <button
          type="button"
          className={css.collapsedToggle}
          aria-expanded="false"
          onClick={onToggleCollapsed}
        >
          <span className={css.collapsedDot}>
            {isSubmitted ? (
              <StateDot state="done" appearance="step" size={14} />
            ) : (
              <StateDot state="idle" size={9} />
            )}
          </span>
          <span className={css.collapsedTitle}>{title}</span>
          {summaryText && (
            <>
              <span className={css.collapsedSep} aria-hidden="true">
                ·
              </span>
              <span className={css.collapsedSummary}>{summaryText}</span>
            </>
          )}
          <span className={css.collapsedAction}>
            <span>{isSubmitted ? labels.expandReview : labels.expandView}</span>
            <IconChevronDownOutlineRegular size={13} />
          </span>
        </button>
      </div>
    );
  }

  const hasControls = headerCenter !== undefined || headerActions !== undefined || isCollapsible;
  const showPendingBadge = isPending && !passive;
  const showEyebrowRow =
    submitting ||
    showPendingBadge ||
    isSubmitted ||
    isDismissed ||
    isExpired ||
    Boolean(recipientLabel && (isPending || submitting));

  return (
    <section
      className={clsx(
        css.card,
        showPendingBadge && !submitting && css.pendingCard,
        isExpired && css.expiredCard,
        className,
      )}
      data-ui-card={cardId}
      data-ui-card-shell=""
      data-ui-card-status={submitting ? "submitting" : status}
      data-ui-card-collapsed={collapsed ? "true" : "false"}
      aria-label={title}
    >
      <header className={css.header}>
        {(showEyebrowRow || hasControls) && (
          <div className={css.headerTop}>
            <div className={css.eyebrowRow}>
              {submitting ? (
                <span className={css.statusPill} data-status="submitting">
                  <StateDot state="ongoing" size={11} />
                  <span>{labels.submitting}</span>
                </span>
              ) : showPendingBadge ? (
                <span className={css.statusPill} data-status="pending">
                  <span className={css.pendingBeacon} aria-hidden="true" />
                  <span>{labels.pendingBadge}</span>
                </span>
              ) : isSubmitted ? (
                <span className={css.statusPill} data-status="submitted">
                  <StateDot state="done" appearance="step" size={12} />
                  <span>{labels.submittedReadonly}</span>
                </span>
              ) : isDismissed ? (
                <span className={css.statusPill} data-status="neutral">
                  <StateDot state="idle" size={7} />
                  <span>{labels.dismissed}</span>
                </span>
              ) : isExpired ? (
                <span className={css.statusPill} data-status="neutral">
                  <StateDot state="idle" size={7} />
                  <span>{labels.expired}</span>
                </span>
              ) : null}
              {recipientLabel && (isPending || submitting) && (
                <span className={css.recipient}>{recipientLabel}</span>
              )}
            </div>

            {hasControls && (
              <div className={css.headerControls}>
                {headerCenter !== undefined && (
                  <div className={css.headerCenter}>{headerCenter}</div>
                )}
                <div className={css.headerActions}>
                  {headerActions}
                  {isCollapsible && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={css.collapseButton}
                      aria-expanded={!collapsed}
                      onClick={onToggleCollapsed}
                    >
                      <span>{labels.collapse}</span>
                      <IconChevronUpOutlineRegular size={13} />
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <div className={css.titleGroup}>
          <h3 className={css.title}>{title}</h3>
          {description && <p className={css.description}>{description}</p>}
        </div>
      </header>

      {error && (
        <div className={css.errorBanner} role="alert">
          <div className={css.errorContent}>
            <IconWarningOutlineRegular size={14} className={css.errorIcon} />
            <span className={css.errorText}>{error}</span>
          </div>
          {onRetry !== undefined && (
            <Button variant="ghost" size="sm" className={css.retryButton} onClick={onRetry}>
              {labels.retry}
            </Button>
          )}
        </div>
      )}

      <div className={css.collapseGrid} data-collapsed={collapsed ? "true" : "false"}>
        <div className={css.collapseInner} data-submitting={submitting ? "true" : undefined}>
          {bodyMounted ? children : null}
        </div>
      </div>
    </section>
  );
}
