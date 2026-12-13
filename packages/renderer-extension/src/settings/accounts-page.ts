import {
  CODEX_RESET_CREDITS_ERROR_CODES,
  type CodexAccountChanged,
  type CodexAccountListResult,
  type CodexAccountSummary,
  type CodexAccountUsageParams,
  type CodexAccountUsageResult,
  type CodexResetCreditsConsumeParams,
  type CodexResetCreditsConsumeResult,
  type CodexResetCreditsOutcome,
  type HarnessPluginDescriptor,
  type HarnessPluginListResult,
} from "@codexhost/shared-contracts";

import {
  mountCredentialImports,
  type RendererCredentialImportClient,
} from "./credential-imports.js";
import { codexAccountDisplayName } from "../renderer-codex-account-options.js";
import { accountDisplayText } from "./account-privacy.js";
import {
  accountListFocusRestorer,
  accountPlanLabel,
  createAccountsTable,
  renderAccountRows,
  renderHarnessAccountRows,
} from "./accounts-list.js";
import { createHarnessAccounts, type RendererHarnessAccountClient } from "./harness-accounts.js";
import { mountAccountResetCountdowns } from "./accounts-reset-time.js";
import type { AccountUsageDisplay, AccountUsageViewState } from "./accounts-usage.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { shouldApplyCodexAccountSnapshot } from "../renderer-codex-account-state.js";

export interface RendererCodexAccountClient
  extends RendererHarnessAccountClient, RendererCredentialImportClient {
  listHarnessPlugins?(): Promise<HarnessPluginListResult>;
  listCodexAccounts(): Promise<CodexAccountListResult>;
  refreshCodexAccounts?(): Promise<CodexAccountListResult>;
  inspectCodexAccountUsage?(input: CodexAccountUsageParams): Promise<CodexAccountUsageResult>;
  consumeCodexResetCredit?(
    input: CodexResetCreditsConsumeParams,
  ): Promise<CodexResetCreditsConsumeResult>;
  subscribeCodexAccounts?(listener: (result: CodexAccountChanged) => void): () => void;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function createResetCreditIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `reset-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function resetCreditOutcomeMessage(
  outcome: CodexResetCreditsOutcome,
  messages: RendererSettingsMessages,
): string {
  if (outcome === "reset") return messages.accountResetCreditsOutcomeReset;
  if (outcome === "nothingToReset") return messages.accountResetCreditsOutcomeNothingToReset;
  if (outcome === "noCredit") return messages.accountResetCreditsOutcomeNoCredit;
  return messages.accountResetCreditsOutcomeAlreadyRedeemed;
}

function resetCreditErrorMessage(error: unknown, messages: RendererSettingsMessages): string {
  const record =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown; jsonRpcCode?: unknown })
      : undefined;
  const code = typeof record?.code === "number" ? record.code : record?.jsonRpcCode;
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.AUTH_EXPIRED) {
    return messages.accountResetCreditsErrorAuthExpired;
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.FORBIDDEN) {
    return messages.accountResetCreditsErrorForbidden;
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.RATE_LIMITED) {
    return messages.accountResetCreditsErrorRateLimited;
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT) {
    return messages.accountResetCreditsErrorTimeout;
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.CONCURRENT) {
    return messages.accountResetCreditsErrorConcurrent;
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.CREDENTIALS_UNAVAILABLE) {
    return messages.accountResetCreditsErrorCredentialsUnavailable;
  }
  if (code === CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH) {
    return messages.accountResetCreditsErrorAccountMismatch;
  }
  if (code === -32601) {
    return messages.accountResetCreditsErrorUnsupported;
  }
  return messages.accountResetCreditsErrorFailed;
}

export function createAccountsSettingsPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererCodexAccountClient | null,
): RendererSettingsPageDefinition {
  return Object.freeze({
    id: "accounts",
    label: messages.pageLabels.accounts,
    icon: "accounts",
    mount(context: RendererSettingsPageMountContext) {
      const document = context.content.ownerDocument;
      const header = document.createElement("div");
      header.className = "settings-account-header";
      const copy = document.createElement("div");
      const heading = document.createElement("h1");
      heading.className = "settings-section-label";
      heading.textContent = messages.pageLabels.accounts;
      const description = document.createElement("p");
      description.className = "settings-page-description";
      description.textContent = messages.accountsDescription;
      copy.append(heading, description);
      header.append(copy);

      const status = document.createElement("p");
      status.className = "settings-account-status";
      status.setAttribute("aria-live", "polite");
      const toolbar = document.createElement("div");
      toolbar.className = "settings-account-toolbar";
      const connected = document.createElement("div");
      connected.className = "settings-account-count";
      const connectedLabel = document.createElement("span");
      connectedLabel.textContent = messages.accountConnected;
      const connectedCount = document.createElement("span");
      connected.append(connectedLabel, connectedCount);
      const searchWrapper = document.createElement("label");
      searchWrapper.className = "settings-account-search";
      const search = document.createElement("input");
      search.type = "search";
      search.name = "account-search";
      search.autocomplete = "off";
      search.spellcheck = false;
      search.placeholder = messages.accountSearch;
      search.setAttribute("aria-label", messages.accountSearch);
      searchWrapper.append(createRendererSettingsIcon("search", 16), search);
      const displayControls = document.createElement("div");
      displayControls.className = "settings-account-display-controls";
      const displayButtons = new Map<AccountUsageDisplay, HTMLButtonElement>();
      for (const display of ["used", "remaining"] as const) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent =
          display === "used" ? messages.accountCreditsUsed : messages.accountCreditsRemaining;
        button.addEventListener("click", () => {
          usageDisplay = display;
          render();
        });
        displayButtons.set(display, button);
        displayControls.append(button);
      }
      const refreshUsage = document.createElement("button");
      refreshUsage.type = "button";
      refreshUsage.className = "settings-icon-button";
      refreshUsage.title = messages.accountCreditsRefresh;
      refreshUsage.setAttribute("aria-label", messages.accountCreditsRefresh);
      refreshUsage.append(createRendererSettingsIcon("refresh", 16));
      let hideEmails = false;
      const privacyToggle = document.createElement("button");
      privacyToggle.type = "button";
      privacyToggle.className = "settings-icon-button settings-account-privacy-toggle";
      const updatePrivacyToggle = (): void => {
        // The button names the action it performs next; aria-pressed reports the masked state.
        const label = hideEmails ? messages.accountEmailsShow : messages.accountEmailsHide;
        privacyToggle.title = label;
        privacyToggle.setAttribute("aria-label", label);
        privacyToggle.setAttribute("aria-pressed", String(hideEmails));
        privacyToggle.replaceChildren(
          createRendererSettingsIcon(hideEmails ? "eye-off" : "eye", 16),
        );
      };
      updatePrivacyToggle();
      privacyToggle.addEventListener("click", () => {
        hideEmails = !hideEmails;
        updatePrivacyToggle();
        credentialImports.setHideEmails(hideEmails);
        render();
      });
      refreshUsage.addEventListener("click", () => {
        usageByAccountId.clear();
        loadUsage(accounts);
        void harnessAccounts?.refresh(true);
        void credentialImports.refresh();
      });
      search.addEventListener("input", () => render());
      toolbar.append(connected, privacyToggle, searchWrapper, displayControls, refreshUsage);
      const list = document.createElement("div");
      list.className = "settings-account-list";
      const { table, body, updateDisplay } = createAccountsTable(document, messages);
      list.append(table);
      let plugins: readonly HarnessPluginDescriptor[] = [];
      const pluginFor = (id: string) => plugins.find((plugin) => plugin.id === id);
      const credentialImports = mountCredentialImports(
        context.content,
        context.signal,
        getClient,
        messages.credentialImports,
        () => render(),
        pluginFor,
      );
      context.content.append(header, status, toolbar, list, credentialImports.section);
      const stopCountdowns = mountAccountResetCountdowns(list, messages, context.signal);

      let accounts: readonly CodexAccountSummary[] = [];
      let currentAccountId: string | null = null;
      let accountPhase: CodexAccountListResult["phase"] = "unavailable";
      let accountRevision = 0;
      let accountInstanceId: string | undefined;
      let hasAccountSnapshot = false;
      let loadMessage: string | null = null;
      const usageByAccountId = new Map<string, AccountUsageViewState>();
      let usageDisplay: AccountUsageDisplay = "remaining";
      const expandedResetAccounts = new Set<string>();
      let resetDialog: HTMLDialogElement | undefined;
      let consumingResetAccountId: string | null = null;

      const openResetCreditDialog = (
        account: CodexAccountSummary,
        availableCount: number,
      ): void => {
        if (consumingResetAccountId !== null || context.signal.aborted) return;
        const consume = getClient()?.consumeCodexResetCredit;
        if (!consume) return;
        resetDialog?.remove();
        const modal = document.createElement("dialog");
        modal.className = "settings-account-dialog settings-credential-dialog";
        resetDialog = modal;
        const title = document.createElement("h2");
        title.textContent = messages.accountResetCreditsDialogTitle;
        modal.setAttribute("aria-label", title.textContent);
        const bodyContainer = document.createElement("div");
        bodyContainer.className = "settings-credential-dialog__body";
        const errorBox = document.createElement("p");
        errorBox.className = "settings-credential-dialog__error";
        errorBox.setAttribute("role", "alert");
        const controls = document.createElement("div");
        controls.className = "settings-credential-dialog__actions";
        modal.append(title, bodyContainer, errorBox, controls);

        const line = (captionText: string, valueText: string): HTMLElement => {
          const row = document.createElement("div");
          row.className = "settings-credential-dialog__line";
          const caption = document.createElement("span");
          caption.textContent = captionText;
          const value = document.createElement("span");
          value.textContent = valueText;
          row.append(caption, value);
          return row;
        };
        const accountLabel = accountDisplayText(codexAccountDisplayName(account).full, hideEmails);
        const countLabel =
          messages.locale === "zh-CN" ? `${availableCount} 张` : String(availableCount);
        const warning = document.createElement("p");
        warning.textContent = messages.accountResetCreditsDialogWarning;
        bodyContainer.append(
          line(messages.accountResetCreditsDialogAccount, accountLabel),
          line(messages.accountResetCreditsDialogAvailable, countLabel),
          warning,
        );

        const idempotencyKey = createResetCreditIdempotencyKey();
        let busy = false;
        const close = (): void => {
          if (busy) return;
          modal.close();
        };

        const cancelButton = document.createElement("button");
        cancelButton.type = "button";
        cancelButton.className = "settings-command-button settings-command-button--secondary";
        cancelButton.textContent = messages.accountResetCreditsDialogCancel;
        cancelButton.addEventListener("click", close);

        const confirmButton = document.createElement("button");
        confirmButton.type = "button";
        confirmButton.className = "settings-command-button";
        confirmButton.textContent = messages.accountResetCreditsDialogConfirm;

        const showResult = (outcomeText: string): void => {
          errorBox.textContent = "";
          bodyContainer.replaceChildren();
          const outcomeParagraph = document.createElement("p");
          outcomeParagraph.className = "settings-account-reset-dialog__outcome";
          outcomeParagraph.textContent = outcomeText;
          bodyContainer.append(outcomeParagraph);
          const doneButton = document.createElement("button");
          doneButton.type = "button";
          doneButton.className = "settings-command-button";
          doneButton.textContent = messages.accountResetCreditsDialogClose;
          doneButton.addEventListener("click", () => modal.close());
          controls.replaceChildren(doneButton);
          doneButton.focus();
        };

        confirmButton.addEventListener("click", async () => {
          if (busy || context.signal.aborted) return;
          busy = true;
          consumingResetAccountId = account.accountId;
          errorBox.textContent = "";
          cancelButton.disabled = true;
          confirmButton.disabled = true;
          confirmButton.textContent = messages.accountResetCreditsDialogSubmitting;
          render();
          try {
            const result = await consume({
              idempotencyKey,
              accountId: account.accountId,
            });
            if (context.signal.aborted) return;
            const outcomeText = resetCreditOutcomeMessage(result.outcome, messages);
            loadMessage = outcomeText;
            if (result.accountCredits && result.freshness === "live") {
              usageByAccountId.set(account.accountId, {
                status: "ready",
                credits: result.accountCredits,
                freshness: "live",
                observedAt: result.observedAt ?? null,
              });
            } else {
              usageByAccountId.delete(account.accountId);
              loadUsage(accounts, true);
            }
            busy = false;
            consumingResetAccountId = null;
            render();
            showResult(outcomeText);
          } catch (error) {
            if (context.signal.aborted) return;
            busy = false;
            consumingResetAccountId = null;
            errorBox.textContent = resetCreditErrorMessage(error, messages);
            cancelButton.disabled = false;
            confirmButton.disabled = false;
            confirmButton.textContent = messages.accountResetCreditsDialogConfirm;
            render();
          }
        });

        controls.append(cancelButton, confirmButton);
        modal.addEventListener("cancel", (event) => {
          if (busy) event.preventDefault();
        });
        modal.addEventListener("keydown", (event) => {
          if (event.key !== "Escape") return;
          if (busy) {
            event.preventDefault();
            return;
          }
          event.preventDefault();
          event.stopPropagation?.();
          modal.close();
        });
        modal.addEventListener(
          "close",
          () => {
            modal.remove();
            if (resetDialog === modal) resetDialog = undefined;
          },
          { once: true },
        );
        context.content.append(modal);
        modal.showModal();
        cancelButton.focus();
      };

      const render = (): void => {
        const restoreFocus = accountListFocusRestorer(list, search);
        body.replaceChildren();
        status.replaceChildren();
        if (loadMessage) status.append(loadMessage);
        connectedCount.textContent = String(accounts.length + harnessAccounts.accounts.length);
        updateDisplay(usageDisplay);
        for (const [display, button] of displayButtons) {
          button.setAttribute("aria-pressed", String(display === usageDisplay));
        }
        refreshUsage.disabled =
          ((!getClient()?.inspectCodexAccountUsage || accounts.length === 0) &&
            !getClient()?.listHarnessAccounts) ||
          harnessAccounts?.refreshing === true ||
          [...usageByAccountId.values()].some((usage) => usage.status === "loading");
        const query = search.value.trim().toLocaleLowerCase();
        const visibleAccounts = accounts.filter((account) =>
          `Codex ${account.email ?? ""} ${account.label} ${accountPlanLabel(account.planType) ?? ""}`
            .toLocaleLowerCase()
            .includes(query),
        );
        const visibleHarnessAccounts = harnessAccounts.accounts.filter((account) =>
          `${account.harnessName} ${account.email ?? ""} ${account.label ?? ""} ${account.plan ?? ""}`
            .toLocaleLowerCase()
            .includes(query),
        );
        if (visibleAccounts.length + visibleHarnessAccounts.length === 0) {
          const emptyRow = document.createElement("tr");
          const emptyCell = document.createElement("td");
          emptyCell.colSpan = 3;
          emptyCell.className = "settings-account-empty";
          emptyCell.textContent = query ? messages.accountNoMatches : messages.accountEmpty;
          emptyRow.append(emptyCell);
          body.append(emptyRow);
        }
        for (const account of visibleAccounts) {
          const isCurrent = accountPhase === "ready" && account.accountId === currentAccountId;
          const accountUsage = usageByAccountId.get(account.accountId);
          const availableResetCards =
            accountUsage?.status === "ready"
              ? (accountUsage.credits.resetCredits?.availableCount ?? 0)
              : 0;
          const canUseResetCredit =
            isCurrent && availableResetCards > 0 && Boolean(getClient()?.consumeCodexResetCredit);
          body.append(
            ...renderAccountRows(document, account, messages, {
              current: isCurrent,
              usage: accountUsage,
              display: usageDisplay,
              resetExpanded: expandedResetAccounts.has(account.accountId),
              onRetry: () => {
                usageByAccountId.delete(account.accountId);
                loadUsage(accounts, true);
              },
              onResetExpanded: (open) => {
                if (open) expandedResetAccounts.add(account.accountId);
                else expandedResetAccounts.delete(account.accountId);
              },
              ...(canUseResetCredit
                ? {
                    onUseResetCredit: () => openResetCreditDialog(account, availableResetCards),
                    resetCreditBusy: consumingResetAccountId === account.accountId,
                  }
                : {}),
              importAction: credentialImports.button(
                "codex",
                codexAccountDisplayName(account).full,
              ),
              hideEmails,
            }),
          );
        }
        for (const account of visibleHarnessAccounts) {
          body.append(
            ...renderHarnessAccountRows(
              document,
              account,
              messages,
              usageDisplay,
              credentialImports.button(
                account.harnessId,
                account.email ?? account.label ?? account.harnessName,
              ),
              hideEmails,
              pluginFor(account.harnessId),
            ),
          );
        }
        restoreFocus();
      };

      const client = (): RendererCodexAccountClient => {
        const value = getClient();
        if (!value) throw new Error(messages.runtimeCapabilityNotInstalled);
        return value;
      };
      const loadUsage = (nextAccounts: readonly CodexAccountSummary[], refresh = false): void => {
        const inspect = getClient()?.inspectCodexAccountUsage;
        const saved = [...nextAccounts];
        const keep = new Set(saved.map((account) => account.accountId));
        for (const accountId of [...usageByAccountId.keys()]) {
          if (!keep.has(accountId)) usageByAccountId.delete(accountId);
        }
        const pending = saved.filter((account) => !usageByAccountId.has(account.accountId));
        if (!inspect || pending.length === 0) {
          render();
          return;
        }
        const requests = pending.map((account) => {
          const loading: AccountUsageViewState = { status: "loading" };
          usageByAccountId.set(account.accountId, loading);
          return { account, loading };
        });
        render();
        void Promise.all(
          requests.map(async ({ account, loading }) => {
            try {
              const result = await inspect(
                refresh
                  ? { accountId: account.accountId, refresh: true }
                  : { accountId: account.accountId },
              );
              if (context.signal.aborted || usageByAccountId.get(account.accountId) !== loading)
                return;
              usageByAccountId.set(
                account.accountId,
                result.accountCredits
                  ? {
                      status: "ready",
                      credits: result.accountCredits,
                      freshness: result.freshness,
                      observedAt: result.observedAt,
                    }
                  : { status: "empty" },
              );
            } catch {
              if (context.signal.aborted || usageByAccountId.get(account.accountId) !== loading)
                return;
              usageByAccountId.set(account.accountId, { status: "error" });
            }
            render();
          }),
        );
      };
      const setAccounts = (result: CodexAccountListResult): void => {
        if (
          !shouldApplyCodexAccountSnapshot(
            hasAccountSnapshot
              ? { instanceId: accountInstanceId, revision: accountRevision }
              : null,
            result,
          )
        ) {
          return;
        }
        hasAccountSnapshot = true;
        accounts = result.accounts;
        currentAccountId = result.currentAccountId;
        accountPhase = result.phase;
        accountRevision = result.revision;
        accountInstanceId = result.instanceId;
        for (const accountId of expandedResetAccounts) {
          if (!accounts.some((account) => account.accountId === accountId))
            expandedResetAccounts.delete(accountId);
        }
        loadUsage(accounts);
      };
      const refreshInBackground = (): void => {
        if (!client().refreshCodexAccounts) return;
        void context.runLatest(
          () => client().refreshCodexAccounts?.() ?? client().listCodexAccounts(),
          {
            success(result) {
              setAccounts(result);
            },
            failure() {
              // Keep showing the cached Account list when live metadata refresh fails.
            },
          },
        );
      };
      const load = (): void => {
        void context.runLatest(() => client().listCodexAccounts(), {
          success(result) {
            loadMessage = null;
            setAccounts(result);
            refreshInBackground();
          },
          failure(error) {
            loadMessage = errorMessage(error, messages.accountLoadFailed);
            render();
          },
        });
      };

      let unsubscribeAccounts: (() => void) | undefined;
      let unsubscribeHarnessAccounts: (() => void) | undefined;
      try {
        unsubscribeAccounts = getClient()?.subscribeCodexAccounts?.((result) => {
          setAccounts(result);
          render();
        });
      } catch {
        // The page remains usable through list and refresh.
      }
      const harnessAccounts = createHarnessAccounts(context.signal, getClient, render);
      try {
        unsubscribeHarnessAccounts = getClient()?.subscribeHarnessAccounts?.(() => {
          // The Host refreshed its cache: read it back without asking for another probe.
          void harnessAccounts.refresh(false, { silent: true });
        });
      } catch {
        // The page remains usable through list and refresh.
      }
      const directoryClient = getClient();
      void directoryClient
        ?.listHarnessPlugins?.()
        .then(({ plugins: next }) => {
          if (context.signal.aborted || getClient() !== directoryClient) return;
          plugins = next;
          render();
          void credentialImports.refresh();
        })
        .catch(() => undefined);
      void harnessAccounts.refresh();
      void credentialImports.refresh();
      load();
      return () => {
        resetDialog?.remove();
        stopCountdowns();
        unsubscribeAccounts?.();
        unsubscribeHarnessAccounts?.();
      };
    },
  });
}
