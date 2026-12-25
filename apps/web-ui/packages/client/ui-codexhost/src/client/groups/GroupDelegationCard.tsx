import { useId, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconChevronDownOutlineRegular,
  RoleAvatar,
  StateDot,
  Tag,
  Tooltip,
  UiIcon,
  type StateDotState,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatDelegationDuration,
  type GroupDelegationCard as DelegationCardModel,
  type GroupDelegationCardItem,
  type GroupDelegationCardTone,
} from "./group-delegation-cards.ts";
import css from "./GroupDelegationCard.module.css";

export interface GroupDelegationCardProps {
  readonly card: DelegationCardModel;
  readonly expanded: boolean;
  readonly activePreviewThreadId?: string | undefined;
  readonly onToggleExpanded: (card: DelegationCardModel) => void;
  readonly onPreviewItem?: ((item: GroupDelegationCardItem) => void) | undefined;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function cardDotState(tone: GroupDelegationCardTone): StateDotState {
  switch (tone) {
    case "warning":
      return "warning";
    case "error":
      return "error";
    case "active":
      return "ongoing";
    case "done":
      return "done";
    case "muted":
      return "idle";
  }
}

function itemDotState(
  item: Pick<GroupDelegationCardItem, "state" | "staleNeedsInput">,
): StateDotState {
  if (item.state === "needsInput" && item.staleNeedsInput === true) return "idle";
  switch (item.state) {
    case "running":
      return "ongoing";
    case "pending":
    case "cancelled":
      return "idle";
    case "completed":
      return "done";
    case "needsInput":
    case "interrupted":
    case "timedOut":
      return "warning";
    case "failed":
    case "unreadable":
    case "notFound":
      return "error";
  }
}

function itemTagTone(item: Pick<GroupDelegationCardItem, "state" | "staleNeedsInput">): TagTone {
  if (item.state === "needsInput" && item.staleNeedsInput === true) return "neutral";
  switch (item.state) {
    case "running":
      return "info";
    case "completed":
      return "success";
    case "needsInput":
    case "interrupted":
    case "timedOut":
      return "warning";
    case "failed":
    case "unreadable":
    case "notFound":
      return "danger";
    case "pending":
    case "cancelled":
      return "neutral";
  }
}

function itemStatusLabel(
  item: GroupDelegationCardItem,
  reportedToLeader: boolean,
  t: TranslateNS<"codexhostGroups">,
): string {
  switch (item.state) {
    case "needsInput":
      return t(
        item.staleNeedsInput === true
          ? "delegation.state.needsInputResolved"
          : "delegation.state.needsInput",
      );
    case "running":
      return t("delegation.state.running");
    case "pending":
      return t("delegation.state.pending");
    case "completed":
      return t(reportedToLeader ? "delegation.state.reported" : "delegation.state.completed");
    case "failed":
    case "unreadable":
    case "notFound":
      return t("delegation.state.failed");
    case "timedOut":
      return t("delegation.state.timedOut");
    case "interrupted":
      return t("delegation.state.interrupted");
    case "cancelled":
      return t("delegation.state.cancelled");
  }
}

function cardSummaryText(card: DelegationCardModel, t: TranslateNS<"codexhostGroups">): string {
  const { total, needsInput, error, running, completed } = card.counts;
  if (needsInput > 0) {
    return t("delegation.card.needsInput", {
      needsInput,
      completed,
      total,
    });
  }
  if (error > 0) {
    return t("delegation.card.error", {
      error,
      completed,
      total,
    });
  }
  if (running > 0) {
    return t("delegation.card.running", {
      completed,
      total,
    });
  }
  if (card.reportedToLeader) {
    return t("delegation.card.reported", { total });
  }
  return t("delegation.card.completed", { completed, total });
}

export function GroupDelegationCard({
  card,
  expanded,
  activePreviewThreadId,
  onToggleExpanded,
  onPreviewItem,
  onJumpThread,
  t,
}: GroupDelegationCardProps): ReactNode {
  const listId = useId();
  const dotState = cardDotState(card.tone);
  const durationLabel = formatDelegationDuration(card.durationMs);
  const summary = cardSummaryText(card, t);

  return (
    <div
      className={clsx(
        css.card,
        card.tone === "warning" && css.cardAttention,
        card.tone === "error" && css.cardError,
      )}
      data-group-delegation-card={card.id}
      data-group-delegation-tone={card.tone}
    >
      <div className={css.headerRow}>
        <Button
          variant="ghost"
          size="sm"
          className={css.headerToggle}
          aria-expanded={expanded}
          aria-controls={listId}
          data-group-delegation-toggle=""
          onClick={() => onToggleExpanded(card)}
        >
          <span className={css.leadDot}>
            <StateDot
              state={dotState}
              appearance={dotState === "done" ? "step" : "dot"}
              size={dotState === "done" ? 14 : undefined}
            />
          </span>
          <span className={css.summary} title={summary}>
            {summary}
          </span>
          {durationLabel !== undefined && <span className={css.duration}>{durationLabel}</span>}
          <IconChevronDownOutlineRegular
            size={14}
            className={clsx(css.chevron, expanded && css.chevronOpen)}
          />
        </Button>
        {card.firstNeedsInputThreadId !== undefined && (
          <Button
            variant="outline"
            size="sm"
            className={css.quickAction}
            data-group-delegation-handle=""
            onClick={() => onJumpThread(card.firstNeedsInputThreadId!)}
          >
            {t("needsYou.action")}
          </Button>
        )}
      </div>

      {expanded && (
        <div id={listId} className={css.items} data-group-delegation-list="">
          {card.items.map((item) => {
            const itemDuration = formatDelegationDuration(item.durationMs);
            const isActivePreview = activePreviewThreadId === item.threadId;
            const isActiveNeedsInput = item.state === "needsInput" && item.staleNeedsInput !== true;
            const handleRowClick = (): void => {
              if (isActiveNeedsInput || onPreviewItem === undefined) {
                onJumpThread(item.threadId);
              } else {
                onPreviewItem(item);
              }
            };
            return (
              <div
                key={item.threadId}
                className={css.itemRow}
                data-group-delegation-item={item.threadId}
                data-group-delegation-state={item.state}
                data-active={isActivePreview ? "true" : undefined}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  className={css.itemMain}
                  aria-pressed={
                    !isActiveNeedsInput && onPreviewItem !== undefined ? isActivePreview : undefined
                  }
                  onClick={handleRowClick}
                >
                  <span className={css.itemDot}>
                    <StateDot state={itemDotState(item)} size={item.state === "running" ? 13 : 8} />
                  </span>
                  {item.roleSnapshot !== undefined && (
                    <RoleAvatar
                      avatar={item.roleSnapshot.avatar}
                      hostId={item.hostId}
                      accentColor={item.roleSnapshot.accentColor}
                      size={16}
                      className={css.itemAvatar}
                    />
                  )}
                  <span className={css.itemTitle} title={item.title}>
                    {item.title}
                  </span>
                  <Tag tone={itemTagTone(item)} className={css.itemTag}>
                    {itemStatusLabel(item, card.reportedToLeader, t)}
                  </Tag>
                  {itemDuration !== undefined && (
                    <span className={css.duration}>{itemDuration}</span>
                  )}
                </Button>
                <Tooltip portal label={t("member.openThread")}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className={css.openAction}
                    aria-label={t("delegation.openThread", { title: item.title })}
                    data-group-delegation-open={item.threadId}
                    onClick={() => onJumpThread(item.threadId)}
                    icon={<UiIcon icon={ArrowUpRight01Icon} size={14} />}
                  />
                </Tooltip>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
