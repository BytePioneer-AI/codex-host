// SPDX-License-Identifier: LGPL-3.0-or-later
// HarnessAdapter implementation for Meta Muse (muse.ai).

import os from "node:os";

import {
  type HarnessAdapter,
  type HarnessError,
  type HarnessInspection,
  type HarnessModelCatalog,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionImportCandidate,
  type HarnessSessionImportCapability,
  type HarnessSessionImportSource,
  type InspectHarnessAccountInput,
  type InspectHarnessInput,
  type OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  sessionImportCandidate,
  sessionImportTitle,
} from "@codexhost/harness-adapter/session-import";
import {
  harnessInspectionSchema,
  harnessModelRefSchema,
  nativeSessionRefSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
  type HarnessId,
} from "@codexhost/shared-contracts";

import { MUSE_APP_HARNESS_ID, MuseAuthCapability, type MuseBrowserLoginSession } from "./auth.js";
import { parseCloudSessionsList } from "./chat-projection.js";
import { DEFAULT_MUSE_ORIGIN, MuseControlPlane, type MuseFetch } from "./control-plane.js";
import { MuseRiskGuard, toHarnessError } from "./errors.js";
import { MuseNativeGateway, type MuseGatewayOptions } from "./gateway.js";
import type { LocalBrowserDiscoveryOptions } from "./local-browser-cookies.js";
import { MuseQuotaController, type MuseQuotaTimingOptions } from "./quota.js";
import { MUSE_SESSION_CAPABILITIES, MuseAppSession } from "./session.js";

const MUSE_DEFAULT_MODEL_REF = harnessModelRefSchema.parse({ id: "muse-default" });
const MUSE_MODEL_CATALOG: HarnessModelCatalog = {
  models: [{ ref: MUSE_DEFAULT_MODEL_REF, label: "Meta Muse" }],
  defaultModel: MUSE_DEFAULT_MODEL_REF,
  thinkingOptions: [],
};

export interface MuseAppAdapterOptions {
  readonly authSlotsDir?: string | undefined;
  readonly managedRemoteHost?: boolean | undefined;
  readonly platform?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly noiseUrl?: string | undefined;
  readonly fetch?: MuseFetch | undefined;
  readonly browserExecutable?: string | null | undefined;
  readonly launchBrowserSession?: ((url: string) => Promise<MuseBrowserLoginSession>) | undefined;
  readonly browserPollIntervalMs?: number | undefined;
  readonly browserLoginTimeoutMs?: number | undefined;
  readonly localBrowserDiscovery?: LocalBrowserDiscoveryOptions | false | undefined;
  readonly gatewayOptions?:
    | Partial<
        Pick<
          MuseGatewayOptions,
          | "handshakeTimeoutMs"
          | "heartbeatIntervalMs"
          | "heartbeatTimeoutMs"
          | "idleTimeoutMs"
          | "autoReconnect"
          | "random"
        >
      >
    | undefined;
  readonly cancelGraceMs?: number | undefined;
  readonly settleDelayMs?: number | undefined;
  readonly quotaOptions?: MuseQuotaTimingOptions | undefined;
  readonly now?: (() => Date) | undefined;
}

export class MuseAppAdapter implements HarnessAdapter {
  readonly harnessId: HarnessId = MUSE_APP_HARNESS_ID;
  readonly auth: MuseAuthCapability;
  readonly sessionImport: HarnessSessionImportCapability;

  readonly #controlPlane: MuseControlPlane;
  readonly #riskGuard: MuseRiskGuard;
  readonly #gateway: MuseNativeGateway;
  readonly #quota: MuseQuotaController;
  readonly #cancelGraceMs?: number | undefined;
  readonly #settleDelayMs?: number | undefined;
  readonly #openSessions = new Set<MuseAppSession>();

  #cachedInspection: { slotKey: string; result: HarnessInspection } | null = null;
  #closed = false;

  constructor(options: MuseAppAdapterOptions = {}) {
    this.#riskGuard = new MuseRiskGuard();
    this.#controlPlane = new MuseControlPlane({
      baseUrl: options.baseUrl ?? DEFAULT_MUSE_ORIGIN,
      fetch: options.fetch,
      riskGuard: this.#riskGuard,
      getCookieHeader: () => this.auth.getActiveCookieHeader(),
    });
    this.#gateway = new MuseNativeGateway({
      controlPlane: this.#controlPlane,
      noiseUrl: options.noiseUrl,
      origin: options.baseUrl ?? DEFAULT_MUSE_ORIGIN,
      ...options.gatewayOptions,
    });
    this.#cancelGraceMs = options.cancelGraceMs;
    this.#settleDelayMs = options.settleDelayMs;

    this.auth = new MuseAuthCapability({
      authSlotsDir: options.authSlotsDir,
      managedRemoteHost: options.managedRemoteHost,
      platform: options.platform,
      origin: options.baseUrl ?? DEFAULT_MUSE_ORIGIN,
      controlPlane: this.#controlPlane,
      browserExecutable: options.browserExecutable,
      launchBrowserSession: options.launchBrowserSession,
      browserPollIntervalMs: options.browserPollIntervalMs,
      browserLoginTimeoutMs: options.browserLoginTimeoutMs,
      localBrowserDiscovery: options.localBrowserDiscovery,
      now: options.now,
      onCredentialChanged: () => {
        this.#quota.invalidate();
      },
      onAuthChanged: async () => {
        this.#cachedInspection = null;
        await this.#resetTransportForAccountChange();
      },
    });

    this.#quota = new MuseQuotaController({
      origin: options.baseUrl ?? DEFAULT_MUSE_ORIGIN,
      fetch: options.fetch,
      riskGuard: this.#riskGuard,
      getActiveSlotSummary: () => this.auth.getActiveSlotSummary(),
      tryDiscoverPassiveCredential: () =>
        this.auth.tryDiscoverLocalBrowserCredential({ allowInteractiveKeychain: false }),
      recordActiveSlotCredits: (slotId, data) => this.auth.recordActiveSlotCredits(slotId, data),
      notifyCreditsChanged: () => this.#notifyAccountCreditsChanged(),
      now: options.now,
      ...options.quotaOptions,
    });

    this.sessionImport = {
      listCandidates: () => this.#listImportCandidates(),
      resolveCandidate: (nativeSessionId) => this.#resolveImportCandidate(nativeSessionId),
    };
  }

  /** Exposed for focused diagnostics and tests. */
  get gateway(): MuseNativeGateway {
    return this.#gateway;
  }

  get controlPlane(): MuseControlPlane {
    return this.#controlPlane;
  }

  inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return Promise.resolve(null);
    return this.#quota.inspectAccount(input);
  }

  accountCacheVersion(): string | null {
    if (this.#closed) return null;
    return `muse:${this.auth.credentialRevision}:${this.#quota.cacheVersion}`;
  }

  credits(): AccountCreditsSnapshot | null {
    if (this.#closed) return null;
    return this.#quota.credits();
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    if (this.#closed) return Promise.resolve(null);
    return this.#quota.refreshCredits();
  }

  #notifyAccountCreditsChanged(): void {
    for (const session of this.#openSessions) {
      session.notifyAccountCreditsChanged();
    }
  }

  async #resetTransportForAccountChange(): Promise<void> {
    const sessions = [...this.#openSessions];
    this.#openSessions.clear();
    await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
    this.#gateway.goIdle();
  }

  async inspect(input?: InspectHarnessInput): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "unavailable",
        error: { code: "invalidState", message: "Meta Muse adapter is closed", retryable: false },
      };
    }

    let credential = await this.auth.getActiveCredential();
    if (!credential) {
      const allowInteractiveKeychain =
        input?.credentialAccess === "allow" || input?.credentialAccess === "retry";
      credential = await this.auth.tryDiscoverLocalBrowserCredential({
        allowInteractiveKeychain,
        force: input?.credentialAccess === "retry",
      });
    }
    if (!credential) {
      this.#cachedInspection = null;
      return {
        status: "unavailable",
        error: {
          code: "authenticationRequired",
          message: "Sign in to Meta Muse (muse.ai) in Connections to use this Harness.",
          retryable: false,
        },
      };
    }

    if (this.#riskGuard.riskState) {
      this.#cachedInspection = null;
      try {
        this.#riskGuard.assertNotBlocked();
      } catch (error) {
        return {
          status: "unavailable",
          error: toHarnessError(error, "inspect", [credential.cookieHeader]),
        };
      }
    }

    const slotKey = `${(await this.auth.getActiveSlotId()) ?? "memory"}:${credential.nodeId}`;
    if (!input?.refresh && this.#cachedInspection?.slotKey === slotKey) {
      return this.#cachedInspection.result;
    }

    // Both availability and full inspection use lightweight `/api/auth/check` without waking the VM.
    try {
      const check = await this.#controlPlane.authCheck();
      if (!check.ok) {
        this.#cachedInspection = null;
        return {
          status: "unavailable",
          error: {
            code: "authenticationRequired",
            message: "Meta Muse session is not authenticated. Please sign in again.",
            retryable: false,
          },
        };
      }
      const ready = harnessInspectionSchema.parse({
        status: "ready",
        catalog: MUSE_MODEL_CATALOG,
        capabilities: MUSE_SESSION_CAPABILITIES,
      });
      this.#cachedInspection = { slotKey, result: ready };
      return ready;
    } catch (error) {
      this.#cachedInspection = null;
      return {
        status: "unavailable",
        error: toHarnessError(error, "inspect", [credential.cookieHeader]),
      };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) {
      return fail("invalidState", "Meta Muse adapter is closed");
    }
    if (input.kind === "fork") {
      return fail("unsupported", "Meta Muse does not support forking cloud sessions");
    }
    if (input.kind === "rollbackLastTurn") {
      return fail("unsupported", "Meta Muse does not support rolling back turns");
    }
    if (input.kind === "create") {
      if (input.executionPolicy === "unattended-full-access") {
        return fail(
          "unsupported",
          "Meta Muse cloud workspaces enforce Sentinel egress approvals and do not support unattended-full-access",
        );
      }
      const unsupportedModel =
        input.model !== undefined && input.model.id !== MUSE_DEFAULT_MODEL_REF.id;
      if (unsupportedModel || input.thinkingOptionId || input.permissionModeId) {
        return fail(
          "unsupported",
          "Meta Muse does not support selecting models, thinking options, or local permission modes",
        );
      }
    }

    if (input.kind === "resume") {
      if (input.nativeRef.harnessId !== this.harnessId) {
        return fail(
          "invalidRequest",
          `Cannot resume '${input.nativeRef.harnessId}' session with Meta Muse adapter`,
        );
      }
      if (!input.nativeRef.nativeSessionId.trim()) {
        return fail("invalidRequest", "Native session ID must not be empty");
      }
    }

    let credential = await this.auth.getActiveCredential();
    if (!credential) {
      credential = await this.auth.tryDiscoverLocalBrowserCredential();
    }
    if (!credential) {
      return fail(
        "authenticationRequired",
        "Sign in to Meta Muse (muse.ai) in Connections before starting a Thread.",
      );
    }

    try {
      this.#riskGuard.assertNotBlocked();
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "open", [credential.cookieHeader]) };
    }

    const initialNativeRef =
      input.kind === "resume"
        ? nativeSessionRefSchema.parse({
            harnessId: this.harnessId,
            nativeSessionId: input.nativeRef.nativeSessionId,
            formatVersion: 1,
          })
        : undefined;

    const session = new MuseAppSession({
      harnessId: this.harnessId,
      gateway: this.#gateway,
      nodeId: credential.nodeId,
      cwdMetadata: input.cwd,
      initialNativeRef,
      cancelGraceMs: this.#cancelGraceMs,
      settleDelayMs: this.#settleDelayMs,
      onTurnCompleted: () => {
        void this.#quota.refreshCredits().catch(() => undefined);
      },
      onClose: () => {
        this.#openSessions.delete(session);
      },
    });
    this.#openSessions.add(session);
    return { ok: true, value: session };
  }

  async #listImportCandidates(): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>> {
    const credential = await this.auth.getActiveCredential();
    if (!credential) {
      return fail("authenticationRequired", "Sign in to Meta Muse before importing sessions.");
    }
    try {
      const raw = await this.#gateway.request("sessions.list", {});
      const sessions = parseCloudSessionsList(raw);
      const fallbackCwd = os.homedir() || "/";
      const candidates: HarnessSessionImportCandidate[] = [];
      for (const session of sessions) {
        const displayTitle =
          session.isPrimary && !/^\[?Primary\]?\b/iu.test(session.title)
            ? `[Primary] ${session.title}`
            : session.title;
        const candidate = sessionImportCandidate({
          nativeSessionId: session.id,
          title: sessionImportTitle(displayTitle),
          updatedAt: session.updatedAtMs,
          cwd: fallbackCwd,
          running: null,
        });
        if (candidate) candidates.push(candidate);
      }
      return { ok: true, value: candidates };
    } catch (error) {
      return {
        ok: false,
        error: toHarnessError(error, "sessionImport.list", [credential.cookieHeader]),
      };
    }
  }

  async #resolveImportCandidate(
    nativeSessionId: string,
  ): Promise<HarnessResult<HarnessSessionImportSource>> {
    const trimmed = nativeSessionId.trim();
    if (!trimmed) {
      return fail("invalidRequest", "Native session ID is required");
    }
    const listed = await this.#listImportCandidates();
    if (!listed.ok) return listed;
    const candidate = listed.value.find((entry) => entry.nativeSessionId === trimmed);
    if (!candidate) {
      return fail("sessionNotFound", `Meta Muse session '${trimmed}' was not found`);
    }
    return {
      ok: true,
      value: {
        candidate,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: candidate.nativeSessionId,
          formatVersion: 1,
        }),
      },
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cachedInspection = null;
    this.#quota.close();
    const sessions = [...this.#openSessions];
    this.#openSessions.clear();
    await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
    await this.auth.dispose();
    this.#gateway.close();
  }
}

function fail(code: HarnessError["code"], message: string): { ok: false; error: HarnessError } {
  return { ok: false, error: { code, message, retryable: false } };
}
