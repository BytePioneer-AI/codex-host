/** Pure state derivations for the Plan B mobile Group Chat header (<= 720px). */
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { GroupRoomDelegatedThreadsSummary } from "./derive.ts";
import { formatGroupPercent, type GroupUsageSummary } from "./usage-summary.ts";

/** Context usage percentage threshold at which the mobile controls button shows an amber alert dot. */
export const GROUP_MOBILE_CONTEXT_ALERT_PERCENT = 80;

export type MobileHeaderStatusTone = "neutral" | "accent" | "warning";

export type MobileHeaderRightFirstSlot = "subsessions" | "workspace" | "none";

export interface MobileGroupHeaderSubtitleSegment {
  readonly kind: "needsYou" | "subsessionsRunning" | "highContext" | "relayPaused" | "workspace";
  readonly tone: MobileHeaderStatusTone;
  readonly count?: number | undefined;
  readonly percentText?: string | undefined;
  readonly workspaceName?: string | undefined;
}

export interface MobileGroupHeaderSummary {
  readonly memberCount: number;
  readonly needsYouCount: number;
  readonly runningSubsessionsCount: number;
  readonly activeSubsessionsCount: number;
  readonly hasHighContext: boolean;
  readonly contextPercentText: string | undefined;
  /** Amber dot on the mobile control sheet trigger when any member context >= 80%. */
  readonly showControlsAlertDot: boolean;
  readonly rightFirstSlot: MobileHeaderRightFirstSlot;
  readonly highlightSegments: readonly MobileGroupHeaderSubtitleSegment[];
}

export interface DeriveMobileGroupHeaderInput {
  readonly room: Pick<GroupRoom, "relayPaused">;
  readonly memberCount: number;
  readonly memberNeedsYouCount: number;
  readonly delegatedThreads: Pick<
    GroupRoomDelegatedThreadsSummary,
    "activeCount" | "runningCount" | "needsYouCount"
  >;
  readonly usageSummary: Pick<GroupUsageSummary, "maxContextPercent">;
  readonly canOpenWorkspaceSidebar: boolean;
  readonly workspaceName?: string | undefined;
}

/**
 * Derive compact two-line mobile header status subtitle, right-hand slot selection,
 * and high-context warning badge for Plan B.
 */
export function deriveMobileGroupHeaderSummary(
  input: DeriveMobileGroupHeaderInput,
): MobileGroupHeaderSummary {
  const {
    room,
    memberCount,
    memberNeedsYouCount,
    delegatedThreads,
    usageSummary,
    canOpenWorkspaceSidebar,
    workspaceName,
  } = input;

  const needsYouCount =
    Math.max(0, memberNeedsYouCount) + Math.max(0, delegatedThreads.needsYouCount);
  const runningSubsessionsCount = Math.max(0, delegatedThreads.runningCount);
  const activeSubsessionsCount = Math.max(0, delegatedThreads.activeCount);
  const roundedContext =
    usageSummary.maxContextPercent !== undefined && Number.isFinite(usageSummary.maxContextPercent)
      ? Math.round(Math.max(0, Math.min(100, usageSummary.maxContextPercent)))
      : undefined;
  const hasHighContext =
    roundedContext !== undefined && roundedContext >= GROUP_MOBILE_CONTEXT_ALERT_PERCENT;
  const contextPercentText =
    usageSummary.maxContextPercent !== undefined
      ? formatGroupPercent(usageSummary.maxContextPercent)
      : undefined;

  const highlightSegments: MobileGroupHeaderSubtitleSegment[] = [];

  if (needsYouCount > 0) {
    highlightSegments.push({
      kind: "needsYou",
      tone: "warning",
      count: needsYouCount,
    });
    if (hasHighContext && contextPercentText !== undefined) {
      highlightSegments.push({
        kind: "highContext",
        tone: "warning",
        percentText: contextPercentText,
      });
    }
  } else if (runningSubsessionsCount > 0) {
    highlightSegments.push({
      kind: "subsessionsRunning",
      tone: "accent",
      count: runningSubsessionsCount,
    });
    if (hasHighContext && contextPercentText !== undefined) {
      highlightSegments.push({
        kind: "highContext",
        tone: "warning",
        percentText: contextPercentText,
      });
    }
  } else if (hasHighContext && contextPercentText !== undefined) {
    highlightSegments.push({
      kind: "highContext",
      tone: "warning",
      percentText: contextPercentText,
    });
  } else if (room.relayPaused) {
    highlightSegments.push({
      kind: "relayPaused",
      tone: "warning",
    });
  } else if (workspaceName && workspaceName.trim().length > 0) {
    highlightSegments.push({
      kind: "workspace",
      tone: "neutral",
      workspaceName: workspaceName.trim(),
    });
  }

  const rightFirstSlot: MobileHeaderRightFirstSlot =
    activeSubsessionsCount > 0 ? "subsessions" : canOpenWorkspaceSidebar ? "workspace" : "none";

  return {
    memberCount,
    needsYouCount,
    runningSubsessionsCount,
    activeSubsessionsCount,
    hasHighContext,
    contextPercentText,
    showControlsAlertDot: hasHighContext,
    rightFirstSlot,
    highlightSegments,
  };
}
