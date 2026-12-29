import {
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  harnessEnablementGetParamsSchema,
  harnessEnablementSetParamsSchema,
} from "@codexhost/shared-contracts";
import { HarnessEnablementError, type HarnessEnablement } from "./harness-enablement.js";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import {
  HarnessPreferenceConflict,
  type HarnessLaunchSettingsStore,
  type HarnessPreferencesStore,
} from "@codexhost/harness-plugin-files";
import type { ExternalHarnessId, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import {
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  CODEX_STATUS_METHOD,
  CONSOLE_OPEN_METHOD,
  DESKTOP_SHELL_OPEN_METHOD,
  WEB_CONNECT_DEVICES_METHOD,
  WEB_OPEN_METHOD,
  CREDENTIAL_IMPORTS_METHOD,
  credentialImportsParamsSchema,
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  HARNESS_AUTH_METHOD,
  harnessAuthParamsSchema,
  harnessAuthStatusSchema,
  EXTENSION_AUTO_STAR_GET_METHOD,
  EXTENSION_AUTO_STAR_SET_METHOD,
  extensionAutoStarGetParamsSchema,
  extensionAutoStarSetParamsSchema,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  extensionStarBackfillGetParamsSchema,
  extensionStarBackfillSetParamsSchema,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
  githubStarParamsSchema,
  githubStarPromptActionParamsSchema,
  HARNESS_DISPLAY_CAPABILITIES_METHOD,
  HARNESS_DISPLAY_GET_METHOD,
  HARNESS_DISPLAY_SET_METHOD,
  HARNESS_INSTALLATION_METHOD,
  HARNESS_INSTALLATION_START_METHOD,
  HARNESS_INSTALLATION_STATUS_METHOD,
  HARNESS_LAUNCH_SETTINGS_GET_METHOD,
  HARNESS_LAUNCH_SETTINGS_SET_METHOD,
  HARNESS_PREFERENCES_GET_METHOD,
  HARNESS_NORMALIZE_SELECTION_METHOD,
  harnessNormalizeSelectionParamsSchema,
  HARNESS_PREFERENCES_PATCH_METHOD,
  harnessAccountInspectParamsSchema,
  harnessAccountInspectResultSchema,
  harnessAccountListParamsSchema,
  harnessAccountListResultSchema,
  harnessAccountSourceListParamsSchema,
  harnessDisplayGetSchema,
  harnessDisplaySetSchema,
  harnessLaunchSettingsGetSchema,
  harnessLaunchSettingsSetSchema,
  harnessPluginListParamsSchema,
  harnessPluginListResultSchema,
  harnessPreferenceGetSchema,
  harnessPreferencePatchSchema,
  IDLE_RELEASE_SETTINGS_METHOD,
  idleReleaseSettingsSchema,
  isHostExtensionManagementMethod,
  jsonValueSchema,
  LOADED_SESSIONS_METHOD,
  PRODUCT_TELEMETRY_GET_METHOD,
  PRODUCT_TELEMETRY_SET_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  projectlessWorkspaceGetSchema,
  projectlessWorkspaceSetSchema,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD,
  SESSIONS_RECYCLE_METHOD,
  sessionsRecycleParamsSchema,
  sessionsRecycleResultSchema,
  STORAGE_CACHE_CLEAN_METHOD,
  storageCacheCleanParamsSchema,
  STORAGE_OPEN_FOLDER_METHOD,
  storageOpenFolderParamsSchema,
  STORAGE_SUMMARY_METHOD,
  storageSummaryParamsSchema,
  isStorageRpcMethod,
  WORKTREE_STORAGE_CLEAN_METHOD,
  worktreeStorageCleanParamsSchema,
  WORKTREE_STORAGE_LIST_METHOD,
  worktreeStorageListParamsSchema,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  worktreeStorageSettingsGetParamsSchema,
  WORKTREE_STORAGE_SETTINGS_SET_METHOD,
  worktreeStorageSettingsSetParamsSchema,
  ANNUAL_REPORT_METHOD,
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
  annualReportParamsSchema,
  USAGE_STATISTICS_METHOD,
  usageStatisticsParamsSchema,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessModelCatalog,
  type HarnessAccountInspectResult,
  type HarnessPluginDescriptor,
  type HarnessPreferenceSnapshot,
  type LoadedSession,
  type SessionsRecycleParams,
  type SessionsRecycleResult,
} from "@codexhost/shared-contracts";

import type { CodexAuthCapability } from "./account/codex-auth.js";
import { normalizeAdapterSelection } from "./stored-model-ref.js";
import { storedPreferenceModelMigration } from "./stored-harness-preferences.js";
import { DelegationControlError } from "./delegation-types.js";
import { handleRoleRequest, isRoleMethod } from "./roles-host.js";
import { extensionGitHubStars } from "./extension-github-stars.js";
import { githubStar } from "./github-star.js";
import { githubStarPrompt } from "./github-star-prompt.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { ProjectlessWorkspaceSettingsStore } from "./projectless-workspace.js";
import { isGroupMethod } from "./group-room-requests.js";
import { isScheduleMethod } from "./schedule-requests.js";
import { isUiCardsMethod } from "./ui-cards-requests.js";
import type { RoleCatalogService } from "./role-catalog.js";
import type { RoleStore } from "./role-store.js";
import { handleCredentialImports } from "./credential-imports.js";
import type { HostExtensionManager } from "./host-extension-manager.js";
import { handleHostExtensionRequest } from "./host-extension-requests.js";
import { errorMessage, rpcEnvelope, rpcError, type HostRequestOrigin } from "./desktop-rpc.js";
import { listedHarnessAccounts, listHarnessAccountSources } from "./harness-accounts.js";
import type { HarnessDisplaySettingsStore } from "./harness-display-settings.js";
import { handleHarnessInstallation, HarnessInstallationError } from "./harness-installation.js";
import { HarnessInstallationTasks } from "./harness-installation-tasks.js";
import type { HarnessProbeCache } from "./harness-probe-cache.js";
import {
  CodexEngineError,
  CodexInstallationTasks,
  type CodexEngineController,
} from "./codex-engine.js";
import {
  handleModelPriceOverridesRequest,
  isModelPriceOverridesMethod,
  ModelPriceOverridesError,
} from "./model-price-overrides-file.js";
import { defaultModelPriceDirectory, type ModelPriceCatalog } from "./model-prices.js";
import { isSessionImportRequest } from "./session-import-requests.js";
import {
  handleReleaseAnnouncementRequest,
  type HostReleaseAnnouncement,
} from "./release-announcement.js";
import { handleProductTelemetryRequest, type HostProductTelemetry } from "./product-telemetry.js";
import { AnnualReportService } from "./annual-report.js";
import { HostAnnualReportPrompt, handleAnnualReportPromptRequest } from "./annual-report-prompt.js";
import type { UsageStatistics } from "./usage-statistics.js";
import { handleWebConnectDevicesRequest } from "./web-connect-devices.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  cleanManagedWorktrees,
  cleanStorageCache,
  getStorageSummary,
  getWorktreeStorageSettings,
  listManagedWorktrees,
  openStorageFolder,
  setWorktreeStorageSettings,
} from "./worktree-storage.js";

async function readRunningSharedHostBuildDirs(
  environment: NodeJS.ProcessEnv,
): Promise<readonly string[]> {
  const dataDir = codexhostDataDirectory(environment);
  let record: unknown;
  try {
    record = JSON.parse(await readFile(path.join(dataDir, "shared-host-ready.json"), "utf8"));
  } catch {
    return [];
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return [];
  const { pid, runtime } = record as { pid?: unknown; runtime?: unknown };
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return [];
  if (typeof runtime !== "string" || runtime.length === 0) return [];
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return [];
  }
  return [runtime];
}

/** The Host state and handlers that Host-level Desktop control requests act on. */
export interface DesktopControlRequestHost {
  writeJson(value: JsonValue): Promise<void>;
  /** Detaches `run` so it answers `request`, keeping the Host's failure fallback. */
  dispatchReply(request: JsonRpcRequest, run: () => Promise<void>, threadId?: string): void;
  waitForPlugins(): Promise<void>;
  diagnose(error: unknown): void;
  readonly environment: NodeJS.ProcessEnv;
  readonly hostExtensions: HostExtensionManager | undefined;
  readonly preferences: HarnessPreferencesStore;
  sessionCatalog?(threadId: string, harnessId: string): HarnessModelCatalog | undefined;
  inspectCodexModels(): Promise<HarnessModelCatalog | undefined>;
  readonly displaySettings: HarnessDisplaySettingsStore;
  readonly launchSettings: HarnessLaunchSettingsStore;
  readonly enablement: HarnessEnablement;
  readonly modelPrices: ModelPriceCatalog;
  readonly usageStatistics: UsageStatistics | undefined;
  readonly annualReport?: AnnualReportService | undefined;
  readonly externalAdapters: ReadonlyMap<ExternalHarnessId, HarnessAdapter>;
  readonly probeCache?: HarnessProbeCache;
  readonly invalidateAvailability?: (harnessId: string) => void;
  readonly codexAuth?: CodexAuthCapability;
  readonly codexEngine?: CodexEngineController;
  pluginDescriptors(): readonly HarnessPluginDescriptor[];
  listLoadedSessions(): LoadedSession[];
  listActiveWorktreePaths?(): Promise<readonly string[]> | readonly string[];
  listKnownRepoPaths?(): Promise<readonly string[]> | readonly string[];
  applyHarnessPreferences(snapshot: HarnessPreferenceSnapshot): void;
  attachUsageStatistics(): void;
  inspectHarnessAccount(
    adapter: HarnessAdapter,
    refresh?: boolean,
    allowCredentialRefresh?: boolean,
  ): Promise<HarnessAccountInspectResult>;
  notifyHarnessAuthChanged(
    harnessId: string,
    options?: { readonly recycleSessions?: boolean },
  ): void;
  notifyCodexAuthChanged?(options: { readonly liveChanged: boolean }): void;
  prepareHarnessAuthMutation?(
    harnessId: string,
  ): Promise<{ readonly interruptedTurnCount: number; readonly releasedSessionCount: number }>;
  recycleSessions(params: SessionsRecycleParams): Promise<SessionsRecycleResult>;
  readonly releaseAnnouncement: HostReleaseAnnouncement | undefined;
  readonly productTelemetry: HostProductTelemetry | undefined;
  roles: RoleStore;
  roleCatalog?: RoleCatalogService;
  notifyRolesChanged?: () => void;
  handleGroupRequest(request: JsonRpcRequest, origin?: HostRequestOrigin): Promise<void>;
  handleScheduleRequest(request: JsonRpcRequest): Promise<void>;
  handleUiCardsRequest(request: JsonRpcRequest): Promise<void>;
  handleUpdateRequest(request: JsonRpcRequest): Promise<void>;
  handleConsoleOpen(request: JsonRpcRequest): Promise<void>;
  handleWebOpen(request: JsonRpcRequest): Promise<void>;
  handleDesktopShellOpen(request: JsonRpcRequest): Promise<void>;
  handleCodexAccountRequest(request: JsonRpcRequest): Promise<void>;
  inspectHarness(request: JsonRpcRequest): Promise<void>;
  openHarnessWebUi(request: JsonRpcRequest): Promise<void>;
  handleSessionImport(request: JsonRpcRequest): Promise<void>;
}

const AUTH_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/giu,
  /\b(?:sk|xai|ghp|gho|ghu|ghs|ghr|AIza|ya29)[-_A-Za-z0-9]{8,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  /([?&](?:code|token|access_token|refresh_token|api_key|secret|password|key)=)[^&\s]+/giu,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|token)\s*[:=]\s*["']?)[^\s"',;]+/giu,
];

function sanitizeAuthErrorMessage(error: unknown, params: HarnessAuthParams): string {
  const raw = error instanceof Error ? error.message : "";
  if (!raw.trim()) return "Harness authentication operation failed";
  let sanitized = raw.replace(/[\r\n\t]+/gu, " ").trim();
  const submittedSecrets =
    params.action === "loginStart"
      ? Object.values(params.secrets ?? {})
      : params.action === "loginSubmit"
        ? [params.input]
        : [];
  for (const secret of submittedSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 3) {
      sanitized = sanitized.split(trimmed).join("[redacted]");
    }
  }
  for (const pattern of AUTH_SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match, prefix?: string) =>
      typeof prefix === "string" ? `${prefix}[redacted]` : "[redacted]",
    );
  }
  sanitized = sanitized.slice(0, 512).trim();
  return sanitized || "Harness authentication operation failed";
}

function inferFallbackCodexAuthOutcome(
  params: HarnessAuthParams,
  result: HarnessAuthStatus,
): { readonly authChanged: boolean; readonly liveChanged: boolean } {
  if (params.action === "switchAccount") {
    return { authChanged: true, liveChanged: true };
  }
  if (params.action === "logout") {
    return { authChanged: true, liveChanged: !params.accountId || !result.authenticated };
  }
  if (params.action === "loginStart") {
    const instantCompleted = !result.activeLogin || result.activeLogin.state === "succeeded";
    const isPureStandby =
      params.addAsNewSlot === true && result.authenticated && result.accounts.length > 1;
    return { authChanged: instantCompleted, liveChanged: instantCompleted && !isPureStandby };
  }
  if (params.action === "loginStatus" || params.action === "loginSubmit") {
    const completed = result.activeLogin?.state === "succeeded";
    return { authChanged: completed, liveChanged: completed };
  }
  return { authChanged: false, liveChanged: false };
}

function shouldPrepareAuthSessionInterrupt(
  status: HarnessAuthStatus,
  params: HarnessAuthParams,
): boolean {
  if (status.mode === "coexistence" || status.mode === "external-app") {
    return false;
  }
  if (params.action === "switchAccount") {
    const target = status.accounts.find((account) => account.id === params.accountId);
    if (!target || target.active || status.activeAccountId === params.accountId) {
      return false;
    }
    return target.switchable !== false;
  }
  if (params.action === "logout") {
    if (!status.authenticated) return false;
    if (!params.accountId) return true;
    const target = status.accounts.find((account) => account.id === params.accountId);
    return Boolean(target?.active || status.activeAccountId === params.accountId);
  }
  if (params.action === "loginStart") {
    return status.authenticated && params.addAsNewSlot !== true;
  }
  return false;
}

/**
 * Host-level Desktop requests that are not about one Thread: Harness preferences, display and
 * launch settings, accounts, installation, plugin list, usage statistics, updates and announcements.
 */
export class DesktopControlRequests {
  readonly #host: DesktopControlRequestHost;
  #annualReportPrompt: HostAnnualReportPrompt | undefined;
  readonly #migrationCatalogs = new WeakMap<
    HarnessAdapter,
    { catalog: HarnessModelCatalog; until: number }
  >();
  readonly #installationTasks = new HarnessInstallationTasks();
  readonly #codexInstallationTasks = new CodexInstallationTasks();
  readonly #authAuthenticated = new Map<string, boolean>();
  readonly #authActiveAccountId = new Map<string, string | undefined>();
  readonly #authMutationQueues = new Map<string, Promise<void>>();

  #serializeAuthMutation<T>(harnessId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#authMutationQueues.get(harnessId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#authMutationQueues.set(harnessId, settled);
    void settled.finally(() => {
      if (this.#authMutationQueues.get(harnessId) === settled) {
        this.#authMutationQueues.delete(harnessId);
      }
    });
    return run;
  }

  constructor(host: DesktopControlRequestHost) {
    this.#host = host;
  }

  #getAnnualReportPrompt(): HostAnnualReportPrompt {
    this.#annualReportPrompt ??= new HostAnnualReportPrompt(this.#host.environment);
    return this.#annualReportPrompt;
  }

  /** Returns false when `request` is not a control request, leaving it to Thread routing. */
  async handle(
    request: JsonRpcRequest,
    origin?: HostRequestOrigin,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (isGroupMethod(request.method)) {
      this.#host.dispatchReply(request, () => this.#host.handleGroupRequest(request, origin));
      return true;
    }
    if (isScheduleMethod(request.method)) {
      this.#host.dispatchReply(request, () => this.#host.handleScheduleRequest(request));
      return true;
    }
    if (isUiCardsMethod(request.method)) {
      this.#host.dispatchReply(request, () => this.#host.handleUiCardsRequest(request));
      return true;
    }
    if (isRoleMethod(request.method)) {
      this.#host.dispatchReply(request, async () => {
        await this.#host.writeJson(
          await handleRoleRequest(
            request,
            this.#host.roles,
            this.#host.roleCatalog,
            this.#host.notifyRolesChanged,
          ),
        );
      });
      return true;
    }
    const method = request.method;
    if (method === GITHUB_STAR_STATUS_METHOD || method === GITHUB_STAR_ADD_METHOD) {
      this.#host.dispatchReply(request, async () => {
        if (
          !githubStarParamsSchema.safeParse(request.params === undefined ? {} : request.params)
            .success
        ) {
          await this.#host.writeJson(rpcError(request, -32602, "GitHub Star params must be empty"));
          return;
        }
        const remoteManaged = this.#host.environment.CODEXHOST_REMOTE_SSH_MANAGED === "1";
        const result = remoteManaged
          ? { ghAvailable: false, starred: false }
          : await (method === GITHUB_STAR_ADD_METHOD ? githubStar.star() : githubStar.status());
        if (!remoteManaged && result.starred) {
          const dataDir =
            this.#host.hostExtensions?.dataDir ?? codexhostDataDirectory(this.#host.environment);
          await githubStarPrompt.markStarred(dataDir).catch(() => undefined);
        }
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (method === GITHUB_STAR_PROMPT_GET_METHOD || method === GITHUB_STAR_PROMPT_ACTION_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const input = request.params === undefined ? {} : request.params;
        const parsed =
          method === GITHUB_STAR_PROMPT_ACTION_METHOD
            ? githubStarPromptActionParamsSchema.safeParse(input)
            : githubStarParamsSchema.safeParse(input);
        if (!parsed.success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid GitHub Star prompt params"),
          );
          return;
        }
        const remoteManaged = this.#host.environment.CODEXHOST_REMOTE_SSH_MANAGED === "1";
        const dataDir =
          this.#host.hostExtensions?.dataDir ?? codexhostDataDirectory(this.#host.environment);
        const result = remoteManaged
          ? { ghAvailable: false, starred: false, showCard: false }
          : "action" in parsed.data
            ? await githubStarPrompt.applyAction(dataDir, parsed.data.action)
            : await githubStarPrompt.state(dataDir);
        if (!remoteManaged && "action" in parsed.data) {
          const telemetry = this.#host.productTelemetry;
          if (parsed.data.action === "shown") {
            telemetry?.recordStarPromptEvent("shown");
          } else if (parsed.data.action === "starred") {
            telemetry?.recordStarPromptEvent("clicked");
            telemetry?.recordStarPromptEvent("starred-gh");
          } else if (parsed.data.action === "opened") {
            telemetry?.recordStarPromptEvent("clicked");
            telemetry?.recordStarPromptEvent("opened-browser");
          } else if (parsed.data.action === "dismiss") {
            telemetry?.recordStarPromptEvent("dismissed");
          }
        }
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (method === EXTENSION_AUTO_STAR_GET_METHOD || method === EXTENSION_AUTO_STAR_SET_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const input = request.params === undefined ? {} : request.params;
        const parsed =
          method === EXTENSION_AUTO_STAR_SET_METHOD
            ? extensionAutoStarSetParamsSchema.safeParse(input)
            : extensionAutoStarGetParamsSchema.safeParse(input);
        if (!parsed.success) {
          await this.#host.writeJson(rpcError(request, -32602, "Invalid extension Star params"));
          return;
        }
        const manager = this.#host.hostExtensions;
        const allowGitHubStar = this.#host.environment.CODEXHOST_REMOTE_SSH_MANAGED !== "1";
        const result =
          !manager || !allowGitHubStar
            ? { ghAvailable: false, enabled: null }
            : "enabled" in parsed.data
              ? await extensionGitHubStars.set(manager.dataDir, parsed.data.enabled)
              : await extensionGitHubStars.state(manager.dataDir, parsed.data.repository);
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (
      method === EXTENSION_STAR_BACKFILL_GET_METHOD ||
      method === EXTENSION_STAR_BACKFILL_SET_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        const input = request.params === undefined ? {} : request.params;
        const parsed =
          method === EXTENSION_STAR_BACKFILL_SET_METHOD
            ? extensionStarBackfillSetParamsSchema.safeParse(input)
            : extensionStarBackfillGetParamsSchema.safeParse(input);
        if (!parsed.success) {
          await this.#host.writeJson(rpcError(request, -32602, "Invalid extension Star params"));
          return;
        }
        const manager = this.#host.hostExtensions;
        const allowGitHubStar = this.#host.environment.CODEXHOST_REMOTE_SSH_MANAGED !== "1";
        const result =
          "action" in parsed.data
            ? !manager || !allowGitHubStar
              ? { status: "failed", starred: 0 }
              : await extensionGitHubStars.backfill(manager.dataDir, parsed.data.action)
            : !manager || !allowGitHubStar
              ? { show: false, count: 0 }
              : await extensionGitHubStars.backfillState(manager.dataDir);
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (isHostExtensionManagementMethod(method)) {
      this.#host.dispatchReply(request, async () => {
        const reply = await handleHostExtensionRequest(
          this.#host.hostExtensions,
          method,
          request.params,
          { allowGitHubStar: this.#host.environment.CODEXHOST_REMOTE_SSH_MANAGED !== "1" },
        );
        await this.#host.writeJson(rpcEnvelope(request, reply));
      });
      return true;
    }
    if (request.method === HARNESS_NORMALIZE_SELECTION_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const parsed = harnessNormalizeSelectionParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          await this.#host.writeJson(rpcError(request, -32602, "Invalid Harness selection"));
          return;
        }
        const { harnessId, threadId, cwd, ...saved } = parsed.data;
        await this.#host.waitForPlugins();
        const adapter = this.#host.externalAdapters.get(harnessId as ExternalHarnessId);
        const selection = await normalizeAdapterSelection(
          adapter,
          saved,
          cwd,
          threadId ? this.#host.sessionCatalog?.(threadId, harnessId) : undefined,
        );
        await this.#host.writeJson(
          rpcEnvelope(request, {
            result: jsonValueSchema.parse({
              ...(selection.model ? { model: selection.model } : {}),
              ...(selection.thinkingOptionId
                ? { thinkingOptionId: selection.thinkingOptionId }
                : {}),
            }),
          }),
        );
      });
      return true;
    }
    if (
      request.method === HARNESS_PREFERENCES_GET_METHOD ||
      request.method === HARNESS_PREFERENCES_PATCH_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        try {
          const migrateModels = storedPreferenceModelMigration({
            catalogs: this.#migrationCatalogs,
            adapters: this.#host.externalAdapters,
            loadAdapters: () => this.#host.waitForPlugins(),
            inspectCodex: () => this.#host.inspectCodexModels(),
          });
          const result =
            request.method === HARNESS_PREFERENCES_GET_METHOD
              ? await this.#host.preferences.get(
                  harnessPreferenceGetSchema.parse(request.params ?? {}).scope,
                  migrateModels,
                )
              : await this.#host.preferences.patch(
                  harnessPreferencePatchSchema.parse(request.params ?? {}),
                  migrateModels,
                );
          this.#host.applyHarnessPreferences(result);
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          await this.#host.writeJson(
            rpcError(
              request,
              error instanceof HarnessPreferenceConflict ? -32091 : -32602,
              errorMessage(error),
            ),
          );
        }
      });
      return true;
    }
    if (request.method === HARNESS_DISPLAY_CAPABILITIES_METHOD) {
      await this.#host.writeJson(
        rpcEnvelope(request, { result: { events: this.#host.displaySettings.eventsAvailable } }),
      );
      return true;
    }
    if (
      request.method === HARNESS_DISPLAY_GET_METHOD ||
      request.method === HARNESS_DISPLAY_SET_METHOD
    ) {
      const parsed = (
        request.method === HARNESS_DISPLAY_SET_METHOD
          ? harnessDisplaySetSchema
          : harnessDisplayGetSchema
      ).safeParse(request.params ?? {});
      if (!parsed.success) {
        await this.#host.writeJson(rpcError(request, -32602, "Invalid Harness display settings"));
        return true;
      }
      try {
        const store = this.#host.displaySettings;
        const result =
          request.method === HARNESS_DISPLAY_SET_METHOD
            ? await store.set(harnessDisplaySetSchema.parse(parsed.data))
            : await store.get();
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      } catch {
        await this.#host.writeJson(
          rpcError(request, -32000, "Could not save or read Harness display settings"),
        );
      }
      return true;
    }
    if (
      request.method === PROJECTLESS_WORKSPACE_GET_METHOD ||
      request.method === PROJECTLESS_WORKSPACE_SET_METHOD
    ) {
      const parsed =
        request.method === PROJECTLESS_WORKSPACE_SET_METHOD
          ? projectlessWorkspaceSetSchema.safeParse(request.params ?? {})
          : projectlessWorkspaceGetSchema.safeParse(request.params ?? {});
      if (!parsed.success) {
        await this.#host.writeJson(
          rpcError(request, -32602, "Invalid projectless workspace settings"),
        );
        return true;
      }
      try {
        const store = new ProjectlessWorkspaceSettingsStore(this.#host.environment);
        const result =
          request.method === PROJECTLESS_WORKSPACE_SET_METHOD
            ? await store.set(projectlessWorkspaceSetSchema.parse(parsed.data).root)
            : await store.get();
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      } catch (error) {
        await this.#host.writeJson(rpcError(request, -32000, errorMessage(error)));
      }
      return true;
    }
    if (request.method === USAGE_STATISTICS_METHOD) {
      const parsed = usageStatisticsParamsSchema.safeParse(request.params ?? {});
      const statistics = this.#host.usageStatistics;
      if (!parsed.success || !statistics) {
        await this.#host.writeJson(
          parsed.success
            ? rpcError(request, -32000, "Usage statistics are unavailable on this Host")
            : rpcError(request, -32602, "Invalid usage statistics request"),
        );
        return true;
      }
      try {
        await this.#host.waitForPlugins();
        this.#host.attachUsageStatistics();
        const result = await statistics.get(parsed.data);
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      } catch (error) {
        this.#host.diagnose(error);
        await this.#host.writeJson(rpcError(request, -32000, errorMessage(error)));
      }
      return true;
    }
    if (request.method === ANNUAL_REPORT_METHOD) {
      const parsed = annualReportParamsSchema.safeParse(request.params ?? {});
      const statistics = this.#host.usageStatistics;
      const service =
        this.#host.annualReport ??
        (statistics
          ? new AnnualReportService({
              usageStatistics: statistics,
              dataDirectory: defaultModelPriceDirectory(this.#host.environment),
              diagnose: (message) => this.#host.diagnose(message),
            })
          : undefined);
      if (!parsed.success || !service) {
        await this.#host.writeJson(
          parsed.success
            ? rpcError(request, -32000, "Annual report is unavailable on this Host")
            : rpcError(request, -32602, "Invalid annual report request"),
        );
        return true;
      }
      try {
        await this.#host.waitForPlugins();
        this.#host.attachUsageStatistics();
        const result = await service.get(parsed.data);
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      } catch (error) {
        this.#host.diagnose(error);
        await this.#host.writeJson(rpcError(request, -32000, errorMessage(error)));
      }
      return true;
    }
    if (
      request.method === ANNUAL_REPORT_PROMPT_GET_METHOD ||
      request.method === ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        const reply = await handleAnnualReportPromptRequest(
          this.#getAnnualReportPrompt(),
          request,
          async () => {
            const statistics = this.#host.usageStatistics;
            const service =
              this.#host.annualReport ??
              (statistics
                ? new AnnualReportService({
                    usageStatistics: statistics,
                    dataDirectory: defaultModelPriceDirectory(this.#host.environment),
                    diagnose: (message) => this.#host.diagnose(message),
                  })
                : undefined);
            if (!service) return undefined;
            await this.#host.waitForPlugins();
            this.#host.attachUsageStatistics();
            return service;
          },
        );
        await this.#host.writeJson(reply);
      });
      return true;
    }
    if (isModelPriceOverridesMethod(request.method)) {
      try {
        const result = await handleModelPriceOverridesRequest(
          this.#host.modelPrices,
          request.method,
          request.params,
        );
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      } catch (error) {
        if (!(error instanceof ModelPriceOverridesError)) this.#host.diagnose(error);
        await this.#host.writeJson(rpcError(request, -32000, errorMessage(error)));
      }
      return true;
    }
    if (request.method === LOADED_SESSIONS_METHOD) {
      await this.#host.writeJson(rpcEnvelope(request, { result: this.#host.listLoadedSessions() }));
      return true;
    }
    if (isStorageRpcMethod(request.method)) {
      this.#host.dispatchReply(request, async () => {
        const activeHostBuildDirs = await readRunningSharedHostBuildDirs(this.#host.environment);
        const storageOptions = {
          environment: this.#host.environment,
          ...(signal ? { signal } : {}),
          ...(activeHostBuildDirs.length > 0 ? { activeHostBuildDirs } : {}),
          ...(this.#host.listActiveWorktreePaths
            ? { activeWorktreePaths: () => this.#host.listActiveWorktreePaths!() }
            : {}),
          ...(this.#host.listKnownRepoPaths
            ? { knownRepoPaths: () => this.#host.listKnownRepoPaths!() }
            : {}),
        };
        try {
          let result: unknown;
          if (request.method === WORKTREE_STORAGE_SETTINGS_GET_METHOD) {
            const parsed = worktreeStorageSettingsGetParamsSchema.safeParse(request.params ?? {});
            if (!parsed.success) {
              await this.#host.writeJson(
                rpcError(request, -32602, "Invalid worktree storage settings get params"),
              );
              return;
            }
            result = await getWorktreeStorageSettings(this.#host.environment);
          } else if (request.method === WORKTREE_STORAGE_SETTINGS_SET_METHOD) {
            const parsed = worktreeStorageSettingsSetParamsSchema.safeParse(request.params);
            if (!parsed.success) {
              await this.#host.writeJson(
                rpcError(request, -32602, "Invalid worktree storage settings params"),
              );
              return;
            }
            result = await setWorktreeStorageSettings(parsed.data, storageOptions);
          } else if (request.method === WORKTREE_STORAGE_LIST_METHOD) {
            const parsed = worktreeStorageListParamsSchema.safeParse(request.params ?? {});
            if (!parsed.success) {
              await this.#host.writeJson(
                rpcError(request, -32602, "Invalid worktree storage list params"),
              );
              return;
            }
            result = await listManagedWorktrees(parsed.data, storageOptions);
          } else if (request.method === WORKTREE_STORAGE_CLEAN_METHOD) {
            const parsed = worktreeStorageCleanParamsSchema.safeParse(request.params);
            if (!parsed.success) {
              await this.#host.writeJson(
                rpcError(request, -32602, "Invalid worktree storage clean params"),
              );
              return;
            }
            result = await cleanManagedWorktrees(parsed.data, storageOptions);
          } else if (request.method === STORAGE_SUMMARY_METHOD) {
            const parsed = storageSummaryParamsSchema.safeParse(request.params ?? {});
            if (!parsed.success) {
              await this.#host.writeJson(
                rpcError(request, -32602, "Invalid storage summary params"),
              );
              return;
            }
            result = await getStorageSummary(parsed.data, storageOptions);
          } else if (request.method === STORAGE_CACHE_CLEAN_METHOD) {
            const parsed = storageCacheCleanParamsSchema.safeParse(request.params ?? {});
            if (!parsed.success) {
              await this.#host.writeJson(
                rpcError(request, -32602, "Invalid storage cache clean params"),
              );
              return;
            }
            result = await cleanStorageCache(parsed.data, storageOptions);
          } else if (request.method === STORAGE_OPEN_FOLDER_METHOD) {
            const parsed = storageOpenFolderParamsSchema.safeParse(request.params);
            if (!parsed.success) {
              await this.#host.writeJson(rpcError(request, -32602, "Invalid open folder params"));
              return;
            }
            result = await openStorageFolder(parsed.data, storageOptions);
          }
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          if (error instanceof DelegationControlError) {
            const code =
              error.code === "INVALID_ARGUMENT"
                ? -32602
                : error.code === "FORBIDDEN"
                  ? -32003
                  : error.code === "CONFLICT"
                    ? -32009
                    : -32000;
            await this.#host.writeJson(rpcError(request, code, error.message));
            return;
          }
          this.#host.diagnose(error);
          await this.#host.writeJson(rpcError(request, -32000, errorMessage(error)));
        }
      });
      return true;
    }
    if (request.method === SESSIONS_RECYCLE_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const params = sessionsRecycleParamsSchema.safeParse(request.params ?? {});
        if (!params.success) {
          await this.#host.writeJson(rpcError(request, -32602, "Invalid session recycle params"));
          return;
        }
        await this.#host.waitForPlugins();
        try {
          const result = sessionsRecycleResultSchema.parse(
            await this.#host.recycleSessions(params.data),
          );
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          await this.#host.writeJson(
            rpcError(
              request,
              error instanceof DelegationControlError && error.code === "HARNESS_NOT_FOUND"
                ? -32077
                : -32000,
              errorMessage(error),
            ),
          );
        }
      });
      return true;
    }
    if (request.method === IDLE_RELEASE_SETTINGS_METHOD) {
      const parsed = idleReleaseSettingsSchema.safeParse(request.params);
      if (!parsed.success) {
        await this.#host.writeJson(rpcError(request, -32602, "Invalid idle release settings"));
      } else {
        try {
          const saved = await this.#host.preferences.patch({
            scope: "external",
            operations: [{ kind: "idleRelease", value: parsed.data }],
          });
          this.#host.applyHarnessPreferences(saved);
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(parsed.data) }),
          );
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32000, errorMessage(error)));
        }
      }
      return true;
    }
    if (
      request.method === "codexhost/update/check" ||
      request.method === "codexhost/update/releases" ||
      request.method === "codexhost/update/start" ||
      request.method === "codexhost/update/status" ||
      request.method === "codexhost/update/restartWhenIdle" ||
      request.method === "codexhost/update/cancelRestartWhenIdle" ||
      request.method === "codexhost/update/preferences/get" ||
      request.method === "codexhost/update/preferences/set" ||
      request.method === "codexhost/update/recovery/get" ||
      request.method === "codexhost/update/recovery/dismiss"
    ) {
      this.#host.dispatchReply(request, () => this.#host.handleUpdateRequest(request));
      return true;
    }
    if (
      method === RELEASE_ANNOUNCEMENT_GET_METHOD ||
      method === RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        await this.#host.writeJson(
          await handleReleaseAnnouncementRequest(this.#host.releaseAnnouncement, request),
        );
      });
      return true;
    }
    if (method === PRODUCT_TELEMETRY_GET_METHOD || method === PRODUCT_TELEMETRY_SET_METHOD) {
      this.#host.dispatchReply(request, async () => {
        await this.#host.writeJson(
          await handleProductTelemetryRequest(this.#host.productTelemetry, request),
        );
      });
      return true;
    }
    if (request.method === WEB_OPEN_METHOD) {
      this.#host.dispatchReply(request, () => this.#host.handleWebOpen(request));
      return true;
    }
    if (request.method === WEB_CONNECT_DEVICES_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const reply = await handleWebConnectDevicesRequest(request.params, this.#host.environment);
        await this.#host.writeJson(rpcEnvelope(request, reply));
      });
      return true;
    }
    if (request.method === DESKTOP_SHELL_OPEN_METHOD) {
      this.#host.dispatchReply(request, () => this.#host.handleDesktopShellOpen(request));
      return true;
    }
    if (request.method === CONSOLE_OPEN_METHOD) {
      this.#host.dispatchReply(request, () => this.#host.handleConsoleOpen(request));
      return true;
    }
    if (
      request.method === "codexhost/account/usage/inspect" ||
      request.method === "codexhost/account/list" ||
      request.method === "codexhost/account/refresh" ||
      request.method === CODEX_RESET_CREDITS_CONSUME_METHOD
    ) {
      this.#host.dispatchReply(request, () => this.#host.handleCodexAccountRequest(request));
      return true;
    }
    if (request.method === CREDENTIAL_IMPORTS_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const parsed = credentialImportsParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid credential import request"),
          );
          return;
        }
        await this.#host.waitForPlugins();
        const mutationHarnessId =
          parsed.data.request.action !== "list" ? parsed.data.targetHarnessId : undefined;
        if (mutationHarnessId) this.#host.probeCache?.invalidate(mutationHarnessId);
        try {
          const result = await handleCredentialImports(
            parsed.data,
            this.#host.externalAdapters.values(),
            this.#host.environment,
          );
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch {
          // Credential/native SDK exceptions can include sensitive input. Never forward them.
          await this.#host.writeJson(
            rpcError(
              request,
              -32077,
              "Credential operation failed. Check the source login, choose an unused Provider name, and verify Pi configuration access.",
            ),
          );
        } finally {
          if (mutationHarnessId) this.#host.probeCache?.invalidate(mutationHarnessId);
        }
      });
      return true;
    }
    if (request.method === HARNESS_AUTH_METHOD) {
      this.#host.dispatchReply(request, async () => {
        const params = harnessAuthParamsSchema.safeParse(request.params);
        if (!params.success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid Harness authentication request"),
          );
          return;
        }
        const { harnessId } = params.data;
        if (harnessId === "codex") {
          const codexAuth = this.#host.codexAuth;
          if (!codexAuth) {
            await this.#host.writeJson(
              rpcError(request, -32078, "Harness in-app authentication is unavailable for 'codex'"),
            );
            return;
          }
          try {
            const isMutation =
              params.data.action === "switchAccount" ||
              params.data.action === "logout" ||
              params.data.action === "loginStart" ||
              params.data.action === "loginSubmit" ||
              params.data.action === "loginCancel";
            const executeCodexAuth = async (): Promise<void> => {
              const runCodexAuth = async (): Promise<HarnessAuthStatus> => {
                let result: HarnessAuthStatus;
                let authChanged: boolean;
                let liveChanged: boolean;
                if (codexAuth.handleWithOutcome) {
                  const outcome = await codexAuth.handleWithOutcome(params.data);
                  result = harnessAuthStatusSchema.parse(outcome.status);
                  authChanged = outcome.authChanged;
                  liveChanged = outcome.liveChanged;
                } else {
                  result = harnessAuthStatusSchema.parse(await codexAuth.handle(params.data));
                  const inferred = inferFallbackCodexAuthOutcome(params.data, result);
                  authChanged = inferred.authChanged;
                  liveChanged = inferred.liveChanged;
                }
                if (authChanged) {
                  this.#host.notifyCodexAuthChanged?.({ liveChanged });
                }
                return result;
              };
              let result: HarnessAuthStatus;
              if (params.data.action === "status" && this.#host.probeCache) {
                result = await this.#host.probeCache.authStatus(params.data, runCodexAuth);
              } else {
                this.#host.probeCache?.invalidateAuth(harnessId);
                try {
                  result = await runCodexAuth();
                } finally {
                  this.#host.probeCache?.invalidateAuth(harnessId);
                }
              }
              await this.#host.writeJson(
                rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
              );
            };
            if (isMutation) {
              await this.#serializeAuthMutation(harnessId, executeCodexAuth);
            } else {
              await executeCodexAuth();
            }
          } catch (error) {
            const errorCode =
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              (error as { code?: unknown }).code === HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE
                ? HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE
                : -32077;
            await this.#host.writeJson(
              rpcError(request, errorCode, sanitizeAuthErrorMessage(error, params.data)),
            );
          }
          return;
        }
        await this.#host.waitForPlugins();
        const adapter = this.#host.externalAdapters.get(harnessId);
        if (!adapter?.auth) {
          await this.#host.writeJson(
            rpcError(
              request,
              -32078,
              `Harness in-app authentication is unavailable for '${harnessId}'`,
            ),
          );
          return;
        }
        try {
          const isMutation =
            params.data.action === "switchAccount" ||
            params.data.action === "logout" ||
            params.data.action === "loginStart" ||
            params.data.action === "loginSubmit" ||
            params.data.action === "loginCancel";
          const executeAuth = async (): Promise<void> => {
            if (params.data.action === "status" && this.#host.probeCache) {
              const statusParams = params.data;
              const result = await this.#host.probeCache.authStatus(statusParams, async () => {
                const activeInstallation = this.#installationTasks.activeAction(harnessId);
                const handled = await adapter.auth!.handle(statusParams);
                return harnessAuthStatusSchema.parse({
                  ...handled,
                  ...(activeInstallation ? { activeInstallation } : {}),
                });
              });
              this.#authAuthenticated.set(harnessId, result.authenticated);
              this.#authActiveAccountId.set(harnessId, result.activeAccountId);
              await this.#host.writeJson(
                rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
              );
              return;
            }
            this.#host.probeCache?.invalidateAuth(harnessId);
            try {
              const activeInstallation = this.#installationTasks.activeAction(harnessId);
              const mayInterruptSessions =
                params.data.action === "switchAccount" ||
                params.data.action === "logout" ||
                params.data.action === "loginStart";
              let prepared:
                | { readonly interruptedTurnCount: number; readonly releasedSessionCount: number }
                | undefined;
              if (mayInterruptSessions && this.#host.prepareHarnessAuthMutation) {
                const currentStatus = harnessAuthStatusSchema.parse(
                  await adapter.auth!.handle({ harnessId, action: "status" }),
                );
                const defaultInterrupt = shouldPrepareAuthSessionInterrupt(
                  currentStatus,
                  params.data,
                );
                const canRunPreflight =
                  currentStatus.mode !== "coexistence" &&
                  currentStatus.mode !== "external-app" &&
                  (defaultInterrupt || params.data.action === "loginStart");
                if (canRunPreflight) {
                  const preflight = await adapter.auth!.preflightMutation?.(params.data);
                  const shouldInterrupt = preflight?.mutatesLiveCredential ?? defaultInterrupt;
                  if (shouldInterrupt) {
                    prepared = await this.#host.prepareHarnessAuthMutation(harnessId);
                  }
                }
              }
              const handled = await adapter.auth!.handle(params.data);
              const interruptedTurnCount =
                (prepared?.interruptedTurnCount ?? 0) + (handled.interruptedTurnCount ?? 0);
              const result = harnessAuthStatusSchema.parse({
                ...handled,
                ...(activeInstallation ? { activeInstallation } : {}),
                ...(interruptedTurnCount > 0 ? { interruptedTurnCount } : {}),
              });
              const previousAuthenticated = this.#authAuthenticated.get(harnessId);
              const previousActiveAccountId = this.#authActiveAccountId.get(harnessId);
              this.#authAuthenticated.set(harnessId, result.authenticated);
              this.#authActiveAccountId.set(harnessId, result.activeAccountId);
              const authChanged =
                params.data.action === "switchAccount" ||
                params.data.action === "logout" ||
                ((params.data.action === "loginStart" || params.data.action === "loginSubmit") &&
                  (!result.activeLogin || result.activeLogin.state === "succeeded")) ||
                (params.data.action === "loginStatus" &&
                  (result.activeLogin?.state === "succeeded" ||
                    (previousAuthenticated !== undefined &&
                      previousAuthenticated !== result.authenticated) ||
                    (!result.activeLogin &&
                      result.authenticated &&
                      previousAuthenticated !== true)));
              if (authChanged) {
                const isPureStandbyAddition =
                  (params.data.action === "loginStart" ||
                    params.data.action === "loginSubmit" ||
                    params.data.action === "loginStatus") &&
                  previousAuthenticated === true &&
                  result.authenticated &&
                  previousActiveAccountId !== undefined &&
                  previousActiveAccountId === result.activeAccountId;
                this.#host.notifyHarnessAuthChanged(harnessId, {
                  recycleSessions: !isPureStandbyAddition,
                });
              }
              await this.#host.writeJson(
                rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
              );
            } finally {
              this.#host.probeCache?.invalidateAuth(harnessId);
            }
          };
          if (isMutation) {
            await this.#serializeAuthMutation(harnessId, executeAuth);
          } else {
            await executeAuth();
          }
        } catch (error) {
          const errorCode =
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: unknown }).code === HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE
              ? HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE
              : -32077;
          await this.#host.writeJson(
            rpcError(request, errorCode, sanitizeAuthErrorMessage(error, params.data)),
          );
        }
      });
      return true;
    }
    if (request.method === "codexhost/harness/accounts/sources") {
      this.#host.dispatchReply(request, async () => {
        if (!harnessAccountSourceListParamsSchema.safeParse(request.params).success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid Harness account source list params"),
          );
          return;
        }
        await this.#host.waitForPlugins();
        const result = listHarnessAccountSources(
          this.#host.externalAdapters.values(),
          this.#host.pluginDescriptors(),
        );
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (request.method === "codexhost/harness/accounts/inspect") {
      this.#host.dispatchReply(request, async () => {
        const params = harnessAccountInspectParamsSchema.safeParse(request.params);
        if (!params.success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid Harness account inspection params"),
          );
          return;
        }
        await this.#host.waitForPlugins();
        const adapter = this.#host.externalAdapters.get(params.data.harnessId);
        if (!adapter) {
          await this.#host.writeJson(
            rpcError(request, -32077, `Harness '${params.data.harnessId}' is unavailable`),
          );
          return;
        }
        const result = harnessAccountInspectResultSchema.parse(
          await this.#host.inspectHarnessAccount(
            adapter,
            params.data.refresh === true,
            params.data.allowCredentialRefresh,
          ),
        );
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (request.method === "codexhost/harness/accounts/list") {
      this.#host.dispatchReply(request, async () => {
        const params = harnessAccountListParamsSchema.safeParse(request.params);
        if (!params.success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid Harness account list params"),
          );
          return;
        }
        await this.#host.waitForPlugins();
        const inspections = await Promise.all(
          [...this.#host.externalAdapters.values()].map((adapter) =>
            this.#host.inspectHarnessAccount(
              adapter,
              params.data.refresh === true,
              params.data.allowCredentialRefresh,
            ),
          ),
        );
        const result = harnessAccountListResultSchema.parse({
          accounts: inspections.flatMap((inspection) => listedHarnessAccounts(inspection)),
        });
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (request.method === "codexhost/harness/inspect") {
      this.#host.dispatchReply(request, () => this.#host.inspectHarness(request));
      return true;
    }
    if (request.method === CODEX_STATUS_METHOD) {
      this.#host.dispatchReply(request, async () => {
        if (!this.#host.codexEngine) {
          await this.#host.writeJson(
            rpcError(request, -32078, "Codex status is unavailable on this Host"),
          );
          return;
        }
        try {
          const result = await this.#host.codexEngine.status(request.params);
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          await this.#host.writeJson(
            rpcError(
              request,
              error instanceof CodexEngineError ? error.code : -32077,
              error instanceof CodexEngineError ? error.message : "Codex status check failed",
            ),
          );
        }
      });
      return true;
    }
    if (
      request.method === CODEX_INSTALLATION_METHOD ||
      request.method === CODEX_INSTALLATION_START_METHOD ||
      request.method === CODEX_INSTALLATION_STATUS_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        if (!this.#host.codexEngine) {
          await this.#host.writeJson(
            rpcError(request, -32078, "Codex version management is unavailable on this Host"),
          );
          return;
        }
        try {
          const requestedAction =
            typeof request.params === "object" &&
            request.params !== null &&
            "action" in request.params
              ? (request.params as { action?: unknown }).action
              : undefined;
          const isMutation =
            request.method !== CODEX_INSTALLATION_STATUS_METHOD &&
            (requestedAction === "install" || requestedAction === "update");
          if (isMutation) this.#host.probeCache?.invalidate("codex");
          const result =
            request.method === CODEX_INSTALLATION_START_METHOD
              ? this.#codexInstallationTasks.start(
                  request.params,
                  this.#host.codexEngine,
                  (action) => {
                    if (action !== "check") this.#host.probeCache?.invalidate("codex");
                  },
                )
              : request.method === CODEX_INSTALLATION_STATUS_METHOD
                ? this.#codexInstallationTasks.status(request.params)
                : await this.#host.codexEngine.installation(request.params).finally(() => {
                    if (isMutation) this.#host.probeCache?.invalidate("codex");
                  });
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          await this.#host.writeJson(
            rpcError(
              request,
              error instanceof CodexEngineError ? error.code : -32077,
              error instanceof CodexEngineError
                ? error.message
                : "Codex installation management failed",
            ),
          );
        }
      });
      return true;
    }
    if (
      request.method === HARNESS_INSTALLATION_METHOD ||
      request.method === HARNESS_INSTALLATION_START_METHOD ||
      request.method === HARNESS_INSTALLATION_STATUS_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        try {
          if (request.method !== HARNESS_INSTALLATION_STATUS_METHOD)
            await this.#host.waitForPlugins();
          const reqRecord =
            typeof request.params === "object" && request.params !== null
              ? (request.params as { harnessId?: unknown; action?: unknown })
              : undefined;
          const mutationHarnessId =
            request.method !== HARNESS_INSTALLATION_STATUS_METHOD &&
            typeof reqRecord?.harnessId === "string" &&
            (reqRecord.action === "install" || reqRecord.action === "update")
              ? reqRecord.harnessId
              : undefined;
          if (mutationHarnessId) this.#host.probeCache?.invalidate(mutationHarnessId);
          const result =
            request.method === HARNESS_INSTALLATION_START_METHOD
              ? this.#installationTasks.start(
                  request.params,
                  this.#host.externalAdapters,
                  (harnessId, action) => {
                    if (action !== "check") this.#host.probeCache?.invalidate(harnessId);
                  },
                )
              : request.method === HARNESS_INSTALLATION_STATUS_METHOD
                ? this.#installationTasks.status(request.params)
                : await handleHarnessInstallation(
                    request.params,
                    this.#host.externalAdapters,
                  ).finally(() => {
                    if (mutationHarnessId) this.#host.probeCache?.invalidate(mutationHarnessId);
                  });
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          await this.#host.writeJson(
            rpcError(
              request,
              error instanceof HarnessInstallationError ? error.code : -32077,
              error instanceof HarnessInstallationError
                ? error.message
                : "Harness version management failed",
            ),
          );
        }
      });
      return true;
    }
    if (request.method === "codexhost/harness/web-ui/open") {
      this.#host.dispatchReply(request, () => this.#host.openHarnessWebUi(request));
      return true;
    }
    if (
      request.method === HARNESS_LAUNCH_SETTINGS_GET_METHOD ||
      request.method === HARNESS_LAUNCH_SETTINGS_SET_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        const schema =
          request.method === HARNESS_LAUNCH_SETTINGS_SET_METHOD
            ? harnessLaunchSettingsSetSchema
            : harnessLaunchSettingsGetSchema;
        const params = schema.safeParse(request.params);
        if (!params.success) {
          await this.#host.writeJson(rpcError(request, -32602, "Invalid Harness launch settings"));
          return;
        }
        await this.#host.waitForPlugins();
        if (
          !this.#host
            .pluginDescriptors()
            .some((plugin) => plugin.id === params.data.harnessId && plugin.launchCommand)
        ) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Harness launch settings are unavailable"),
          );
          return;
        }
        try {
          const result =
            request.method === HARNESS_LAUNCH_SETTINGS_SET_METHOD
              ? await this.#host.launchSettings
                  .set(
                    params.data.harnessId,
                    harnessLaunchSettingsSetSchema.parse(request.params).path,
                  )
                  .then((saved) => {
                    this.#host.probeCache?.invalidate(params.data.harnessId);
                    this.#host.invalidateAvailability?.(params.data.harnessId);
                    return saved;
                  })
              : await this.#host.launchSettings.get(params.data.harnessId);
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch {
          await this.#host.writeJson(
            rpcError(
              request,
              -32602,
              "Could not read or save launch settings. Use an existing absolute installation directory on this Host, without arguments, and check configuration permissions.",
            ),
          );
        }
      });
      return true;
    }
    if (
      request.method === HARNESS_ENABLEMENT_GET_METHOD ||
      request.method === HARNESS_ENABLEMENT_SET_METHOD
    ) {
      this.#host.dispatchReply(request, async () => {
        try {
          let result;
          if (request.method === HARNESS_ENABLEMENT_GET_METHOD) {
            if (!harnessEnablementGetParamsSchema.safeParse(request.params ?? {}).success)
              throw new HarnessEnablementError(-32602, "Invalid Harness enablement request");
            result = await this.#host.enablement.get();
          } else {
            const parsed = harnessEnablementSetParamsSchema.safeParse(request.params);
            if (!parsed.success)
              throw new HarnessEnablementError(-32602, "Invalid Harness enablement request");
            await this.#host.waitForPlugins();
            result = await this.#host.enablement.set(parsed.data.harnessId, parsed.data.enabled);
          }
          await this.#host.writeJson(
            rpcEnvelope(request, { result: jsonValueSchema.parse(result) }),
          );
        } catch (error) {
          if (!(error instanceof HarnessEnablementError)) this.#host.diagnose(error);
          await this.#host.writeJson(
            rpcError(
              request,
              error instanceof HarnessEnablementError ? error.code : -32077,
              error instanceof HarnessEnablementError
                ? error.message
                : "Could not change Harness enablement",
            ),
          );
        }
      });
      return true;
    }
    if (request.method === "codexhost/harness/plugins/list") {
      this.#host.dispatchReply(request, async () => {
        if (!harnessPluginListParamsSchema.safeParse(request.params).success) {
          await this.#host.writeJson(
            rpcError(request, -32602, "Invalid Harness plugin list params"),
          );
          return;
        }
        await this.#host.waitForPlugins();
        const result = harnessPluginListResultSchema.parse({
          plugins: this.#host.pluginDescriptors(),
        });
        await this.#host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      });
      return true;
    }
    if (isSessionImportRequest(request.method)) {
      this.#host.dispatchReply(request, () => this.#host.handleSessionImport(request));
      return true;
    }
    return false;
  }
}
