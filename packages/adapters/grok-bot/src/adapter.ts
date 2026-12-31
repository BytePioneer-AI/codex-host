// SPDX-License-Identifier: LGPL-3.0-only

import os from "node:os";

import type {
  HarnessAdapter,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HarnessSessionImportCandidate,
  HarnessSessionImportCapability,
  HarnessSessionImportSource,
  InspectHarnessAccountInput,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  SessionImportScope,
  sessionImportCandidate,
  sessionImportTitle,
} from "@codexhost/harness-adapter/session-import";
import {
  harnessInspectionSchema,
  harnessModelRefSchema,
  nativeSessionRefSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
  type HarnessId,
} from "@codexhost/shared-contracts";

import { GROK_BOT_HARNESS_ID, GrokBotAuthManager, type GrokBotAuthOptions } from "./auth.js";
import { GROK_API_BASE } from "./checksum.js";
import { GrokConnectClient, extractGrokAgents } from "./connect-client.js";
import { GrokConnectError, isGrokAuthError, makeHarnessError, toHarnessError } from "./errors.js";
import type { SafeStoragePasswordReader } from "./local-desktop-auth.js";
import { GrokBotQuotaController } from "./quota.js";
import { GROK_BOT_SESSION_CAPABILITIES, GrokBotSession } from "./session.js";
import { GrokWatchManager } from "./watch-manager.js";

export interface GrokBotAdapterOptions {
  readonly authSlotsDir?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly loginBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly openLocalUrl?: ((url: string) => Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly timeZone?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly settleDelayMs?: number | undefined;
  readonly watchReconnectBaseMs?: number | undefined;
  readonly watchLifetimeLeadMs?: number | undefined;
  readonly desktopAppDataDir?: string | undefined;
  readonly readSafeStoragePassword?: SafeStoragePasswordReader | undefined;
  readonly quotaCooldownMs?: number | undefined;
  readonly authOptions?: Partial<GrokBotAuthOptions> | undefined;
}

const GROK_BOT_DEFAULT_MODEL_REF = harnessModelRefSchema.parse({ id: "grok-bot-default" });
const READY_INSPECTION: HarnessInspection = harnessInspectionSchema.parse({
  status: "ready",
  catalog: {
    models: [{ ref: GROK_BOT_DEFAULT_MODEL_REF, label: "Grok Bot" }],
    defaultModel: GROK_BOT_DEFAULT_MODEL_REF,
    thinkingOptions: [],
  },
  capabilities: GROK_BOT_SESSION_CAPABILITIES,
});

export class GrokBotAdapter implements HarnessAdapter {
  readonly harnessId: HarnessId = GROK_BOT_HARNESS_ID;
  readonly auth: GrokBotAuthManager;
  readonly sessionImport: HarnessSessionImportCapability;

  readonly #apiBaseUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeZone: string | undefined;
  readonly #pollIntervalMs: number | undefined;
  readonly #settleDelayMs: number | undefined;
  readonly #watchManager: GrokWatchManager;
  readonly #quotaController: GrokBotQuotaController;
  readonly #sessions = new Set<GrokBotSession>();
  readonly #importScope: SessionImportScope;

  #cachedReadyRevision: number | undefined;
  #closed = false;

  constructor(options: GrokBotAdapterOptions = {}) {
    this.#apiBaseUrl = (options.apiBaseUrl ?? GROK_API_BASE).replace(/\/+$/u, "");
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#timeZone = options.timeZone;
    this.#pollIntervalMs = options.pollIntervalMs;
    this.#settleDelayMs = options.settleDelayMs;

    this.auth = new GrokBotAuthManager({
      authSlotsDir: options.authSlotsDir,
      apiBaseUrl: this.#apiBaseUrl,
      loginBaseUrl: options.loginBaseUrl,
      fetchImpl: this.#fetchImpl,
      openLocalUrl: options.openLocalUrl,
      now: options.now,
      desktopAppDataDir: options.desktopAppDataDir,
      readSafeStoragePassword: options.readSafeStoragePassword,
      ...options.authOptions,
      onCredentialChanged: () => {
        this.#cachedReadyRevision = undefined;
        this.#quotaController.invalidate();
        this.#watchManager.resetForAccountChange();
        this.#notifySessionsAccountCreditsChanged();
      },
    });

    this.#quotaController = new GrokBotQuotaController({
      auth: this.auth,
      apiBaseUrl: this.#apiBaseUrl,
      fetchImpl: this.#fetchImpl,
      timeZone: this.#timeZone,
      now: options.now,
      cooldownMs: options.quotaCooldownMs,
      isClosed: () => this.#closed,
      onQuotaUpdated: async (slotId, snapshot, observedAt, changed) => {
        await this.auth
          .recordActiveSlotQuota(slotId, {
            credits: snapshot.credits,
            balance: snapshot.balance,
            plan: snapshot.plan,
            email: snapshot.email,
            observedAt,
          })
          .catch(() => undefined);
        if (changed) {
          this.#notifySessionsAccountCreditsChanged();
        }
      },
    });

    this.#watchManager = new GrokWatchManager({
      createClient: () => this.#createClient(),
      refreshAuth: async (rejectedToken) => {
        const refreshed = await this.auth.forceRefresh(rejectedToken);
        return Boolean(refreshed);
      },
      reconnectBaseMs: options.watchReconnectBaseMs,
      lifetimeLeadMs: options.watchLifetimeLeadMs,
    });

    this.#importScope = new SessionImportScope({
      closedMessage: "Grok Bot Adapter is closed",
      unavailableMessage: "Unable to list Grok Bot agents from cloud service",
      notFoundMessage: "Selected Grok Bot agent was not found on this account",
    });

    this.sessionImport = {
      listCandidates: () =>
        this.#importScope.read(async (signal) => this.#listBotCandidates(signal)),
      resolveCandidate: (nativeSessionId) =>
        this.#importScope.resolve(async (signal) =>
          this.#resolveBotCandidate(nativeSessionId, signal),
        ),
    };
  }

  get watchManager(): GrokWatchManager {
    return this.#watchManager;
  }

  #notifySessionsAccountCreditsChanged(): void {
    for (const session of this.#sessions) {
      session.notifyAccountCreditsChanged();
    }
  }

  inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    return this.#quotaController.inspectAccount(input);
  }

  accountCacheVersion(): string | null {
    return this.#quotaController.accountCacheVersion();
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#quotaController.credits();
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    return this.#quotaController.refreshCredits();
  }

  balance(): AccountBalanceSnapshot | null {
    return this.#quotaController.balance();
  }

  refreshBalance(): Promise<AccountBalanceSnapshot | null> {
    return this.#quotaController.refreshBalance();
  }

  async #createClient(): Promise<GrokConnectClient> {
    const credential = await this.auth.getValidCredential();
    if (!credential) {
      throw new GrokConnectError(401, "Grok Bot is not signed in", "not-connected");
    }
    return new GrokConnectClient({
      baseUrl: this.#apiBaseUrl,
      auth: {
        accessToken: credential.tokens.accessToken,
        teamId: credential.tokens.selectedTeamId,
        machineId: credential.machineId,
      },
      fetchImpl: this.#fetchImpl,
      timeZone: this.#timeZone,
    });
  }

  async #withAuthRetry<T>(operation: (client: GrokConnectClient) => Promise<T>): Promise<T> {
    const revision = this.auth.credentialRevision;
    const client = await this.#createClient();
    try {
      return await operation(client);
    } catch (error) {
      if (!isGrokAuthError(error)) throw error;
      const refreshed = await this.auth.forceRefresh(client.accessToken, revision);
      if (!refreshed) throw error;
      const retryClient = await this.#createClient();
      return operation(retryClient);
    }
  }

  async inspect(input?: InspectHarnessInput): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "unavailable",
        error: makeHarnessError("invalidState", "Grok Bot Adapter is closed"),
      };
    }

    const active = await this.auth.ensureActiveOrDiscoverLocalDesktop({
      credentialAccess: input?.credentialAccess,
    });
    if (!active) {
      const reason = this.auth.lastLocalDesktopDiscoveryFailure;
      if (reason === "keychainTimeout" || reason === "keychainDenied") {
        return {
          status: "unavailable",
          error: makeHarnessError(
            "authenticationRequired",
            "macOS Keychain authorization timed out or was denied. Click 'Always Allow' and retry, or use Browser PKCE login. (macOS 钥匙串授权超时或被拒绝，请点击“始终允许”后重试，或直接使用 Browser PKCE 登录)",
            { stage: "inspect" },
          ),
        };
      }
      return {
        status: "unavailable",
        error: makeHarnessError(
          "authenticationRequired",
          reason === "keychainDeferred"
            ? "Local Grok Bot Desktop credentials detected. Open Connections -> Grok Bot to sync from macOS Keychain or sign in with Browser PKCE."
            : "Sign in to Grok Bot via Connections (PKCE browser login, local desktop sync, or token/cookie/API key).",
          { stage: "inspect" },
        ),
      };
    }

    // `availability` probe only performs lightweight token presence/refresh check without starting Watch.
    if (input?.purpose === "availability") {
      return READY_INSPECTION;
    }

    if (!input?.refresh && this.#cachedReadyRevision === active.revision) {
      return READY_INSPECTION;
    }

    try {
      await this.#withAuthRetry((client) => client.listAgents({ includeTeamAgents: true }));
      this.#cachedReadyRevision = this.auth.credentialRevision;
      return READY_INSPECTION;
    } catch (error) {
      const mapped = toHarnessError(error, "inspect");
      return {
        status: mapped.code === "authenticationRequired" ? "unavailable" : "error",
        error: mapped,
      };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) {
      return {
        ok: false,
        error: makeHarnessError("invalidState", "Grok Bot Adapter is closed"),
      };
    }

    if (input.kind === "fork") {
      return {
        ok: false,
        error: makeHarnessError("unsupported", "Grok Bot does not support session fork"),
      };
    }

    if (input.kind === "rollbackLastTurn") {
      return {
        ok: false,
        error: makeHarnessError("unsupported", "Grok Bot does not support rolling back turns"),
      };
    }

    const active = await this.auth.ensureActiveOrDiscoverLocalDesktop();
    if (!active) {
      return {
        ok: false,
        error: makeHarnessError(
          "authenticationRequired",
          "Sign in to Grok Bot before opening a session",
          { stage: "open" },
        ),
      };
    }

    if (input.kind === "create") {
      if (input.executionPolicy === "unattended-full-access") {
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "Grok Bot cloud sandboxes do not support unattended-full-access execution",
          ),
        };
      }
      const unsupportedModel =
        input.model !== undefined && input.model.id !== GROK_BOT_DEFAULT_MODEL_REF.id;
      if (unsupportedModel || input.thinkingOptionId || input.permissionModeId) {
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "Grok Bot does not support custom model, thinking, or permission mode selection",
          ),
        };
      }

      const createRemoteBot = async (): Promise<string> => {
        const created = await this.#withAuthRetry((client) =>
          client.createAgent({ name: "Grok Bot" }),
        );
        const agentObj =
          created["agent"] && typeof created["agent"] === "object"
            ? (created["agent"] as Record<string, unknown>)
            : created;
        const botId = String(
          agentObj["agentId"] ??
            agentObj["agent_id"] ??
            agentObj["legacyAgentId"] ??
            agentObj["id"] ??
            "",
        ).trim();
        if (!botId) {
          throw new Error("CreateGrokBotAgent response did not include an agent ID");
        }
        return botId;
      };

      // Speculative prewarm defers remote bot creation until first `turn.start` to avoid orphan bots.
      let botId: string | undefined;
      if (!input.prewarm) {
        try {
          botId = await createRemoteBot();
        } catch (error) {
          return { ok: false, error: toHarnessError(error, "createAgent") };
        }
      }

      const session = new GrokBotSession({
        harnessId: this.harnessId,
        agentId: botId,
        isNewAgent: true,
        watchManager: this.#watchManager,
        getClient: () => this.#createClient(),
        ensureAgent: createRemoteBot,
        pollIntervalMs: this.#pollIntervalMs,
        settleDelayMs: this.#settleDelayMs,
        onTurnCompleted: () => this.#quotaController.schedulePassiveRefresh(),
        onClose: () => {
          this.#sessions.delete(session);
        },
      });
      this.#sessions.add(session);
      return { ok: true, value: session };
    }

    // `kind === "resume"`
    if (input.nativeRef.harnessId !== this.harnessId) {
      return {
        ok: false,
        error: makeHarnessError(
          "invalidRequest",
          `Native session ref belongs to '${input.nativeRef.harnessId}', not '${this.harnessId}'`,
        ),
      };
    }

    const botId = input.nativeRef.nativeSessionId.trim();
    if (!botId) {
      return {
        ok: false,
        error: makeHarnessError("invalidRequest", "Native session ID must not be empty"),
      };
    }

    const session = new GrokBotSession({
      harnessId: this.harnessId,
      agentId: botId,
      watchManager: this.#watchManager,
      getClient: () => this.#createClient(),
      ensureAgent: async () => botId,
      pollIntervalMs: this.#pollIntervalMs,
      settleDelayMs: this.#settleDelayMs,
      onTurnCompleted: () => this.#quotaController.schedulePassiveRefresh(),
      onClose: () => {
        this.#sessions.delete(session);
      },
    });
    this.#sessions.add(session);
    return { ok: true, value: session };
  }

  async #listBotCandidates(signal: AbortSignal): Promise<HarnessSessionImportCandidate[]> {
    const response = await this.#withAuthRetry((client) =>
      client.listAgents({ includeTeamAgents: true }, signal),
    );
    const agents = extractGrokAgents(response);
    const ordered = [
      ...agents.filter((agent) => agent.isPrimary),
      ...agents.filter((agent) => !agent.isPrimary),
    ];
    const fallbackCwd = os.homedir() || "/";
    const candidates: HarnessSessionImportCandidate[] = [];
    for (const agent of ordered) {
      const displayName =
        agent.isPrimary && !/^\[?Primary\]?\b/iu.test(agent.name)
          ? `[Primary] ${agent.name}`
          : agent.name;
      const candidate = sessionImportCandidate({
        nativeSessionId: agent.id,
        cwd: fallbackCwd,
        title: sessionImportTitle(displayName),
        updatedAt: agent.updatedAtMs ?? 0,
        running: agent.isRunning ?? null,
      });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  async #resolveBotCandidate(
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<HarnessSessionImportSource | null> {
    const candidates = await this.#listBotCandidates(signal);
    const found = candidates.find((candidate) => candidate.nativeSessionId === nativeSessionId);
    if (!found) return null;
    return {
      candidate: found,
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: this.harnessId,
        nativeSessionId: found.nativeSessionId,
        formatVersion: 1,
      }),
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#quotaController.close();
    await this.#importScope.close();
    const sessions = [...this.#sessions];
    this.#sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.close()));
    await this.#watchManager.stop();
    await this.auth.dispose();
  }
}
