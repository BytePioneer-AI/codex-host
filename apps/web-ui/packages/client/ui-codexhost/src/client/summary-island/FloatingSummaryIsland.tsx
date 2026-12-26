/**
 * Shared Codex-style top-right Floating Summary Island (pure glance card + portal)
 * and its matching 28px round ghost toggle button, used by Group Chat and 1-on-1 Sessions.
 */
import { memo, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CodeSquareIcon,
  LayoutTwoColumnIcon,
  SlidersHorizontalIcon,
} from "@hugeicons/core-free-icons";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  IconChevronRightOutlineRegular,
  IconSparkleRegular,
  StateDot,
  TextShimmer,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GitBranchIcon } from "../git/GitIcon.tsx";
import { SideChatBranchIcon } from "../related-threads/SideChatIcon.tsx";
import { SubagentAvatar } from "../related-threads/SubagentAvatar.tsx";
import type {
  SummaryIslandChangesSectionData,
  SummaryIslandDisplayMode,
  SummaryIslandLayout,
  SummaryIslandMemorySectionData,
  SummaryIslandSection,
  SummaryIslandSubagentsSectionData,
  SummaryIslandSubsessionsSectionData,
  SummaryIslandUiCardItem,
  SummaryIslandUiCardsSectionData,
} from "./model.ts";
import {
  SummaryIslandToggleButton,
  SummaryIslandToggleIcon,
  type SummaryIslandToggleButtonProps,
} from "./SummaryIslandToggleButton.tsx";
import { SubsessionIdentityIcon } from "./SubsessionIdentityIcon.tsx";
import css from "./FloatingSummaryIsland.module.css";

export { SummaryIslandToggleButton, SummaryIslandToggleIcon, type SummaryIslandToggleButtonProps };

export interface FloatingSummaryIslandLabels {
  readonly regionLabel: string;
  readonly memoryTitle: string;
  readonly memoryEmpty: string;
  readonly subagentsTitle?: string;
  readonly formatSubagentsWorking?: (count: number) => string;
  readonly formatSubagentsDone?: (count: number) => string;
  readonly formatSubagentsSidechats?: (count: number) => string;
  readonly uiCardsTitle?: string;
  readonly formatUiCardsPendingCount?: (count: number) => string;
  readonly formatUiCardsShowAll?: (count: number) => string;
  readonly uiCardsShowLess?: string;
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
  readonly onOpenSubagents?: (() => void) | undefined;
  readonly onOpenSideChat?: (() => void) | undefined;
  readonly onSelectUiCard?: ((cardId: string) => void) | undefined;
  readonly onOpenSubsession?: ((threadId: SessionId) => void) | undefined;
  readonly onOpenChanges?: (() => void) | undefined;
  readonly onRequestClose?: (() => void) | undefined;
  readonly surface?: "group" | "session" | undefined;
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

function SubagentsSection({
  section,
  labels,
  onOpenSubagents,
  onOpenSideChat,
  interactive,
}: {
  readonly section: SummaryIslandSubagentsSectionData;
  readonly labels: FloatingSummaryIslandLabels;
  readonly onOpenSubagents?: (() => void) | undefined;
  readonly onOpenSideChat?: (() => void) | undefined;
  readonly interactive: boolean;
}): ReactNode {
  const workingText =
    section.activeCount > 0
      ? (labels.formatSubagentsWorking?.(section.activeCount) ?? `${section.activeCount} working`)
      : null;
  const doneText =
    section.doneCount > 0
      ? (labels.formatSubagentsDone?.(section.doneCount) ?? `${section.doneCount} done`)
      : null;
  const sidechatText =
    section.sidechatCount > 0
      ? (labels.formatSubagentsSidechats?.(section.sidechatCount) ??
        `${section.sidechatCount} side chats`)
      : null;
  const hasSubagents =
    section.activeCount > 0 || section.doneCount > 0 || section.avatars.length > 0;
  const sideChatHandler = onOpenSideChat ?? onOpenSubagents;

  return (
    <section className={css.section} data-summary-island-section="subagents">
      <div className={css.sectionHeader}>
        <span className={css.sectionTitle}>{labels.subagentsTitle ?? "Subagents"}</span>
      </div>
      <div className={css.itemList}>
        {hasSubagents || !sidechatText ? (
          <button
            type="button"
            className={clsx(css.itemBtn, css.subagentBtn)}
            disabled={onOpenSubagents === undefined}
            tabIndex={interactive ? undefined : -1}
            data-summary-island-action="subagents"
            onClick={onOpenSubagents}
          >
            <span className={css.subagentAvatars} aria-hidden="true">
              {section.avatars.map((avatar) => (
                <SubagentAvatar key={avatar.id} seed={avatar.id} size={16} />
              ))}
            </span>
            <span className={css.subagentSummary}>
              {workingText ? <TextShimmer active>{workingText}</TextShimmer> : null}
              {workingText && doneText ? <span className={css.subagentDot}>·</span> : null}
              {doneText ? <span>{doneText}</span> : null}
              {!workingText && !doneText ? (
                <span>{labels.subagentsTitle ?? "Subagents"}</span>
              ) : null}
            </span>
          </button>
        ) : null}
        {sidechatText ? (
          <button
            type="button"
            className={clsx(css.itemBtn, css.subagentBtn)}
            disabled={sideChatHandler === undefined}
            tabIndex={interactive ? undefined : -1}
            data-summary-island-action="sidechat"
            onClick={sideChatHandler}
          >
            <span className={clsx(css.itemIcon, css.itemIconCrisp)} aria-hidden="true">
              <SideChatBranchIcon size={15} />
            </span>
            <span className={css.subagentSummary}>
              <span>{sidechatText}</span>
            </span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

function SubsessionRow({
  item,
  labels,
  compact,
  interactive,
  onOpenSubsession,
}: {
  readonly item: SummaryIslandSubsessionsSectionData["visible"][number];
  readonly labels: FloatingSummaryIslandLabels;
  readonly compact: boolean;
  readonly interactive: boolean;
  readonly onOpenSubsession?: ((threadId: SessionId) => void) | undefined;
}): ReactNode {
  const statusLabel =
    item.status === "needsYou" ? labels.subsessionNeedsYou : labels.subsessionRunning;
  return (
    <button
      type="button"
      className={css.itemBtn}
      disabled={onOpenSubsession === undefined}
      tabIndex={interactive ? undefined : -1}
      data-summary-island-action="subsession"
      data-summary-island-subsession-id={item.threadId}
      onClick={() => onOpenSubsession?.(item.threadId)}
    >
      <SubsessionIdentityIcon
        threadId={item.threadId}
        identity={item}
        compact={compact}
        fallback={<SubsessionOutlineIcon />}
        fallbackClassName={clsx(css.itemIcon, css.itemIconCrisp)}
      />
      <span className={clsx(css.itemLabel, css.itemLabelPrimary)} title={item.title}>
        {item.title}
      </span>
      <span className={css.itemTrailing}>{statusLabel}</span>
    </button>
  );
}

const MAX_VISIBLE_UI_CARDS = 4;

function uiCardKindIcon(cardKind: SummaryIslandUiCardItem["cardKind"]) {
  switch (cardKind) {
    case "decide":
      return LayoutTwoColumnIcon;
    case "spec":
      return SlidersHorizontalIcon;
    case "html":
      return CodeSquareIcon;
  }
}

function renderUiCardStatusDot(item: SummaryIslandUiCardItem): ReactNode {
  if (item.status === "pending" && !item.passive) {
    return <StateDot state="warning" size={7} />;
  }
  if (item.status === "submitted") {
    return <StateDot state="done" appearance="step" size={12} />;
  }
  return <StateDot state="idle" size={6} />;
}

function UiCardsSection({
  section,
  labels,
  onSelectUiCard,
  interactive,
}: {
  readonly section: SummaryIslandUiCardsSectionData;
  readonly labels: FloatingSummaryIslandLabels;
  readonly onSelectUiCard?: ((cardId: string) => void) | undefined;
  readonly interactive: boolean;
}): ReactNode {
  const [collapsed, setCollapsed] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);

  const visibleItems =
    expandedAll || section.items.length <= MAX_VISIBLE_UI_CARDS
      ? section.items
      : section.items.slice(0, MAX_VISIBLE_UI_CARDS);
  const hasOverflow = section.items.length > MAX_VISIBLE_UI_CARDS;
  const title = labels.uiCardsTitle ?? "Interactive Cards";
  const pendingText =
    section.pendingCount > 0
      ? (labels.formatUiCardsPendingCount?.(section.pendingCount) ??
        `${section.pendingCount} pending`)
      : null;
  const expandLabel = expandedAll
    ? (labels.uiCardsShowLess ?? "Show less")
    : (labels.formatUiCardsShowAll?.(section.totalCount) ?? `Show all ${section.totalCount}`);

  return (
    <section className={css.section} data-summary-island-section="ui-cards">
      <button
        type="button"
        className={css.sectionHeaderBtn}
        aria-expanded={!collapsed}
        tabIndex={interactive ? undefined : -1}
        data-summary-island-action="ui-cards-toggle"
        onClick={() => setCollapsed((prev) => !prev)}
      >
        <span className={css.sectionTitle}>{title}</span>
        <span className={css.sectionHeaderMeta}>
          {pendingText !== null && <span className={css.uiCardsPending}>{pendingText}</span>}
          <span className={css.sectionCount}>{section.totalCount}</span>
          <UiIcon
            icon={collapsed ? ArrowRight01Icon : ArrowDown01Icon}
            size={13}
            className={css.sectionChevron}
          />
        </span>
      </button>
      {!collapsed && (
        <div className={css.itemList}>
          {visibleItems.map((item) => {
            const isPendingBlocking = item.status === "pending" && !item.passive;
            const tooltip = item.summary ? `${item.title} · ${item.summary}` : item.title;
            return (
              <button
                key={item.cardId}
                type="button"
                className={clsx(css.itemBtn, css.uiCardItemBtn)}
                disabled={onSelectUiCard === undefined}
                tabIndex={interactive ? undefined : -1}
                data-summary-island-action="ui-card"
                data-summary-island-ui-card-id={item.cardId}
                data-ui-card-kind={item.cardKind}
                data-ui-card-status={item.status}
                onClick={() => onSelectUiCard?.(item.cardId)}
              >
                <span
                  className={clsx(css.itemIcon, isPendingBlocking && css.itemIconCrisp)}
                  aria-hidden="true"
                >
                  <UiIcon icon={uiCardKindIcon(item.cardKind)} size={15} />
                </span>
                <span className={clsx(css.itemLabel, css.itemLabelPrimary)} title={tooltip}>
                  {item.title}
                </span>
                <span className={css.uiCardStatus}>{renderUiCardStatusDot(item)}</span>
              </button>
            );
          })}
          {hasOverflow && (
            <button
              type="button"
              className={css.uiCardsExpandBtn}
              tabIndex={interactive ? undefined : -1}
              data-summary-island-action="ui-cards-expand"
              onClick={() => setExpandedAll((prev) => !prev)}
            >
              {expandLabel}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function SubsessionsSection({
  section,
  labels,
  onOpenSubsession,
  interactive,
  compact,
}: {
  readonly section: SummaryIslandSubsessionsSectionData;
  readonly labels: FloatingSummaryIslandLabels;
  readonly onOpenSubsession?: ((threadId: SessionId) => void) | undefined;
  readonly interactive: boolean;
  readonly compact: boolean;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const hidden = section.overflow;
  return (
    <section className={css.section} data-summary-island-section="subsessions">
      <div className={css.sectionHeader}>
        <span className={css.sectionTitle}>{labels.subsessionsTitle}</span>
      </div>
      <div className={css.itemList}>
        {section.visible.map((item) => (
          <SubsessionRow
            key={item.threadId}
            item={item}
            labels={labels}
            compact={compact}
            interactive={interactive}
            onOpenSubsession={onOpenSubsession}
          />
        ))}
        {hidden.length > 0 && (
          <button
            type="button"
            className={css.overflowToggle}
            tabIndex={interactive ? undefined : -1}
            aria-expanded={expanded}
            aria-label={`${labels.subsessionsTitle} +${hidden.length}`}
            data-summary-island-subsessions-overflow=""
            onClick={() => setExpanded((value) => !value)}
          >
            <IconChevronRightOutlineRegular size={12} className={css.overflowChevron} />
            <span>+{hidden.length}</span>
          </button>
        )}
        {expanded
          ? hidden.map((item) => (
              <SubsessionRow
                key={item.threadId}
                item={item}
                labels={labels}
                compact={compact}
                interactive={interactive}
                onOpenSubsession={onOpenSubsession}
              />
            ))
          : null}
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
  onOpenSubagents,
  onOpenSideChat,
  onSelectUiCard,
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
  const handleSubagentsClick =
    onOpenSubagents === undefined
      ? undefined
      : () => {
          if (mode === "overlay") onRequestClose?.();
          onOpenSubagents();
        };
  const handleSideChatClick =
    onOpenSideChat === undefined
      ? undefined
      : () => {
          if (mode === "overlay") onRequestClose?.();
          onOpenSideChat();
        };
  const handleUiCardSelect =
    onSelectUiCard === undefined
      ? undefined
      : (cardId: string) => {
          if (mode === "overlay") onRequestClose?.();
          onSelectUiCard(cardId);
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
            case "subagents":
              return (
                <SubagentsSection
                  key="subagents"
                  section={section}
                  labels={labels}
                  onOpenSubagents={handleSubagentsClick}
                  onOpenSideChat={handleSideChatClick}
                  interactive={open}
                />
              );
            case "ui-cards":
              return (
                <UiCardsSection
                  key="ui-cards"
                  section={section}
                  labels={labels}
                  onSelectUiCard={handleUiCardSelect}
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
                  compact={layout?.compact === true}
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
