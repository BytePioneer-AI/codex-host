import {
  CODEX_RESET_CREDITS_ERROR_CODES,
  codexAccountPlanTypeSchema,
  harnessIdSchema,
  type CodexAccountChanged,
  type CodexAccountListResult,
  type CodexAccountSummary,
  type CodexAccountUsageParams,
  type CodexAccountUsageResult,
  type CodexResetCreditsConsumeParams,
  type CodexResetCreditsConsumeResult,
  type CodexResetCreditsOutcome,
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
import * as accountsCache from "./accounts-cache.js";
import {
  accountListFocusRestorer,
  accountPlanLabel,
  createAccountsListContainer,
  renderCodexAccountGroup,
  renderCodexAccountRow,
  renderExternalAccountGroup,
  renderExternalAccountRow,
  type HarnessAccountRowData,
  type UnifiedExternalAccountRow,
} from "./accounts-list.js";
import { mountAccountResetCountdowns } from "./accounts-reset-time.js";
import { preserveAccountListScroll } from "./accounts-scroll-anchor.js";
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
import { accountDisplayText } from "./account-privacy.js";
import {
  isAccountsPageEligibleHarness,
  isAccountsPageEligibleRow,
} from "./accounts-eligibility.js";
import {
  createHarnessAccounts,
  hasHarnessActiveIdentityChanged,
  type RendererHarnessAccountClient,
} from "./harness-accounts.js";
import {
  formatHarnessAuthError,
  isHarnessAuthExternalConflictError,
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
  consumeCodexResetCredit?(
    input: CodexResetCreditsConsumeParams,
  ): Promise<CodexResetCreditsConsumeResult>;
  subscribeCodexAccounts?(listener: (result: CodexAccountChanged) => void): () => void;
}

export interface AccountsSettingsPageOptions {
  /** Invoked only when the active native Codex credential actually mutates (e.g. Desktop reload). */
  readonly onCodexLiveAccountMutated?: () => void;
}

const CODEX_HARNESS_ID = "codex" as HarnessId;

function formatCodexSlotPlan(plan: string | undefined): string | null {
  if (!plan) return null;
  const parsed = codexAccountPlanTypeSchema.safeParse(plan.toLowerCase());
  if (parsed.success) return accountPlanLabel(parsed.data);
  return plan;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isExcludedAvailability(
  availability: RendererConnectionAgentSnapshot["availability"],
): boolean {
  return availability === "notInstalled" || (availability as string) === "disabled";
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
  getDiagnostics: () => RendererConnectionDiagnostics | null = () => null,
  options?: AccountsSettingsPageOptions,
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

      const conflictBanner = document.createElement("div");
      conflictBanner.className = "settings-account-conflict-banner";
      conflictBanner.setAttribute("role", "alert");
      conflictBanner.hidden = true;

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

      const cachedSnapshot = accountsCache.readAccountsPageSnapshot(document);
      const freshFlags = accountsCache.resolveFreshAccountsSnapshotFlags(cachedSnapshot);
      const pausedProbes = accountsCache.readPausedAccountProbes(document);
      let plugins: readonly HarnessPluginDescriptor[] = cachedSnapshot?.plugins ?? [];
      const pluginFor = (id: string) => plugins.find((plugin) => plugin.id === id);

      const authByHarness = new Map<HarnessId, HarnessAuthStatus>();
      for (const entry of cachedSnapshot?.authByHarness ?? []) {
        authByHarness.set(entry.harnessId, entry);
      }
      const probedHarnesses = new Set<HarnessId>();
      const unavailableHarnesses = new Set<HarnessId>();
      const pendingActions = new Map<HarnessId, HarnessAuthParams>();
      const authGenerationByHarness = new Map<HarnessId, number>();
      const authGenerationFor = (harnessId: HarnessId): number =>
        authGenerationByHarness.get(harnessId) ?? 0;
      const bumpAuthGeneration = (harnessId: HarnessId): number => {
        const nextGen = authGenerationFor(harnessId) + 1;
        authGenerationByHarness.set(harnessId, nextGen);
        return nextGen;
      };
      let openPopover: AccountsPopoverHandle | null = null;
      let openDialog: AddAccountDialogHandle | null = null;
      let accounts: readonly CodexAccountSummary[] = cachedSnapshot?.codex?.accounts ?? [];
      let currentAccountId: string | null = cachedSnapshot?.codex?.currentAccountId ?? null;
      let accountPhase: CodexAccountListResult["phase"] =
        cachedSnapshot?.codex?.phase ?? "unavailable";
      let accountRevision = 0;
      let accountInstanceId: string | undefined;
      let hasAccountSnapshot = false;
      let loadMessage: string | null = null;
      let loadMessageTone: "error" | "info" = "error";
      let pendingForceAction: {
        readonly harnessId: HarnessId;
        readonly harnessName: string;
        readonly params: Extract<HarnessAuthParams, { action: "switchAccount" | "logout" }>;
      } | null = null;
      const usageByAccountId = new Map<string, AccountUsageViewState>();
      const staleCachedUsageIds = new Set<string>();
      for (const [accountId, entry] of Object.entries(cachedSnapshot?.codexUsage ?? {})) {
        usageByAccountId.set(accountId, {
          status: "ready",
          credits: entry.credits,
          freshness: freshFlags.codexUsage ? entry.freshness : "cached",
          observedAt: entry.observedAt ?? null,
        });
        if (!freshFlags.codexUsage) staleCachedUsageIds.add(accountId);
      }
      const usageRefreshTokens = new Map<string, number>();
      const refreshingUsageIds = new Set<string>();
      let nextUsageRefreshToken = 0;
      let usageDisplay: AccountUsageDisplay = "remaining";
      let codexSlotsCollapsed = false;
      const expandedResetAccounts = new Set<string>();
      const initialClient = getClient();
      let codexLoadSettled = !initialClient?.listCodexAccounts || freshFlags.codex;
      let harnessLoadSettled =
        !(initialClient?.listHarnessAccountSources || initialClient?.listHarnessAccounts) ||
        freshFlags.harnessAccounts;
      let pluginsLoadSettled = !initialClient?.listHarnessPlugins || freshFlags.plugins;
      let skipInitialAuthProbe = freshFlags.auth;
      let authProbedOnce = freshFlags.auth;
      let authInFlightCount = 0;
      let authBatchHadFailure = false;
      let hasLiveUpdate = false;
      let codexSettledAt: number | undefined = freshFlags.codex
        ? (cachedSnapshot?.settledAt?.codex ?? cachedSnapshot?.savedAt)
        : undefined;
      let codexUsageSettledAt: number | undefined = freshFlags.codexUsage
        ? (cachedSnapshot?.settledAt?.codexUsage ?? cachedSnapshot?.savedAt)
        : undefined;
      let harnessSettledAt: number | undefined = freshFlags.harnessAccounts
        ? (cachedSnapshot?.settledAt?.harnessAccounts ?? cachedSnapshot?.savedAt)
        : undefined;
      let authSettledAt: number | undefined = freshFlags.auth
        ? (cachedSnapshot?.settledAt?.auth ?? cachedSnapshot?.savedAt)
        : undefined;
      let pluginsSettledAt: number | undefined = freshFlags.plugins
        ? (cachedSnapshot?.settledAt?.plugins ?? cachedSnapshot?.savedAt)
        : undefined;

      const allNonPausedCodexUsageSettled = (list: readonly CodexAccountSummary[]): boolean => {
        const active = list.filter(
          (account) => !pausedProbes.has(accountsCache.codexAccountProbeKey(account.accountId)),
        );
        if (active.length === 0) return true;
        return active.every((account) => {
          if (refreshingUsageIds.has(account.accountId)) return false;
          if (staleCachedUsageIds.has(account.accountId)) return false;
          const entry = usageByAccountId.get(account.accountId);
          return entry?.status === "ready" || entry?.status === "empty";
        });
      };

      const isInitialLoading = (): boolean =>
        !codexLoadSettled || !harnessLoadSettled || !pluginsLoadSettled || authInFlightCount > 0;

      const persistSnapshot = (): void => {
        if (!hasLiveUpdate || context.signal.aborted) return;
        const codexUsage: Record<string, accountsCache.CachedCodexUsageEntry> = {};
        for (const [accountId, entry] of usageByAccountId) {
          if (entry.status !== "ready") continue;
          codexUsage[accountId] = {
            credits: entry.credits,
            freshness: entry.freshness,
            ...(entry.observedAt ? { observedAt: entry.observedAt } : {}),
          };
        }
        const settledAt: accountsCache.AccountsPageSettledTimestamps = {
          ...(codexSettledAt !== undefined ? { codex: codexSettledAt } : {}),
          ...(codexUsageSettledAt !== undefined ? { codexUsage: codexUsageSettledAt } : {}),
          ...(harnessSettledAt !== undefined ? { harnessAccounts: harnessSettledAt } : {}),
          ...(authSettledAt !== undefined ? { auth: authSettledAt } : {}),
          ...(pluginsSettledAt !== undefined ? { plugins: pluginsSettledAt } : {}),
        };
        accountsCache.writeAccountsPageSnapshot(document, {
          codex: {
            accounts,
            currentAccountId,
            phase: accountPhase,
          },
          codexUsage,
          harnessAccounts: harnessAccounts.accounts,
          sourceHarnessIds: [...harnessAccounts.sourceHarnessIds],
          authByHarness: [...authByHarness.values()],
          plugins,
          settled: {
            codex: codexLoadSettled && codexSettledAt !== undefined,
            harnessAccounts: harnessLoadSettled && harnessSettledAt !== undefined,
            auth:
              authProbedOnce &&
              authSettledAt !== undefined &&
              pluginsLoadSettled &&
              harnessLoadSettled &&
              authInFlightCount === 0,
            plugins: pluginsLoadSettled && pluginsSettledAt !== undefined,
          },
          ...(Object.keys(settledAt).length > 0 ? { settledAt } : {}),
        });
      };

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

      const isHarnessDisabled = (harnessId: HarnessId): boolean => {
        const snap = diagnosticsAgents().get(harnessId);
        return Boolean(snap && isExcludedAvailability(snap.availability));
      };

      const probeKeyForExternalRow = (item: UnifiedExternalAccountRow): string =>
        accountsCache.externalAccountProbeKey(
          item.harnessId,
          item.accountId,
          item.telemetry?.email ?? item.telemetry?.label ?? item.displayName,
        );

      const isHarnessActiveAccountPaused = (harnessId: HarnessId): boolean => {
        const authStatus = authByHarness.get(harnessId);
        if (authStatus && authStatus.accounts.length > 0) {
          const active =
            authStatus.accounts.find(
              (account) => account.active || account.id === authStatus.activeAccountId,
            ) ?? authStatus.accounts[0];
          if (active) {
            return pausedProbes.has(accountsCache.externalAccountProbeKey(harnessId, active.id));
          }
        }
        const telemetryRows = harnessAccounts.accounts.filter((row) => row.harnessId === harnessId);
        if (telemetryRows.length > 0) {
          return telemetryRows.every((row) =>
            pausedProbes.has(
              accountsCache.externalAccountProbeKey(
                harnessId,
                undefined,
                row.email ?? row.label ?? row.harnessName,
              ),
            ),
          );
        }
        return pausedProbes.has(
          accountsCache.externalAccountProbeKey(harnessId, undefined, harnessId),
        );
      };

      const pausedSlotIdsForHarness = (harnessId: HarnessId): string[] => {
        const authStatus = authByHarness.get(harnessId);
        if (!authStatus) return [];
        return authStatus.accounts
          .filter((account) =>
            pausedProbes.has(accountsCache.externalAccountProbeKey(harnessId, account.id)),
          )
          .map((account) => account.id);
      };

      const toggleCodexQuotaProbe = (account: CodexAccountSummary): void => {
        const key = accountsCache.codexAccountProbeKey(account.accountId);
        if (pausedProbes.has(key)) {
          pausedProbes.delete(key);
          accountsCache.writePausedAccountProbes(document, pausedProbes);
          staleCachedUsageIds.add(account.accountId);
          loadUsage(accounts);
        } else {
          pausedProbes.add(key);
          accountsCache.writePausedAccountProbes(document, pausedProbes);
          staleCachedUsageIds.delete(account.accountId);
          refreshingUsageIds.delete(account.accountId);
          usageRefreshTokens.delete(account.accountId);
          if (usageByAccountId.get(account.accountId)?.status === "loading") {
            usageByAccountId.delete(account.accountId);
          }
          render();
        }
      };

      const toggleExternalQuotaProbe = (item: UnifiedExternalAccountRow): void => {
        const key = probeKeyForExternalRow(item);
        if (pausedProbes.has(key)) {
          pausedProbes.delete(key);
          accountsCache.writePausedAccountProbes(document, pausedProbes);
          render();
          if (item.isSecondarySlot && item.authStatus?.mode === "single-slot" && item.accountId) {
            void runHarnessAuthAction(item.harnessId, {
              harnessId: item.harnessId,
              action: "status",
              refresh: true,
              accountId: item.accountId,
            });
          } else {
            void harnessAccounts.refreshHarness(item.harnessId, true).then((ok) => {
              if (!ok || context.signal.aborted) return;
              hasLiveUpdate = true;
              persistSnapshot();
              render();
            });
          }
        } else {
          pausedProbes.add(key);
          accountsCache.writePausedAccountProbes(document, pausedProbes);
          render();
        }
      };

      const resolveHarnessName = (harnessId: HarnessId, fallback?: string): string => {
        if (fallback) return fallback;
        const telemetryName =
          harnessAccounts.accounts.find((row) => row.harnessId === harnessId && row.harnessName)
            ?.harnessName ?? harnessAccounts.sourceName(harnessId);
        if (telemetryName) return telemetryName;
        const diag = diagnosticsAgents().get(harnessId);
        const plugin = pluginFor(harnessId) ?? diag?.plugin;
        return rendererAgentLabel(harnessId, plugin);
      };

      const installedCandidates = (): {
        id: HarnessId;
        name: string;
        plugin?: HarnessPluginDescriptor;
      }[] => {
        const snapshot = getDiagnostics()?.snapshot?.();
        const localHost =
          snapshot?.hosts.find((host) => host.hostId === "local") ?? snapshot?.hosts[0] ?? null;
        const diagMap = diagnosticsAgents();
        const hasDiagnostics = diagMap.size > 0;
        const byId = new Map<
          HarnessId,
          { id: HarnessId; name: string; plugin?: HarnessPluginDescriptor }
        >();

        if (!localHost?.codex || !isExcludedAvailability(localHost.codex.availability)) {
          byId.set(CODEX_HARNESS_ID, {
            id: CODEX_HARNESS_ID,
            name: rendererAgentLabel(CODEX_HARNESS_ID),
          });
        }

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

        return [...byId.values()].sort((a, b) => {
          if (a.id === CODEX_HARNESS_ID && b.id !== CODEX_HARNESS_ID) return -1;
          if (b.id === CODEX_HARNESS_ID && a.id !== CODEX_HARNESS_ID) return 1;
          return a.name.localeCompare(b.name);
        });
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

      const probeAuthCandidates = async (
        mode: "initial" | "resync" | "refresh" = "initial",
      ): Promise<void> => {
        const activeClient = getClient();
        if (!activeClient?.harnessAuth || context.signal.aborted) return;
        const candidates = installedCandidates();
        if (mode !== "initial") skipInitialAuthProbe = false;
        const targets = accountsCache.selectAuthProbeTargets(candidates, {
          mode,
          skipInitial: skipInitialAuthProbe,
          probed: probedHarnesses,
          unavailable: unavailableHarnesses,
          hasPendingLogin: (id) =>
            isHarnessAuthLoginPending(
              readHarnessAuthCachedStatus(document, "local", id)?.activeLogin,
            ),
        });
        if (targets.length === 0) return;

        for (const candidate of targets) probedHarnesses.add(candidate.id);
        if (authInFlightCount === 0) authBatchHadFailure = false;
        authInFlightCount += 1;
        let changed = false;
        let batchSettled = false;
        try {
          await accountsCache.runWithConcurrencyLimit(
            targets,
            accountsCache.ACCOUNTS_PROBE_CONCURRENCY,
            async (candidate) => {
              if (context.signal.aborted) return;
              const generation = bumpAuthGeneration(candidate.id);
              try {
                const cached = readHarnessAuthCachedStatus(document, "local", candidate.id);
                const pendingLoginId =
                  mode === "initial" && isHarnessAuthLoginPending(cached?.activeLogin)
                    ? cached?.activeLogin?.loginId
                    : null;
                const skipAccountIds =
                  mode === "refresh" ? pausedSlotIdsForHarness(candidate.id) : [];
                const next = pendingLoginId
                  ? await activeClient.harnessAuth!({
                      harnessId: candidate.id,
                      action: "loginStatus",
                      loginId: pendingLoginId,
                    })
                  : await activeClient.harnessAuth!({
                      harnessId: candidate.id,
                      action: "status",
                      ...(mode === "refresh" ? { refresh: true } : {}),
                      ...(skipAccountIds.length > 0 ? { skipAccountIds } : {}),
                    });
                if (context.signal.aborted || authGenerationFor(candidate.id) !== generation) {
                  return;
                }
                if (next.harnessId !== candidate.id) {
                  authBatchHadFailure = true;
                  return;
                }
                unavailableHarnesses.delete(candidate.id);
                authByHarness.set(candidate.id, next);
                writeHarnessAuthCachedStatus(document, "local", candidate.id, next, false);
                changed = true;
                const availablePicker = pickerCandidates();
                addAccountBtn.hidden = !getClient()?.harnessAuth || availablePicker.length === 0;
                openDialog?.updateCandidates(availablePicker);
              } catch (error) {
                if (context.signal.aborted || authGenerationFor(candidate.id) !== generation) {
                  return;
                }
                if (isHarnessAuthUnavailableError(error)) {
                  unavailableHarnesses.add(candidate.id);
                  authByHarness.delete(candidate.id);
                  writeHarnessAuthCachedStatus(document, "local", candidate.id, null, true);
                  changed = true;
                  const availablePicker = pickerCandidates();
                  addAccountBtn.hidden = !getClient()?.harnessAuth || availablePicker.length === 0;
                  openDialog?.updateCandidates(availablePicker);
                } else {
                  authBatchHadFailure = true;
                }
              }
            },
            () => context.signal.aborted,
          );
        } finally {
          authInFlightCount = Math.max(0, authInFlightCount - 1);
          if (authInFlightCount === 0) {
            if (authBatchHadFailure) {
              authProbedOnce = false;
              authSettledAt = undefined;
            } else {
              authProbedOnce = true;
              authSettledAt = Date.now();
              batchSettled = true;
            }
          }
        }
        if ((changed || batchSettled) && !context.signal.aborted) {
          hasLiveUpdate = true;
          persistSnapshot();
        }
        if (!context.signal.aborted) {
          render();
        }
      };

      const notifyCodexLiveAccountMutated = (): void => {
        codexSettledAt = undefined;
        codexUsageSettledAt = undefined;
        usageByAccountId.clear();
        staleCachedUsageIds.clear();
        refreshingUsageIds.clear();
        usageRefreshTokens.clear();
        expandedResetAccounts.clear();
        if (options?.onCodexLiveAccountMutated) {
          loadMessage =
            loadMessage && loadMessageTone === "info"
              ? `${loadMessage} ${messages.harnessAuth.codexReloadingWindow}`
              : messages.harnessAuth.codexReloadingWindow;
          loadMessageTone = "info";
          options.onCodexLiveAccountMutated();
        }
        load({ preserveInfoMessage: true });
      };

      const syncExternalAuthChange = (harnessId: HarnessId, liveChanged: boolean): void => {
        if (liveChanged) harnessSettledAt = undefined;
        void harnessAccounts.refreshAfterAuthChange(harnessId, liveChanged).then((outcome) => {
          if (context.signal.aborted || outcome === "skipped") return;
          harnessLoadSettled = true;
          if (outcome === "ok") {
            if (!liveChanged) harnessSettledAt = Date.now();
            hasLiveUpdate = true;
            persistSnapshot();
          } else {
            harnessSettledAt = undefined;
          }
          render();
        });
      };

      const runHarnessAuthAction = async (
        harnessId: HarnessId,
        params: HarnessAuthParams,
      ): Promise<void> => {
        const activeClient = getClient();
        if (!activeClient?.harnessAuth || pendingActions.has(harnessId) || context.signal.aborted) {
          return;
        }
        const prevStatus = authByHarness.get(harnessId);
        pendingActions.set(harnessId, params);
        bumpAuthGeneration(harnessId);
        loadMessage = null;
        loadMessageTone = "error";
        if (pendingForceAction?.harnessId === harnessId) {
          pendingForceAction = null;
        }
        render();
        try {
          const next = await activeClient.harnessAuth(params);
          const prevActiveId = prevStatus?.activeAccountId ?? null;
          const liveChanged = hasHarnessActiveIdentityChanged(prevStatus, next);
          const codexLiveMutated =
            harnessId === CODEX_HARNESS_ID &&
            liveChanged &&
            (params.action === "switchAccount" ||
              (params.action === "logout" &&
                (!params.accountId || params.accountId === prevActiveId)));
          if (context.signal.aborted) {
            if (codexLiveMutated) options?.onCodexLiveAccountMutated?.();
            return;
          }
          bumpAuthGeneration(harnessId);
          authByHarness.set(harnessId, next);
          writeHarnessAuthCachedStatus(document, "local", harnessId, next, false);
          if (harnessId !== CODEX_HARNESS_ID) syncExternalAuthChange(harnessId, liveChanged);
          hasLiveUpdate = true;
          persistSnapshot();
          if (next.error) {
            loadMessage = formatHarnessAuthError(next.error, messages.harnessAuth, harnessId);
            loadMessageTone = "error";
          } else if (next.interruptedTurnCount && next.interruptedTurnCount > 0) {
            const harnessName = resolveHarnessName(harnessId);
            if (params.action === "switchAccount") {
              const switched = next.accounts.find(
                (account) => account.id === params.accountId || account.active,
              );
              const accountName = accountDisplayText(
                switched?.email ?? switched?.label ?? params.accountId,
                hideEmails,
              );
              loadMessage = messages.harnessAuth.switchedWithInterrupt
                .replace("{harness}", harnessName)
                .replace("{account}", accountName)
                .replace("{count}", String(next.interruptedTurnCount));
              loadMessageTone = "info";
            } else if (params.action === "logout") {
              loadMessage = messages.harnessAuth.signedOutWithInterrupt
                .replace("{harness}", harnessName)
                .replace("{count}", String(next.interruptedTurnCount));
              loadMessageTone = "info";
            }
          }
          if (codexLiveMutated) notifyCodexLiveAccountMutated();
        } catch (error) {
          if (context.signal.aborted) return;
          if (
            isHarnessAuthExternalConflictError(error) &&
            (params.action === "switchAccount" || params.action === "logout") &&
            !params.force
          ) {
            pendingForceAction = {
              harnessId,
              harnessName: resolveHarnessName(harnessId),
              params,
            };
          } else {
            loadMessage = formatHarnessAuthError(
              errorMessage(error, messages.harnessAuth.errorFallback),
              messages.harnessAuth,
              harnessId,
            );
            loadMessageTone = "error";
          }
        } finally {
          pendingActions.delete(harnessId);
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
          onAuthChanged: (harnessId, next, authContext) => {
            const prevStatus = authByHarness.get(harnessId);
            const settled = !next.error && !isHarnessAuthLoginPending(next.activeLogin);
            const liveMutated =
              settled &&
              (hasHarnessActiveIdentityChanged(prevStatus, next) ||
                (authContext?.authMode === "relogin" &&
                  authContext.addAsNewSlot !== true &&
                  next.authenticated &&
                  next.activeLogin?.state === "succeeded"));
            bumpAuthGeneration(harnessId);
            authByHarness.set(harnessId, next);
            writeHarnessAuthCachedStatus(document, "local", harnessId, next, false);
            if (harnessId !== CODEX_HARNESS_ID) syncExternalAuthChange(harnessId, liveMutated);
            hasLiveUpdate = true;
            persistSnapshot();
            if (harnessId === CODEX_HARNESS_ID && liveMutated) notifyCodexLiveAccountMutated();
            render();
          },
          onClose: () => {
            openDialog = null;
            render();
          },
        });
      };

      const buildCodexStandbyRows = (
        codexAuthStatus: HarnessAuthStatus | undefined,
        hasLiveCodexAccount: boolean,
      ): UnifiedExternalAccountRow[] => {
        if (!codexAuthStatus || codexAuthStatus.accounts.length === 0) return [];
        const slots = hasLiveCodexAccount
          ? codexAuthStatus.accounts.filter(
              (account) => !(account.active || account.id === codexAuthStatus.activeAccountId),
            )
          : [...codexAuthStatus.accounts];
        return slots.map((account) => ({
          key: `codex:auth:${account.id}`,
          harnessId: CODEX_HARNESS_ID,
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
          ...(account.cachedQuotaUpdatedAt
            ? { cachedQuotaUpdatedAt: account.cachedQuotaUpdatedAt }
            : {}),
          importLookupLabel: account.email ?? account.label,
        }));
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
          if (id === CODEX_HARNESS_ID) continue;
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
          if (harnessId === CODEX_HARNESS_ID) continue;
          const telemetryRows = telemetryByHarness.get(harnessId) ?? [];
          const authStatus = authByHarness.get(harnessId);
          const snap = diagMap.get(harnessId);
          if (snap && isExcludedAvailability(snap.availability)) continue;
          const hasSource =
            harnessAccounts.sourceHarnessIds.has(harnessId) || telemetryRows.length > 0;
          if (!isAccountsPageEligibleRow(authStatus, hasSource, telemetryRows)) continue;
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
                    ((telemetry.email &&
                      candidate.email?.toLowerCase() === telemetry.email.toLowerCase()) ||
                      (telemetry.label && candidate.label === telemetry.label)),
                ) ??
                (index === 0 &&
                activeAuthAccount &&
                !matchedAuthIds.has(activeAuthAccount.id) &&
                (!telemetry.email ||
                  !activeAuthAccount.email ||
                  telemetry.email.toLowerCase() === activeAuthAccount.email.toLowerCase())
                  ? activeAuthAccount
                  : undefined);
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
                ...(matchedAuth?.cachedCredits ? { cachedCredits: matchedAuth.cachedCredits } : {}),
                ...(matchedAuth?.cachedBalance ? { cachedBalance: matchedAuth.cachedBalance } : {}),
                ...(matchedAuth?.cachedQuotaUpdatedAt
                  ? { cachedQuotaUpdatedAt: matchedAuth.cachedQuotaUpdatedAt }
                  : {}),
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
                ...(account.cachedCredits ? { cachedCredits: account.cachedCredits } : {}),
                ...(account.cachedBalance ? { cachedBalance: account.cachedBalance } : {}),
                ...(account.cachedQuotaUpdatedAt
                  ? { cachedQuotaUpdatedAt: account.cachedQuotaUpdatedAt }
                  : {}),
                importLookupLabel: account.email ?? account.label ?? harnessName,
              });
            }
          }

          if (groupRows.length > 0) {
            if (authStatus?.mode === "single-slot" && groupRows.length > 1) {
              groupRows.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
              for (let i = 0; i < groupRows.length; i++) {
                const row = groupRows[i]!;
                groupRows[i] = {
                  ...row,
                  isSecondarySlot: i > 0,
                  showOverflowMenu: i === 0,
                };
              }
            }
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
        if (openDialog) {
          if (!activeLoginBanner.hidden || activeLoginBanner.childElementCount > 0) {
            activeLoginBanner.hidden = true;
            activeLoginBanner.replaceChildren();
          }
          return;
        }
        const pendingEntry = candidates.find(({ status }) =>
          isHarnessAuthLoginPending(status.activeLogin),
        );
        if (!pendingEntry) {
          if (!activeLoginBanner.hidden || activeLoginBanner.childElementCount > 0) {
            activeLoginBanner.hidden = true;
            activeLoginBanner.replaceChildren();
          }
          return;
        }
        const { id: harnessId, status: authStatus } = pendingEntry;
        const loginId = authStatus.activeLogin?.loginId;
        const harnessName = resolveHarnessName(harnessId);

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

        activeLoginBanner.hidden = false;
        activeLoginBanner.replaceChildren(copyWrap, actions);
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
        loadUsage(accounts, { force: true });
        if (freshFlags.codex && getClient()?.listCodexAccounts) load();
        void refreshHarnessAccounts(true);
        void probeAuthCandidates("refresh");
        void credentialImports.refresh();
      });

      addAccountBtn.addEventListener("click", () => {
        openAuthDialogFor();
      });

      search.addEventListener("input", () => render());

      const renderConflictBanner = (): void => {
        if (!pendingForceAction) {
          if (!conflictBanner.hidden || conflictBanner.childElementCount > 0) {
            conflictBanner.hidden = true;
            conflictBanner.replaceChildren();
          }
          return;
        }
        const pending = pendingForceAction;

        const copy = document.createElement("div");
        copy.className = "settings-account-conflict-banner__copy";
        copy.append(createRendererSettingsIcon("alert", 14));
        const text = document.createElement("span");
        text.textContent = messages.harnessAuth.externalConflictNotice.replace(
          "{harness}",
          pending.harnessName,
        );
        copy.append(text);

        const actions = document.createElement("div");
        actions.className = "settings-account-login-banner__actions";
        const forceBtn = document.createElement("button");
        forceBtn.type = "button";
        forceBtn.className = "settings-account-banner-btn settings-account-banner-btn--warn";
        forceBtn.dataset.accountsForceAction = pending.params.action;
        forceBtn.disabled = pendingActions.has(pending.harnessId);
        forceBtn.textContent =
          pending.params.action === "logout"
            ? messages.harnessAuth.forceSignOutAction
            : messages.harnessAuth.forceSwitchAction;
        forceBtn.addEventListener("click", () => {
          void runHarnessAuthAction(pending.harnessId, { ...pending.params, force: true });
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "settings-account-banner-btn";
        cancelBtn.textContent = messages.harnessAuth.cancel;
        cancelBtn.addEventListener("click", () => {
          pendingForceAction = null;
          render();
        });

        actions.append(forceBtn, cancelBtn);
        conflictBanner.hidden = false;
        conflictBanner.replaceChildren(copy, actions);
      };

      context.content.append(
        header,
        status,
        toolbar,
        activeLoginBanner,
        conflictBanner,
        list,
        credentialImports.section,
      );

      const stopCountdowns = mountAccountResetCountdowns(list, messages, context.signal);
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
            loadMessageTone = "info";
            if (result.accountCredits && result.freshness === "live") {
              usageRefreshTokens.delete(account.accountId);
              refreshingUsageIds.delete(account.accountId);
              usageByAccountId.set(account.accountId, {
                status: "ready",
                credits: result.accountCredits,
                freshness: "live",
                observedAt: result.observedAt ?? null,
              });
              staleCachedUsageIds.delete(account.accountId);
              if (allNonPausedCodexUsageSettled(accounts)) {
                codexUsageSettledAt = Date.now();
              }
              hasLiveUpdate = true;
              persistSnapshot();
            } else {
              usageByAccountId.delete(account.accountId);
              loadUsage(accounts, { force: true });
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

      let bodyPointerActive = false;
      let renderDeferred = false;
      let releaseBodyPointerTimer: ReturnType<typeof setTimeout> | null = null;
      const ownerWindow = document.defaultView;

      const clearReleaseBodyPointerTimer = (): void => {
        if (releaseBodyPointerTimer === null) return;
        clearTimeout(releaseBodyPointerTimer);
        releaseBodyPointerTimer = null;
      };

      const flushDeferredRender = (): void => {
        if (!renderDeferred || context.signal.aborted) return;
        renderDeferred = false;
        render();
      };

      const finishBodyPointerInteraction = (): void => {
        clearReleaseBodyPointerTimer();
        bodyPointerActive = false;
        flushDeferredRender();
      };

      const onBodyPointerDown = (event: Event): void => {
        if ("button" in event && typeof event.button === "number" && event.button !== 0) return;
        clearReleaseBodyPointerTimer();
        bodyPointerActive = true;
      };

      const onBodyPointerRelease = (event: Event): void => {
        if (!bodyPointerActive) return;
        const isTouch = "pointerType" in event && event.pointerType === "touch";
        clearReleaseBodyPointerTimer();
        // Wait for the browser to finish dispatching click after pointerup/mouseup before rebuilding body.
        releaseBodyPointerTimer = setTimeout(finishBodyPointerInteraction, isTouch ? 80 : 0);
      };

      const onBodyClickCapture = (): void => {
        if (!bodyPointerActive) return;
        clearReleaseBodyPointerTimer();
        bodyPointerActive = false;
        if (renderDeferred) {
          releaseBodyPointerTimer = setTimeout(() => {
            releaseBodyPointerTimer = null;
            flushDeferredRender();
          }, 0);
        }
      };

      if (typeof body.addEventListener === "function") {
        body.addEventListener("pointerdown", onBodyPointerDown, true);
        body.addEventListener("mousedown", onBodyPointerDown, true);
        body.addEventListener("click", onBodyClickCapture, true);
      }
      if (typeof document.addEventListener === "function") {
        document.addEventListener("pointerup", onBodyPointerRelease, true);
        document.addEventListener("mouseup", onBodyPointerRelease, true);
        document.addEventListener("dragstart", onBodyPointerRelease, true);
        document.addEventListener("pointercancel", finishBodyPointerInteraction, true);
      }
      ownerWindow?.addEventListener?.("blur", finishBodyPointerInteraction);

      const detachBodyPointerGuards = (): void => {
        clearReleaseBodyPointerTimer();
        bodyPointerActive = false;
        renderDeferred = false;
        if (typeof body.removeEventListener === "function") {
          body.removeEventListener("pointerdown", onBodyPointerDown, true);
          body.removeEventListener("mousedown", onBodyPointerDown, true);
          body.removeEventListener("click", onBodyClickCapture, true);
        }
        if (typeof document.removeEventListener === "function") {
          document.removeEventListener("pointerup", onBodyPointerRelease, true);
          document.removeEventListener("mouseup", onBodyPointerRelease, true);
          document.removeEventListener("dragstart", onBodyPointerRelease, true);
          document.removeEventListener("pointercancel", finishBodyPointerInteraction, true);
        }
        ownerWindow?.removeEventListener?.("blur", finishBodyPointerInteraction);
      };

      const render = (): void => {
        if (bodyPointerActive) {
          renderDeferred = true;
          return;
        }
        renderDeferred = false;
        const restoreScroll = preserveAccountListScroll(list, body, credentialImports.section);
        const restoreFocus = accountListFocusRestorer(list, search);
        closeActivePopover();
        if (status.dataset.tone !== loadMessageTone) {
          status.dataset.tone = loadMessageTone;
        }
        const nextStatusText = loadMessage ?? "";
        if (status.textContent !== nextStatusText) {
          status.textContent = nextStatusText;
        }
        const nextBodyChildren: Node[] = [];

        const codexAuthStatus = authByHarness.get(CODEX_HARNESS_ID);
        const codexStandbyRows = buildCodexStandbyRows(codexAuthStatus, accounts.length > 0);
        const allExternalRows = buildExternalRows();
        const availablePicker = pickerCandidates();
        addAccountBtn.hidden = !getClient()?.harnessAuth || availablePicker.length === 0;
        openDialog?.updateCandidates(availablePicker);

        const totalAccounts = accounts.length + codexStandbyRows.length + allExternalRows.length;
        connectedCount.textContent =
          totalAccounts === 0 && isInitialLoading() ? "…" : String(totalAccounts);
        updateDisplay(usageDisplay);
        for (const [display, button] of displayButtons) {
          button.setAttribute("aria-pressed", String(display === usageDisplay));
        }

        const isRefreshing =
          harnessAccounts.refreshing === true ||
          refreshingUsageIds.size > 0 ||
          [...usageByAccountId.values()].some((usage) => usage.status === "loading");
        refreshUsage.disabled =
          ((!getClient()?.inspectCodexAccountUsage || accounts.length === 0) &&
            !getClient()?.listHarnessAccounts &&
            !getClient()?.harnessAuth) ||
          isRefreshing;
        refreshUsage.dataset.loading = String(isRefreshing);

        renderActiveLoginBanner(availablePicker);
        renderConflictBanner();

        const query = search.value.trim().toLocaleLowerCase();
        const visibleAccounts = accounts.filter((account) =>
          `Codex ${account.email ?? ""} ${account.label} ${accountPlanLabel(account.planType) ?? ""}`
            .toLocaleLowerCase()
            .includes(query),
        );
        const visibleCodexStandbyRows = codexStandbyRows.filter((item) => {
          if (!query) return true;
          return `Codex ${item.displayName} ${item.plan ?? ""}`.toLocaleLowerCase().includes(query);
        });
        const visibleExternalRows = allExternalRows.filter((item) => {
          if (!query) return true;
          return `${item.harnessName} ${item.displayName} ${item.plan ?? ""} ${item.provider ?? ""}`
            .toLocaleLowerCase()
            .includes(query);
        });

        if (
          visibleAccounts.length + visibleCodexStandbyRows.length + visibleExternalRows.length ===
          0
        ) {
          const empty = document.createElement("div");
          empty.className = "settings-account-empty";
          empty.textContent = query
            ? messages.accountNoMatches
            : isInitialLoading()
              ? messages.accountLoading
              : messages.accountEmpty;
          nextBodyChildren.push(empty);
        }

        const codexBusy = pendingActions.has(CODEX_HARNESS_ID);
        const activeCodexSlot = codexAuthStatus?.accounts.find(
          (slot) => slot.active || slot.id === codexAuthStatus.activeAccountId,
        );
        const codexNotice = codexAuthStatus?.error
          ? formatHarnessAuthError(codexAuthStatus.error, messages.harnessAuth, CODEX_HARNESS_ID)
          : null;

        const openCodexOverflowMenu = (
          anchor: HTMLButtonElement,
          singleRowProbe: {
            readonly quotaProbePaused: boolean;
            readonly onToggleQuotaProbe: () => void;
          } | null,
        ): void => {
          if (!codexAuthStatus) return;
          const alreadyOpen = openPopover?.element.dataset.accountsOverflow === CODEX_HARNESS_ID;
          closeActivePopover();
          if (alreadyOpen) return;
          openPopover = openAccountOverflowMenu({
            root: context.content,
            anchor,
            signal: context.signal,
            harnessId: CODEX_HARNESS_ID,
            harnessName: "Codex",
            status: codexAuthStatus,
            busy: codexBusy,
            messages: messages.harnessAuth,
            ...(singleRowProbe
              ? {
                  quotaProbePaused: singleRowProbe.quotaProbePaused,
                  onToggleQuotaProbe: singleRowProbe.onToggleQuotaProbe,
                }
              : {}),
            onAddAccount: () => {
              openAuthDialogFor({ harnessId: CODEX_HARNESS_ID, mode: "add" });
            },
            onRefresh: () => {
              loadUsage(accounts, { force: true });
              refreshInBackground();
              const skipAccountIds = pausedSlotIdsForHarness(CODEX_HARNESS_ID);
              void runHarnessAuthAction(CODEX_HARNESS_ID, {
                harnessId: CODEX_HARNESS_ID,
                action: "status",
                refresh: true,
                ...(skipAccountIds.length > 0 ? { skipAccountIds } : {}),
              });
            },
            onRelogin: () => {
              openAuthDialogFor({ harnessId: CODEX_HARNESS_ID, mode: "relogin" });
            },
            onSignOut: () => {
              void runHarnessAuthAction(CODEX_HARNESS_ID, {
                harnessId: CODEX_HARNESS_ID,
                action: "logout",
              });
            },
            onClose: () => {
              openPopover = null;
            },
          });
        };

        const refreshCodexStandbyAccount = (accountId: string): void => {
          void runHarnessAuthAction(CODEX_HARNESS_ID, {
            harnessId: CODEX_HARNESS_ID,
            action: "status",
            refresh: true,
            accountId,
          });
        };

        const switchCodexAccount = (accountId: string): void => {
          void runHarnessAuthAction(CODEX_HARNESS_ID, {
            harnessId: CODEX_HARNESS_ID,
            action: "switchAccount",
            accountId,
          });
        };

        const removeCodexAccount = (accountId: string): void => {
          void runHarnessAuthAction(CODEX_HARNESS_ID, {
            harnessId: CODEX_HARNESS_ID,
            action: "logout",
            accountId,
          });
        };

        const buildCodexRow = (
          account: CodexAccountSummary,
          grouped: boolean,
          includeSingleRowOverflow: boolean,
        ): HTMLElement => {
          const probeKey = accountsCache.codexAccountProbeKey(account.accountId);
          const isCurrent = accountPhase === "ready" && account.accountId === currentAccountId;
          const accountUsage = usageByAccountId.get(account.accountId);
          const availableResetCards =
            accountUsage?.status === "ready"
              ? (accountUsage.credits.resetCredits?.availableCount ?? 0)
              : 0;
          const canUseResetCredit =
            isCurrent && availableResetCards > 0 && Boolean(getClient()?.consumeCodexResetCredit);
          return renderCodexAccountRow(document, account, messages, {
            current: isCurrent,
            usage: accountUsage,
            display: usageDisplay,
            resetExpanded: expandedResetAccounts.has(account.accountId),
            quotaProbePaused: pausedProbes.has(probeKey),
            probeKey,
            onToggleQuotaProbe: () => toggleCodexQuotaProbe(account),
            onRetry: () => {
              usageByAccountId.delete(account.accountId);
              loadUsage(accounts, { force: true });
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
            importAction: credentialImports.button("codex", codexAccountDisplayName(account).full),
            hideEmails,
            grouped,
            ...(activeCodexSlot ? { activeSlotId: activeCodexSlot.id } : {}),
            busy: codexBusy,
            ...(!grouped && codexNotice ? { notice: codexNotice } : {}),
            ...(includeSingleRowOverflow && codexAuthStatus
              ? {
                  onOpenOverflow: (anchor: HTMLButtonElement) =>
                    openCodexOverflowMenu(anchor, {
                      quotaProbePaused: pausedProbes.has(probeKey),
                      onToggleQuotaProbe: () => toggleCodexQuotaProbe(account),
                    }),
                }
              : {}),
          });
        };

        const visibleCodexTotal = visibleAccounts.length + visibleCodexStandbyRows.length;
        if (visibleCodexTotal > 1) {
          nextBodyChildren.push(
            renderCodexAccountGroup(document, messages, {
              totalCount: visibleCodexTotal,
              collapsed: query ? false : codexSlotsCollapsed,
              pendingAction: pendingActions.get(CODEX_HARNESS_ID),
              notice: codexNotice,
              activeRows: visibleAccounts.map((account) => buildCodexRow(account, true, false)),
              standbyItems: visibleCodexStandbyRows,
              display: usageDisplay,
              hideEmails,
              isQuotaProbePaused: (item) => pausedProbes.has(probeKeyForExternalRow(item)),
              probeKeyFor: (item) => probeKeyForExternalRow(item),
              onToggleQuotaProbe: (item) => toggleExternalQuotaProbe(item),
              onToggleCollapsed: () => {
                codexSlotsCollapsed = !codexSlotsCollapsed;
                render();
              },
              onRefreshAccount: refreshCodexStandbyAccount,
              onSwitchAccount: switchCodexAccount,
              onRemoveAccount: removeCodexAccount,
              ...(codexAuthStatus
                ? {
                    onOpenOverflow: (anchor: HTMLButtonElement) =>
                      openCodexOverflowMenu(anchor, null),
                  }
                : {}),
            }),
          );
        } else if (visibleAccounts.length === 1) {
          nextBodyChildren.push(
            buildCodexRow(visibleAccounts[0]!, false, Boolean(codexAuthStatus)),
          );
        } else if (visibleCodexStandbyRows.length === 1) {
          const standbyOnly = visibleCodexStandbyRows[0]!;
          if (codexNotice) {
            nextBodyChildren.push(
              renderCodexAccountGroup(document, messages, {
                totalCount: 1,
                collapsed: false,
                pendingAction: pendingActions.get(CODEX_HARNESS_ID),
                notice: codexNotice,
                activeRows: [],
                standbyItems: [standbyOnly],
                display: usageDisplay,
                hideEmails,
                isQuotaProbePaused: (item) => pausedProbes.has(probeKeyForExternalRow(item)),
                probeKeyFor: (item) => probeKeyForExternalRow(item),
                onToggleQuotaProbe: (item) => toggleExternalQuotaProbe(item),
                onRefreshAccount: refreshCodexStandbyAccount,
                onSwitchAccount: switchCodexAccount,
                onRemoveAccount: removeCodexAccount,
                ...(codexAuthStatus
                  ? {
                      onOpenOverflow: (anchor: HTMLButtonElement) =>
                        openCodexOverflowMenu(anchor, null),
                    }
                  : {}),
              }),
            );
          } else {
            nextBodyChildren.push(
              renderExternalAccountRow(
                document,
                { ...standbyOnly, showOverflowMenu: Boolean(codexAuthStatus) },
                messages,
                {
                  display: usageDisplay,
                  hideEmails,
                  pendingAction: pendingActions.get(CODEX_HARNESS_ID),
                  isSibling: false,
                  grouped: false,
                  quotaProbePaused: pausedProbes.has(probeKeyForExternalRow(standbyOnly)),
                  probeKey: probeKeyForExternalRow(standbyOnly),
                  onToggleQuotaProbe: () => toggleExternalQuotaProbe(standbyOnly),
                  onRefreshAccount: refreshCodexStandbyAccount,
                  onSwitchAccount: switchCodexAccount,
                  onRemoveAccount: removeCodexAccount,
                  ...(codexAuthStatus
                    ? {
                        onOpenOverflow: (anchor: HTMLButtonElement) =>
                          openCodexOverflowMenu(anchor, {
                            quotaProbePaused: pausedProbes.has(probeKeyForExternalRow(standbyOnly)),
                            onToggleQuotaProbe: () => toggleExternalQuotaProbe(standbyOnly),
                          }),
                      }
                    : {}),
                },
              ),
            );
          }
        }

        const externalChunks: UnifiedExternalAccountRow[][] = [];
        for (const item of visibleExternalRows) {
          const lastChunk = externalChunks[externalChunks.length - 1];
          if (lastChunk && lastChunk[0]?.harnessId === item.harnessId) {
            lastChunk.push(item);
          } else {
            externalChunks.push([item]);
          }
        }

        const buildAuthHandlers = (lead: UnifiedExternalAccountRow, singleRow: boolean) => {
          const authStatus = lead.authStatus;
          const isBusy = pendingActions.has(lead.harnessId);
          if (!authStatus) return {};
          return {
            onRefreshAccount: (accountId: string) => {
              void runHarnessAuthAction(lead.harnessId, {
                harnessId: lead.harnessId,
                action: "status",
                refresh: true,
                accountId,
              });
            },
            onSwitchAccount: (accountId: string) => {
              void runHarnessAuthAction(lead.harnessId, {
                harnessId: lead.harnessId,
                action: "switchAccount",
                accountId,
              });
            },
            onRemoveAccount: (accountId: string) => {
              void runHarnessAuthAction(lead.harnessId, {
                harnessId: lead.harnessId,
                action: "logout",
                accountId,
              });
            },
            onOpenOverflow: (anchor: HTMLButtonElement) => {
              const alreadyOpen = openPopover?.element.dataset.accountsOverflow === lead.harnessId;
              closeActivePopover();
              if (alreadyOpen) return;
              const leadProbeKey = probeKeyForExternalRow(lead);
              openPopover = openAccountOverflowMenu({
                root: context.content,
                anchor,
                signal: context.signal,
                harnessId: lead.harnessId,
                harnessName: lead.harnessName,
                status: authStatus,
                busy: isBusy,
                messages: messages.harnessAuth,
                ...(singleRow
                  ? {
                      quotaProbePaused: pausedProbes.has(leadProbeKey),
                      onToggleQuotaProbe: () => toggleExternalQuotaProbe(lead),
                    }
                  : {}),
                onAddAccount: () => {
                  openAuthDialogFor({ harnessId: lead.harnessId, mode: "add" });
                },
                onRefresh: () => {
                  const skipAccountIds = pausedSlotIdsForHarness(lead.harnessId);
                  void runHarnessAuthAction(lead.harnessId, {
                    harnessId: lead.harnessId,
                    action: "status",
                    refresh: true,
                    ...(skipAccountIds.length > 0 ? { skipAccountIds } : {}),
                  });
                },
                onRelogin: () => {
                  openAuthDialogFor({ harnessId: lead.harnessId, mode: "relogin" });
                },
                onSignOut: () => {
                  const targetId =
                    authStatus.mode === "coexistence" && authStatus.accounts.length === 1
                      ? authStatus.accounts[0]?.id
                      : undefined;
                  void runHarnessAuthAction(lead.harnessId, {
                    harnessId: lead.harnessId,
                    action: "logout",
                    ...(targetId ? { accountId: targetId } : {}),
                  });
                },
                onClose: () => {
                  openPopover = null;
                },
              });
            },
          };
        };

        for (const chunk of externalChunks) {
          const lead = chunk[0]!;
          const singleRow = chunk.length === 1;
          const authHandlers = buildAuthHandlers(lead, singleRow);
          if (!singleRow) {
            nextBodyChildren.push(
              renderExternalAccountGroup(document, chunk, messages, {
                display: usageDisplay,
                hideEmails,
                pendingAction: pendingActions.get(lead.harnessId),
                importActionFor: (item, index) =>
                  index === 0
                    ? credentialImports.button(item.harnessId, item.importLookupLabel)
                    : null,
                isQuotaProbePaused: (item) => pausedProbes.has(probeKeyForExternalRow(item)),
                probeKeyFor: (item) => probeKeyForExternalRow(item),
                onToggleQuotaProbe: (item) => toggleExternalQuotaProbe(item),
                ...authHandlers,
              }),
            );
          } else {
            const leadProbeKey = probeKeyForExternalRow(lead);
            nextBodyChildren.push(
              renderExternalAccountRow(document, lead, messages, {
                display: usageDisplay,
                hideEmails,
                pendingAction: pendingActions.get(lead.harnessId),
                isSibling: false,
                quotaProbePaused: pausedProbes.has(leadProbeKey),
                probeKey: leadProbeKey,
                onToggleQuotaProbe: () => toggleExternalQuotaProbe(lead),
                importAction: credentialImports.button(lead.harnessId, lead.importLookupLabel),
                ...authHandlers,
              }),
            );
          }
        }

        body.replaceChildren(...nextBodyChildren);
        restoreFocus();
        restoreScroll();
      };

      const client = (): RendererCodexAccountClient => {
        const value = getClient();
        if (!value) throw new Error(messages.runtimeCapabilityNotInstalled);
        return value;
      };
      const loadUsage = (
        nextAccounts: readonly CodexAccountSummary[],
        options?: { force?: boolean },
      ): void => {
        const inspect = getClient()?.inspectCodexAccountUsage;
        const saved = [...nextAccounts];
        const keep = new Set(saved.map((account) => account.accountId));
        for (const accountId of [...usageByAccountId.keys()]) {
          if (!keep.has(accountId)) {
            usageByAccountId.delete(accountId);
            staleCachedUsageIds.delete(accountId);
            refreshingUsageIds.delete(accountId);
            usageRefreshTokens.delete(accountId);
          }
        }
        const force = options?.force === true;
        const pending = saved.filter(
          (account) =>
            !pausedProbes.has(accountsCache.codexAccountProbeKey(account.accountId)) &&
            (force ||
              !usageByAccountId.has(account.accountId) ||
              staleCachedUsageIds.has(account.accountId)),
        );
        if (!inspect || pending.length === 0) {
          render();
          return;
        }
        codexUsageSettledAt = undefined;
        const requests = pending.map((account) => {
          staleCachedUsageIds.delete(account.accountId);
          const token = ++nextUsageRefreshToken;
          usageRefreshTokens.set(account.accountId, token);
          refreshingUsageIds.add(account.accountId);
          const hadReady = usageByAccountId.get(account.accountId)?.status === "ready";
          if (!hadReady) {
            usageByAccountId.set(account.accountId, { status: "loading" });
          }
          return { account, token, hadReady };
        });
        render();
        void accountsCache.runWithConcurrencyLimit(
          requests,
          accountsCache.ACCOUNTS_PROBE_CONCURRENCY,
          async ({ account, token, hadReady }) => {
            if (context.signal.aborted) return;
            try {
              const result = await inspect(
                force
                  ? { accountId: account.accountId, refresh: true }
                  : { accountId: account.accountId },
              );
              if (context.signal.aborted || usageRefreshTokens.get(account.accountId) !== token) {
                return;
              }
              refreshingUsageIds.delete(account.accountId);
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
              if (allNonPausedCodexUsageSettled(saved)) {
                codexUsageSettledAt = Date.now();
              }
              hasLiveUpdate = true;
              persistSnapshot();
            } catch {
              if (context.signal.aborted || usageRefreshTokens.get(account.accountId) !== token) {
                return;
              }
              codexUsageSettledAt = undefined;
              if (!hadReady) {
                usageByAccountId.set(account.accountId, { status: "error" });
              }
            } finally {
              if (usageRefreshTokens.get(account.accountId) === token) {
                refreshingUsageIds.delete(account.accountId);
              }
            }
            if (!context.signal.aborted) render();
          },
          () => context.signal.aborted,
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
        codexLoadSettled = true;
        codexSettledAt = Date.now();
        hasLiveUpdate = true;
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
        persistSnapshot();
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

      const load = (loadOptions?: { readonly preserveInfoMessage?: boolean }): void => {
        void context.runLatest(() => client().listCodexAccounts(), {
          success(result) {
            if (!loadOptions?.preserveInfoMessage || loadMessageTone !== "info") {
              loadMessage = null;
            }
            setAccounts(result);
            refreshInBackground();
          },
          failure(error) {
            codexLoadSettled = true;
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

      const harnessAccounts = createHarnessAccounts(
        context.signal,
        getClient,
        () => {
          void probeAuthCandidates("initial");
          if (hasLiveUpdate) persistSnapshot();
          render();
        },
        {
          ...(cachedSnapshot?.harnessAccounts ? { accounts: cachedSnapshot.harnessAccounts } : {}),
          ...(cachedSnapshot?.sourceHarnessIds
            ? { sourceHarnessIds: cachedSnapshot.sourceHarnessIds }
            : {}),
          shouldSkipHarness: (harnessId) =>
            isHarnessDisabled(harnessId) || isHarnessActiveAccountPaused(harnessId),
        },
      );

      const refreshHarnessAccounts = (
        force = false,
        options?: { silent?: boolean },
      ): Promise<void> =>
        harnessAccounts.refresh(force, options).then((outcome) => {
          if (context.signal.aborted || outcome === "skipped") return;
          harnessLoadSettled = true;
          if (outcome === "ok") {
            harnessSettledAt = Date.now();
            hasLiveUpdate = true;
            persistSnapshot();
          } else {
            harnessSettledAt = undefined;
          }
          render();
        });

      try {
        unsubscribeHarnessAccounts = getClient()?.subscribeHarnessAccounts?.(() => {
          void refreshHarnessAccounts(false, { silent: true });
          void probeAuthCandidates("resync");
        });
      } catch {
        // The page remains usable through list and refresh.
      }

      try {
        unsubscribeDiagnostics = getDiagnostics()?.subscribe?.(() => {
          void probeAuthCandidates("initial");
          render();
        });
        if (diagnosticsAgents().size === 0) {
          void getDiagnostics()?.refresh?.();
        }
      } catch {
        // Diagnostics subscription is optional.
      }

      if (!freshFlags.plugins) {
        const directoryClient = getClient();
        void directoryClient
          ?.listHarnessPlugins?.()
          .then(({ plugins: next }) => {
            if (context.signal.aborted || getClient() !== directoryClient) return;
            plugins = next;
            pluginsLoadSettled = true;
            pluginsSettledAt = Date.now();
            hasLiveUpdate = true;
            persistSnapshot();
            void probeAuthCandidates("initial");
            render();
            void credentialImports.refresh();
          })
          .catch(() => {
            pluginsLoadSettled = true;
            pluginsSettledAt = undefined;
            if (!context.signal.aborted) render();
          });
      }

      render();
      void probeAuthCandidates("initial");
      if (!freshFlags.harnessAccounts) void refreshHarnessAccounts();
      void credentialImports.refresh();
      if (!freshFlags.codex) load();
      else if (!freshFlags.codexUsage) loadUsage(accounts);

      return () => {
        detachBodyPointerGuards();
        closeActivePopover();
        openDialog?.close();
        resetDialog?.remove();
        stopCountdowns();
        unsubscribeAccounts?.();
        unsubscribeHarnessAccounts?.();
        unsubscribeDiagnostics?.();
      };
    },
  });
}
