/** Pure aggregation and formatting helpers for Group Chat member context and total cost. */
import type {
  GroupMember,
  GroupMemberUsageSnapshot,
  ThreadUsageSnapshot,
} from "@codexhost/shared-contracts";

export const GROUP_CONTEXT_WARN_PERCENT = 75;
export const GROUP_CONTEXT_CRITICAL_PERCENT = 90;

export type GroupContextTone = "normal" | "warn" | "critical";

export interface GroupUsageSummary {
  readonly totalCostUsd: number | undefined;
  readonly isCostLowerBound: boolean;
  readonly pricedMemberCount: number;
  readonly activeMemberCount: number;
  readonly totalCredits: number | undefined;
  readonly maxContextPercent: number | undefined;
  readonly maxContextTone: GroupContextTone;
  readonly highContextCount: number;
}

function trimDecimal(value: number, digits = 1): string {
  return value.toFixed(digits).replace(/\.?0+$/u, "");
}

export function formatGroupTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0";
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${trimDecimal(value / 1_000)}K`;
  if (value < 1_000_000_000) return `${trimDecimal(value / 1_000_000)}M`;
  return `${trimDecimal(value / 1_000_000_000)}B`;
}

export function formatGroupUsd(amount: number, lowerBound = false): string {
  const formatted = `$${amount.toFixed(amount >= 1 ? 2 : 3)}`;
  return lowerBound ? `≥${formatted}` : formatted;
}

export function formatGroupCredits(value: number): string {
  if (value > 0 && value < 0.001) return "<0.001";
  return trimDecimal(value, 3);
}

export function formatGroupPercent(value: number): string {
  const clamped = Math.max(0, Math.min(100, value));
  return `${Math.round(clamped)}%`;
}

export function resolveMemberContextPercent(
  usage: ThreadUsageSnapshot | null | undefined,
): number | undefined {
  if (!usage) return undefined;
  const raw =
    usage.contextUsagePercent ??
    (usage.contextUsedTokens !== undefined &&
    usage.contextWindowTokens !== undefined &&
    usage.contextWindowTokens > 0
      ? (usage.contextUsedTokens / usage.contextWindowTokens) * 100
      : undefined);
  if (raw === undefined || !Number.isFinite(raw)) return undefined;
  return Math.max(0, Math.min(100, raw));
}

export function resolveContextTone(percent: number | undefined): GroupContextTone {
  if (percent === undefined) return "normal";
  if (percent >= GROUP_CONTEXT_CRITICAL_PERCENT) return "critical";
  if (percent >= GROUP_CONTEXT_WARN_PERCENT) return "warn";
  return "normal";
}

function hasUnpricedActivity(snapshot: GroupMemberUsageSnapshot): boolean {
  if (snapshot.error !== undefined) return true;
  const usage = snapshot.usage;
  if (!usage) return false;
  return (
    (usage.totalTokens ?? 0) > 0 ||
    (usage.inputTokens ?? 0) > 0 ||
    (usage.outputTokens ?? 0) > 0 ||
    (usage.contextUsedTokens ?? 0) > 0
  );
}

export function summarizeGroupUsage(
  members: readonly GroupMember[],
  snapshotsByMemberId: ReadonlyMap<string, GroupMemberUsageSnapshot>,
): GroupUsageSummary {
  const activeMembers = members.filter((member) => member.status !== "removed");
  let costSum = 0;
  let pricedMemberCount = 0;
  let isCostLowerBound = false;
  let creditsSum = 0;
  let creditsMemberCount = 0;
  let maxContextPercent: number | undefined;
  let highContextCount = 0;

  for (const member of activeMembers) {
    const snapshot = snapshotsByMemberId.get(member.memberId);
    if (!snapshot) continue;
    const usage = snapshot.usage;

    if (usage?.totalCostUsd !== undefined && Number.isFinite(usage.totalCostUsd)) {
      costSum += usage.totalCostUsd;
      pricedMemberCount += 1;
      if (usage.unpricedModels && usage.unpricedModels.length > 0) {
        isCostLowerBound = true;
      }
    } else if (hasUnpricedActivity(snapshot)) {
      isCostLowerBound = true;
    }

    if (usage?.totalCredits !== undefined && Number.isFinite(usage.totalCredits)) {
      creditsSum += usage.totalCredits;
      creditsMemberCount += 1;
    }

    const contextPct = resolveMemberContextPercent(usage);
    if (contextPct !== undefined) {
      if (maxContextPercent === undefined || contextPct > maxContextPercent) {
        maxContextPercent = contextPct;
      }
      if (contextPct >= GROUP_CONTEXT_WARN_PERCENT) {
        highContextCount += 1;
      }
    }
  }

  return {
    totalCostUsd: pricedMemberCount > 0 ? costSum : undefined,
    isCostLowerBound: pricedMemberCount > 0 ? isCostLowerBound : false,
    pricedMemberCount,
    activeMemberCount: activeMembers.length,
    totalCredits: creditsMemberCount > 0 ? creditsSum : undefined,
    maxContextPercent,
    maxContextTone: resolveContextTone(maxContextPercent),
    highContextCount,
  };
}
