/**
 * Shared Codex-style top-right Floating Summary Island (pure glance card + portal)
 * and its matching 28px round ghost toggle button, used by Group Chat and 1-on-1 Sessions.
 */
import { memo, useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { IconSparkleRegular, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import { GitBranchIcon } from "../git/GitIcon.tsx";
import type {
  SummaryIslandChangesSectionData,
  SummaryIslandDisplayMode,
  SummaryIslandLayout,
  SummaryIslandMemorySectionData,
  SummaryIslandSection,
  SummaryIslandSubsessionsSectionData,
} from "./model.ts";
import css from "./FloatingSummaryIsland.module.css";

export interface FloatingSummaryIslandLabels {
  readonly regionLabel: string;
  readonly memoryTitle: string;
  readonly memoryEmpty: string;
  readonly subsessionsTitle: string;
  readonly subsessionRunning: string;
  readonly subsessionNeedsYou: string;
  readonly changesTitle: string;
  readonly formatChangesCount: (count: number) => string;
}

export interface FloatingSummaryIslandProps {
  readonly open?: boolean | undefined;
  readonly mode?: SummaryIslandDisplayMode | undefined;
  readonly sections: readonly SummaryIslandSection[];
  readonly labels: FloatingSummaryIslandLabels;
  readonly layout?: Pick<SummaryIslandLayout, "width" | "right" | "compact"> | undefined;
  readonly onOpenMemory?: (() => void) | undefined;
  readonly onOpenSubsession?: ((threadId: SessionId) => void) | undefined;
  readonly onOpenChanges?: (() => void) | undefined;
  readonly onRequestClose?: (() => void) | undefined;
  readonly surface?: "group" | "session" | undefined;
}

/** Codex-style two-item outline list glyph for toggling the floating summary island. */
export function SummaryIslandToggleIcon({ size = 15 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4.25" cy="5.25" r="1.45" stroke="currentColor" strokeWidth="1.35" />
      <path d="M7.5 5.25h5.25" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="4.25" cy="10.75" r="1.45" stroke="currentColor" strokeWidth="1.35" />
      <path d="M7.5 10.75h5.25" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

/** Monochrome 15px outline icon for active subsession rows. */
function SubsessionOutlineIcon(): ReactNode {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2.5"
        y="3"
        width="11"
        height="10"
        rx="2.25"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M5.25 6.75 7 8.25l-1.75 1.5M8.5 9.75h2.25"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export interface SummaryIslandToggleButtonProps {
  readonly open: boolean;
  readonly label: string;
  readonly onToggle: () => void;
  readonly className?: string | undefined;
  readonly surface?: "group" | "session" | undefined;
}

export const SummaryIslandToggleButton = memo(function SummaryIslandToggleButton({
  open,
  label,
  onToggle,
  className,
  surface = "session",
}: SummaryIslandToggleButtonProps): ReactNode {
  return (
    <Tooltip label={label} side="bottom" align="end">
      <button
        type="button"
        className={clsx(css.toggleBtn, open && css.toggleBtnActive, className)}
        aria-label={label}
        aria-pressed={open}
        data-summary-island-toggle={surface}
        data-summary-island-open={open ? "true" : "false"}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
      >
        <SummaryIslandToggleIcon size={15} />
      </button>
    </Tooltip>
  );
});

function MemorySection({
  section,
  labels,
  onOpenMemory,
  interactive,
}: {
  readonly section: SummaryIslandMemorySectionData;
  readonly labels: FloatingSummaryIslandLabels;
  readonly onOpenMemory?: (() => void) | undefined;
  readonly interactive: boolean;
}): ReactNode {
  const displayTitle = section.hasContent ? section.title || section.summary : labels.memoryEmpty;
  const tooltip = section.hasContent ? section.summary || section.title : undefined;
  return (
    <section className={css.section} data-summary-island-section="memory">
      <div className={css.sectionHeader}>
        <span className={css.sectionTitle}>{labels.memoryTitle}</span>
      </div>
      <div className={css.itemList}>
        <button
          type="button"
          className={css.itemBtn}
          disabled={onOpenMemory === undefined}
          tabIndex={interactive ? undefined : -1}
          data-summary-island-action="memory"
          onClick={onOpenMemory}
        >
          <span className={clsx(css.itemIcon, section.hasContent && css.itemIconCrisp)}>
            <IconSparkleRegular size={15} />
          </span>
          <span
            className={clsx(
              css.itemLabel,
              section.hasContent ? css.itemLabelPrimary : css.itemLabelMuted,
            )}
            title={tooltip}
          >
            {displayTitle}
          </span>
          {section.version > 0 && <span className={css.itemTrailing}>v{section.version}</span>}
        </button>
      </div>
    </section>
  );
}

function SubsessionsSection({
  section,
  labels,
  onOpenSubsession,
  interactive,
}: {
  readonly section: SummaryIslandSubsessionsSectionData;
  readonly labels: FloatingSummaryIslandLabels;
  readonly onOpenSubsession?: ((threadId: SessionId) => void) | undefined;
  readonly interactive: boolean;
}): ReactNode {
  return (
    <section className={css.section} data-summary-island-section="subsessions">
      <div className={css.sectionHeader}>
        <span className={css.sectionTitle}>{labels.subsessionsTitle}</span>
      </div>
      <div className={css.itemList}>
        {section.visible.map((item) => {
          const statusLabel =
            item.status === "needsYou" ? labels.subsessionNeedsYou : labels.subsessionRunning;
          return (
            <button
              key={item.threadId}
              type="button"
              className={css.itemBtn}
              disabled={onOpenSubsession === undefined}
              tabIndex={interactive ? undefined : -1}
              data-summary-island-action="subsession"
              data-summary-island-subsession-id={item.threadId}
              onClick={() => onOpenSubsession?.(item.threadId)}
            >
              <span className={clsx(css.itemIcon, css.itemIconCrisp)}>
                <SubsessionOutlineIcon />
              </span>
              <span className={clsx(css.itemLabel, css.itemLabelPrimary)} title={item.title}>
                {item.title}
              </span>
              <span className={css.itemTrailing}>{statusLabel}</span>
            </button>
          );
        })}
        {section.overflowCount > 0 && (
          <div className={css.overflowRow} data-summary-island-subsessions-overflow="">
            +{section.overflowCount}
          </div>
        )}
      </div>
    </section>
  );
}

const DIFF_COUNT_FORMATTER = new Intl.NumberFormat("en-US");

function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMATTER.format(count);
}

function ChangesSection({
  section,
  labels,
  onOpenChanges,
  interactive,
}: {
  readonly section: SummaryIslandChangesSectionData;
  readonly labels: FloatingSummaryIslandLabels;
  readonly onOpenChanges?: (() => void) | undefined;
  readonly interactive: boolean;
}): ReactNode {
  const hasLineStats = section.additions > 0 || section.deletions > 0;
  return (
    <section className={css.section} data-summary-island-section="changes">
      <div className={css.sectionHeader}>
        <span className={css.sectionTitle}>{labels.changesTitle}</span>
      </div>
      <div className={css.itemList}>
        <button
          type="button"
          className={css.itemBtn}
          disabled={onOpenChanges === undefined}
          tabIndex={interactive ? undefined : -1}
          data-summary-island-action="changes"
          onClick={onOpenChanges}
        >
          <span className={clsx(css.itemIcon, css.itemIconCrisp)}>
            <GitBranchIcon size={15} />
          </span>
          <span className={clsx(css.itemLabel, css.itemLabelPrimary)} title={section.label}>
            {section.label}
          </span>
          {hasLineStats ? (
            <span className={css.diffStats} data-summary-island-diff-stats="">
              {section.additions > 0 && (
                <span className={css.diffStatAdd}>+{formatDiffCount(section.additions)}</span>
              )}
              {section.deletions > 0 && (
                <span className={css.diffStatDel}>-{formatDiffCount(section.deletions)}</span>
              )}
            </span>
          ) : (
            section.changeCount > 0 && (
              <span className={css.itemTrailing}>
                {labels.formatChangesCount(section.changeCount)}
              </span>
            )
          )}
        </button>
      </div>
    </section>
  );
}

export const FloatingSummaryIsland = memo(function FloatingSummaryIsland({
  open = true,
  mode = "gutter",
  sections,
  labels,
  layout,
  onOpenMemory,
  onOpenSubsession,
  onOpenChanges,
  onRequestClose,
  surface = "session",
}: FloatingSummaryIslandProps): ReactNode {
  const asideRef = useRef<HTMLElement | null>(null);
  const isOverlayOpen =
    open && mode === "overlay" && sections.length > 0 && onRequestClose !== undefined;

  useEffect(() => {
    if (!isOverlayOpen) return;
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (asideRef.current?.contains(target)) return;
      if (target.closest("[data-summary-island-toggle]") !== null) return;
      onRequestClose();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onRequestClose();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOverlayOpen, onRequestClose]);

  if (sections.length === 0) return null;

  const handleMemoryClick =
    onOpenMemory === undefined
      ? undefined
      : () => {
          if (mode === "overlay") onRequestClose?.();
          onOpenMemory();
        };
  const handleSubsessionClick =
    onOpenSubsession === undefined
      ? undefined
      : (threadId: SessionId) => {
          if (mode === "overlay") onRequestClose?.();
          onOpenSubsession(threadId);
        };
  const handleChangesClick =
    onOpenChanges === undefined
      ? undefined
      : () => {
          if (mode === "overlay") onRequestClose?.();
          onOpenChanges();
        };

  const style: CSSProperties | undefined =
    layout !== undefined
      ? ({
          "--csp-width": `${layout.width}px`,
          "--csp-right": `${layout.right}px`,
        } as CSSProperties)
      : undefined;

  return (
    <aside
      ref={asideRef}
      className={clsx(css.island, layout?.compact && css.islandCompact)}
      style={style}
      role={mode === "overlay" ? "dialog" : undefined}
      aria-label={labels.regionLabel}
      aria-hidden={!open || undefined}
      data-open={open ? "true" : "false"}
      data-mode={mode}
      data-floating-summary-island={surface}
    >
      <div className={css.sectionList}>
        {sections.map((section) => {
          switch (section.kind) {
            case "memory":
              return (
                <MemorySection
                  key="memory"
                  section={section}
                  labels={labels}
                  onOpenMemory={handleMemoryClick}
                  interactive={open}
                />
              );
            case "subsessions":
              return (
                <SubsessionsSection
                  key="subsessions"
                  section={section}
                  labels={labels}
                  onOpenSubsession={handleSubsessionClick}
                  interactive={open}
                />
              );
            case "changes":
              return (
                <ChangesSection
                  key="changes"
                  section={section}
                  labels={labels}
                  onOpenChanges={handleChangesClick}
                  interactive={open}
                />
              );
          }
        })}
      </div>
    </aside>
  );
});
