import {
  accountCreditsWindowLabel,
  formatAccountCreditBalance,
  type AccountCreditsSnapshot,
  type CodexAccountSummary,
} from "@codexhost/shared-contracts";

import { formatRendererCreditsReset, rendererCreditsTone } from "../renderer-credits-control.js";
import { formatRendererCreditsPercent } from "../renderer-usage-control.js";
import { renderAccountResetTime } from "./accounts-reset-time.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export type AccountUsageViewState =
  | { readonly status: "loading" }
  | { readonly status: "empty" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly credits: AccountCreditsSnapshot;
      readonly freshness: "live" | "cached";
      readonly observedAt: string | null;
    };

export type AccountUsageDisplay = "used" | "remaining";
export type AccountUsageWindowFilter = "all" | "weekly-only";

export function creditsPeriodLabel(
  periodType: AccountCreditsSnapshot["periodType"],
  messages: RendererSettingsMessages,
): string {
  if (periodType === "daily") return messages.accountCreditsPeriodDaily;
  if (periodType === "weekly") return messages.accountCreditsPeriodWeekly;
  if (periodType === "monthly") return messages.accountCreditsPeriodMonthly;
  if (periodType === "five_hour") return messages.accountCreditsPeriodFiveHour;
  if (periodType === "seven_day") return messages.accountCreditsPeriodSevenDay;
  return messages.accountCreditsPeriodUnknown;
}

export function formatAccountCreditsReset(
  value: string,
  locale: RendererSettingsMessages["locale"],
  now: Date = new Date(),
): string {
  if (locale !== "zh-CN") return formatRendererCreditsReset(value, now);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (isToday) {
    return `今天 ${date.toLocaleTimeString("zh-CN", { hour: "numeric", minute: "2-digit" })}`;
  }
  return date.toLocaleString("zh-CN", {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function resetCreditDetailLine(
  index: number,
  expiresAt: string,
  messages: RendererSettingsMessages,
  now: Date = new Date(),
): string {
  return messages.accountResetCreditsCardExpiry
    .replace("{index}", String(index))
    .replace("{time}", formatAccountCreditsReset(expiresAt, messages.locale, now));
}

const quotaPeriodOrder: Record<AccountCreditsSnapshot["periodType"], number> = {
  five_hour: 0,
  daily: 1,
  weekly: 2,
  seven_day: 2,
  monthly: 3,
  unknown: 4,
};

interface AccountUsageAmount {
  readonly used?: number | undefined;
  readonly limit?: number | undefined;
  readonly unit?: string | undefined;
}

interface AccountUsageWindow {
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt: string | undefined;
  readonly scoped: boolean;
  readonly amount?: AccountUsageAmount;
}

function renderAccountCreditBalanceReadout(
  document: Document,
  credits: AccountCreditsSnapshot,
  messages: RendererSettingsMessages,
): HTMLElement | null {
  const formatted = formatAccountCreditBalance(credits.creditBalance, messages.locale);
  if (!formatted) return null;
  const root = document.createElement("div");
  root.className = "settings-account-balance";
  root.dataset.accountCreditBalance = "true";
  const amount = document.createElement("strong");
  amount.textContent = formatted;
  const caption = document.createElement("span");
  caption.className = "settings-account-balance__caption";
  caption.textContent = messages.accountCreditBalance;
  root.append(amount, caption);
  return root;
}

/**
 * Compact inline credit-balance readout rendered in the row extras alongside reset cards
 * when a positive/unlimited/shared-pool credit balance coexists with percentage windows.
 */
export function renderAccountCreditBalanceBadge(
  document: Document,
  credits: AccountCreditsSnapshot,
  messages: RendererSettingsMessages,
): HTMLElement | null {
  const hasPercentageWindow =
    credits.usedPercent !== undefined || (credits.productUsage?.length ?? 0) > 0;
  if (!hasPercentageWindow) return null;
  const formatted = formatAccountCreditBalance(credits.creditBalance, messages.locale);
  if (!formatted) return null;
  const badge = document.createElement("span");
  badge.className = "settings-account-credit-balance";
  badge.dataset.accountCreditBalance = "true";
  badge.title = `${messages.accountCreditBalance} ${formatted}`;
  const label = document.createElement("span");
  label.textContent = messages.accountCreditBalance;
  const value = document.createElement("strong");
  value.textContent = formatted;
  badge.append(createRendererSettingsIcon("sparkles", 12), label, value);
  return badge;
}
export function accountUsageColumnLabel(
  display: AccountUsageDisplay,
  messages: RendererSettingsMessages,
): string {
  return display === "remaining"
    ? messages.accountCreditsRemainingQuota
    : messages.accountCreditsUsedQuota;
}

export function codexUsageFilter(account: CodexAccountSummary): AccountUsageWindowFilter {
  return account.planType === "pro" ? "weekly-only" : "all";
}

export function hasVisibleCodexUsage(
  account: CodexAccountSummary,
  state: AccountUsageViewState | undefined,
  messages: RendererSettingsMessages,
): boolean {
  return (
    state?.status === "ready" &&
    (visibleUsageWindows(state.credits, codexUsageFilter(account)).length > 0 ||
      Boolean(formatAccountCreditBalance(state.credits.creditBalance, messages.locale)))
  );
}

function visibleUsageWindows(credits: AccountCreditsSnapshot, filter: AccountUsageWindowFilter) {
  const windows = [
    ...(credits.usedPercent !== undefined
      ? [{ source: credits, usedPercent: credits.usedPercent }]
      : []),
    ...(credits.productUsage ?? []).map((source) => ({ source, usedPercent: source.usagePercent })),
  ];
  return windows.filter(
    ({ source }) =>
      filter === "all" || source.periodType === "weekly" || source.periodType === "seven_day",
  );
}

/** Sort by native period, and align shared scopes consistently across a group when provided. */
function orderedUsageWindows(
  credits: AccountCreditsSnapshot,
  messages: RendererSettingsMessages,
  filter: AccountUsageWindowFilter,
  scopeOrder?: ReadonlyMap<string, number>,
): AccountUsageWindow[] {
  return visibleUsageWindows(credits, filter)
    .sort((a, b) => {
      const periodDiff =
        quotaPeriodOrder[a.source.periodType ?? "unknown"] -
        quotaPeriodOrder[b.source.periodType ?? "unknown"];
      if (periodDiff !== 0) return periodDiff;
      if (!scopeOrder) return 0;
      const aScope = a.source.scope?.id.toLowerCase();
      const bScope = b.source.scope?.id.toLowerCase();
      const aRank = aScope === undefined ? -1 : (scopeOrder.get(aScope) ?? Number.MAX_SAFE_INTEGER);
      const bRank = bScope === undefined ? -1 : (scopeOrder.get(bScope) ?? Number.MAX_SAFE_INTEGER);
      return aRank - bRank;
    })
    .map(({ source, usedPercent }) => ({
      label: accountCreditsWindowLabel(source, messages.locale, (period) =>
        creditsPeriodLabel(period, messages),
      ),
      usedPercent,
      resetsAt: source.resetsAt,
      scoped: Boolean(source.scope),
      amount: source,
    }));
}

function renderUsageWindow(
  document: Document,
  window: AccountUsageWindow,
  messages: RendererSettingsMessages,
  display: AccountUsageDisplay,
): HTMLElement {
  const meter = document.createElement("div");
  meter.className = window.scoped
    ? "settings-account-usage__meter settings-account-usage__meter--scoped"
    : "settings-account-usage__meter";
  const label = document.createElement("span");
  label.className = "settings-account-usage__title";
  label.textContent = window.label;
  label.title = window.label;
  const emptyCap = window.amount?.limit === 0;
  const value = emptyCap
    ? 0
    : display === "remaining"
      ? 100 - window.usedPercent
      : window.usedPercent;
  const valueLabel =
    display === "remaining" ? messages.accountCreditsRemaining : messages.accountCreditsUsed;
  const tone = rendererCreditsTone(window.usedPercent);
  const percent = document.createElement("div");
  percent.className = `settings-account-usage__percent settings-account-usage__percent--${tone}`;
  const number = document.createElement("span");
  number.textContent = emptyCap ? "—" : formatRendererCreditsPercent(value);
  percent.append(number);
  const reset = window.resetsAt
    ? renderAccountResetTime(document, window.resetsAt, messages)
    : null;
  const bar = document.createElement("div");
  bar.className = `settings-account-usage__bar settings-account-usage__bar--${tone}`;
  bar.setAttribute("role", "meter");
  bar.setAttribute("aria-label", `${window.label} · ${valueLabel}`);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(value));
  const clamped = Math.min(100, Math.max(0, value));
  const fill = document.createElement("span");
  fill.style.width = `${clamped}%`;
  if (clamped > 0) fill.dataset.nonzero = "true";
  bar.append(fill);
  meter.append(label, percent, bar);
  const credits = window.amount;
  const hasAmount = Boolean(
    credits && credits.used !== undefined && credits.limit !== undefined && credits.unit,
  );
  if (hasAmount || reset) {
    const footer = document.createElement("div");
    footer.className = "settings-account-usage__footer";
    if (hasAmount && credits) {
      const amount = document.createElement("span");
      amount.className = "settings-account-usage__sub";
      const quantity =
        display === "remaining"
          ? Math.max(0, (credits.limit ?? 0) - (credits.used ?? 0))
          : (credits.used ?? 0);
      amount.textContent = `${quantity.toLocaleString(messages.locale)} / ${(credits.limit ?? 0).toLocaleString(messages.locale)} ${credits.unit}`;
      footer.append(amount);
    }
    if (reset) {
      footer.append(reset.countdown, reset.timestamp);
    }
    meter.append(footer);
  }
  return meter;
}

export function renderAccountUsage(
  document: Document,
  state: AccountUsageViewState | undefined,
  messages: RendererSettingsMessages,
  display: AccountUsageDisplay,
  onRetry: () => void,
  filter: AccountUsageWindowFilter = "all",
  scopeOrder?: ReadonlyMap<string, number>,
): {
  cells: HTMLTableCellElement[];
  continuationCells: HTMLTableCellElement[][];
} {
  if (state?.status !== "ready") {
    const cell = document.createElement("td");
    cell.colSpan = 2;
    cell.className = "settings-account-usage-cell settings-account-usage-cell--message";
    const usage = document.createElement("div");
    usage.className = "settings-account-usage";
    const message = document.createElement("span");
    message.className = "settings-account-usage__message";
    message.textContent = !state
      ? "—"
      : state.status === "loading"
        ? messages.accountCreditsLoading
        : state.status === "error"
          ? messages.accountCreditsFailed
          : messages.accountCreditsEmpty;
    if (!state) message.title = messages.accountCreditsEmpty;
    usage.append(message);
    if (state?.status === "loading") usage.setAttribute("aria-busy", "true");
    if (state?.status === "error") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "settings-command-button settings-command-button--secondary";
      retry.textContent = messages.accountCreditsRetry;
      retry.addEventListener("click", onRetry);
      usage.append(retry);
    }
    cell.append(usage);
    return { cells: [cell], continuationCells: [] };
  }
  const windows = orderedUsageWindows(state.credits, messages, filter, scopeOrder);
  const packed: HTMLTableCellElement[][] = [];
  for (let index = 0; index < windows.length; index += 2) {
    const pair = windows.slice(index, index + 2);
    packed.push(
      pair.map((window) => {
        const cell = document.createElement("td");
        cell.className = "settings-account-usage-cell";
        if (pair.length === 1) cell.colSpan = 2;
        cell.append(renderUsageWindow(document, window, messages, display));
        return cell;
      }),
    );
  }
  if (packed.length === 0) {
    const creditReadout = renderAccountCreditBalanceReadout(document, state.credits, messages);
    const cell = document.createElement("td");
    cell.colSpan = 2;
    if (creditReadout) {
      cell.className = "settings-account-usage-cell";
      cell.append(creditReadout);
    } else {
      cell.className = "settings-account-usage-cell settings-account-usage-cell--message";
      cell.textContent = messages.accountCreditsEmpty;
    }
    packed.push([cell]);
  }
  const [cells = [], ...continuationCells] = packed;
  return { cells, continuationCells };
}

/**
 * Box-free quota grid for the unified Accounts list (coss-ui-meter rhythm):
 * renders 1-column for a single window, or a clean 2-column grid for 2+ windows
 * without nested card borders or table rowSpan splitting.
 */
export function renderAccountUsageGrid(
  document: Document,
  state: AccountUsageViewState | undefined,
  messages: RendererSettingsMessages,
  display: AccountUsageDisplay,
  onRetry: () => void,
  filter: AccountUsageWindowFilter = "all",
  scopeOrder?: ReadonlyMap<string, number>,
): HTMLElement {
  const container = document.createElement("div");
  container.className = "settings-account-quotas";
  if (state?.status !== "ready") {
    container.dataset.state = state?.status ?? "empty";
    const message = document.createElement("span");
    message.className = "settings-account-usage__message";
    message.textContent = !state
      ? "—"
      : state.status === "loading"
        ? messages.accountCreditsLoading
        : state.status === "error"
          ? messages.accountCreditsFailed
          : messages.accountCreditsEmpty;
    if (!state) message.title = messages.accountCreditsEmpty;
    container.append(message);
    if (state?.status === "loading") container.setAttribute("aria-busy", "true");
    if (state?.status === "error") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "settings-account-retry";
      retry.textContent = messages.accountCreditsRetry;
      retry.addEventListener("click", onRetry);
      container.append(retry);
    }
    return container;
  }

  const windows = orderedUsageWindows(state.credits, messages, filter, scopeOrder);
  if (windows.length === 0) {
    const creditReadout = renderAccountCreditBalanceReadout(document, state.credits, messages);
    if (creditReadout) {
      container.dataset.state = "balance";
      container.append(creditReadout);
      return container;
    }
    container.dataset.state = "empty";
    const message = document.createElement("span");
    message.className = "settings-account-usage__message";
    message.textContent = messages.accountCreditsEmpty;
    container.append(message);
    return container;
  }

  container.dataset.cols = windows.length === 1 ? "1" : "2";
  for (const window of windows) {
    container.append(renderUsageWindow(document, window, messages, display));
  }
  return container;
}

export interface AccountResetCreditsRenderOptions {
  readonly onUseResetCredit?: () => void;
  readonly busy?: boolean;
  readonly focusKey?: string;
}

export function renderAccountResetCredits(
  document: Document,
  credits: AccountCreditsSnapshot,
  messages: RendererSettingsMessages,
  options?: AccountResetCreditsRenderOptions,
): { summary: HTMLButtonElement; details: HTMLElement } | null {
  const resetCredits = credits.resetCredits;
  if (!resetCredits) return null;
  const summary = document.createElement("button");
  summary.type = "button";
  summary.className = "settings-account-reset-summary";
  summary.setAttribute("aria-label", messages.accountResetCreditsDetails);
  summary.title = messages.accountResetCreditsDetails;
  const count = document.createElement("span");
  count.textContent =
    messages.locale === "zh-CN"
      ? `${resetCredits.availableCount} 张`
      : String(resetCredits.availableCount);
  const label = document.createElement("span");
  label.textContent = messages.accountResetCredits;
  summary.append(
    createRendererSettingsIcon("ticket", 16),
    label,
    count,
    createRendererSettingsIcon("chevron-right", 14),
  );

  const details = document.createElement("div");
  details.className = "settings-account-reset-details";
  const copy = document.createElement("div");
  const heading = document.createElement("strong");
  heading.textContent = messages.accountResetCredits;
  copy.append(heading);
  if (resetCredits.nextExpiresAt) {
    const next = document.createElement("p");
    next.className = "settings-account-reset-expiry";
    const reset = formatAccountCreditsReset(resetCredits.nextExpiresAt, messages.locale);
    next.textContent = messages.locale === "zh-CN" ? `最早 ${reset}到期` : `Next expires ${reset}`;
    const remaining = Date.parse(resetCredits.nextExpiresAt) - Date.now();
    if (remaining <= 24 * 60 * 60 * 1000) {
      next.className += remaining <= 8 * 60 * 60 * 1000 ? " is-hot" : " is-warn";
    }
    copy.append(next);
  }
  if (resetCredits.expiresAt?.length) {
    const list = document.createElement("ul");
    list.className = "settings-account-reset-list";
    for (const [index, expiresAt] of resetCredits.expiresAt.entries()) {
      const item = document.createElement("li");
      item.textContent = resetCreditDetailLine(index + 1, expiresAt, messages);
      list.append(item);
    }
    copy.append(list);
  }
  details.append(copy);
  if (resetCredits.availableCount > 0 && options?.onUseResetCredit) {
    const actions = document.createElement("div");
    actions.className = "settings-account-reset-actions";
    const useButton = document.createElement("button");
    useButton.type = "button";
    useButton.className =
      "settings-command-button settings-command-button--secondary settings-account-reset-use";
    useButton.textContent = messages.accountResetCreditsUse;
    useButton.setAttribute("aria-haspopup", "dialog");
    if (options.focusKey) useButton.dataset.accountFocus = options.focusKey;
    useButton.disabled = options.busy === true;
    useButton.addEventListener("click", () => options.onUseResetCredit?.());
    actions.append(useButton);
    details.append(actions);
  }
  return { summary, details };
}
