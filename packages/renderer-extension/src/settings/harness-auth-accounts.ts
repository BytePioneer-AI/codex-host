import type {
  HarnessAuthAccount,
  HarnessAuthParams,
  HarnessAuthStatus,
  HarnessId,
} from "@codexhost/shared-contracts";

import { accountDisplayText } from "./account-privacy.js";
import { renderAccountUsageGrid } from "./accounts-usage.js";
import type { HarnessAuthMessages } from "./harness-auth-messages.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface HarnessAuthAccountsContext {
  readonly document: Document;
  readonly harnessId: HarnessId;
  readonly messages: HarnessAuthMessages;
  readonly settingsMessages?: RendererSettingsMessages;
  readonly compact: boolean;
  readonly hideEmails: boolean;
  readonly activeAccountId?: string | null;
  readonly busyAction: string | null;
  readonly confirmRemoveAccountId: string | null;
  readonly otherAccountsExpanded: boolean;
  readonly compactButtonClass: string;
  readonly dangerButtonClass: string;
  readonly resolveQuotaSummary: (
    summary: string | null | undefined,
    messages: HarnessAuthMessages,
  ) => { readonly text: string; readonly expired: boolean } | null;
  readonly onToggleOtherAccounts: (expanded: boolean) => void;
  readonly onConfirmRemoveAccount: (accountId: string | null) => void;
  readonly onRefreshQuota: () => void;
  readonly onMutation: (
    params: HarnessAuthParams,
    actionKey: string,
    opts?: { readonly notifyOnComplete?: boolean },
  ) => void;
}

function formatAuthQuotaSnapshotTime(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function renderAccountRow(
  ctx: HarnessAuthAccountsContext,
  account: HarnessAuthAccount,
  mode: HarnessAuthStatus["mode"],
  skipQuotaSummary = false,
): HTMLElement {
  const { document, messages } = ctx;
  const row = document.createElement("div");
  row.dataset.harnessAuthAccount = account.id;
  row.className =
    "flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-settings-divider py-2 first:border-t-0 first:pt-0 last:pb-0";

  const info = document.createElement("div");
  info.className = "min-w-0 flex-1";

  const primaryLine = document.createElement("div");
  primaryLine.className = "flex min-w-0 flex-wrap items-center gap-1.5";

  const displayLabel = accountDisplayText(account.label, ctx.hideEmails);
  const displayEmail = account.email ? accountDisplayText(account.email, ctx.hideEmails) : null;

  const nameEl = document.createElement("span");
  nameEl.className = "truncate text-xs font-medium text-settings-text";
  nameEl.textContent = displayLabel;
  nameEl.title = displayLabel;
  primaryLine.append(nameEl);

  const isActive = account.active || account.id === ctx.activeAccountId;
  if (mode === "single-slot" && isActive) {
    const currentBadge = document.createElement("span");
    currentBadge.dataset.harnessAuthCurrent = "true";
    currentBadge.className =
      "inline-flex shrink-0 items-center gap-1 rounded-full border border-settings-border bg-settings-surface px-1.5 py-0.5 text-[10px] leading-3.5 font-medium text-settings-success";
    const dot = document.createElement("span");
    dot.className = "size-1.5 rounded-full bg-settings-success";
    currentBadge.append(dot, messages.currentBadge);
    primaryLine.append(currentBadge);
  }

  if (account.plan) {
    const planBadge = document.createElement("span");
    planBadge.className =
      "inline-flex shrink-0 items-center rounded-md border border-settings-border bg-settings-inset px-1.5 py-0.5 text-[10px] leading-3.5 font-medium text-settings-muted";
    planBadge.textContent = account.plan;
    primaryLine.append(planBadge);
  }

  info.append(primaryLine);

  const metaParts: string[] = [];
  if (displayEmail && displayEmail !== displayLabel) metaParts.push(displayEmail);
  if (account.provider) metaParts.push(account.provider);
  const resolvedQuotaSummary = skipQuotaSummary
    ? null
    : ctx.resolveQuotaSummary(account.cachedQuotaSummary, messages);
  if (resolvedQuotaSummary) metaParts.push(resolvedQuotaSummary.text);
  if (metaParts.length > 0) {
    const metaEl = document.createElement("div");
    metaEl.className = "mt-0.5 truncate text-[11px] leading-4 text-settings-muted tabular-nums";
    metaEl.textContent = metaParts.join(" · ");
    info.append(metaEl);
  }

  row.append(info);

  const actions = document.createElement("div");
  actions.className = "flex shrink-0 flex-wrap items-center gap-1.5";

  if (mode === "single-slot" && !isActive && account.switchable !== false) {
    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.dataset.harnessAuthAction = "switch";
    switchBtn.className = ctx.compactButtonClass;
    switchBtn.disabled = ctx.busyAction !== null;
    switchBtn.textContent =
      ctx.busyAction === `switch:${account.id}` ? messages.switching : messages.switchAction;
    switchBtn.addEventListener("click", () => {
      ctx.onMutation(
        { harnessId: ctx.harnessId, action: "switchAccount", accountId: account.id },
        `switch:${account.id}`,
        { notifyOnComplete: true },
      );
    });
    actions.append(switchBtn);
  }

  const canRemove =
    (mode === "coexistence" || (mode === "single-slot" && !isActive)) &&
    account.removable !== false;

  if (canRemove) {
    if (ctx.confirmRemoveAccountId === account.id) {
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.dataset.harnessAuthAction = "confirm-remove";
      confirmBtn.className = ctx.dangerButtonClass;
      confirmBtn.disabled = ctx.busyAction !== null;
      confirmBtn.textContent =
        ctx.busyAction === `remove:${account.id}` ? messages.removing : messages.confirmRemove;
      confirmBtn.addEventListener("click", () => {
        ctx.onMutation(
          { harnessId: ctx.harnessId, action: "logout", accountId: account.id },
          `remove:${account.id}`,
          { notifyOnComplete: true },
        );
      });
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.dataset.harnessAuthAction = "cancel-remove";
      cancelBtn.className = ctx.compactButtonClass;
      cancelBtn.disabled = ctx.busyAction !== null;
      cancelBtn.textContent = messages.cancel;
      cancelBtn.addEventListener("click", () => {
        ctx.onConfirmRemoveAccount(null);
      });
      actions.append(confirmBtn, cancelBtn);
    } else {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.dataset.harnessAuthAction = "remove";
      removeBtn.className = ctx.compactButtonClass;
      removeBtn.disabled = ctx.busyAction !== null;
      removeBtn.textContent =
        ctx.busyAction === `remove:${account.id}` ? messages.removing : messages.removeAccount;
      removeBtn.addEventListener("click", () => {
        ctx.onConfirmRemoveAccount(account.id);
      });
      actions.append(removeBtn);
    }
  }

  if (actions.childElementCount > 0) row.append(actions);
  return row;
}

function renderCompactPrimaryQuota(
  ctx: HarnessAuthAccountsContext,
  account: HarnessAuthAccount,
  mode: HarnessAuthStatus["mode"],
): HTMLElement | null {
  const { document, messages, settingsMessages } = ctx;
  const hasCredits = Boolean(account.cachedCredits && settingsMessages);
  const resolvedSummary = ctx.resolveQuotaSummary(account.cachedQuotaSummary, messages);
  if (!hasCredits && resolvedSummary) return null;
  if (!hasCredits && mode !== "single-slot") return null;
  const quotaBlock = document.createElement("div");
  quotaBlock.className = "settings-connection-auth-quota";
  quotaBlock.dataset.harnessAuthQuotaSummary = "true";
  if (account.cachedCredits && settingsMessages) {
    const grid = renderAccountUsageGrid(
      document,
      {
        status: "ready",
        credits: account.cachedCredits,
        freshness: "cached",
        observedAt: account.cachedQuotaUpdatedAt ?? null,
      },
      settingsMessages,
      "remaining",
      ctx.onRefreshQuota,
    );
    quotaBlock.append(grid);
    const snapshotTime = account.cachedQuotaUpdatedAt
      ? formatAuthQuotaSnapshotTime(account.cachedQuotaUpdatedAt)
      : null;
    if (snapshotTime) {
      const freshness = document.createElement("div");
      freshness.className = "settings-connection-auth-quota__freshness";
      freshness.textContent = messages.quotaSnapshotAt.replace("{time}", snapshotTime);
      quotaBlock.append(freshness);
    }
    return quotaBlock;
  }
  const empty = document.createElement("div");
  empty.className = "settings-connection-auth-quota__empty";
  empty.textContent = messages.noQuotaData;
  quotaBlock.append(empty);
  return quotaBlock;
}

/** Renders saved Harness accounts; compact mode surfaces the primary account's real quota grid and folds standby accounts. */
export function renderHarnessAuthAccountsList(
  ctx: HarnessAuthAccountsContext,
  current: HarnessAuthStatus,
): HTMLElement | null {
  const { document, messages } = ctx;
  if (current.accounts.length === 0) return null;
  if (ctx.compact) {
    const container = document.createElement("div");
    container.dataset.harnessAuthAccounts = current.mode;
    container.className = "settings-connection-auth-accounts min-w-0";
    const primary =
      current.accounts.find((a) => a.active || a.id === current.activeAccountId) ??
      current.accounts[0];
    if (!primary) return null;
    const others = current.accounts.filter((a) => a !== primary);
    const primaryHasCredits = Boolean(primary.cachedCredits && ctx.settingsMessages);
    const primaryBox = document.createElement("div");
    primaryBox.className = "settings-connection-auth-primary";
    primaryBox.dataset.harnessAuthPrimaryAccount = primary.id;
    primaryBox.append(renderAccountRow(ctx, primary, current.mode, primaryHasCredits));
    const quotaSummary = renderCompactPrimaryQuota(ctx, primary, current.mode);
    if (quotaSummary) primaryBox.append(quotaSummary);
    container.append(primaryBox);

    if (others.length > 0) {
      const confirmInOthers =
        ctx.confirmRemoveAccountId !== null &&
        others.some((account) => account.id === ctx.confirmRemoveAccountId);
      const standbyListId = `codexhost-auth-standby-${ctx.harnessId}`;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "settings-connection-auth-disclosure";
      toggle.dataset.harnessAuthAccountsToggle = "true";
      toggle.setAttribute("aria-controls", standbyListId);
      const label = document.createElement("span");
      label.textContent = messages.otherAccountsSummary.replace("{count}", String(others.length));
      const standbyList = document.createElement("div");
      standbyList.id = standbyListId;
      standbyList.className = "settings-connection-auth-standby";
      standbyList.dataset.harnessAuthStandbyList = "true";
      const showStandby = (expanded: boolean): void => {
        standbyList.hidden = !expanded;
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.replaceChildren(
          createRendererSettingsIcon(expanded ? "chevron-down" : "chevron-right", 14),
          label,
        );
      };
      showStandby(ctx.otherAccountsExpanded || confirmInOthers);
      toggle.addEventListener("click", () => {
        const expanded = standbyList.hidden;
        ctx.onToggleOtherAccounts(expanded);
        showStandby(expanded || confirmInOthers);
      });
      for (const account of others) {
        standbyList.append(renderAccountRow(ctx, account, current.mode));
      }
      container.append(toggle, standbyList);
    }
    return container;
  }
  const list = document.createElement("div");
  list.dataset.harnessAuthAccounts = current.mode;
  list.className = "min-w-0 rounded-lg border border-settings-border bg-settings-surface px-3 py-2";
  for (const account of current.accounts) {
    list.append(renderAccountRow(ctx, account, current.mode));
  }
  return list;
}
