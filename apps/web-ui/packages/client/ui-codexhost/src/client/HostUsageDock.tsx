import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type {
  SessionListState,
  UseProjection,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { PropsLocale, SnapshotSelectorHook } from "@deepseek-ai/dsh-client-ui-slots";
import {
  createLayoutTask,
  Tooltip,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";

import type { CodexResetCreditsOutcome } from "@codexhost/shared-contracts";
import {
  CODEX_RESET_CREDITS_ERROR_CODES,
  formatAccountBalance,
  formatAccountCreditBalance,
  formatAccountCreditsCompactCountdown,
  formatAccountCreditsCompactExpiry,
  formatAccountCreditsResetCountdown,
  groupAccountCreditsWindows,
  localizeHarnessText,
} from "@codexhost/shared-contracts/constants";

import type {} from "./SessionHarnessIcon.tsx";
import { HostRpcError, opsStripApi } from "./api.ts";
import {
  getLiveQuotaEntry,
  localQuotaHarnessId,
  publishSessionLiveQuota,
  readOrbLiveQuotaCredits,
  subscribeLiveQuota,
} from "./live-quota-store.ts";
import type { CodexHostUsageProjection, HostAccountCredits, HostThreadUsage } from "./usage.ts";
import type { ThreadUsageSubagentRollup } from "@codexhost/shared-contracts";
import {
  formatRollupCostText,
  HostUsageSubagentBreakdown,
  readIncludeSubagentsPref,
  rollupIncompleteNote,
  UsagePopoverHeader,
  writeIncludeSubagentsPref,
} from "./HostUsageSubagentBreakdown.tsx";
import css from "./HostUsageDock.module.css";

type HostUsageDockProps = PropsLocale<"codexhostImport"> & {
  readonly sessionId: SessionId;
  readonly useSessions: SnapshotSelectorHook<SessionListState>;
  readonly useProjection: UseProjection;
};
type Translate = HostUsageDockProps["t"];

interface DetailRow {
  readonly label: string;
  readonly scopeLabel?: string;
  readonly value: string;
  readonly note?: string;
  readonly noteTitle?: string;
  readonly remaining?: number;
}

interface DetailGroup {
  readonly label: string;
  readonly title?: string;
  readonly rows: readonly DetailRow[];
}

const MEASURE_STYLE: CSSProperties = { visibility: "hidden", left: 0, top: 0 };
const HOVER_OPEN_DELAY_MS = 160;
const HOVER_CLOSE_DELAY_MS = 140;
const PANEL_EXIT_MS = 140;
const TAP_SLOP_PX = 8;
/** Countdowns stay hidden until this little time remains. */
const INDICATOR_SHOW_WITHIN_SECONDS = 50 * 60;
const MAX_INDICATOR_TIMER_MS = 60 * 60 * 1_000;

function decimal(value: number, digits = 1): string {
  return value.toFixed(digits).replace(/\.?0+$/u, "");
}

function tokenCount(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${decimal(value / 1_000)}K`;
  if (value < 1_000_000_000) return `${decimal(value / 1_000_000)}M`;
  return `${decimal(value / 1_000_000_000)}B`;
}

function percent(value: number): string {
  return `${decimal(value)}%`;
}

function contextPercent(usage: HostThreadUsage): number | undefined {
  return (
    usage.contextUsagePercent ??
    (usage.contextUsedTokens !== undefined &&
    usage.contextWindowTokens !== undefined &&
    usage.contextWindowTokens > 0
      ? (usage.contextUsedTokens / usage.contextWindowTokens) * 100
      : undefined)
  );
}

function tokenRate(value: number, t: Translate): string {
  return `${value >= 100 ? Math.round(value) : decimal(value)} ${t("usage.unit.tps")}`;
}

function latency(value: number, t: Translate): string {
  return value < 1_000
    ? `${Math.round(value)} ${t("usage.unit.ms")}`
    : `${decimal(value / 1_000)} ${t("usage.unit.seconds")}`;
}

function cost(usage: HostThreadUsage): string | null {
  if (usage.totalCostUsd === undefined) return null;
  const formatted = `$${usage.totalCostUsd.toFixed(usage.totalCostUsd >= 1 ? 2 : 3)}`;
  return usage.unpricedModels?.length ? `≥${formatted}` : formatted;
}

function credits(value: number, t: Translate): string {
  const amount = value > 0 && value < 0.001 ? "<0.001" : decimal(value, 3);
  return `${amount} ${t("usage.unit.credits")}`;
}

function resetTime(
  value: string | number | undefined,
  t: Translate,
  key: "usage.reset.at" | "usage.expires.at" = "usage.reset.at",
): string | null {
  if (value === undefined) return null;
  const date = new Date(typeof value === "number" ? value * 1_000 : value);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const today =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const locale = t("usage.dateLocale");
  const time = today
    ? t("usage.reset.today", {
        time: date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }),
      })
    : date.toLocaleString(locale, {
        month: locale === "zh-CN" ? "long" : "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
  return t(key, { time });
}

function quotaValue(used: number | undefined, limit: number | undefined, unit?: string): string {
  if (used === undefined || limit === undefined) return "";
  return `${decimal(used, 2)} / ${decimal(limit, 2)}${unit ? ` ${unit}` : ""}`;
}

function summaryParts(
  usage: HostThreadUsage | null,
  rollup: ThreadUsageSubagentRollup | undefined,
  t: Translate,
): string[] {
  const effectiveCost = rollup
    ? formatRollupCostText(
        rollup.totalCostUsd,
        Boolean(rollup.incomplete || rollup.unpricedModels?.length),
      )
    : usage !== null
      ? cost(usage)
      : null;
  if (usage === null && !rollup) return [];
  const result = [
    usage?.cacheHitRatePercent === undefined
      ? null
      : `${t("usage.cache.short")} ${percent(usage.cacheHitRatePercent)}`,
    usage?.outputTokensPerSecond !== undefined
      ? tokenRate(usage.outputTokensPerSecond, t)
      : usage?.apiOutputTokensPerSecond !== undefined
        ? `API ${tokenRate(usage.apiOutputTokensPerSecond, t)}`
        : null,
    effectiveCost,
  ].filter((value): value is string => value !== null);
  if (result.length > 0) return result;
  if (usage?.sessionOutputTokensPerSecond !== undefined)
    return [tokenRate(usage.sessionOutputTokensPerSecond, t)];
  const totalTokens = rollup ? rollup.totalTokens : usage?.totalTokens;
  if (totalTokens !== undefined) return [`${tokenCount(totalTokens)} ${t("usage.unit.tokens")}`];
  const context = usage ? contextPercent(usage) : undefined;
  if (context !== undefined) return [`${t("usage.context")}: ${percent(context)}`];
  return [];
}

function usageGroups(
  usage: HostThreadUsage | null,
  rollup: ThreadUsageSubagentRollup | undefined,
  t: Translate,
): DetailGroup[] {
  const groups: DetailGroup[] = [];
  if (usage !== null) {
    const speed: DetailRow[] = [];
    if (usage.outputTokensPerSecond !== undefined)
      speed.push({
        label: t("usage.speed"),
        value: tokenRate(usage.outputTokensPerSecond, t),
      });
    else if (usage.apiOutputTokensPerSecond !== undefined)
      speed.push({
        label: t("usage.speed.api"),
        value: tokenRate(usage.apiOutputTokensPerSecond, t),
      });
    if (usage.sessionOutputTokensPerSecond !== undefined)
      speed.push({
        label: t("usage.speed.average"),
        value: tokenRate(usage.sessionOutputTokensPerSecond, t),
      });
    const ttft = usage.latestRequestTimeToFirstOutputMs ?? usage.timeToFirstOutputMs;
    if (ttft !== undefined) speed.push({ label: t("usage.ttft"), value: latency(ttft, t) });
    if (speed.length) groups.push({ label: t("usage.group.performance"), rows: speed });

    const cache: DetailRow[] = [];
    if (usage.cacheHitRatePercent !== undefined)
      cache.push({
        label: t("usage.cache.latest"),
        value: percent(usage.cacheHitRatePercent),
      });
    if (usage.sessionCacheHitRatePercent !== undefined)
      cache.push({
        label: t("usage.cache.average"),
        value: percent(usage.sessionCacheHitRatePercent),
      });
    if (cache.length) groups.push({ label: t("usage.group.cache"), rows: cache });

    const session: DetailRow[] = [];
    if (usage.totalCredits !== undefined)
      session.push({ label: t("usage.credits"), value: credits(usage.totalCredits, t) });
    if (session.length) groups.push({ label: t("usage.group.session"), rows: session });
  }

  const tokenSource = rollup ?? usage;
  if (tokenSource !== null) {
    const tokens: DetailRow[] = [];
    const formattedCost = rollup
      ? formatRollupCostText(
          rollup.totalCostUsd,
          Boolean(rollup.incomplete || rollup.unpricedModels?.length),
        )
      : usage !== null
        ? cost(usage)
        : null;
    if (formattedCost !== null) {
      const note = rollup
        ? rollupIncompleteNote(rollup, t)
        : usage?.unpricedModels?.length
          ? `${t("usage.unpriced")}: ${usage.unpricedModels.join(", ")}`
          : undefined;
      tokens.push({
        label:
          tokenSource.costSource === "publicPrice" ? t("usage.cost.estimate") : t("usage.cost"),
        value: formattedCost,
        ...(note ? { note } : {}),
      });
    }
    if (tokenSource.inputTokens !== undefined || tokenSource.outputTokens !== undefined)
      tokens.push({
        label: t("usage.tokens.io"),
        value: `${tokenSource.inputTokens === undefined ? "—" : tokenCount(tokenSource.inputTokens)} / ${tokenSource.outputTokens === undefined ? "—" : tokenCount(tokenSource.outputTokens)}`,
      });
    if (
      tokenSource.cachedInputTokens !== undefined ||
      (tokenSource.cacheWriteInputTokens !== undefined && tokenSource.cacheWriteInputTokens > 0)
    )
      tokens.push({
        label:
          tokenSource.cacheWriteInputTokens !== undefined && tokenSource.cacheWriteInputTokens > 0
            ? t("usage.tokens.cacheReadWrite")
            : t("usage.tokens.cacheRead"),
        value:
          tokenSource.cacheWriteInputTokens !== undefined && tokenSource.cacheWriteInputTokens > 0
            ? `${tokenSource.cachedInputTokens === undefined ? "—" : tokenCount(tokenSource.cachedInputTokens)} / ${tokenCount(tokenSource.cacheWriteInputTokens)}`
            : tokenSource.cachedInputTokens === undefined
              ? "—"
              : tokenCount(tokenSource.cachedInputTokens),
      });
    if (tokenSource.totalTokens !== undefined)
      tokens.push({ label: t("usage.tokens.total"), value: tokenCount(tokenSource.totalTokens) });
    if (tokens.length) groups.push({ label: t("usage.group.tokens"), rows: tokens });
  }
  return groups;
}

function remainingPercent(used: number): number {
  return Math.min(100, Math.max(0, 100 - used));
}

function quotaColor(remaining: number): string {
  return remaining <= 10 ? "#c45c4a" : remaining <= 30 ? "#c9a227" : "#3d9a64";
}

function resetCreditsColor(nextExpiresAt: string | undefined, nowMs: number): string {
  if (!nextExpiresAt) return "#3d9a64";
  const timestamp = Date.parse(nextExpiresAt);
  if (!Number.isFinite(timestamp)) return "#3d9a64";
  const remainingMs = timestamp - nowMs;
  if (remainingMs <= 8 * 60 * 60 * 1_000) return "#c45c4a";
  if (remainingMs <= 24 * 60 * 60 * 1_000) return "#c9a227";
  return "#3d9a64";
}

function quotaGroups(
  usage: HostThreadUsage | null,
  account: HostAccountCredits | undefined,
  t: Translate,
  nowMs: number,
): DetailGroup[] {
  const groups: DetailGroup[] = [];
  const locale = t("usage.dateLocale");
  const resetSummary = (
    value: string | number | undefined,
  ): { text: string | null; title: string | undefined } => {
    if (value === undefined) return { text: null, title: undefined };
    const exact = resetTime(value, t) ?? undefined;
    const countdown = formatAccountCreditsResetCountdown(value, locale, nowMs);
    return { text: countdown ?? exact ?? null, title: exact };
  };
  // Match Desktop: account credits is one complete quota view. Thread plan
  // fields are a fallback, not extra windows to append to that same account.
  if (!account && usage) {
    const plan: DetailRow[] = [];
    for (const [label, used, reset] of [
      [t("usage.plan.fiveHour"), usage.planFiveHourUsedPercent, usage.planFiveHourResetsAtUnix],
      [t("usage.plan.sevenDay"), usage.planSevenDayUsedPercent, usage.planSevenDayResetsAtUnix],
    ] as const) {
      if (used === undefined) continue;
      const at = resetSummary(reset);
      plan.push({
        label,
        value: percent(remainingPercent(used)),
        remaining: remainingPercent(used),
        ...(at.text ? { note: at.text } : {}),
        ...(at.title ? { noteTitle: at.title } : {}),
      });
    }
    if (plan.length) groups.push({ label: t("usage.group.plan"), rows: plan });
  }

  if (account) {
    const periodLabel = (period: HostAccountCredits["periodType"]): string => {
      if (period === "five_hour") return t("usage.plan.fiveHour");
      if (period === "seven_day") return t("usage.plan.sevenDay");
      if (period === "daily") return t("usage.plan.daily");
      if (period === "weekly") return t("usage.plan.weekly");
      if (period === "monthly") return t("usage.plan.monthly");
      return t("usage.group.quota");
    };
    const groupedPeriodLabel = (period: HostAccountCredits["periodType"]): string => {
      if (period === "five_hour") return t("usage.plan.fiveHour.short");
      if (period === "seven_day") return t("usage.plan.sevenDay.short");
      if (period === "daily") return t("usage.plan.daily.short");
      if (period === "weekly") return t("usage.plan.weekly.short");
      if (period === "monthly") return t("usage.plan.monthly.short");
      return t("usage.group.quota");
    };
    const sections = groupAccountCreditsWindows(account, locale, periodLabel, groupedPeriodLabel);
    for (const [sectionIndex, section] of sections.entries()) {
      const isGrouped = section.title !== undefined;
      const accountRows: DetailRow[] = [];
      for (const window of section.windows) {
        const amount = quotaValue(window.used, window.limit, window.unit);
        const at = isGrouped
          ? {
              text:
                window.resetsAt !== undefined && window.usedPercent > 0
                  ? (formatAccountCreditsCompactCountdown(window.resetsAt, locale, nowMs) ??
                    resetTime(window.resetsAt, t))
                  : null,
              title:
                window.resetsAt === undefined
                  ? undefined
                  : (resetTime(window.resetsAt, t) ?? undefined),
            }
          : resetSummary(window.resetsAt);
        const note = [
          amount ? (isGrouped ? amount : `${t("usage.quota")}: ${amount}`) : null,
          at.text,
        ]
          .filter(Boolean)
          .join(" · ");
        accountRows.push({
          label: window.label,
          ...(window.scopeLabel ? { scopeLabel: window.scopeLabel } : {}),
          value: percent(remainingPercent(window.usedPercent)),
          remaining: remainingPercent(window.usedPercent),
          ...(note ? { note } : {}),
          ...(at.title ? { noteTitle: at.title } : {}),
        });
      }
      if (accountRows.length) {
        groups.push({
          label:
            section.title ??
            (sectionIndex === 0
              ? t("usage.group.quota")
              : `${t("usage.group.quota")}-${sectionIndex}`),
          ...(section.title ? { title: section.title } : {}),
          rows: accountRows,
        });
      }
    }
  }
  return groups;
}

type ResetRedeemPhase = "idle" | "confirming" | "submitting";
type ResetFeedbackTone = "success" | "info" | "warning" | "error";

interface ResetFeedback {
  readonly tone: ResetFeedbackTone;
  readonly text: string;
}

function resetOutcomeFeedback(outcome: CodexResetCreditsOutcome, t: Translate): ResetFeedback {
  if (outcome === "reset") {
    return { tone: "success", text: t("usage.resetCredits.outcome.reset") };
  }
  if (outcome === "nothingToReset") {
    return { tone: "info", text: t("usage.resetCredits.outcome.nothingToReset") };
  }
  if (outcome === "noCredit") {
    return { tone: "warning", text: t("usage.resetCredits.outcome.noCredit") };
  }
  return { tone: "info", text: t("usage.resetCredits.outcome.alreadyRedeemed") };
}

function resetErrorText(error: unknown, t: Translate): string {
  const code = error instanceof HostRpcError ? error.code : undefined;
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.AUTH_EXPIRED) {
    return t("usage.resetCredits.error.authExpired");
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.FORBIDDEN) {
    return t("usage.resetCredits.error.forbidden");
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.RATE_LIMITED) {
    return t("usage.resetCredits.error.rateLimited");
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT) {
    return t("usage.resetCredits.error.timeout");
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.CONCURRENT) {
    return t("usage.resetCredits.error.concurrent");
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.CREDENTIALS_UNAVAILABLE) {
    return t("usage.resetCredits.error.credentialsUnavailable");
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH) {
    return t("usage.resetCredits.error.accountMismatch");
  }
  if (code === -32601) {
    return t("usage.resetCredits.error.unsupported");
  }
  return t("usage.resetCredits.error.failed");
}

function ResetCreditsFooter({
  resetCredits,
  canRedeem,
  phase,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmRedeem,
  t,
  nowMs,
}: {
  resetCredits: NonNullable<HostAccountCredits["resetCredits"]>;
  canRedeem: boolean;
  phase: ResetRedeemPhase;
  onRequestConfirm: () => void;
  onCancelConfirm: () => void;
  onConfirmRedeem: () => void;
  t: Translate;
  nowMs: number;
}) {
  const locale = t("usage.dateLocale");
  const exactExpiry = resetTime(resetCredits.nextExpiresAt, t, "usage.expires.at") ?? undefined;
  const compactExpiry =
    resetCredits.nextExpiresAt !== undefined
      ? (formatAccountCreditsCompactExpiry(resetCredits.nextExpiresAt, locale, nowMs) ??
        exactExpiry)
      : null;
  const color = resetCreditsColor(resetCredits.nextExpiresAt, nowMs);
  const submitting = phase === "submitting";
  return (
    <div
      className={css.resetCreditsFooter}
      style={{ "--reset-credits-color": color } as CSSProperties}
    >
      <div className={css.resetCreditsHeader}>
        <span className={css.resetCreditsLeft} title={exactExpiry}>
          <svg className={css.resetCreditsIcon} viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.25 5.25a1 1 0 0 1 1-1h9.5a1 1 0 0 1 1 1v1.45a1.3 1.3 0 0 0 0 2.6v1.45a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1V9.3a1.3 1.3 0 0 0 0-2.6V5.25Z" />
            <path d="M6 4.5v7" strokeDasharray="1.5 1.8" />
          </svg>
          <span className={css.resetCreditsCopy}>
            <span>{t("usage.resetCredits.short")}</span>
            {compactExpiry && <span className={css.resetCreditsExpiry}> · {compactExpiry}</span>}
          </span>
        </span>
        <span className={css.resetCreditsPill}>
          {t("usage.resetCredits.count", { count: String(resetCredits.availableCount) })}
        </span>
      </div>
      {canRedeem && phase === "idle" && (
        <button
          type="button"
          className={css.resetCreditsUseButton}
          data-reset-credits-action="use"
          onClick={onRequestConfirm}
        >
          {t("usage.resetCredits.use")}
        </button>
      )}
      {canRedeem && (phase === "confirming" || phase === "submitting") && (
        <div className={css.resetCreditsConfirm} data-reset-credits-confirm="">
          <p className={css.resetCreditsConfirmText}>{t("usage.resetCredits.confirmWarning")}</p>
          <div className={css.resetCreditsConfirmActions}>
            <button
              type="button"
              className={css.resetCreditsCancelButton}
              data-reset-credits-action="cancel"
              disabled={submitting}
              onClick={onCancelConfirm}
            >
              {t("usage.resetCredits.cancel")}
            </button>
            <button
              type="button"
              className={css.resetCreditsConfirmButton}
              data-reset-credits-action="confirm"
              disabled={submitting}
              onClick={onConfirmRedeem}
            >
              {submitting ? t("usage.resetCredits.submitting") : t("usage.resetCredits.confirm")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ContextSummary({ usage, t }: { usage: HostThreadUsage | null; t: Translate }) {
  if (usage === null) return null;
  const usedPercent = contextPercent(usage);
  if (usedPercent === undefined) return null;
  const value =
    usage.contextWindowTokens === undefined
      ? percent(usedPercent)
      : `${percent(usedPercent)} / ${tokenCount(usage.contextWindowTokens)}`;
  return (
    <section className={css.context}>
      <div className={css.contextRow}>
        <span>{t("usage.context")}</span>
        <strong>{value}</strong>
      </div>
      <div
        className={css.progressTrack}
        role="progressbar"
        aria-label={t("usage.context")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.max(0, usedPercent))}
      >
        <span
          className={css.progressFill}
          style={{ width: `${Math.min(100, Math.max(0, usedPercent))}%` }}
        />
      </div>
    </section>
  );
}

function DetailGroups({ groups }: { groups: readonly DetailGroup[] }): ReactNode {
  return groups.map((group) => (
    <section className={css.group} key={group.label}>
      <h3>{group.label}</h3>
      <dl>
        {group.rows.map((row) => (
          <div className={css.detail} key={`${row.label}:${row.value}`}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
            {row.note && <p>{row.note}</p>}
          </div>
        ))}
      </dl>
    </section>
  ));
}

function ComposerIndicators({
  indicators,
  t,
}: {
  indicators: HostThreadUsage["composerIndicators"];
  t: Translate;
}) {
  const [tick, setTick] = useState(0);
  const [clipped, setClipped] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const nowMs = Date.now();
  const nowSec = nowMs / 1_000;
  const pending = indicators?.filter(({ expiresAtUnix }) => expiresAtUnix > nowSec) ?? [];
  const active = pending.filter(
    ({ expiresAtUnix }) => expiresAtUnix - nowSec <= INDICATOR_SHOW_WITHIN_SECONDS,
  );
  const nextRefreshMs =
    pending.length === 0
      ? null
      : Math.min(
          MAX_INDICATOR_TIMER_MS,
          Math.min(
            ...pending.map(({ expiresAtUnix }) => {
              const remainingMs = expiresAtUnix * 1_000 - nowMs;
              if (remainingMs > INDICATOR_SHOW_WITHIN_SECONDS * 1_000) {
                return remainingMs - INDICATOR_SHOW_WITHIN_SECONDS * 1_000;
              }
              return remainingMs % 60_000 || 60_000;
            }),
          ) + 50,
        );

  useEffect(() => {
    if (nextRefreshMs === null) return;
    const bump = (): void => setTick((value) => value + 1);
    const timer = window.setTimeout(bump, nextRefreshMs);
    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") bump();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [indicators, nextRefreshMs, tick]);

  useEffect(() => {
    const el = rootRef.current;
    if (el === null) {
      setClipped(false);
      return;
    }
    const dock = el.closest<HTMLElement>("[data-composer-dock]");
    const container = dock?.parentElement ?? dock;
    const check = (): void => {
      setClipped((current) => {
        if (!current) return el.scrollWidth > el.clientWidth + 0.5;
        if (!dock || !container) return false;
        const containerStyle = window.getComputedStyle(container);
        const available =
          container.clientWidth -
          (parseFloat(containerStyle.paddingLeft) || 0) -
          (parseFloat(containerStyle.paddingRight) || 0);
        const gap = parseFloat(window.getComputedStyle(dock).columnGap) || 0;
        const needed = dock.scrollWidth + (dock.scrollWidth > 0 ? gap : 0) + el.scrollWidth;
        return needed > available - 2;
      });
    };
    check();
    const layoutTask = createLayoutTask(el, check);
    const observer = new ResizeObserver(() => {
      if (layoutTask.deferIfMoving()) return;
      check();
    });
    observer.observe(el);
    if (dock) observer.observe(dock);
    if (container && container !== dock) observer.observe(container);
    return () => {
      layoutTask.dispose();
      observer.disconnect();
    };
  }, [active.length]);

  if (active.length === 0) return null;
  const locale = t("usage.dateLocale");
  return (
    <span
      ref={rootRef}
      className={`${css.anchor} ${css.indicatorGroup}`}
      data-composer-stat="codexhost-indicators"
      data-clipped={clipped || undefined}
    >
      {active.map((indicator) => {
        const minutes = Math.ceil((indicator.expiresAtUnix - nowSec) / 60);
        const remaining = t("usage.indicator.remaining", { minutes: String(minutes) });
        const label = indicator.label ? localizeHarnessText(indicator.label, locale) : "";
        const tooltip = indicator.tooltip ? localizeHarnessText(indicator.tooltip, locale) : "";
        const summary = [label, tooltip, remaining].filter(Boolean).join(" · ");
        return (
          <Tooltip
            key={indicator.id}
            label={summary}
            side="top"
            portal
            openOnClick
            disabled={clipped}
          >
            <button
              type="button"
              className={`${css.pill} ${css.indicatorPill}`}
              data-indicator-id={indicator.id}
              aria-label={summary}
            >
              <svg className={css.indicatorIcon} viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 8v4l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0" />
              </svg>
              <span>{`${minutes}m`}</span>
            </button>
          </Tooltip>
        );
      })}
    </span>
  );
}

interface UsageDockBoundaryProps {
  readonly projection: unknown;
  readonly harnessId: string | undefined;
  readonly children: ReactNode;
}

interface UsageDockBoundaryState {
  readonly failed: boolean;
  readonly projection: unknown;
  readonly harnessId: string | undefined;
}

/**
 * Local isolation boundary so a single malformed usage/quota payload never escapes
 * into the slot boundary and permanently abdicates `codexhost.usage` across sessions.
 */
class UsageDockBoundary extends Component<UsageDockBoundaryProps, UsageDockBoundaryState> {
  override state: UsageDockBoundaryState = {
    failed: false,
    projection: this.props.projection,
    harnessId: this.props.harnessId,
  };

  static getDerivedStateFromError(): Partial<UsageDockBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: UsageDockBoundaryProps,
    state: UsageDockBoundaryState,
  ): Partial<UsageDockBoundaryState> | null {
    if (props.projection !== state.projection || props.harnessId !== state.harnessId) {
      return {
        projection: props.projection,
        harnessId: props.harnessId,
        ...(state.failed ? { failed: false } : {}),
      };
    }
    return null;
  }

  override componentDidCatch(error: unknown): void {
    console.error("HostUsageDock render failed:", error);
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/** Independent metrics and remaining-quota controls, backed by the same projection. */
export function HostUsageDock({ sessionId, useSessions, useProjection, t }: HostUsageDockProps) {
  const projection = useProjection("codexhostUsage");
  const harness = useProjection("harnessIdentity");
  const harnessId = useSessions((s) => {
    const values = s.byId[sessionId]?.projectionValues;
    return localQuotaHarnessId(
      sessionId,
      harness?.id,
      values?.remoteHost?.hostId ?? values?.threadReference?.hostId,
    );
  });
  return (
    <UsageDockBoundary key={sessionId} projection={projection} harnessId={harness?.id}>
      <HostUsageDockBody
        projection={projection}
        harness={harness}
        localHarnessId={harnessId}
        t={t}
      />
    </UsageDockBoundary>
  );
}

function HostUsageDockBody({
  projection,
  harness,
  localHarnessId: harnessId,
  t,
}: {
  localHarnessId: string | undefined;
  projection: CodexHostUsageProjection | null | undefined;
  harness: { readonly id: string; readonly name: string } | null | undefined;
  t: Translate;
}) {
  const usage = projection?.usage ?? null;
  const subagentRollup = projection?.subagentRollup;
  const projectedAccount = projection?.accountCredits;
  const projectedBalance = projection?.accountBalance;
  const [includeSubagents, setIncludeSubagents] = useState<boolean>(readIncludeSubagentsPref);
  const [breakdownExpanded, setBreakdownExpanded] = useState(false);
  const activeRollup = includeSubagents ? subagentRollup : undefined;
  const handleToggleIncludeSubagents = useCallback(() => {
    setIncludeSubagents((prev) => {
      const next = !prev;
      writeIncludeSubagentsPref(next);
      return next;
    });
  }, []);
  const harnessName = harness?.name;
  const [orbSyncedAccount, setOrbSyncedAccount] = useState<HostAccountCredits | undefined>(() =>
    projectedAccount === undefined && projectedBalance === undefined
      ? readOrbLiveQuotaCredits(harnessId)
      : undefined,
  );
  const [redeemedAccount, setRedeemedAccount] = useState<HostAccountCredits | undefined>(undefined);
  const [resetPhase, setResetPhase] = useState<ResetRedeemPhase>("idle");
  const [resetFeedback, setResetFeedback] = useState<ResetFeedback | null>(null);
  const resetKeyRef = useRef<string | null>(null);
  const resetAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const lastSessionHarnessRef = useRef<string | undefined>(harnessId);
  const lastSessionSeqRef = useRef(0);

  // Only local sessions exchange live quota updates with the floating orb.
  useEffect(() => {
    if (lastSessionHarnessRef.current !== harnessId) {
      lastSessionHarnessRef.current = harnessId;
      lastSessionSeqRef.current = 0;
    }
    setRedeemedAccount(undefined);
    if (!harnessId) {
      setOrbSyncedAccount(undefined);
      return;
    }
    if (projectedAccount !== undefined) {
      setOrbSyncedAccount(undefined);
      publishSessionLiveQuota({
        harnessId,
        ...(harnessName ? { harnessName } : {}),
        accountCredits: projectedAccount,
        ...(projectedBalance !== undefined ? { accountBalance: projectedBalance } : {}),
      });
      lastSessionSeqRef.current = getLiveQuotaEntry(harnessId)?.seq ?? lastSessionSeqRef.current;
    } else if (projectedBalance !== undefined) {
      setOrbSyncedAccount(undefined);
      publishSessionLiveQuota({
        harnessId,
        ...(harnessName ? { harnessName } : {}),
        accountBalance: projectedBalance,
      });
      lastSessionSeqRef.current = getLiveQuotaEntry(harnessId)?.seq ?? lastSessionSeqRef.current;
    } else if (
      harnessId === "codex" &&
      usage !== null &&
      (usage.planFiveHourUsedPercent !== undefined || usage.planSevenDayUsedPercent !== undefined)
    ) {
      setOrbSyncedAccount(undefined);
      publishSessionLiveQuota({
        harnessId,
        ...(harnessName ? { harnessName } : {}),
        fallbackUsage: usage,
      });
      lastSessionSeqRef.current = getLiveQuotaEntry(harnessId)?.seq ?? lastSessionSeqRef.current;
    } else {
      setOrbSyncedAccount(readOrbLiveQuotaCredits(harnessId));
    }
  }, [harnessId, harnessName, projectedAccount, projectedBalance, usage]);

  // Apply fresher account credits fetched by the floating orb (e.g. manual refresh) for this Harness.
  useEffect(() => {
    if (!harnessId) return;
    return subscribeLiveQuota((entry) => {
      if (
        entry.source === "orb" &&
        entry.harnessId === harnessId &&
        entry.accountCredits !== undefined &&
        entry.seq > lastSessionSeqRef.current
      ) {
        setOrbSyncedAccount(entry.accountCredits);
        setRedeemedAccount(undefined);
      }
    });
  }, [harnessId]);

  const account = redeemedAccount ?? orbSyncedAccount ?? projectedAccount;
  const indicators = harness?.id === "codex" ? undefined : usage?.composerIndicators;
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!quotaOpen) {
      setResetPhase("idle");
      setResetFeedback(null);
      resetKeyRef.current = null;
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [quotaOpen]);
  useEffect(
    () => () => {
      resetAbortRef.current?.abort();
      refreshAbortRef.current?.abort();
    },
    [],
  );

  const canRedeemResetCredit =
    harnessId === "codex" &&
    account?.resetCredits !== undefined &&
    account.resetCredits.availableCount > 0;

  const handleRequestConfirm = useCallback(() => {
    if (!canRedeemResetCredit || resetPhase === "submitting") return;
    resetKeyRef.current = randomUUID();
    setResetFeedback(null);
    setResetPhase("confirming");
  }, [canRedeemResetCredit, resetPhase]);

  const handleCancelConfirm = useCallback(() => {
    if (resetPhase === "submitting") return;
    resetKeyRef.current = null;
    setResetPhase("idle");
    setResetFeedback(null);
  }, [resetPhase]);

  const handleConfirmRedeem = useCallback(() => {
    if (resetPhase === "submitting") return;
    const idempotencyKey = resetKeyRef.current ?? randomUUID();
    resetKeyRef.current = idempotencyKey;
    setResetPhase("submitting");
    setResetFeedback(null);
    const controller = new AbortController();
    resetAbortRef.current = controller;
    void opsStripApi
      .consumeCodexResetCredit(idempotencyKey, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        resetKeyRef.current = null;
        setResetPhase("idle");
        setResetFeedback(resetOutcomeFeedback(result.outcome, t));
        if (result.accountCredits && result.freshness === "live") {
          setRedeemedAccount(result.accountCredits);
          publishSessionLiveQuota({
            harnessId: "codex",
            harnessName: harnessName ?? "Codex",
            accountCredits: result.accountCredits,
          });
          lastSessionSeqRef.current = getLiveQuotaEntry("codex")?.seq ?? lastSessionSeqRef.current;
        } else if (result.accountId) {
          const refreshController = new AbortController();
          refreshAbortRef.current?.abort();
          refreshAbortRef.current = refreshController;
          void opsStripApi
            .inspectCodexAccountUsage(result.accountId, refreshController.signal, true)
            .then((refreshed) => {
              if (
                refreshController.signal.aborted ||
                refreshed.freshness !== "live" ||
                !refreshed.accountCredits
              ) {
                return;
              }
              setRedeemedAccount(refreshed.accountCredits);
              publishSessionLiveQuota({
                harnessId: "codex",
                harnessName: harnessName ?? "Codex",
                accountCredits: refreshed.accountCredits,
              });
              lastSessionSeqRef.current =
                getLiveQuotaEntry("codex")?.seq ?? lastSessionSeqRef.current;
            })
            .catch(() => undefined)
            .finally(() => {
              if (refreshAbortRef.current === refreshController) {
                refreshAbortRef.current = null;
              }
            });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResetPhase("confirming");
        setResetFeedback({ tone: "error", text: resetErrorText(error, t) });
      })
      .finally(() => {
        if (resetAbortRef.current === controller) {
          resetAbortRef.current = null;
        }
      });
  }, [harnessName, resetPhase, t]);
  const summary = useMemo(() => summaryParts(usage, activeRollup, t), [usage, activeRollup, t]);
  const groups = useMemo(() => usageGroups(usage, activeRollup, t), [usage, activeRollup, t]);
  const quotas = useMemo(() => quotaGroups(usage, account, t, nowMs), [usage, account, t, nowMs]);
  const firstScopedIndex = useMemo(
    () => quotas.findIndex((group) => group.title !== undefined),
    [quotas],
  );
  const primary = quotas.flatMap((group) => group.rows).find((row) => row.remaining !== undefined);
  const creditBalanceText = formatAccountCreditBalance(
    account?.creditBalance,
    t("usage.dateLocale"),
  );
  const accountBalanceText = projection?.accountBalance
    ? formatAccountBalance(projection.accountBalance, t("usage.dateLocale"))
    : null;
  const quotaFooterText = creditBalanceText ?? accountBalanceText;
  const quotaFooterLabel = creditBalanceText ? t("usage.creditBalance") : t("opsStrip.balance");
  const hasContext = usage !== null && contextPercent(usage) !== undefined;
  const summaryText =
    summary.length > 0
      ? summary.join(" · ")
      : subagentRollup !== undefined
        ? activeRollup !== undefined
          ? t("usage.subagents.incompleteBadge")
          : t("usage.title")
        : "";
  const hasUsageControl =
    (summary.length > 0 && (groups.length > 0 || hasContext)) || subagentRollup !== undefined;
  const hasQuotaControl = Boolean(primary || quotaFooterText);
  return (
    <>
      {hasQuotaControl && (
        <UsagePopover
          stat="codexhost-quota"
          onOpenChange={setQuotaOpen}
          lockOpen={resetPhase !== "idle" || resetFeedback !== null}
          disableDismiss={resetPhase === "submitting"}
          panelStyle={
            primary
              ? ({ "--quota-color": quotaColor(primary.remaining ?? 100) } as CSSProperties)
              : undefined
          }
          label={
            primary
              ? `${t("usage.quota.remaining")}: ${primary.value}`
              : `${quotaFooterLabel}: ${quotaFooterText}`
          }
          title={t("usage.quota.details")}
          trigger={
            primary ? (
              <>
                <svg
                  className={css.quotaRing}
                  style={{ stroke: quotaColor(primary.remaining ?? 100) }}
                  viewBox="0 0 20 20"
                  aria-hidden="true"
                >
                  <circle className={css.ringTrack} cx="10" cy="10" r="7" />
                  <circle
                    cx="10"
                    cy="10"
                    r="7"
                    pathLength="100"
                    strokeDasharray={`${primary.remaining} 100`}
                    transform="rotate(-90 10 10)"
                  />
                </svg>
                <span>{primary.value}</span>
              </>
            ) : (
              <span>{quotaFooterText}</span>
            )
          }
        >
          {quotas.map((group, groupIndex) => (
            <section
              className={css.quotaGroup}
              data-scoped-group={group.title ? "" : undefined}
              key={group.label}
              aria-label={group.label}
            >
              {group.title && <h4 className={css.quotaGroupTitle}>{group.title}</h4>}
              {group.rows.map((row, index) => (
                <div
                  className={css.quotaRow}
                  data-hero-row={groupIndex === firstScopedIndex && index === 0 ? "" : undefined}
                  key={`${row.scopeLabel ?? ""}:${row.label}:${index}`}
                  style={{ "--quota-color": quotaColor(row.remaining ?? 100) } as CSSProperties}
                >
                  <div className={css.quotaHeading}>
                    <div
                      className={css.quotaDescription}
                      title={group.title && !row.note ? row.noteTitle : undefined}
                    >
                      <span>
                        {row.scopeLabel ? (
                          <>
                            <span>{row.scopeLabel}</span> · {row.label}
                          </>
                        ) : (
                          row.label
                        )}
                      </span>
                      {group.title
                        ? row.note && (
                            <span className={css.quotaInlineNote} title={row.noteTitle}>
                              · {row.note}
                            </span>
                          )
                        : row.note && <p title={row.noteTitle}>{row.note}</p>}
                    </div>
                    <strong>
                      {row.remaining !== undefined && !group.title && (
                        <span className={css.remainingLabel}>{t("usage.quota.remaining")} </span>
                      )}
                      <span className={css.remainingValue}>{row.value}</span>
                    </strong>
                  </div>
                  {row.remaining !== undefined && (
                    <div
                      className={css.progressTrack}
                      role="progressbar"
                      aria-label={`${row.scopeLabel ? `${row.scopeLabel} · ${row.label}` : row.label}: ${t("usage.quota.remaining")}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={row.remaining}
                    >
                      <span className={css.quotaFill} style={{ width: `${row.remaining}%` }} />
                    </div>
                  )}
                </div>
              ))}
            </section>
          ))}
          {quotaFooterText && (
            <div
              className={css.creditBalanceFooter}
              data-has-windows={quotas.length > 0 ? "" : undefined}
              data-credit-balance-footer=""
            >
              <span className={css.creditBalanceLabel}>{quotaFooterLabel}</span>
              <strong className={css.creditBalanceValue}>{quotaFooterText}</strong>
            </div>
          )}
          {account?.resetCredits && (
            <ResetCreditsFooter
              resetCredits={account.resetCredits}
              canRedeem={canRedeemResetCredit}
              phase={resetPhase}
              onRequestConfirm={handleRequestConfirm}
              onCancelConfirm={handleCancelConfirm}
              onConfirmRedeem={handleConfirmRedeem}
              t={t}
              nowMs={nowMs}
            />
          )}
          {resetFeedback && (
            <div
              className={css.resetCreditsFeedback}
              data-tone={resetFeedback.tone}
              data-reset-credits-feedback=""
              role="status"
            >
              {resetFeedback.text}
            </div>
          )}
        </UsagePopover>
      )}
      <ComposerIndicators indicators={indicators} t={t} />
      {hasUsageControl && (
        <UsagePopover
          stat="codexhost-usage"
          label={`${t("usage.title")}: ${summaryText}`}
          title={t("usage.details")}
          trigger={<span className={css.label}>{summaryText}</span>}
        >
          <UsagePopoverHeader
            subagentRollup={subagentRollup}
            includeSubagents={includeSubagents}
            onToggle={handleToggleIncludeSubagents}
            t={t}
          />
          <ContextSummary usage={usage} t={t} />
          <DetailGroups groups={groups} />
          {activeRollup && (
            <HostUsageSubagentBreakdown
              rollup={activeRollup}
              expanded={breakdownExpanded}
              onToggleExpand={() => setBreakdownExpanded((prev) => !prev)}
              t={t}
            />
          )}
        </UsagePopover>
      )}
    </>
  );
}

function UsagePopover({
  stat,
  label,
  title,
  trigger,
  children,
  panelStyle,
  onOpenChange,
  lockOpen = false,
  disableDismiss = false,
}: {
  stat: string;
  label: string;
  title: string;
  trigger: ReactNode;
  children: ReactNode;
  panelStyle?: CSSProperties;
  onOpenChange?: (open: boolean) => void;
  lockOpen?: boolean;
  disableDismiss?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { mounted, leaving } = usePresenceExit(open, PANEL_EXIT_MS);
  const lastPositionRef = useRef<CSSProperties | null>(null);
  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);
  const pinned = useRef(false);
  const lockOpenRef = useRef(lockOpen);
  lockOpenRef.current = lockOpen;
  useEffect(() => {
    if (lockOpen && open) pinned.current = true;
  }, [lockOpen, open]);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const tapOrigin = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const position = useAnchoredPosition({
    open,
    anchorRef: rootRef,
    panelRef,
    side: "top",
    gap: 8,
    margin: 12,
  });
  if (open && position !== null) {
    lastPositionRef.current = position;
  }
  const effectivePosition = leaving ? (lastPositionRef.current ?? position) : position;
  const isPositioned = effectivePosition !== null;
  const cancelOpen = useCallback(() => {
    if (openTimer.current === null) return;
    window.clearTimeout(openTimer.current);
    openTimer.current = null;
  }, []);
  const cancelClose = useCallback(() => {
    if (closeTimer.current === null) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  const close = useCallback(() => {
    cancelOpen();
    cancelClose();
    pinned.current = false;
    setOpen(false);
  }, [cancelClose, cancelOpen]);
  const scheduleOpen = useCallback(() => {
    cancelClose();
    if (open) return;
    if (leaving) {
      cancelOpen();
      setOpen(true);
      return;
    }
    cancelOpen();
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      setOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  }, [cancelClose, cancelOpen, leaving, open]);
  const scheduleClose = useCallback(() => {
    cancelOpen();
    cancelClose();
    if (lockOpenRef.current) return;
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      if (
        !pinned.current &&
        !lockOpenRef.current &&
        rootRef.current?.matches(":hover") !== true &&
        panelRef.current?.matches(":hover") !== true &&
        !rootRef.current?.contains(document.activeElement) &&
        !panelRef.current?.contains(document.activeElement)
      )
        setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [cancelClose, cancelOpen]);

  useDismissOnOutsidePointer(rootRef, open && !disableDismiss, close, panelRef);
  useEffect(() => {
    if (!open || disableDismiss) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [close, disableDismiss, open]);
  useEffect(
    () => () => {
      if (openTimer.current !== null) window.clearTimeout(openTimer.current);
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );
  return (
    <span
      ref={rootRef}
      className={css.anchor}
      data-composer-stat={stat}
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse") return;
        scheduleOpen();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "mouse") return;
        scheduleClose();
      }}
    >
      <button
        type="button"
        className={css.pill}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onFocus={(event) => {
          if (!event.currentTarget.matches(":focus-visible")) return;
          cancelClose();
          setOpen(true);
        }}
        onBlur={scheduleClose}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse") {
            tapOrigin.current = null;
            return;
          }
          tapOrigin.current = { x: event.clientX, y: event.clientY, moved: false };
        }}
        onPointerMove={(event) => {
          const origin = tapOrigin.current;
          if (!origin || origin.moved) return;
          if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > TAP_SLOP_PX) {
            origin.moved = true;
          }
        }}
        onPointerCancel={() => {
          if (tapOrigin.current) tapOrigin.current.moved = true;
        }}
        onClick={() => {
          const origin = tapOrigin.current;
          tapOrigin.current = null;
          if (origin?.moved) return;
          cancelOpen();
          cancelClose();
          if (open && pinned.current) {
            if (!disableDismiss) close();
          } else {
            pinned.current = true;
            setOpen(true);
          }
        }}
      >
        {trigger}
      </button>
      {mounted &&
        createPortal(
          <div
            ref={panelRef}
            className={`${css.panel} ${stat === "codexhost-quota" ? css.quotaPanel : ""}`}
            data-positioned={isPositioned ? "true" : undefined}
            data-leaving={leaving ? "true" : undefined}
            aria-hidden={leaving || undefined}
            inert={leaving || undefined}
            style={{ ...panelStyle, ...(effectivePosition ?? MEASURE_STYLE) }}
            role="dialog"
            aria-label={title}
            onPointerEnter={(event) => {
              if (event.pointerType !== "mouse" || leaving) return;
              cancelClose();
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== "mouse" || leaving) return;
              scheduleClose();
            }}
            onFocus={cancelClose}
            onBlur={scheduleClose}
          >
            {children}
          </div>,
          document.body,
        )}
    </span>
  );
}
