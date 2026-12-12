import type {
  CodexAccountSummary,
  HarnessAccountListResult,
  HarnessAuthStatus,
  HarnessId,
  HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import { codexAccountDisplayName } from "../renderer-codex-account-options.js";
import { accountDisplayText } from "./account-privacy.js";
import {
  accountUsageColumnLabel,
  renderAccountResetCredits,
  renderAccountUsageGrid,
  type AccountUsageDisplay,
  type AccountUsageViewState,
} from "./accounts-usage.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

let resetDetailsSequence = 0;

export type HarnessAccountRowData = HarnessAccountListResult["accounts"][number];

export interface UnifiedExternalAccountRow {
  readonly key: string;
  readonly harnessId: HarnessId;
  readonly harnessName: string;
  readonly plugin?: HarnessPluginDescriptor;
  readonly telemetry?: HarnessAccountRowData;
  readonly authStatus?: HarnessAuthStatus;
  readonly accountId?: string;
  readonly displayName: string;
  readonly plan: string | null;
  readonly provider: string | null;
  readonly isCurrent: boolean;
  readonly isSecondarySlot?: boolean;
  readonly canSwitch?: boolean;
  readonly canRemove?: boolean;
  readonly showOverflowMenu?: boolean;
  readonly cachedQuotaSummary: string | null;
  readonly importLookupLabel: string;
}

export function accountPlanLabel(planType: CodexAccountSummary["planType"]): string | null {
  if (!planType || planType === "unknown") return null;
  if (planType === "free") return "Free";
  if (planType === "go") return "Go";
  if (planType === "plus") return "Plus";
  if (planType === "pro") return "Pro 20x";
  if (planType === "prolite") return "Pro 5x";
  if (planType === "team") return "Team";
  if (planType === "self_serve_business_prolite") return "Business Pro Lite";
  if (planType === "self_serve_business_usage_based") return "Business";
  if (planType === "business") return "Business";
  if (planType === "edu") return "Edu";
  if (planType === "edu_plus") return "Edu Plus";
  if (planType === "edu_pro") return "Edu Pro";
  return "Enterprise";
}

/** Preserve keyboard position when an async update replaces the list body. */
export function accountListFocusRestorer(list: HTMLElement, fallback: HTMLElement): () => void {
  const rootNode = typeof list.getRootNode === "function" ? list.getRootNode() : null;
  const active =
    rootNode && "activeElement" in rootNode
      ? ((rootNode as Document | ShadowRoot).activeElement as HTMLElement | null)
      : null;
  if (!active || typeof list.contains !== "function" || !list.contains(active)) {
    return () => undefined;
  }
  const key = active.getAttribute("data-account-focus");
  const accountId = active.closest?.<HTMLElement>(".settings-account-row")?.dataset.accountId;
  return () => {
    const target =
      key && typeof list.querySelector === "function"
        ? list.querySelector<HTMLElement>(`[data-account-focus="${CSS.escape(key)}"]`)
        : null;
    if (target && (typeof target.matches !== "function" || !target.matches(":disabled"))) {
      const dialog = target.closest?.("dialog");
      if (dialog && !dialog.open) dialog.showModal();
      target.focus({ preventScroll: true });
      return;
    }
    const row =
      accountId && typeof list.querySelector === "function"
        ? list.querySelector<HTMLElement>(
            `.settings-account-row[data-account-id="${CSS.escape(accountId)}"]`,
          )
        : null;
    (row ?? fallback).focus({ preventScroll: true });
  };
}

export function createAccountsListContainer(
  document: Document,
  messages: RendererSettingsMessages,
) {
  const root = document.createElement("div");
  root.className = "settings-account-list";
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", messages.pageLabels.accounts);

  const head = document.createElement("div");
  head.className = "settings-account-list__head";
  head.setAttribute("aria-hidden", "true");

  const accountCol = document.createElement("span");
  accountCol.textContent = messages.accountColumnAccount;
  const quotaCol = document.createElement("span");
  const actionSpacer = document.createElement("span");
  actionSpacer.className = "settings-account-list__head-spacer";
  head.append(accountCol, quotaCol, actionSpacer);

  const body = document.createElement("div");
  body.className = "settings-account-list__body";

  const updateDisplay = (display: AccountUsageDisplay): void => {
    quotaCol.textContent = accountUsageColumnLabel(display, messages);
  };
  updateDisplay("remaining");

  root.append(head, body);
  return { container: root, body, updateDisplay };
}

function createAccountPerson(
  document: Document,
  messages: RendererSettingsMessages,
  input: {
    name: string;
    agent: string;
    plan: string | null;
    provider?: string | null;
    highlighted?: boolean;
    active?: boolean;
    activeHint?: string;
    mark: HTMLElement;
    extras?: readonly (HTMLElement | null | undefined)[];
  },
): HTMLElement {
  const person = document.createElement("div");
  person.className = "settings-account-row__person";
  const identity = document.createElement("div");
  identity.className = "settings-account-row__identity";

  const title = document.createElement("strong");
  title.className = "settings-account-email";
  title.textContent = input.name;
  title.title = input.name;
  title.translate = false;

  const metadata = document.createElement("div");
  metadata.className = "settings-account-metadata";
  const appendMeta = (node: HTMLElement): void => {
    if (metadata.childElementCount > 0) {
      const separator = document.createElement("span");
      separator.className = "settings-account-metadata__sep";
      separator.textContent = "·";
      separator.setAttribute("aria-hidden", "true");
      metadata.append(separator);
    }
    metadata.append(node);
  };

  if (input.name !== input.agent) {
    const agent = document.createElement("span");
    agent.textContent = input.agent;
    agent.translate = false;
    appendMeta(agent);
  }
  if (input.plan) {
    const plan = document.createElement("span");
    plan.className = input.highlighted
      ? "settings-account-plan settings-account-plan--highlighted"
      : "settings-account-plan";
    plan.textContent = input.plan;
    plan.translate = false;
    appendMeta(plan);
  }
  if (
    input.provider &&
    input.provider.toLocaleLowerCase() !== input.agent.toLocaleLowerCase() &&
    input.provider.toLocaleLowerCase() !== (input.plan ?? "").toLocaleLowerCase()
  ) {
    const provider = document.createElement("span");
    provider.className = "settings-account-provider";
    provider.textContent = input.provider;
    provider.translate = false;
    appendMeta(provider);
  }
  if (input.active) {
    const badge = document.createElement("span");
    badge.className = "settings-account-active";
    const dot = document.createElement("span");
    dot.className = "settings-account-active__dot";
    dot.setAttribute("aria-hidden", "true");
    badge.append(dot, messages.accountDefaultBadge);
    if (input.activeHint) badge.title = input.activeHint;
    metadata.append(badge);
  }

  identity.append(title);
  if (metadata.childElementCount > 0) identity.append(metadata);

  const presentExtras = (input.extras ?? []).filter((item): item is HTMLElement => Boolean(item));
  if (presentExtras.length > 0) {
    const extras = document.createElement("div");
    extras.className = "settings-account-row__extras";
    extras.append(...presentExtras);
    identity.append(extras);
  }

  person.append(input.mark, identity);
  return person;
}

function renderBalanceReadout(
  document: Document,
  messages: RendererSettingsMessages,
  balance: NonNullable<HarnessAccountRowData["balance"]>,
): HTMLElement {
  const root = document.createElement("div");
  root.className = "settings-account-balance";
  const amount = document.createElement("strong");
  amount.textContent = `${balance.currency} ${balance.amount.toFixed(2)}`;
  const caption = document.createElement("span");
  caption.className = "settings-account-balance__caption";
  caption.textContent = balance.label
    ? `${balance.label} · ${messages.accountBalanceRemaining}`
    : messages.accountBalanceRemaining;
  root.append(amount, caption);
  return root;
}

export function renderCodexAccountRow(
  document: Document,
  account: CodexAccountSummary,
  messages: RendererSettingsMessages,
  input: {
    current: boolean;
    usage: AccountUsageViewState | undefined;
    display: AccountUsageDisplay;
    resetExpanded: boolean;
    onRetry: () => void;
    onResetExpanded: (open: boolean) => void;
    importAction?: HTMLElement | null;
    hideEmails?: boolean;
  },
): HTMLElement {
  const row = document.createElement("article");
  row.className = "settings-account-row";
  row.dataset.accountId = account.accountId;
  row.dataset.accountFocus = `${account.accountId}:row`;
  row.tabIndex = -1;
  const name = accountDisplayText(codexAccountDisplayName(account).full, input.hideEmails === true);
  row.setAttribute("aria-label", name);

  const grid = document.createElement("div");
  grid.className = "settings-account-row__grid";

  const mark = document.createElement("div");
  mark.className = "settings-harness-account__logo";
  mark.dataset.agent = "codex";
  mark.setAttribute("aria-hidden", "true");
  mark.append(createRendererAgentIcon("codex", 24, document));

  const reset =
    input.usage?.status === "ready"
      ? renderAccountResetCredits(document, input.usage.credits, messages)
      : null;

  const person = createAccountPerson(document, messages, {
    name,
    agent: "Codex",
    plan: accountPlanLabel(account.planType),
    highlighted: account.planType === "pro" || account.planType === "prolite",
    active: input.current,
    activeHint: messages.accountDefaultHint,
    mark,
    extras: [reset?.summary, input.importAction],
  });

  // Codex Pro 20x exposes extra model-scoped limits; show its generic weekly allowance here.
  const quota = renderAccountUsageGrid(
    document,
    input.usage,
    messages,
    input.display,
    input.onRetry,
    account.planType === "pro" ? "weekly-only" : "all",
  );

  const actionsSpacer = document.createElement("div");
  actionsSpacer.className = "settings-account-row__actions";
  actionsSpacer.setAttribute("aria-hidden", "true");

  grid.append(person, quota, actionsSpacer);
  row.append(grid);

  if (reset) {
    const details = document.createElement("div");
    details.className = "settings-account-details";
    details.id = `settings-account-reset-${++resetDetailsSequence}`;
    details.hidden = !input.resetExpanded;
    details.append(reset.details);
    reset.summary.dataset.accountFocus = `${account.accountId}:reset`;
    reset.summary.setAttribute("aria-controls", details.id);
    reset.summary.setAttribute("aria-expanded", String(input.resetExpanded));
    reset.summary.addEventListener("click", () => {
      details.hidden = !details.hidden;
      reset.summary.setAttribute("aria-expanded", String(!details.hidden));
      input.onResetExpanded(!details.hidden);
    });
    row.append(details);
  }

  return row;
}

export function renderExternalAccountRow(
  document: Document,
  item: UnifiedExternalAccountRow,
  messages: RendererSettingsMessages,
  input: {
    display: AccountUsageDisplay;
    hideEmails: boolean;
    busy: boolean;
    isSibling?: boolean;
    importAction?: HTMLElement | null;
    onSwitchAccount?: (accountId: string) => void;
    onRemoveAccount?: (accountId: string) => void;
    onOpenOverflow?: (anchor: HTMLButtonElement) => void;
  },
): HTMLElement {
  const row = document.createElement("article");
  row.className = "settings-account-row";
  row.dataset.harnessId = item.harnessId;
  if (item.accountId) row.dataset.accountSlotId = item.accountId;
  if (input.isSibling) row.dataset.sibling = "true";
  row.dataset.accountFocus = `harness:${item.key}:row`;
  row.tabIndex = -1;

  const shownName = accountDisplayText(item.displayName, input.hideEmails);
  row.setAttribute("aria-label", shownName);

  const grid = document.createElement("div");
  grid.className = "settings-account-row__grid";

  const logo = document.createElement("div");
  if (input.isSibling) {
    logo.className = "settings-harness-account__sibling-mark";
    logo.setAttribute("aria-hidden", "true");
    const node = document.createElement("span");
    node.className = "settings-harness-account__sibling-dot";
    logo.append(node);
  } else {
    logo.className = "settings-harness-account__logo";
    logo.setAttribute("aria-hidden", "true");
    logo.append(createRendererAgentIcon(item.harnessId, 24, document, item.plugin));
  }

  const highlightedPlan = Boolean(item.plan && /\b(pro|ultra|max|enterprise)\b/iu.test(item.plan));

  const person = createAccountPerson(document, messages, {
    name: shownName,
    agent: item.harnessName,
    plan: item.plan,
    provider: item.provider,
    highlighted: highlightedPlan,
    active: item.isCurrent,
    mark: logo,
    extras: [input.importAction],
  });

  let quota: HTMLElement;
  if (item.telemetry?.credits) {
    quota = renderAccountUsageGrid(
      document,
      { status: "ready", credits: item.telemetry.credits, freshness: "live", observedAt: null },
      messages,
      input.display,
      () => undefined,
    );
  } else if (item.telemetry?.balance) {
    quota = document.createElement("div");
    quota.className = "settings-account-quotas";
    quota.dataset.state = "balance";
    quota.append(renderBalanceReadout(document, messages, item.telemetry.balance));
  } else {
    quota = document.createElement("div");
    quota.className = "settings-account-quotas";
    quota.dataset.state = item.isSecondarySlot && !item.isCurrent ? "standby" : "connected";
    const note = document.createElement("span");
    note.className = "settings-account-usage__message";
    note.textContent =
      item.cachedQuotaSummary ??
      (item.authStatus?.mode === "single-slot" && !item.isCurrent
        ? messages.harnessAuth.standbyAccount
        : messages.harnessAuth.connectedNoQuota);
    quota.append(note);
  }

  const actions = document.createElement("div");
  actions.className = "settings-account-row__actions";

  const authStatus = item.authStatus;
  if (authStatus && authStatus.mode !== "external-app") {
    const accountId = item.accountId;
    const renderActions = (confirmingRemove: boolean): void => {
      actions.replaceChildren();
      if (confirmingRemove && accountId && item.canRemove && input.onRemoveAccount) {
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "settings-account-inline-danger";
        confirmBtn.dataset.accountsRemoveConfirm = accountId;
        confirmBtn.textContent = messages.harnessAuth.confirmRemove;
        confirmBtn.disabled = input.busy;
        confirmBtn.addEventListener("click", () => {
          input.onRemoveAccount?.(accountId);
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "settings-account-inline-cancel";
        cancelBtn.textContent = messages.harnessAuth.cancel;
        cancelBtn.disabled = input.busy;
        cancelBtn.addEventListener("click", () => {
          renderActions(false);
        });
        actions.append(confirmBtn, cancelBtn);
        return;
      }

      if (accountId && item.canSwitch && input.onSwitchAccount) {
        const switchBtn = document.createElement("button");
        switchBtn.type = "button";
        switchBtn.className = "settings-account-switch-btn";
        switchBtn.dataset.accountsSwitchHarness = item.harnessId;
        switchBtn.dataset.accountsSwitchSlot = accountId;
        switchBtn.dataset.accountFocus = `harness:${item.key}:switch`;
        switchBtn.textContent = input.busy
          ? messages.harnessAuth.switching
          : messages.harnessAuth.switchAction;
        switchBtn.disabled = input.busy;
        switchBtn.addEventListener("click", () => {
          input.onSwitchAccount?.(accountId);
        });
        actions.append(switchBtn);
      }

      if (accountId && item.canRemove && input.onRemoveAccount && item.isSecondarySlot) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "settings-account-remove-btn";
        removeBtn.dataset.accountsRemoveSlot = accountId;
        removeBtn.dataset.accountFocus = `harness:${item.key}:remove`;
        removeBtn.title = messages.harnessAuth.removeAccount;
        removeBtn.setAttribute("aria-label", `${messages.harnessAuth.removeAccount}: ${shownName}`);
        removeBtn.disabled = input.busy;
        removeBtn.append(createRendererSettingsIcon("trash", 14));
        removeBtn.addEventListener("click", () => {
          renderActions(true);
        });
        actions.append(removeBtn);
      }

      if (item.showOverflowMenu !== false && input.onOpenOverflow) {
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "settings-account-more";
        moreBtn.dataset.accountsOverflowTrigger = item.harnessId;
        moreBtn.dataset.accountFocus = `harness:${item.key}:more`;
        moreBtn.title = messages.harnessAuth.moreActions;
        moreBtn.setAttribute(
          "aria-label",
          `${item.harnessName} · ${messages.harnessAuth.moreActions}`,
        );
        moreBtn.setAttribute("aria-haspopup", "menu");
        moreBtn.setAttribute("aria-expanded", "false");
        moreBtn.disabled = input.busy;
        moreBtn.append(createRendererSettingsIcon("ellipsis", 15));
        moreBtn.addEventListener("click", () => {
          input.onOpenOverflow?.(moreBtn);
        });
        actions.append(moreBtn);
      }
    };
    renderActions(false);
  }

  grid.append(person, quota, actions);
  row.append(grid);
  return row;
}
