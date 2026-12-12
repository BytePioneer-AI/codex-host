import {
  harnessIdSchema,
  type CodexAccountChanged,
  type CodexAccountListResult,
  type CodexAccountSummary,
  type CodexAccountUsageParams,
  type CodexAccountUsageResult,
  type HarnessId,
  type HarnessPluginDescriptor,
  type HarnessPluginListResult,
} from "@codexhost/shared-contracts";

import { rendererAgentLabel } from "../renderer-agent-icon.js";
import {
  mountCredentialImports,
  type RendererCredentialImportClient,
} from "./credential-imports.js";
import { requestConnectionsPageFocus } from "./connections-page.js";
import {
  mountHarnessAuthAccountsSection,
  type HarnessAuthCandidate,
  type RendererHarnessAuthClient,
} from "./harness-auth.js";
import { mountHermesSolsticeCard, type RendererHermesSolsticeClient } from "./hermes-solstice.js";
import { codexAccountDisplayName } from "../renderer-codex-account-options.js";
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
  extends
    RendererHarnessAccountClient,
    RendererHarnessAuthClient,
    RendererCredentialImportClient,
    RendererHermesSolsticeClient {
  listHarnessPlugins?(): Promise<HarnessPluginListResult>;
  listCodexAccounts(): Promise<CodexAccountListResult>;
  refreshCodexAccounts?(): Promise<CodexAccountListResult>;
  inspectCodexAccountUsage?(input: CodexAccountUsageParams): Promise<CodexAccountUsageResult>;
  subscribeCodexAccounts?(listener: (result: CodexAccountChanged) => void): () => void;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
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
        harnessAuthSection.setHideEmails(hideEmails);
        hermesSolstice.setHideEmails(hideEmails);
        credentialImports.setHideEmails(hideEmails);
        render();
      });
      refreshUsage.addEventListener("click", () => {
        usageByAccountId.clear();
        loadUsage(accounts);
        void harnessAccounts?.refresh(true);
        void harnessAuthSection.refresh(true);
        void hermesSolstice.refresh(true);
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
      const harnessAuthSection = mountHarnessAuthAccountsSection(
        context.content,
        context.signal,
        getClient,
        messages.harnessAuth,
        {
          onAuthChanged: () => {
            void harnessAccounts.refresh(true);
          },
          onSupportedChanged: () => {
            render();
          },
          ...(context.navigateToPage
            ? {
                onNavigateToHarness: (harnessId: HarnessId) => {
                  requestConnectionsPageFocus(harnessId);
                  context.navigateToPage?.("connections");
                },
              }
            : {}),
        },
      );
      const hermesSolstice = mountHermesSolsticeCard(
        context.content,
        context.signal,
        getClient,
        messages.hermesSolstice,
        {
          pluginFor,
          ...(context.navigateToPage
            ? {
                onNavigateToHermes: () => {
                  requestConnectionsPageFocus("hermes");
                  context.navigateToPage?.("connections");
                },
              }
            : {}),
        },
      );
      const credentialImports = mountCredentialImports(
        context.content,
        context.signal,
        getClient,
        messages.credentialImports,
        () => render(),
        pluginFor,
      );
      context.content.append(
        header,
        status,
        toolbar,
        list,
        harnessAuthSection.section,
        hermesSolstice.section,
        credentialImports.section,
      );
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
          body.append(
            ...renderAccountRows(document, account, messages, {
              current: accountPhase === "ready" && account.accountId === currentAccountId,
              usage: usageByAccountId.get(account.accountId),
              display: usageDisplay,
              resetExpanded: expandedResetAccounts.has(account.accountId),
              onRetry: () => {
                usageByAccountId.delete(account.accountId);
                loadUsage(accounts);
              },
              onResetExpanded: (open) => {
                if (open) expandedResetAccounts.add(account.accountId);
                else expandedResetAccounts.delete(account.accountId);
              },
              importAction: credentialImports.button(
                "codex",
                codexAccountDisplayName(account).full,
              ),
              hideEmails,
            }),
          );
        }
        for (const account of visibleHarnessAccounts) {
          let manageAction: HTMLButtonElement | null = null;
          if (harnessAuthSection.supports(account.harnessId)) {
            manageAction = document.createElement("button");
            manageAction.type = "button";
            manageAction.dataset.harnessAuthManage = account.harnessId;
            manageAction.className =
              "inline-flex cursor-pointer items-center gap-1 rounded-md border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted transition-colors hover:bg-settings-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";
            manageAction.textContent = messages.harnessAuth.manageAction;
            manageAction.addEventListener("click", () => {
              harnessAuthSection.focusHarness(account.harnessId);
            });
          }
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
              manageAction,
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
      const loadUsage = (nextAccounts: readonly CodexAccountSummary[]): void => {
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
              const result = await inspect({ accountId: account.accountId });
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
      const syncHarnessAuthCandidates = (): void => {
        const byId = new Map<HarnessId, HarnessAuthCandidate>();
        for (const account of harnessAccounts.accounts) {
          const parsed = harnessIdSchema.safeParse(account.harnessId);
          if (!parsed.success || byId.has(parsed.data)) continue;
          const plugin = pluginFor(parsed.data);
          byId.set(parsed.data, {
            id: parsed.data,
            name: account.harnessName || rendererAgentLabel(parsed.data, plugin),
            ...(plugin ? { plugin } : {}),
          });
        }
        for (const plugin of plugins) {
          if (plugin.kind === "usage" || byId.has(plugin.id)) continue;
          byId.set(plugin.id, {
            id: plugin.id,
            name: rendererAgentLabel(plugin.id, plugin),
            plugin,
          });
        }
        harnessAuthSection.setCandidates([...byId.values()]);
      };
      const harnessAccounts = createHarnessAccounts(context.signal, getClient, () => {
        syncHarnessAuthCandidates();
        render();
      });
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
          syncHarnessAuthCandidates();
          render();
          hermesSolstice.render();
          void credentialImports.refresh();
        })
        .catch(() => undefined);
      void harnessAccounts.refresh();
      void hermesSolstice.refresh();
      void credentialImports.refresh();
      load();
      return () => {
        harnessAuthSection.dispose();
        stopCountdowns();
        unsubscribeAccounts?.();
        unsubscribeHarnessAccounts?.();
      };
    },
  });
}
