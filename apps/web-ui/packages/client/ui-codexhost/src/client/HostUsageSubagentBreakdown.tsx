import type { CSSProperties } from "react";
import { AltArrowDownIcon, AltArrowRightIcon } from "@solar-icons/react/linear";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";

import type {
  ThreadSubagentUsageEntry,
  ThreadUsageSubagentRollup,
} from "@codexhost/shared-contracts";

import css from "./HostUsageSubagentBreakdown.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];

export const SUBAGENT_USAGE_PREF_KEY = "codexhost.usagePopover.includeSubagents";

export function readIncludeSubagentsPref(): boolean {
  try {
    return window.localStorage.getItem(SUBAGENT_USAGE_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeIncludeSubagentsPref(enabled: boolean): void {
  try {
    window.localStorage.setItem(SUBAGENT_USAGE_PREF_KEY, enabled ? "1" : "0");
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

function decimal(value: number, digits = 1): string {
  return value.toFixed(digits).replace(/\.?0+$/u, "");
}

function formatTokenCount(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${decimal(value / 1_000)}K`;
  if (value < 1_000_000_000) return `${decimal(value / 1_000_000)}M`;
  return `${decimal(value / 1_000_000_000)}B`;
}

export function formatRollupCostText(
  costUsd: number | undefined,
  lowerBound: boolean,
): string | null {
  if (costUsd === undefined) return null;
  const formatted = `$${costUsd.toFixed(Math.abs(costUsd) >= 1 ? 2 : 3)}`;
  return lowerBound ? `≥${formatted}` : formatted;
}

export function rollupIncompleteNote(
  rollup: ThreadUsageSubagentRollup,
  t: Translate,
): string | undefined {
  const notes: string[] = [];
  if (rollup.unpricedModels?.length) {
    notes.push(`${t("usage.unpriced")}: ${rollup.unpricedModels.join(", ")}`);
  }
  if (rollup.incomplete) {
    notes.push(
      rollup.incompleteSubagentCount && rollup.incompleteSubagentCount > 0
        ? t("usage.subagents.incompleteCount", {
            count: String(rollup.incompleteSubagentCount),
          })
        : t("usage.subagents.incomplete"),
    );
  }
  return notes.length > 0 ? notes.join(" · ") : undefined;
}

function formatNodeContribution(
  node: {
    readonly totalCostUsd?: number | undefined;
    readonly totalTokens?: number | undefined;
    readonly unpricedModels?: readonly string[] | undefined;
    readonly incomplete?: boolean | undefined;
  },
  t: Translate,
): string {
  const parts: string[] = [];
  const incomplete = Boolean(node.incomplete || node.unpricedModels?.length);
  const costText = formatRollupCostText(node.totalCostUsd, incomplete);
  if (costText !== null) parts.push(costText);
  if (node.totalTokens !== undefined) parts.push(formatTokenCount(node.totalTokens));
  if (costText === null && incomplete) parts.push(t("usage.subagents.incompleteBadge"));
  if (parts.length === 0) return "—";
  return parts.join(" · ");
}

function subagentDisplayLabel(entry: ThreadSubagentUsageEntry, t: Translate): string {
  if (entry.title) return entry.title;
  const tail = entry.threadId.slice(-6);
  return tail ? `${t("usage.subagents.untitled")} · ${tail}` : t("usage.subagents.untitled");
}

export function UsagePopoverHeader({
  subagentRollup,
  includeSubagents,
  onToggle,
  t,
}: {
  subagentRollup: ThreadUsageSubagentRollup | undefined;
  includeSubagents: boolean;
  onToggle: () => void;
  t: Translate;
}) {
  return (
    <div className={css.headerRow}>
      <header>{t("usage.title")}</header>
      {subagentRollup && (
        <button
          type="button"
          className={css.toggle}
          aria-pressed={includeSubagents}
          data-usage-subagents-toggle=""
          onClick={onToggle}
        >
          <span>{`${t("usage.subagents.toggle")} (${subagentRollup.subagentCount})`}</span>
        </button>
      )}
    </div>
  );
}

export function HostUsageSubagentBreakdown({
  rollup,
  expanded,
  onToggleExpand,
  t,
}: {
  rollup: ThreadUsageSubagentRollup;
  expanded: boolean;
  onToggleExpand: () => void;
  t: Translate;
}) {
  const fallbackNote =
    rollup.totalCostUsd === undefined ? rollupIncompleteNote(rollup, t) : undefined;
  return (
    <section className={css.section} data-usage-subagents-section="">
      {fallbackNote && <p className={css.notice}>{fallbackNote}</p>}
      <button
        type="button"
        className={css.disclosure}
        aria-expanded={expanded}
        data-usage-subagents-breakdown-toggle=""
        onClick={onToggleExpand}
      >
        <UiIcon icon={expanded ? AltArrowDownIcon : AltArrowRightIcon} size={13} />
        <span>{t("usage.subagents.breakdown", { count: String(rollup.subagentCount) })}</span>
      </button>
      {expanded && (
        <ul className={css.list} data-usage-subagents-breakdown="">
          <li className={css.item} style={{ "--subagent-depth": 0 } as CSSProperties}>
            <span className={`${css.name} ${css.selfName}`}>{t("usage.subagents.self")}</span>
            <span className={css.value}>{formatNodeContribution(rollup.self, t)}</span>
          </li>
          {rollup.subagents.map((entry) => {
            const label = subagentDisplayLabel(entry, t);
            const depth = Math.min(5, Math.max(1, entry.depth));
            const detailTitle = [
              `${label} (${entry.threadId})`,
              entry.inputTokens !== undefined
                ? `${t("usage.tokens.io")}: ${formatTokenCount(entry.inputTokens)} / ${entry.outputTokens === undefined ? "—" : formatTokenCount(entry.outputTokens)}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <li
                key={entry.threadId}
                className={css.item}
                style={{ "--subagent-depth": depth } as CSSProperties}
              >
                <span className={css.name} title={detailTitle}>
                  {label}
                </span>
                <span className={css.value}>{formatNodeContribution(entry, t)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
