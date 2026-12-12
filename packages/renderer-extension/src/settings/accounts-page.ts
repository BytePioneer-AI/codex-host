import {
  harnessIdSchema,
  type CodexAccountChanged,
  type CodexAccountListResult,
  type CodexAccountSummary,
  type CodexAccountUsageParams,
  type CodexAccountUsageResult,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessId,
  type HarnessPluginDescriptor,
  type HarnessPluginListResult,
} from "@codexhost/shared-contracts";

import { rendererAgentLabel } from "../renderer-agent-icon.js";
import { codexAccountDisplayName } from "../renderer-codex-account-options.js";
import { shouldApplyCodexAccountSnapshot } from "../renderer-codex-account-state.js";
import {
  openAccountOverflowMenu,
  openAddAccountDialog,
  type AccountsAuthPickerCandidate,
  type AccountsPopoverHandle,
  type AddAccountDialogHandle,
} from "./accounts-auth-overlays.js";
import {
  accountListFocusRestorer,
  accountPlanLabel,
  createAccountsListContainer,
  renderCodexAccountRow,
  renderExternalAccountRow,
  type HarnessAccountRowData,
  type UnifiedExternalAccountRow,
} from "./accounts-list.js";
import { mountAccountResetCountdowns } from "./accounts-reset-time.js";
import type { AccountUsageDisplay, AccountUsageViewState } from "./accounts-usage.js";
import type {
  RendererConnectionAgentSnapshot,
  RendererConnectionDiagnostics,
} from "./connections-page.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import {
  mountCredentialImports,
  type RendererCredentialImportClient,
} from "./credential-imports.js";
import { createHarnessAccounts, type RendererHarnessAccountClient } from "./harness-accounts.js";
import {
  isHarnessAuthLoginPending,
  isHarnessAuthUnavailableError,
  readHarnessAuthCachedStatus,
  writeHarnessAuthCachedStatus,
  type RendererHarnessAuthClient,
} from "./harness-auth.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface RendererCodexAccountClient
  extends RendererHarnessAccountClient, RendererHarnessAuthClient, RendererCredentialImportClient {
  listHarnessPlugins?(): Promise<HarnessPluginListResult>;
  listCodexAccounts(): Promise<CodexAccountListResult>;
  refreshCodexAccounts?(): Promise<CodexAccountListResult>;
  inspectCodexAccountUsage?(input: CodexAccountUsageParams): Promise<CodexAccountUsageResult>;
  subscribeCodexAccounts?(listener: (result: CodexAccountChanged) => void): () => void;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isExcludedAvailability(
  availability: RendererConnectionAgentSnapshot["availability"],
): boolean {
  return availability === "notInstalled";
}

function isAccountsPageEligibleHarness(
  status: HarnessAuthStatus | undefined,
  hasAccountSource: boolean,
): boolean {
  if (status?.mode === "external-app") return false;
  return (
    hasAccountSource ||
    !!status?.methods.some(
      ({ primitive }) => primitive !== "secret-form" && primitive !== "external-app-handoff",
    )
  );
}

export function createAccountsSettingsPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererCodexAccountClient | null,
  getDiagnostics: () => RendererConnectionDiagnostics | null = () => null,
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

      const activeLoginBanner = document.createElement("div");
      activeLoginBanner.className = "settings-account-login-banner";
      activeLoginBanner.hidden = true;

      const toolbar = document.createElement("div");
      toolbar.className = "settings-account-toolbar";

      const connected = document.createElement("div");
      connected.className = "settings-account-count";
      const connectedLabel = document.createElement("span");
      connectedLabel.textContent = messages.accountConnected;
      const connectedCount = document.createElement("span");
      connected.append(connectedLabel, connectedCount);

      let hideEmails = false;
      const privacyToggle = document.createElement("button");
      privacyToggle.type = "button";
      privacyToggle.className = "settings-icon-button settings-account-privacy-toggle";
      const updatePrivacyToggle = (): void => {
        const label = hideEmails ? messages.accountEmailsShow : messages.accountEmailsHide;
        privacyToggle.title = label;
        privacyToggle.setAttribute("aria-label", label);
        privacyToggle.setAttribute("aria-pressed", String(hideEmails));
        privacyToggle.replaceChildren(
          createRendererSettingsIcon(hideEmails ? "eye-off" : "eye", 15),
        );
      };
      updatePrivacyToggle();

      const searchWrapper = document.createElement("label");
      searchWrapper.className = "settings-account-search";
      const search = document.createElement("input");
      search.type = "search";
      search.name = "account-search";
      search.autocomplete = "off";
      search.spellcheck = false;
      search.placeholder = messages.accountSearch;
      search.setAttribute("aria-label", messages.accountSearch);
      searchWrapper.append(createRendererSettingsIcon("search", 15), search);

      const displayControls = document.createElement("div");
      displayControls.className = "settings-account-display-controls";
      displayControls.setAttribute("role", "group");
      displayControls.setAttribute("aria-label", messages.accountCreditsRemainingQuota);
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
      refreshUsage.append(createRendererSettingsIcon("refresh", 15));

      const addAccountBtn = document.createElement("button");
      addAccountBtn.type = "button";
      addAccountBtn.className = "settings-account-add-btn";
      addAccountBtn.dataset.accountsAction = "add-account";
      addAccountBtn.setAttribute("aria-haspopup", "dialog");
      addAccountBtn.hidden = true;
      addAccountBtn.append(createRendererSettingsIcon("add", 14), messages.harnessAuth.addAccount);

      const toolbarRight = document.createElement("div");
      toolbarRight.className = "settings-account-toolbar__right";
      toolbarRight.append(displayControls, refreshUsage, addAccountBtn);

      toolbar.append(connected, privacyToggle, searchWrapper, toolbarRight);

      const {
        container: list,
        body,
        updateDisplay,
      } = createAccountsListContainer(document, messages);

      let plugins: readonly HarnessPluginDescriptor[] = [];
      const pluginFor = (id: string) => plugins.find((plugin) => plugin.id === id);

      const authByHarness = new Map<HarnessId, HarnessAuthStatus>();
      const probedHarnesses = new Set<HarnessId>();
      const unavailableHarnesses = new Set<HarnessId>();
      const busyHarnesses = new Set<HarnessId>();
      let openPopover: AccountsPopoverHandle | null = null;
      let openDialog: AddAccountDialogHandle | null = null;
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

      const closeActivePopover = (): void => {
        openPopover?.close();
        openPopover = null;
      };

      const diagnosticsAgents = (): Map<HarnessId, RendererConnectionAgentSnapshot> => {
        const snapshot = getDiagnostics()?.snapshot?.();
        const localHost =
          snapshot?.hosts.find((host) => host.hostId === "local") ?? snapshot?.hosts[0] ?? null;
        const map = new Map<HarnessId, RendererConnectionAgentSnapshot>();
        for (const agent of localHost?.agents ?? []) {
          const parsed = harnessIdSchema.safeParse(agent.agent);
          if (parsed.success) map.set(parsed.data, agent);
        }
        return map;
      };

      const resolveHarnessName = (harnessId: HarnessId, fallback?: string): string => {
        if (fallback) return fallback;
        const diag = diagnosticsAgents().get(harnessId);
        const plugin = pluginFor(harnessId) ?? diag?.plugin;
        return rendererAgentLabel(harnessId, plugin);
      };

      const installedCandidates = (): {
        id: HarnessId;
        name: string;
        plugin?: HarnessPluginDescriptor;
      }[] => {
        const diagMap = diagnosticsAgents();
        const hasDiagnostics = diagMap.size > 0;
        const byId = new Map<
          HarnessId,
          { id: HarnessId; name: string; plugin?: HarnessPluginDescriptor }
        >();

        if (hasDiagnostics) {
          for (const [id, snap] of diagMap) {
            if (isExcludedAvailability(snap.availability)) continue;
            const plugin = pluginFor(id) ?? snap.plugin;
            if (plugin?.kind === "usage") continue;
            byId.set(id, {
              id,
              name: rendererAgentLabel(id, plugin),
              ...(plugin ? { plugin } : {}),
            });
          }
        }

        for (const account of harnessAccounts.accounts) {
          const parsed = harnessIdSchema.safeParse(account.harnessId);
          if (!parsed.success || byId.has(parsed.data)) continue;
          const snap = diagMap.get(parsed.data);
          if (hasDiagnostics && snap && isExcludedAvailability(snap.availability)) continue;
          const plugin = pluginFor(parsed.data) ?? snap?.plugin;
          byId.set(parsed.data, {
            id: parsed.data,
            name: account.harnessName || rendererAgentLabel(parsed.data, plugin),
            ...(plugin ? { plugin } : {}),
          });
        }

        if (!hasDiagnostics) {
          for (const plugin of plugins) {
            if (plugin.kind === "usage" || byId.has(plugin.id)) continue;
            byId.set(plugin.id, {
              id: plugin.id,
              name: rendererAgentLabel(plugin.id, plugin),
              plugin,
            });
          }
        }

        return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
      };

      const pickerCandidates = (): AccountsAuthPickerCandidate[] => {
        const result: AccountsAuthPickerCandidate[] = [];
        for (const candidate of installedCandidates()) {
          const authStatus = authByHarness.get(candidate.id);
          if (!authStatus?.methods.length) continue;
          const hasSource =
            harnessAccounts.sourceHarnessIds.has(candidate.id) ||
            harnessAccounts.accounts.some((row) => row.harnessId === candidate.id);
          if (!isAccountsPageEligibleHarness(authStatus, hasSource)) continue;
          result.push({
            id: candidate.id,
            name: candidate.name,
            ...(candidate.plugin ? { plugin: candidate.plugin } : {}),
            status: authStatus,
          });
        }
        return result;
      };

      const probeAuthCandidates = async (force = false): Promise<void> => {
        const activeClient = getClient();
        if (!activeClient?.harnessAuth || context.signal.aborted) return;
        const candidates = installedCandidates();
        const targets = force
          ? candidates
          : candidates.filter(
              (candidate) =>
                !probedHarnesses.has(candidate.id) && !unavailableHarnesses.has(candidate.id),
            );
        if (targets.length === 0) return;

        let changed = false;
        await Promise.all(
          targets.map(async (candidate) => {
            probedHarnesses.add(candidate.id);
            try {
              const cached = readHarnessAuthCachedStatus(document, "local", candidate.id);
              const pendingLoginId =
                !force && isHarnessAuthLoginPending(cached?.activeLogin)
                  ? cached?.activeLogin?.loginId
                  : null;
              const next = pendingLoginId
                ? await activeClient.harnessAuth!({
                    harnessId: candidate.id,
                    action: "loginStatus",
                    loginId: pendingLoginId,
                  })
                : await activeClient.harnessAuth!({
                    harnessId: candidate.id,
                    action: "status",
                    ...(force ? { refresh: true } : {}),
                  });
              if (context.signal.aborted) return;
              unavailableHarnesses.delete(candidate.id);
              authByHarness.set(candidate.id, next);
              writeHarnessAuthCachedStatus(document, "local", candidate.id, next, false);
              changed = true;
            } catch (error) {
              if (context.signal.aborted) return;
              if (isHarnessAuthUnavailableError(error)) {
                unavailableHarnesses.add(candidate.id);
                authByHarness.delete(candidate.id);
                writeHarnessAuthCachedStatus(document, "local", candidate.id, null, true);
                changed = true;
              }
            }
          }),
        );
        if (changed && !context.signal.aborted) {
          render();
        }
      };

      const runHarnessAuthAction = async (
        harnessId: HarnessId,
        params: HarnessAuthParams,
      ): Promise<void> => {
        const activeClient = getClient();
        if (!activeClient?.harnessAuth || busyHarnesses.has(harnessId) || context.signal.aborted) {
          return;
        }
        busyHarnesses.add(harnessId);
        loadMessage = null;
        render();
        try {
          const next = await activeClient.harnessAuth(params);
          if (context.signal.aborted) return;
          authByHarness.set(harnessId, next);
          writeHarnessAuthCachedStatus(document, "local", harnessId, next, false);
          if (next.error) loadMessage = next.error;
          void harnessAccounts.refresh(true);
        } catch (error) {
          if (context.signal.aborted) return;
          loadMessage = errorMessage(error, messages.harnessAuth.errorFallback);
        } finally {
          busyHarnesses.delete(harnessId);
          if (!context.signal.aborted) render();
        }
      };

      const openAuthDialogFor = (target?: {
        harnessId: HarnessId;
        mode: "add" | "relogin" | "continue";
      }): void => {
        closeActivePopover();
        openDialog?.close();
        const candidates = pickerCandidates();
        const initialCandidate = target
          ? candidates.find((candidate) => candidate.id === target.harnessId)
          : undefined;
        if (target && !initialCandidate) return;

        openDialog = openAddAccountDialog({
          root: context.content,
          signal: context.signal,
          getClient,
          candidates,
          hideEmails,
          messages: messages.harnessAuth,
          ...(initialCandidate && target
            ? { initialTarget: { candidate: initialCandidate, mode: target.mode } }
            : {}),
          onAuthChanged: (harnessId, next) => {
            authByHarness.set(harnessId, next);
            writeHarnessAuthCachedStatus(document, "local", harnessId, next, false);
            void harnessAccounts.refresh(true);
            render();
          },
          onClose: () => {
            openDialog = null;
            render();
          },
        });
      };

      const buildExternalRows = (): UnifiedExternalAccountRow[] => {
        const diagMap = diagnosticsAgents();
        const telemetryByHarness = new Map<HarnessId, HarnessAccountRowData[]>();

        for (const row of harnessAccounts.accounts) {
          const parsed = harnessIdSchema.safeParse(row.harnessId);
          if (!parsed.success) continue;
          const id = parsed.data;

          const bucket = telemetryByHarness.get(id) ?? [];
          bucket.push(row);
          telemetryByHarness.set(id, bucket);
        }

        const harnessIds = new Set<HarnessId>(telemetryByHarness.keys());
        for (const [id, authStatus] of authByHarness) {
          if (!authStatus.authenticated || authStatus.accounts.length === 0) continue;
          harnessIds.add(id);
        }

        type HarnessRowGroup = {
          readonly hasQuota: boolean;
          readonly harnessName: string;
          readonly rows: UnifiedExternalAccountRow[];
        };
        const groups: HarnessRowGroup[] = [];
        for (const harnessId of harnessIds) {
          const telemetryRows = telemetryByHarness.get(harnessId) ?? [];
          const authStatus = authByHarness.get(harnessId);
          const snap = diagMap.get(harnessId);
          if (snap && isExcludedAvailability(snap.availability)) continue;
          const hasSource =
            harnessAccounts.sourceHarnessIds.has(harnessId) || telemetryRows.length > 0;
          if (!isAccountsPageEligibleHarness(authStatus, hasSource)) continue;
          const plugin = pluginFor(harnessId) ?? snap?.plugin;
          const orderedAuthAccounts = authStatus
            ? [...authStatus.accounts].sort((a, b) => {
                const aActive = a.active || a.id === authStatus.activeAccountId ? 0 : 1;
                const bActive = b.active || b.id === authStatus.activeAccountId ? 0 : 1;
                return aActive - bActive;
              })
            : [];
          const activeAuthAccount = orderedAuthAccounts[0];
          const groupRows: UnifiedExternalAccountRow[] = [];
          const matchedAuthIds = new Set<string>();
          let harnessDisplayName = resolveHarnessName(harnessId, telemetryRows[0]?.harnessName);

          if (telemetryRows.length > 0) {
            telemetryRows.forEach((telemetry, index) => {
              const matchedAuth =
                orderedAuthAccounts.find(
                  (candidate) =>
                    !matchedAuthIds.has(candidate.id) &&
                    ((telemetry.email && candidate.email === telemetry.email) ||
                      (telemetry.label && candidate.label === telemetry.label)),
                ) ?? (index === 0 ? activeAuthAccount : undefined);
              if (matchedAuth) matchedAuthIds.add(matchedAuth.id);

              const harnessName = resolveHarnessName(harnessId, telemetry.harnessName);
              harnessDisplayName = harnessName;
              const displayName =
                telemetry.email ??
                matchedAuth?.email ??
                matchedAuth?.label ??
                telemetry.label ??
                harnessName;
              const importLookupLabel =
                telemetry.email ?? telemetry.label ?? matchedAuth?.email ?? harnessName;
              const isActive =
                authStatus?.mode === "single-slot"
                  ? Boolean(
                      matchedAuth
                        ? matchedAuth.active || matchedAuth.id === authStatus.activeAccountId
                        : authStatus.authenticated,
                    )
                  : false;

              groupRows.push({
                key: `${harnessId}:${index}:${matchedAuth?.id ?? displayName}`,
                harnessId,
                harnessName,
                ...(plugin ? { plugin } : {}),
                telemetry,
                ...(authStatus ? { authStatus } : {}),
                ...(matchedAuth ? { accountId: matchedAuth.id } : {}),
                displayName,
                plan: telemetry.plan ?? matchedAuth?.plan ?? null,
                provider: matchedAuth?.provider ?? null,
                isCurrent: isActive,
                isSecondarySlot: index > 0,
                canSwitch: Boolean(
                  authStatus?.mode === "single-slot" &&
                  matchedAuth &&
                  !isActive &&
                  matchedAuth.switchable !== false,
                ),
                canRemove: Boolean(
                  authStatus &&
                  matchedAuth &&
                  (authStatus.mode === "coexistence" ||
                    (authStatus.mode === "single-slot" && !isActive)) &&
                  matchedAuth.removable !== false,
                ),
                showOverflowMenu: index === 0,
                cachedQuotaSummary: matchedAuth?.cachedQuotaSummary ?? null,
                importLookupLabel,
              });
            });
          }

          if (authStatus) {
            for (const account of orderedAuthAccounts) {
              if (matchedAuthIds.has(account.id)) continue;
              const isFirstRow = groupRows.length === 0;
              const harnessName = harnessDisplayName;
              const displayName = account.email ?? account.label ?? harnessName;
              const isActive =
                authStatus.mode === "single-slot" &&
                (account.active || account.id === authStatus.activeAccountId);

              groupRows.push({
                key: `${harnessId}:auth:${account.id}`,
                harnessId,
                harnessName,
                ...(plugin ? { plugin } : {}),
                authStatus,
                accountId: account.id,
                displayName,
                plan: account.plan ?? null,
                provider: account.provider ?? null,
                isCurrent: isActive,
                isSecondarySlot: !isFirstRow,
                canSwitch:
                  authStatus.mode === "single-slot" && !isActive && account.switchable !== false,
                canRemove:
                  (authStatus.mode === "coexistence" ||
                    (authStatus.mode === "single-slot" && !isActive)) &&
                  account.removable !== false,
                showOverflowMenu: isFirstRow,
                cachedQuotaSummary: account.cachedQuotaSummary ?? null,
                importLookupLabel: account.email ?? account.label ?? harnessName,
              });
            }
          }

          if (groupRows.length > 0) {
            groups.push({
              hasQuota: groupRows.some((r) =>
                Boolean(r.telemetry?.credits || r.telemetry?.balance),
              ),
              harnessName: harnessDisplayName,
              rows: groupRows,
            });
          }
        }

        groups.sort((a, b) => {
          if (a.hasQuota !== b.hasQuota) return a.hasQuota ? -1 : 1;
          return a.harnessName.localeCompare(b.harnessName);
        });
        return groups.flatMap((group) => group.rows);
      };

      const renderActiveLoginBanner = (candidates: AccountsAuthPickerCandidate[]): void => {
        activeLoginBanner.replaceChildren();
        if (openDialog) {
          activeLoginBanner.hidden = true;
          return;
        }
        const pendingEntry = candidates.find(({ status }) =>
          isHarnessAuthLoginPending(status.activeLogin),
        );
        if (!pendingEntry) {
          activeLoginBanner.hidden = true;
          return;
        }
        const { id: harnessId, status: authStatus } = pendingEntry;
        const loginId = authStatus.activeLogin?.loginId;
        const harnessName = resolveHarnessName(harnessId);
        activeLoginBanner.hidden = false;

        const copyWrap = document.createElement("div");
        copyWrap.className = "settings-account-login-banner__copy";
        const dot = document.createElement("span");
        dot.className = "settings-account-login-banner__dot";
        const text = document.createElement("span");
        text.textContent = messages.harnessAuth.activeLoginBanner.replace("{harness}", harnessName);
        copyWrap.append(dot, text);

        const actions = document.createElement("div");
        actions.className = "settings-account-login-banner__actions";
        const continueBtn = document.createElement("button");
        continueBtn.type = "button";
        continueBtn.className = "settings-account-banner-btn settings-account-banner-btn--primary";
        continueBtn.textContent = messages.harnessAuth.continueLogin;
        continueBtn.addEventListener("click", () => {
          openAuthDialogFor({ harnessId, mode: "continue" });
        });
        actions.append(continueBtn);

        if (loginId) {
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "settings-account-banner-btn";
          cancelBtn.textContent = messages.harnessAuth.cancel;
          cancelBtn.addEventListener("click", () => {
            void runHarnessAuthAction(harnessId, {
              harnessId,
              action: "loginCancel",
              loginId,
            });
          });
          actions.append(cancelBtn);
        }

        activeLoginBanner.append(copyWrap, actions);
      };

      const credentialImports = mountCredentialImports(
        context.content,
        context.signal,
        getClient,
        messages.credentialImports,
        () => render(),
        pluginFor,
        { defaultExpanded: false },
      );

      privacyToggle.addEventListener("click", () => {
        hideEmails = !hideEmails;
        updatePrivacyToggle();
        credentialImports.setHideEmails(hideEmails);
        render();
      });

      refreshUsage.addEventListener("click", () => {
        usageByAccountId.clear();
        loadUsage(accounts);
        void harnessAccounts.refresh(true);
        void probeAuthCandidates(true);
        void credentialImports.refresh();
      });

      addAccountBtn.addEventListener("click", () => {
        openAuthDialogFor();
      });

      search.addEventListener("input", () => render());

      context.content.append(
        header,
        status,
        toolbar,
        activeLoginBanner,
        list,
        credentialImports.section,
      );

      const stopCountdowns = mountAccountResetCountdowns(list, messages, context.signal);

      const render = (): void => {
        const restoreFocus = accountListFocusRestorer(list, search);
        closeActivePopover();
        body.replaceChildren();
        status.replaceChildren();
        if (loadMessage) status.append(loadMessage);

        const allExternalRows = buildExternalRows();
        const availablePicker = pickerCandidates();
        addAccountBtn.hidden = !getClient()?.harnessAuth || availablePicker.length === 0;

        connectedCount.textContent = String(accounts.length + allExternalRows.length);
        updateDisplay(usageDisplay);
        for (const [display, button] of displayButtons) {
          button.setAttribute("aria-pressed", String(display === usageDisplay));
        }

        const isRefreshing =
          harnessAccounts.refreshing === true ||
          [...usageByAccountId.values()].some((usage) => usage.status === "loading");
        refreshUsage.disabled =
          ((!getClient()?.inspectCodexAccountUsage || accounts.length === 0) &&
            !getClient()?.listHarnessAccounts &&
            !getClient()?.harnessAuth) ||
          isRefreshing;
        refreshUsage.dataset.loading = String(isRefreshing);

        renderActiveLoginBanner(availablePicker);

        const query = search.value.trim().toLocaleLowerCase();
        const visibleAccounts = accounts.filter((account) =>
          `Codex ${account.email ?? ""} ${account.label} ${accountPlanLabel(account.planType) ?? ""}`
            .toLocaleLowerCase()
            .includes(query),
        );
        const visibleExternalRows = allExternalRows.filter((item) => {
          if (!query) return true;
          return `${item.harnessName} ${item.displayName} ${item.plan ?? ""} ${item.provider ?? ""}`
            .toLocaleLowerCase()
            .includes(query);
        });

        if (visibleAccounts.length + visibleExternalRows.length === 0) {
          const empty = document.createElement("div");
          empty.className = "settings-account-empty";
          empty.textContent = query ? messages.accountNoMatches : messages.accountEmpty;
          body.append(empty);
        }

        for (const account of visibleAccounts) {
          body.append(
            renderCodexAccountRow(document, account, messages, {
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

        visibleExternalRows.forEach((item, index) => {
          const authStatus = item.authStatus;
          const isBusy = busyHarnesses.has(item.harnessId);
          const previousRow = index > 0 ? visibleExternalRows[index - 1] : undefined;
          const isSibling = previousRow?.harnessId === item.harnessId;
          body.append(
            renderExternalAccountRow(document, item, messages, {
              display: usageDisplay,
              hideEmails,
              busy: isBusy,
              isSibling,
              importAction: !isSibling
                ? credentialImports.button(item.harnessId, item.importLookupLabel)
                : null,
              ...(authStatus
                ? {
                    onSwitchAccount: (accountId) => {
                      void runHarnessAuthAction(item.harnessId, {
                        harnessId: item.harnessId,
                        action: "switchAccount",
                        accountId,
                      });
                    },
                    onRemoveAccount: (accountId) => {
                      void runHarnessAuthAction(item.harnessId, {
                        harnessId: item.harnessId,
                        action: "logout",
                        accountId,
                      });
                    },
                    onOpenOverflow: (anchor) => {
                      const alreadyOpen =
                        openPopover?.element.dataset.accountsOverflow === item.harnessId;
                      closeActivePopover();
                      if (alreadyOpen) return;
                      openPopover = openAccountOverflowMenu({
                        root: context.content,
                        anchor,
                        signal: context.signal,
                        harnessId: item.harnessId,
                        harnessName: item.harnessName,
                        status: authStatus,
                        busy: isBusy,
                        messages: messages.harnessAuth,
                        onAddAccount: () => {
                          openAuthDialogFor({ harnessId: item.harnessId, mode: "add" });
                        },
                        onRefresh: () => {
                          void runHarnessAuthAction(item.harnessId, {
                            harnessId: item.harnessId,
                            action: "status",
                            refresh: true,
                          });
                        },
                        onRelogin: () => {
                          openAuthDialogFor({ harnessId: item.harnessId, mode: "relogin" });
                        },
                        onSignOut: () => {
                          const targetId =
                            authStatus.mode === "coexistence" && authStatus.accounts.length === 1
                              ? authStatus.accounts[0]?.id
                              : undefined;
                          void runHarnessAuthAction(item.harnessId, {
                            harnessId: item.harnessId,
                            action: "logout",
                            ...(targetId ? { accountId: targetId } : {}),
                          });
                        },
                        onClose: () => {
                          openPopover = null;
                        },
                      });
                    },
                  }
                : {}),
            }),
          );
        });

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
              if (context.signal.aborted || usageByAccountId.get(account.accountId) !== loading) {
                return;
              }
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
              if (context.signal.aborted || usageByAccountId.get(account.accountId) !== loading) {
                return;
              }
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
          if (!accounts.some((account) => account.accountId === accountId)) {
            expandedResetAccounts.delete(accountId);
          }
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
      let unsubscribeDiagnostics: (() => void) | undefined;

      try {
        unsubscribeAccounts = getClient()?.subscribeCodexAccounts?.((result) => {
          setAccounts(result);
          render();
        });
      } catch {
        // The page remains usable through list and refresh.
      }

      const harnessAccounts = createHarnessAccounts(context.signal, getClient, () => {
        void probeAuthCandidates(false);
        render();
      });

      try {
        unsubscribeHarnessAccounts = getClient()?.subscribeHarnessAccounts?.(() => {
          void harnessAccounts.refresh(false, { silent: true });
          void probeAuthCandidates(true);
        });
      } catch {
        // The page remains usable through list and refresh.
      }

      try {
        unsubscribeDiagnostics = getDiagnostics()?.subscribe?.(() => {
          void probeAuthCandidates(false);
          render();
        });
        if (diagnosticsAgents().size === 0) {
          void getDiagnostics()?.refresh?.();
        }
      } catch {
        // Diagnostics subscription is optional.
      }

      const directoryClient = getClient();
      void directoryClient
        ?.listHarnessPlugins?.()
        .then(({ plugins: next }) => {
          if (context.signal.aborted || getClient() !== directoryClient) return;
          plugins = next;
          void probeAuthCandidates(false);
          render();
          void credentialImports.refresh();
        })
        .catch(() => undefined);

      void probeAuthCandidates(false);
      void harnessAccounts.refresh();
      void credentialImports.refresh();
      load();

      return () => {
        closeActivePopover();
        openDialog?.close();
        stopCountdowns();
        unsubscribeAccounts?.();
        unsubscribeHarnessAccounts?.();
        unsubscribeDiagnostics?.();
      };
    },
  });
}
