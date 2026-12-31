import {
  codexAccountPlanTypeSchema,
  formatAccountBalance,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type CodexAccountSummary,
  type HarnessAuthParams,
  type HarnessAccountListResult,
  type HarnessAccountSnapshot,
  type HarnessAuthStatus,
  type HarnessId,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import { codexAccountDisplayName } from "../renderer-codex-account-options.js";
import { accountDisplayText } from "./account-privacy.js";
import { resolveCachedQuotaSummary } from "./harness-auth.js";
import {
  accountUsageColumnLabel,
  codexUsageFilter,
  renderAccountCreditBalanceBadge,
  renderAccountResetCredits,
  renderAccountUsageGrid,
  type AccountUsageDisplay,
  type AccountUsageViewState,
} from "./accounts-usage.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RowQuotaRefresh } from "./accounts-quota-refresh.js";
import type { AccountGroupDisclosure } from "./accounts-group-disclosure.js";
import type { RendererSettingsMessages } from "./localization.js";

let resetDetailsSequence = 0;

export type HarnessAccountRowData = HarnessAccountListResult["accounts"][number] &
  HarnessAccountSnapshot;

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
  readonly authKind?: string;
  readonly isCurrent: boolean;
  readonly isSecondarySlot?: boolean;
  readonly canSwitch?: boolean;
  readonly canRemove?: boolean;
  readonly showOverflowMenu?: boolean;
  readonly cachedQuotaSummary: string | null;
  readonly cachedCredits?: AccountCreditsSnapshot;
  readonly cachedBalance?: AccountBalanceSnapshot;
  readonly cachedQuotaUpdatedAt?: string;
  readonly importLookupLabel: string;
}

export function filterAccountRows(
  query: string,
  accounts: readonly CodexAccountSummary[],
  standby: readonly UnifiedExternalAccountRow[],
  external: readonly UnifiedExternalAccountRow[],
  currentAccountId: string | null,
  devices?: {
    sources: string;
    harnessSources?: ReadonlyMap<string, string>;
    rows: UnifiedExternalAccountRow[];
  },
) {
  const matches = (value: string) => !query || value.toLocaleLowerCase().includes(query);
  const matchesExternal = (item: UnifiedExternalAccountRow) =>
    matches(
      `${item.harnessName} ${item.displayName} ${item.plan ?? ""} ${item.provider ?? ""} ${devices?.harnessSources?.get(item.key) ?? ""}`,
    );
  const visibleAccounts = accounts.filter((account) => {
    const sources = account.accountId === currentAccountId ? devices?.sources : "";
    return matches(
      `Codex ${account.email ?? ""} ${account.label} ${accountPlanLabel(account.planType) ?? ""} ${sources ?? ""}`,
    );
  });
  const visibleCodexStandbyRows = standby.filter((item) =>
    matches(`Codex ${item.displayName} ${item.plan ?? ""}`),
  );
  const visibleExternalRows = external.filter(matchesExternal);
  const remoteRows = devices?.rows.filter(matchesExternal) ?? [];
  return {
    visibleAccounts,
    visibleCodexStandbyRows,
    visibleExternalRows,
    remoteRows,
    empty:
      !visibleAccounts.length &&
      !visibleCodexStandbyRows.length &&
      !visibleExternalRows.length &&
      !remoteRows.length,
    count: accounts.length + standby.length + external.length + (devices?.rows.length ?? 0),
  };
}

function formatSnapshotTimestamp(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatCodexSlotPlan(plan: string | undefined): string | null {
  if (!plan) return null;
  const parsed = codexAccountPlanTypeSchema.safeParse(plan.toLowerCase());
  if (parsed.success) return accountPlanLabel(parsed.data);
  return plan;
}

export function buildCodexStandbyRows(
  codexHarnessId: HarnessId,
  codexAuthStatus: HarnessAuthStatus | undefined,
  hasLiveCodexAccount: boolean,
): UnifiedExternalAccountRow[] {
  if (!codexAuthStatus || codexAuthStatus.accounts.length === 0) return [];
  const slots = hasLiveCodexAccount
    ? codexAuthStatus.accounts.filter(
        (account) => !(account.active || account.id === codexAuthStatus.activeAccountId),
      )
    : [...codexAuthStatus.accounts];
  return slots.map((account) => ({
    key: `codex:auth:${account.id}`,
    harnessId: codexHarnessId,
    harnessName: "Codex",
    authStatus: codexAuthStatus,
    accountId: account.id,
    displayName: account.email ?? account.label,
    plan: formatCodexSlotPlan(account.plan),
    provider: null,
    authKind: account.authKind,
    isCurrent: false,
    isSecondarySlot: true,
    canSwitch: account.switchable !== false,
    canRemove: account.removable !== false,
    showOverflowMenu: false,
    cachedQuotaSummary: account.cachedQuotaSummary ?? null,
    ...(account.cachedCredits ? { cachedCredits: account.cachedCredits } : {}),
    ...(account.cachedBalance ? { cachedBalance: account.cachedBalance } : {}),
    ...(account.cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt: account.cachedQuotaUpdatedAt } : {}),
    importLookupLabel: account.email ?? account.label,
  }));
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

function shouldShowProvider(
  provider: string | null | undefined,
  agent: string,
  plan: string | null,
): provider is string {
  if (!provider) return false;
  const p = provider.toLocaleLowerCase();
  const a = agent.toLocaleLowerCase();
  if (p === a || a.includes(p)) return false;
  if (plan && p === plan.toLocaleLowerCase()) return false;
  return true;
}

function createActiveBadge(
  document: Document,
  messages: RendererSettingsMessages,
  hint?: string,
): HTMLElement {
  const badge = document.createElement("span");
  badge.className = "settings-account-active";
  const dot = document.createElement("span");
  dot.className = "settings-account-active__dot";
  dot.setAttribute("aria-hidden", "true");
  badge.append(dot, messages.accountDefaultBadge);
  if (hint) badge.title = hint;
  return badge;
}

function createPlanBadge(document: Document, plan: string, highlighted: boolean): HTMLElement {
  const el = document.createElement("span");
  el.className = highlighted
    ? "settings-account-plan settings-account-plan--highlighted"
    : "settings-account-plan";
  el.textContent = plan;
  el.translate = false;
  return el;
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
    snapshotLabel?: string | null;
    quotaPaused?: boolean;
    mark: HTMLElement | null;
    hideAgentLabel?: boolean;
    deviceSources?: string | undefined;
    extras?: readonly (HTMLElement | null | undefined)[];
  },
): HTMLElement {
  const person = document.createElement("div");
  person.className = input.mark ? "settings-account-row__person" : "settings-account-slot__person";
  const identity = document.createElement("div");
  identity.className = "settings-account-row__identity";

  const title = document.createElement("strong");
  title.className = "settings-account-email";
  title.textContent = input.name;
  title.title = input.name;
  title.translate = false;

  const metadata = document.createElement("div");
  metadata.className = "settings-account-metadata";
  let lastWasText = false;
  const appendTextMeta = (node: HTMLElement): void => {
    if (lastWasText) {
      const separator = document.createElement("span");
      separator.className = "settings-account-metadata__sep";
      separator.textContent = "·";
      separator.setAttribute("aria-hidden", "true");
      metadata.append(separator);
    }
    metadata.append(node);
    lastWasText = true;
  };
  const appendPillMeta = (node: HTMLElement): void => {
    metadata.append(node);
    lastWasText = false;
  };

  if (!input.hideAgentLabel && input.name !== input.agent) {
    const agent = document.createElement("span");
    agent.textContent = input.agent;
    agent.translate = false;
    appendTextMeta(agent);
  }
  if (input.plan) {
    appendPillMeta(createPlanBadge(document, input.plan, Boolean(input.highlighted)));
  }
  if (!input.hideAgentLabel && shouldShowProvider(input.provider, input.agent, input.plan)) {
    const provider = document.createElement("span");
    provider.className = "settings-account-provider";
    provider.textContent = input.provider;
    provider.translate = false;
    appendTextMeta(provider);
  }
  if (input.active) {
    appendPillMeta(createActiveBadge(document, messages, input.activeHint));
  }
  if (input.snapshotLabel) {
    const snap = document.createElement("span");
    snap.className = "settings-account-snapshot";
    snap.textContent = input.snapshotLabel;
    appendTextMeta(snap);
  }
  if (input.quotaPaused) {
    const paused = document.createElement("span");
    paused.className = "settings-account-paused-badge";
    paused.textContent = messages.harnessAuth.quotaProbePausedBadge;
    appendPillMeta(paused);
  }

  identity.append(title);
  if (metadata.childElementCount > 0) identity.append(metadata);
  if (input.deviceSources) {
    const devices = document.createElement("div");
    devices.className = "settings-account-devices";
    devices.textContent = input.deviceSources;
    identity.append(devices);
  }

  const presentExtras = (input.extras ?? []).filter((item): item is HTMLElement => Boolean(item));
  if (presentExtras.length > 0) {
    const extras = document.createElement("div");
    extras.className = "settings-account-row__extras";
    extras.append(...presentExtras);
    identity.append(extras);
  }

  if (input.mark) person.append(input.mark, identity);
  else person.append(identity);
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
  amount.textContent =
    balance.currency === "credits"
      ? formatAccountBalance(balance, messages.locale)
      : `${balance.currency} ${balance.amount.toFixed(2)}`;
  const caption = document.createElement("span");
  caption.className = "settings-account-balance__caption";
  caption.textContent = balance.label
    ? `${balance.label} · ${messages.accountBalanceRemaining}`
    : messages.accountBalanceRemaining;
  root.append(amount, caption);
  return root;
}

function appendQuotaRefresh(
  actions: HTMLElement,
  quota: HTMLElement,
  shownName: string,
  refresh: RowQuotaRefresh,
  hasQuota: boolean,
  hideEmails: boolean,
  messages: RendererSettingsMessages["harnessAuth"],
): void {
  const document = actions.ownerDocument;
  const { harnessId, accountId, feedback } = refresh;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-account-refresh-slot-btn";
  button.dataset.accountsRefreshHarness = harnessId;
  button.dataset.accountsRefreshSlot = accountId;
  button.dataset.accountFocus = `refresh:${harnessId}:${accountId}`;
  button.dataset.loading = String(feedback?.state === "loading");
  button.title = messages.refreshQuota;
  button.setAttribute("aria-label", `${messages.refreshQuota}: ${shownName}`);
  button.disabled = refresh.disabled;
  const icon = document.createElement("span");
  icon.append(createRendererSettingsIcon("refresh", 14));
  button.append(icon);
  button.addEventListener("click", refresh.run);
  actions.append(button);

  if (!feedback) return;
  const status = document.createElement("div");
  status.className = "settings-account-refresh-result";
  status.dataset.state = feedback.state;
  status.setAttribute("role", "status");
  if (feedback.state === "error") {
    status.textContent = messages.quotaRefreshFailed.replace("{reason}", () =>
      accountDisplayText(feedback.reason, hideEmails),
    );
    if (hasQuota) {
      const previous = document.createElement("span");
      previous.className = "settings-account-previous-result";
      previous.textContent = messages.quotaPreviousResult;
      status.append(" ", previous);
    }
  } else {
    status.textContent =
      feedback.state === "loading" ? messages.quotaRefreshing : messages.quotaRefreshed;
  }
  quota.append(status);
}

function buildProbeToggleButton(
  document: Document,
  messages: RendererSettingsMessages,
  input: {
    paused: boolean;
    shownName: string;
    probeKey: string;
    disabled?: boolean;
    onToggle: () => void;
  },
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "settings-account-probe-btn";
  btn.dataset.accountsProbeToggle = input.probeKey;
  btn.dataset.accountFocus = `probe:${input.probeKey}`;
  btn.dataset.paused = String(input.paused);
  btn.setAttribute("aria-pressed", String(input.paused));
  const label = input.paused
    ? messages.harnessAuth.resumeQuotaProbe
    : messages.harnessAuth.pauseQuotaProbe;
  btn.title = label;
  btn.setAttribute("aria-label", `${label}: ${input.shownName}`);
  btn.disabled = Boolean(input.disabled);
  btn.append(createRendererSettingsIcon(input.paused ? "play" : "pause", 13));
  btn.addEventListener("click", () => {
    input.onToggle();
  });
  return btn;
}

function buildPausedQuotaPlaceholder(
  document: Document,
  messages: RendererSettingsMessages,
  onResume?: () => void,
): HTMLElement {
  const quota = document.createElement("div");
  quota.className = "settings-account-quotas";
  quota.dataset.state = "paused";
  const note = document.createElement("span");
  note.className = "settings-account-usage__message";
  note.textContent = messages.harnessAuth.quotaProbePausedMessage;
  quota.append(note);
  if (onResume) {
    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.className = "settings-account-resume-btn";
    resumeBtn.textContent = messages.harnessAuth.resumeAction;
    resumeBtn.addEventListener("click", () => {
      onResume();
    });
    quota.append(resumeBtn);
  }
  return quota;
}

export function renderCodexAccountRow(
  document: Document,
  account: CodexAccountSummary,
  messages: RendererSettingsMessages,
  input: {
    current: boolean;
    deviceSources?: string | undefined;
    usage: AccountUsageViewState | undefined;
    display: AccountUsageDisplay;
    resetExpanded: boolean;
    onRetry: () => void;
    onResetExpanded: (open: boolean) => void;
    onUseResetCredit?: () => void;
    resetCreditBusy?: boolean;
    importAction?: HTMLElement | null;
    hideEmails?: boolean;
    quotaProbePaused?: boolean;
    quotaRefresh?: RowQuotaRefresh | undefined;
    probeKey?: string;
    onToggleQuotaProbe?: () => void;
    grouped?: boolean;
    activeSlotId?: string;
    busy?: boolean;
    notice?: string | null;
    onOpenOverflow?: (anchor: HTMLButtonElement) => void;
  },
): HTMLElement {
  const row = document.createElement("article");
  row.className = input.grouped
    ? "settings-account-row settings-account-slot"
    : "settings-account-row";
  row.dataset.accountId = account.accountId;
  row.dataset.accountScrollKey = `codex:account:${account.accountId}`;
  if (input.grouped || input.activeSlotId || input.onOpenOverflow) {
    row.dataset.harnessId = "codex";
  }
  if (input.activeSlotId) {
    row.dataset.accountSlotId = input.activeSlotId;
    row.dataset.accountScrollFallbackKey = `harness:codex:slot:${input.activeSlotId}`;
  }
  if (input.grouped && input.current) row.dataset.active = "true";
  row.dataset.accountFocus = `${account.accountId}:row`;
  if (input.quotaProbePaused) row.dataset.quotaPaused = "true";
  row.tabIndex = -1;
  const name = accountDisplayText(codexAccountDisplayName(account).full, input.hideEmails === true);
  row.setAttribute("aria-label", name);

  const grid = document.createElement("div");
  grid.className = "settings-account-row__grid";

  let mark: HTMLElement | null = null;
  if (!input.grouped) {
    mark = document.createElement("div");
    mark.className = "settings-harness-account__logo";
    mark.dataset.agent = "codex";
    mark.setAttribute("aria-hidden", "true");
    mark.append(createRendererAgentIcon("codex", 20, document));
  }

  const reset =
    input.usage?.status === "ready"
      ? renderAccountResetCredits(
          document,
          input.usage.credits,
          messages,
          input.onUseResetCredit
            ? {
                onUseResetCredit: input.onUseResetCredit,
                ...(input.resetCreditBusy ? { busy: true } : {}),
                focusKey: `${account.accountId}:reset-use`,
              }
            : undefined,
        )
      : null;

  const creditBalanceBadge =
    input.usage?.status === "ready"
      ? renderAccountCreditBalanceBadge(document, input.usage.credits, messages)
      : null;

  const hasOverflow = Boolean(!input.grouped && input.onOpenOverflow);
  let inlineResume: HTMLButtonElement | null = null;
  if (
    hasOverflow &&
    input.quotaProbePaused &&
    input.usage?.status === "ready" &&
    input.onToggleQuotaProbe
  ) {
    inlineResume = document.createElement("button");
    inlineResume.type = "button";
    inlineResume.className = "settings-account-resume-btn";
    inlineResume.textContent = messages.harnessAuth.resumeQuotaProbe;
    inlineResume.addEventListener("click", () => {
      input.onToggleQuotaProbe?.();
    });
  }

  const person = createAccountPerson(document, messages, {
    name,
    agent: "Codex",
    plan: accountPlanLabel(account.planType),
    highlighted: account.planType === "pro" || account.planType === "prolite",
    active: input.current,
    activeHint: messages.accountDefaultHint,
    quotaPaused: Boolean(input.quotaProbePaused),
    mark,
    hideAgentLabel: Boolean(input.grouped),
    deviceSources: input.deviceSources,
    extras: [creditBalanceBadge, reset?.summary, input.importAction, inlineResume],
  });

  // Codex Pro 20x exposes extra model-scoped limits; show its generic weekly allowance here.
  const quota =
    input.quotaProbePaused && input.usage?.status !== "ready"
      ? buildPausedQuotaPlaceholder(document, messages, input.onToggleQuotaProbe)
      : renderAccountUsageGrid(
          document,
          input.usage,
          messages,
          input.display,
          input.onRetry,
          codexUsageFilter(account),
        );

  const actions = document.createElement("div");
  actions.className = "settings-account-row__actions";
  if (input.quotaRefresh) {
    appendQuotaRefresh(
      actions,
      quota,
      name,
      input.quotaRefresh,
      input.usage?.status === "ready",
      Boolean(input.hideEmails),
      messages.harnessAuth,
    );
  }
  if (hasOverflow && input.onOpenOverflow) {
    actions.append(
      buildOverflowButton(
        document,
        {
          harnessId: "codex" as HarnessId,
          harnessName: "Codex",
          key: `codex:${account.accountId}`,
        },
        messages,
        Boolean(input.busy),
        input.onOpenOverflow,
      ),
    );
  } else if (input.onToggleQuotaProbe && input.probeKey) {
    actions.append(
      buildProbeToggleButton(document, messages, {
        paused: Boolean(input.quotaProbePaused),
        shownName: name,
        probeKey: input.probeKey,
        disabled: Boolean(input.busy),
        onToggle: input.onToggleQuotaProbe,
      }),
    );
  } else if (!input.quotaRefresh) {
    actions.setAttribute("aria-hidden", "true");
  }

  grid.append(person, quota, actions);
  row.append(grid);

  if (input.notice && !input.grouped) {
    row.append(createCodexNoticeBanner(document, input.notice));
  }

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

function createCodexNoticeBanner(document: Document, notice: string): HTMLElement {
  const banner = document.createElement("div");
  banner.className = "settings-account-codex-notice";
  banner.dataset.codexAuthNotice = "true";
  banner.setAttribute("role", "status");
  banner.append(createRendererSettingsIcon("alert", 13));
  const text = document.createElement("span");
  text.textContent = notice;
  banner.append(text);
  return banner;
}

function buildExternalQuotaElement(
  document: Document,
  item: UnifiedExternalAccountRow,
  messages: RendererSettingsMessages,
  display: AccountUsageDisplay,
  options?: {
    quotaProbePaused?: boolean;
    onResume?: () => void;
    scopeOrder?: ReadonlyMap<string, number>;
  },
): HTMLElement {
  const summary = resolveCachedQuotaSummary(item.cachedQuotaSummary, messages.harnessAuth);
  if (item.telemetry?.credits) {
    return renderAccountUsageGrid(
      document,
      { status: "ready", credits: item.telemetry.credits, freshness: "live", observedAt: null },
      messages,
      display,
      () => undefined,
      "all",
      options?.scopeOrder,
    );
  }
  if (item.telemetry?.balance) {
    const quota = document.createElement("div");
    quota.className = "settings-account-quotas";
    quota.dataset.state = "balance";
    quota.append(renderBalanceReadout(document, messages, item.telemetry.balance));
    return quota;
  }
  if (item.cachedCredits) {
    const quota = renderAccountUsageGrid(
      document,
      {
        status: "ready",
        credits: item.cachedCredits,
        freshness: "cached",
        observedAt: item.cachedQuotaUpdatedAt ?? null,
      },
      messages,
      display,
      () => undefined,
      "all",
      options?.scopeOrder,
    );
    quota.dataset.freshness = "cached";
    if (summary?.expired) {
      const hint = document.createElement("span");
      hint.className = "settings-account-usage__hint";
      hint.dataset.tone = "warn";
      hint.dataset.codexStandbyExpired = "true";
      hint.textContent = summary.text;
      quota.append(hint);
    }
    return quota;
  }
  if (item.cachedBalance) {
    const quota = document.createElement("div");
    quota.className = "settings-account-quotas";
    quota.dataset.state = "balance";
    quota.dataset.freshness = "cached";
    quota.append(renderBalanceReadout(document, messages, item.cachedBalance));
    return quota;
  }
  if (options?.quotaProbePaused) {
    return buildPausedQuotaPlaceholder(document, messages, options.onResume);
  }
  const quota = document.createElement("div");
  quota.className = "settings-account-quotas";
  quota.dataset.state = item.isSecondarySlot && !item.isCurrent ? "standby" : "connected";
  const note = document.createElement("span");
  note.className = "settings-account-usage__message";
  if (summary?.expired) {
    note.dataset.tone = "warn";
    note.dataset.codexStandbyExpired = "true";
  }
  note.textContent =
    summary?.text ??
    (item.authStatus?.mode === "single-slot" && !item.isCurrent
      ? messages.harnessAuth.standbyAccount
      : messages.harnessAuth.connectedNoQuota);
  quota.append(note);
  return quota;
}

function buildSlotControls(
  document: Document,
  item: UnifiedExternalAccountRow,
  shownName: string,
  messages: RendererSettingsMessages,
  input: {
    pendingAction: HarnessAuthParams | undefined;
    onSwitchAccount?: (accountId: string) => void;
    onRemoveAccount?: (accountId: string) => void;
  },
): HTMLElement | null {
  const authStatus = item.authStatus;
  const accountId = item.accountId;
  if (!authStatus || authStatus.mode === "external-app" || !accountId) return null;

  const showSwitch = Boolean(item.canSwitch && input.onSwitchAccount);
  const showRemove = Boolean(
    item.canRemove &&
    input.onRemoveAccount &&
    (item.isSecondarySlot || !item.isCurrent || authStatus.mode === "coexistence"),
  );
  if (!showSwitch && !showRemove) return null;

  const controls = document.createElement("div");
  controls.className = "settings-account-slot__controls";

  const draw = (confirmingRemove: boolean): void => {
    controls.replaceChildren();
    if (confirmingRemove && showRemove) {
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "settings-account-inline-danger";
      confirmBtn.dataset.accountsRemoveConfirm = accountId;
      confirmBtn.textContent = messages.harnessAuth.confirmRemove;
      confirmBtn.disabled = Boolean(input.pendingAction);
      confirmBtn.addEventListener("click", () => {
        input.onRemoveAccount?.(accountId);
      });

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "settings-account-inline-cancel";
      cancelBtn.textContent = messages.harnessAuth.cancel;
      cancelBtn.disabled = Boolean(input.pendingAction);
      cancelBtn.addEventListener("click", () => {
        draw(false);
      });
      controls.append(confirmBtn, cancelBtn);
      return;
    }

    if (showSwitch) {
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "settings-account-switch-btn";
      switchBtn.dataset.accountsSwitchHarness = item.harnessId;
      switchBtn.dataset.accountsSwitchSlot = accountId;
      switchBtn.dataset.accountFocus = `harness:${item.key}:switch`;
      switchBtn.textContent =
        input.pendingAction?.action === "switchAccount" &&
        input.pendingAction.accountId === accountId
          ? messages.harnessAuth.switching
          : messages.harnessAuth.switchAction;
      switchBtn.disabled = Boolean(input.pendingAction);
      switchBtn.addEventListener("click", () => {
        input.onSwitchAccount?.(accountId);
      });
      controls.append(switchBtn);
    }

    if (showRemove) {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "settings-account-remove-btn";
      removeBtn.dataset.accountsRemoveSlot = accountId;
      removeBtn.dataset.accountFocus = `harness:${item.key}:remove`;
      removeBtn.title = messages.harnessAuth.removeAccount;
      removeBtn.setAttribute("aria-label", `${messages.harnessAuth.removeAccount}: ${shownName}`);
      removeBtn.disabled = Boolean(input.pendingAction);
      removeBtn.append(createRendererSettingsIcon("trash", 13));
      removeBtn.addEventListener("click", () => {
        draw(true);
      });
      controls.append(removeBtn);
    }
  };

  draw(false);
  return controls;
}

function buildOverflowButton(
  document: Document,
  item: Pick<UnifiedExternalAccountRow, "harnessId" | "harnessName" | "key">,
  messages: RendererSettingsMessages,
  busy: boolean,
  onOpenOverflow: (anchor: HTMLButtonElement) => void,
): HTMLButtonElement {
  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "settings-account-more";
  moreBtn.dataset.accountsOverflowTrigger = item.harnessId;
  moreBtn.dataset.accountFocus = `harness:${item.key}:more`;
  moreBtn.title = messages.harnessAuth.moreActions;
  moreBtn.setAttribute("aria-label", `${item.harnessName} · ${messages.harnessAuth.moreActions}`);
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-expanded", "false");
  moreBtn.disabled = busy;
  moreBtn.append(createRendererSettingsIcon("ellipsis", 15));
  moreBtn.addEventListener("click", () => {
    onOpenOverflow(moreBtn);
  });
  return moreBtn;
}

function collectGroupScopeOrder(
  items: readonly UnifiedExternalAccountRow[],
): ReadonlyMap<string, number> | undefined {
  const scopes = new Set<string>();
  const recordScope = (scopeId: string | undefined): void => {
    if (scopeId) scopes.add(scopeId.toLowerCase());
  };
  for (const item of items) {
    const credits = item.telemetry?.credits ?? item.cachedCredits;
    if (!credits) continue;
    if (credits.usedPercent !== undefined) recordScope(credits.scope?.id);
    for (const entry of credits.productUsage ?? []) {
      recordScope(entry.scope?.id);
    }
  }
  if (scopes.size <= 1) return undefined;
  const sorted = [...scopes].sort((a, b) => a.localeCompare(b));
  return new Map(sorted.map((scope, index) => [scope, index]));
}

function resolveSnapshotLabel(
  item: UnifiedExternalAccountRow,
  messages: RendererSettingsMessages,
): string | null {
  if (item.telemetry?.credits || item.telemetry?.balance) return null;
  if ((!item.cachedCredits && !item.cachedBalance) || !item.cachedQuotaUpdatedAt) return null;
  const formatted = formatSnapshotTimestamp(item.cachedQuotaUpdatedAt);
  if (!formatted) return null;
  return messages.harnessAuth.quotaSnapshotAt.replace("{time}", formatted);
}

export function renderExternalAccountRow(
  document: Document,
  item: UnifiedExternalAccountRow,
  messages: RendererSettingsMessages,
  input: {
    display: AccountUsageDisplay;
    hideEmails: boolean;
    pendingAction: HarnessAuthParams | undefined;
    isSibling?: boolean;
    grouped?: boolean;
    quotaProbePaused?: boolean;
    probeKey?: string;
    deviceSources?: string | undefined;
    scopeOrder?: ReadonlyMap<string, number>;
    importAction?: HTMLElement | null;
    quotaRefresh?: RowQuotaRefresh | undefined;
    onSwitchAccount?: (accountId: string) => void;
    onRemoveAccount?: (accountId: string) => void;
    onToggleQuotaProbe?: () => void;
    onOpenOverflow?: (anchor: HTMLButtonElement) => void;
  },
): HTMLElement {
  const row = document.createElement("article");
  row.className = input.grouped
    ? "settings-account-row settings-account-slot"
    : "settings-account-row";
  row.dataset.harnessId = item.harnessId;
  const fallbackScrollKey = `harness:${item.harnessId}:row:${item.displayName.toLocaleLowerCase()}`;
  if (item.accountId) {
    row.dataset.accountSlotId = item.accountId;
    row.dataset.accountScrollKey = `harness:${item.harnessId}:slot:${item.accountId}`;
    row.dataset.accountScrollFallbackKey = fallbackScrollKey;
  } else {
    row.dataset.accountScrollKey = fallbackScrollKey;
  }
  if (input.isSibling) row.dataset.sibling = "true";
  if (input.grouped && item.isCurrent) row.dataset.active = "true";
  if (input.quotaProbePaused) row.dataset.quotaPaused = "true";
  row.dataset.accountFocus = `harness:${item.key}:row`;
  row.tabIndex = -1;

  const shownName = accountDisplayText(item.displayName, input.hideEmails);
  row.setAttribute("aria-label", shownName);

  const grid = document.createElement("div");
  grid.className = "settings-account-row__grid";

  let logo: HTMLElement | null = null;
  if (!input.grouped) {
    logo = document.createElement("div");
    logo.className = "settings-harness-account__logo";
    logo.setAttribute("aria-hidden", "true");
    logo.append(createRendererAgentIcon(item.harnessId, 20, document, item.plugin));
  }

  const highlightedPlan = Boolean(item.plan && /\b(pro|ultra|max|enterprise)\b/iu.test(item.plan));
  const slotControls = buildSlotControls(document, item, shownName, messages, input);

  const authStatus = item.authStatus;
  const hasOverflow = Boolean(
    !input.grouped &&
    authStatus &&
    authStatus.mode !== "external-app" &&
    item.showOverflowMenu !== false &&
    input.onOpenOverflow,
  );
  const hasQuotaReadout = Boolean(
    item.telemetry?.credits || item.telemetry?.balance || item.cachedCredits || item.cachedBalance,
  );
  let inlineResume: HTMLButtonElement | null = null;
  if (hasOverflow && input.quotaProbePaused && hasQuotaReadout && input.onToggleQuotaProbe) {
    inlineResume = document.createElement("button");
    inlineResume.type = "button";
    inlineResume.className = "settings-account-resume-btn";
    inlineResume.textContent = messages.harnessAuth.resumeQuotaProbe;
    inlineResume.addEventListener("click", () => {
      input.onToggleQuotaProbe?.();
    });
  }

  const activeCredits = item.telemetry?.credits ?? item.cachedCredits;
  const creditBalanceBadge = activeCredits
    ? renderAccountCreditBalanceBadge(document, activeCredits, messages)
    : null;
  const standbyReset =
    item.harnessId === "codex" && !item.isCurrent && item.cachedCredits?.resetCredits
      ? renderAccountResetCredits(document, item.cachedCredits, messages)
      : null;

  const person = createAccountPerson(document, messages, {
    name: shownName,
    agent: item.harnessName,
    plan: item.plan,
    provider: item.provider,
    highlighted: highlightedPlan,
    active: item.isCurrent,
    snapshotLabel: resolveSnapshotLabel(item, messages),
    quotaPaused: Boolean(input.quotaProbePaused),
    mark: logo,
    hideAgentLabel: Boolean(input.grouped),
    deviceSources: input.deviceSources,
    extras: [
      creditBalanceBadge,
      standbyReset?.summary,
      input.importAction,
      slotControls,
      inlineResume,
    ],
  });

  const quota = buildExternalQuotaElement(document, item, messages, input.display, {
    quotaProbePaused: Boolean(input.quotaProbePaused),
    ...(input.onToggleQuotaProbe ? { onResume: input.onToggleQuotaProbe } : {}),
    ...(input.scopeOrder ? { scopeOrder: input.scopeOrder } : {}),
  });

  const actions = document.createElement("div");
  actions.className = "settings-account-row__actions";
  if (input.quotaRefresh) {
    appendQuotaRefresh(
      actions,
      quota,
      shownName,
      input.quotaRefresh,
      hasQuotaReadout,
      Boolean(input.hideEmails),
      messages.harnessAuth,
    );
  }
  if (hasOverflow && input.onOpenOverflow) {
    actions.append(
      buildOverflowButton(
        document,
        item,
        messages,
        Boolean(input.pendingAction),
        input.onOpenOverflow,
      ),
    );
  } else if (input.onToggleQuotaProbe && input.probeKey) {
    actions.append(
      buildProbeToggleButton(document, messages, {
        paused: Boolean(input.quotaProbePaused),
        shownName,
        probeKey: input.probeKey,
        disabled: Boolean(input.pendingAction),
        onToggle: input.onToggleQuotaProbe,
      }),
    );
  } else if (!input.quotaRefresh) {
    actions.setAttribute("aria-hidden", "true");
  }

  grid.append(person, quota, actions);
  row.append(grid);
  if (standbyReset) {
    const details = document.createElement("div");
    details.className = "settings-account-details";
    details.id = `settings-account-reset-${++resetDetailsSequence}`;
    details.hidden = true;
    details.append(standbyReset.details);
    standbyReset.summary.dataset.accountFocus = `${item.key}:reset`;
    standbyReset.summary.setAttribute("aria-controls", details.id);
    standbyReset.summary.setAttribute("aria-expanded", "false");
    standbyReset.summary.addEventListener("click", () => {
      details.hidden = !details.hidden;
      standbyReset.summary.setAttribute("aria-expanded", String(!details.hidden));
    });
    row.append(details);
  }
  return row;
}

function renderGroupCount(
  document: Document,
  messages: RendererSettingsMessages,
  harnessId: string,
  harnessName: string,
  count: number,
  input: AccountGroupDisclosure,
): HTMLElement {
  const text = messages.harnessAuth.accountsCountBadge.replace("{count}", String(count));
  if (!input.onToggleCollapsed) {
    const countEl = document.createElement("span");
    countEl.className = "settings-account-group__count";
    countEl.textContent = text;
    return countEl;
  }
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "settings-account-group__count settings-account-group__count-btn";
  toggle.dataset.accountFocus = `${harnessId}:group:toggle`;
  toggle.setAttribute("aria-expanded", String(!input.collapsed));
  const action = input.collapsed
    ? messages.harnessAuth.accountGroupExpand
    : messages.harnessAuth.accountGroupCollapse;
  toggle.setAttribute("aria-label", action.replace("{harness}", harnessName));
  const label = document.createElement("span");
  label.textContent = text;
  const chevron = createRendererSettingsIcon("chevron-down", 11);
  chevron.classList.add("settings-account-group__chevron");
  toggle.append(label, chevron);
  toggle.addEventListener("click", input.onToggleCollapsed);
  return toggle;
}

export function renderExternalAccountGroup(
  document: Document,
  items: readonly UnifiedExternalAccountRow[],
  messages: RendererSettingsMessages,
  input: AccountGroupDisclosure & {
    display: AccountUsageDisplay;
    hideEmails: boolean;
    pendingAction: HarnessAuthParams | undefined;
    importActionFor?: (item: UnifiedExternalAccountRow, index: number) => HTMLElement | null;
    isQuotaProbePaused?: (item: UnifiedExternalAccountRow) => boolean;
    probeKeyFor?: (item: UnifiedExternalAccountRow) => string;
    deviceSourcesFor?: (item: UnifiedExternalAccountRow) => string | undefined;
    onToggleQuotaProbe?: (item: UnifiedExternalAccountRow) => void;
    quotaRefreshFor?: (item: UnifiedExternalAccountRow) => RowQuotaRefresh | undefined;
    onSwitchAccount?: (accountId: string) => void;
    onRemoveAccount?: (accountId: string) => void;
    onOpenOverflow?: (anchor: HTMLButtonElement) => void;
  },
): HTMLElement {
  const lead = items[0]!;
  const group = document.createElement("section");
  group.className = "settings-account-group";
  group.dataset.harnessGroup = lead.harnessId;
  if (input.collapsed) group.dataset.collapsed = "true";
  group.setAttribute("aria-label", lead.harnessName);

  const head = document.createElement("div");
  head.className = "settings-account-group__head";
  head.dataset.accountScrollKey = `group-head:${lead.harnessId}`;

  const identity = document.createElement("div");
  identity.className = "settings-account-group__identity";

  const logo = document.createElement("div");
  logo.className = "settings-harness-account__logo";
  logo.setAttribute("aria-hidden", "true");
  logo.append(createRendererAgentIcon(lead.harnessId, 20, document, lead.plugin));

  const titleWrap = document.createElement("div");
  titleWrap.className = "settings-account-group__title";
  const nameEl = document.createElement("strong");
  nameEl.className = "settings-account-group__name";
  nameEl.textContent = lead.harnessName;
  nameEl.translate = false;
  titleWrap.append(nameEl);

  const distinctProviders = new Map<string, string>();
  for (const entry of items) {
    const raw = entry.provider?.trim();
    if (!raw) continue;
    const normalized = raw.toLocaleLowerCase();
    if (!distinctProviders.has(normalized)) {
      distinctProviders.set(normalized, raw);
    }
  }
  const sharedProvider =
    distinctProviders.size === 1 ? [...distinctProviders.values()][0] : undefined;
  if (sharedProvider && shouldShowProvider(sharedProvider, lead.harnessName, null)) {
    const providerEl = document.createElement("span");
    providerEl.className = "settings-account-group__provider";
    providerEl.textContent = sharedProvider;
    providerEl.translate = false;
    titleWrap.append(providerEl);
  }

  titleWrap.append(
    renderGroupCount(document, messages, lead.harnessId, lead.harnessName, items.length, input),
  );

  identity.append(logo, titleWrap);

  const actions = document.createElement("div");
  actions.className = "settings-account-row__actions";
  const authStatus = lead.authStatus;
  if (authStatus && authStatus.mode !== "external-app" && input.onOpenOverflow) {
    actions.append(
      buildOverflowButton(
        document,
        lead,
        messages,
        Boolean(input.pendingAction),
        input.onOpenOverflow,
      ),
    );
  } else {
    actions.setAttribute("aria-hidden", "true");
  }

  head.append(identity, actions);
  group.append(head);
  if (input.collapsed) return group;

  const slots = document.createElement("div");
  slots.className = "settings-account-group__slots";

  const scopeOrder = collectGroupScopeOrder(items);

  items.forEach((item, index) => {
    const probeKey = input.probeKeyFor?.(item);
    slots.append(
      renderExternalAccountRow(document, item, messages, {
        display: input.display,
        hideEmails: input.hideEmails,
        pendingAction: input.pendingAction,
        isSibling: index > 0,
        grouped: true,
        quotaProbePaused: input.isQuotaProbePaused?.(item) ?? false,
        deviceSources: input.deviceSourcesFor?.(item),
        ...(probeKey ? { probeKey } : {}),
        ...(scopeOrder ? { scopeOrder } : {}),
        ...(input.onToggleQuotaProbe
          ? { onToggleQuotaProbe: () => input.onToggleQuotaProbe?.(item) }
          : {}),
        importAction: input.importActionFor?.(item, index) ?? null,
        quotaRefresh: input.quotaRefreshFor?.(item),
        ...(input.onSwitchAccount ? { onSwitchAccount: input.onSwitchAccount } : {}),
        ...(input.onRemoveAccount ? { onRemoveAccount: input.onRemoveAccount } : {}),
      }),
    );
  });

  group.append(slots);
  return group;
}

export function renderCodexAccountGroup(
  document: Document,
  messages: RendererSettingsMessages,
  input: AccountGroupDisclosure & {
    totalCount: number;
    pendingAction: HarnessAuthParams | undefined;
    notice?: string | null;
    activeRows: readonly HTMLElement[];
    standbyItems: readonly UnifiedExternalAccountRow[];
    display: AccountUsageDisplay;
    hideEmails: boolean;
    isQuotaProbePaused?: (item: UnifiedExternalAccountRow) => boolean;
    probeKeyFor?: (item: UnifiedExternalAccountRow) => string;
    deviceSourcesFor?: (item: UnifiedExternalAccountRow) => string | undefined;
    onToggleQuotaProbe?: (item: UnifiedExternalAccountRow) => void;
    quotaRefreshFor?: (item: UnifiedExternalAccountRow) => RowQuotaRefresh | undefined;
    onSwitchAccount?: (accountId: string) => void;
    onRemoveAccount?: (accountId: string) => void;
    onOpenOverflow?: (anchor: HTMLButtonElement) => void;
  },
): HTMLElement {
  const group = document.createElement("section");
  group.className = "settings-account-group";
  group.dataset.harnessGroup = "codex";
  if (input.collapsed) group.dataset.collapsed = "true";
  group.setAttribute("aria-label", "Codex");

  const head = document.createElement("div");
  head.className = "settings-account-group__head";
  head.dataset.accountScrollKey = "group-head:codex";

  const identity = document.createElement("div");
  identity.className = "settings-account-group__identity";

  const logo = document.createElement("div");
  logo.className = "settings-harness-account__logo";
  logo.dataset.agent = "codex";
  logo.setAttribute("aria-hidden", "true");
  logo.append(createRendererAgentIcon("codex", 20, document));

  const titleWrap = document.createElement("div");
  titleWrap.className = "settings-account-group__title";
  const nameEl = document.createElement("strong");
  nameEl.className = "settings-account-group__name";
  nameEl.textContent = "Codex";
  nameEl.translate = false;
  titleWrap.append(nameEl);

  titleWrap.append(renderGroupCount(document, messages, "codex", "Codex", input.totalCount, input));

  identity.append(logo, titleWrap);

  const actions = document.createElement("div");
  actions.className = "settings-account-row__actions";
  if (input.onOpenOverflow) {
    actions.append(
      buildOverflowButton(
        document,
        { harnessId: "codex" as HarnessId, harnessName: "Codex", key: "codex:group" },
        messages,
        Boolean(input.pendingAction),
        input.onOpenOverflow,
      ),
    );
  } else {
    actions.setAttribute("aria-hidden", "true");
  }

  head.append(identity, actions);
  group.append(head);

  if (input.notice) {
    group.append(createCodexNoticeBanner(document, input.notice));
  }
  if (input.collapsed) {
    // The rows already apply probe-paused and usage-state rules. Preserve the first
    // visible usage error: its existing Retry handler refreshes all active Codex accounts.
    const usageError = input.activeRows
      .map((row) => row.querySelector<HTMLElement>('.settings-account-quotas[data-state="error"]'))
      .find((quota) => quota !== null);
    if (usageError) {
      usageError.classList.add("settings-account-codex-notice");
      group.append(usageError);
    }
    return group;
  }

  const slots = document.createElement("div");
  slots.className = "settings-account-group__slots";

  for (const row of input.activeRows) {
    slots.append(row);
  }

  input.standbyItems.forEach((item, index) => {
    const probeKey = input.probeKeyFor?.(item);
    slots.append(
      renderExternalAccountRow(document, item, messages, {
        display: input.display,
        hideEmails: input.hideEmails,
        pendingAction: input.pendingAction,
        isSibling: input.activeRows.length > 0 || index > 0,
        grouped: true,
        quotaProbePaused: input.isQuotaProbePaused?.(item) ?? false,
        deviceSources: input.deviceSourcesFor?.(item),
        ...(probeKey ? { probeKey } : {}),
        ...(input.onToggleQuotaProbe
          ? { onToggleQuotaProbe: () => input.onToggleQuotaProbe?.(item) }
          : {}),
        quotaRefresh: input.quotaRefreshFor?.(item),
        ...(input.onSwitchAccount ? { onSwitchAccount: input.onSwitchAccount } : {}),
        ...(input.onRemoveAccount ? { onRemoveAccount: input.onRemoveAccount } : {}),
      }),
    );
  });

  if (slots.childElementCount > 0) {
    group.append(slots);
  }
  return group;
}
