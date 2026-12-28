/**
 * Borderless single-surface shell for all UI Cards.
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
  Tag,
  TextShimmer,
  useRowRunningFocus,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { UiCardStatus } from "@codexhost/shared-contracts";
import css from "./UiCardShell.module.css";

const COLLAPSE_UNMOUNT_DELAY_MS = 220;

export interface UiCardShellLabels {
  readonly loading: string;
  readonly submitting: string;
  readonly waitingForConfirm: string;
  readonly submittedReadonly: string;
  readonly dismissed: string;
  readonly expired: string;
  readonly expandReview: string;
  readonly expandView: string;
  readonly collapse: string;
  readonly retry: string;
  readonly cancel: string;
}

export interface UiCardShellProps {
  readonly cardId: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly status: UiCardStatus | "loading";
  readonly passive?: boolean | undefined;
  readonly submitting?: boolean | undefined;
  readonly collapsed: boolean;
  readonly highlighted?: boolean | undefined;
  readonly onToggleCollapsed?: (() => void) | undefined;
  readonly summaryText?: string | undefined;
  readonly recipientLabel?: string | undefined;
  readonly error?: string | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onCancel?: (() => void) | undefined;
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
  highlighted = false,
  onToggleCollapsed,
  summaryText,
  recipientLabel,
  error,
  onRetry,
  onCancel,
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

  const focus = useRowRunningFocus();
  const isLoading = status === "loading";
  const loadingShimmer = focus === null ? true : focus.shimmer;
  const isPending = status === "pending";
  const isSubmitted = status === "submitted";
  const isDismissed = status === "dismissed";
  const isCollapsible = (isSubmitted || isDismissed) && onToggleCollapsed !== undefined;

  if (isLoading) {
    return (
      <div className={clsx(css.shellWrap, className)}>
        <section
          className={clsx(css.card, css.loadingCard)}
          data-ui-card={cardId}
          data-ui-card-shell=""
          data-ui-card-status="loading"
          aria-busy="true"
          aria-label={title || labels.loading}
        >
          <header className={css.headerRow}>
            <div className={css.loadingLead}>
              <StateDot state="ongoing" size={14} />
              <TextShimmer active={loadingShimmer} className={css.loadingLabel}>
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
      </div>
    );
  }

  if (isCollapsible && collapsed && !bodyMounted) {
    return (
      <div className={clsx(css.shellWrap, className)}>
        <div
          className={css.collapsedBar}
          data-ui-card={cardId}
          data-ui-card-status={status}
          data-ui-card-collapsed="true"
          data-ui-card-highlight={highlighted ? "true" : undefined}
        >
          <button
            type="button"
            className={css.collapsedToggle}
            aria-expanded="false"
            onClick={onToggleCollapsed}
          >
            <span className={css.collapsedDot}>
              {isSubmitted ? (
                <StateDot state="done" appearance="step" size={13} />
              ) : (
                <StateDot state="idle" size={7} />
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
              <IconChevronDownOutlineRegular size={12} className={css.collapsedChevron} />
            </span>
          </button>
        </div>
      </div>
    );
  }

  const hasControls = headerCenter !== undefined || headerActions !== undefined || isCollapsible;
  const statusTag = isSubmitted ? (
    <Tag tone="success">{labels.submittedReadonly}</Tag>
  ) : isDismissed ? (
    <Tag tone="neutral">{labels.dismissed}</Tag>
  ) : null;
  const showHeader =
    title.trim().length > 0 || Boolean(description) || statusTag !== null || hasControls;
  const showExternalStatus = !passive && !collapsed && (isPending || submitting);

  return (
    <div className={clsx(css.shellWrap, className)}>
      <section
        className={css.card}
        data-ui-card={cardId}
        data-ui-card-shell=""
        data-ui-card-status={submitting ? "submitting" : status}
        data-ui-card-collapsed={collapsed ? "true" : "false"}
        data-ui-card-highlight={highlighted ? "true" : undefined}
        aria-label={title}
      >
        {showHeader && (
          <header className={css.headerRow}>
            <div className={css.titleGroup}>
              {(title.trim().length > 0 || statusTag !== null) && (
                <div className={css.titleLine}>
                  {title.trim().length > 0 && <h3 className={css.title}>{title}</h3>}
                  {statusTag}
                </div>
              )}
              {description && <p className={css.description}>{description}</p>}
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
          </header>
        )}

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

      {showExternalStatus && (
        <div
          className={css.externalStatusRow}
          data-ui-card-external-status={submitting ? "submitting" : "pending"}
        >
          <div className={css.externalStatusMeta}>
            {submitting ? (
              <>
                <StateDot state="ongoing" size={10} />
                <span>{labels.submitting}</span>
              </>
            ) : (
              <>
                <span className={css.externalPendingDot} aria-hidden="true" />
                <span>{labels.waitingForConfirm}</span>
                {recipientLabel && (
                  <>
                    <span className={css.externalStatusSep} aria-hidden="true">
                      ·
                    </span>
                    <span className={css.externalStatusRecipient}>{recipientLabel}</span>
                  </>
                )}
              </>
            )}
          </div>
          {onCancel !== undefined && isPending && (
            <Button
              variant="ghost"
              size="sm"
              className={css.externalCancelButton}
              disabled={submitting}
              data-ui-card-cancel=""
              onClick={submitting ? undefined : onCancel}
            >
              {labels.cancel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
