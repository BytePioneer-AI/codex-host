// SPDX-License-Identifier: LGPL-3.0-only
// HarnessAdapter implementation for OpenAI Dots (`openai-dots`).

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
  nativeSessionRefSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
  type HarnessId,
} from "@codexhost/shared-contracts";

import { CodexReadOnlyAuthProvider } from "./auth.js";
import { CalpicoClient, type CalpicoDot } from "./calpico-client.js";
import {
  OPENAI_DOTS_DEFAULT_MODEL_ID,
  OPENAI_DOTS_MODEL_CATALOG,
  formatRoomSessionId,
  parseDotsRoomSessionId,
} from "./catalog.js";
import { OPENAI_DOTS_HARNESS_ID, makeHarnessError, toHarnessError } from "./errors.js";
import { OpenAiDotsQuotaController } from "./quota.js";
import { ROOM_DOTS_SESSION_CAPABILITIES, RoomDotsSession } from "./room-session.js";
import { DEFAULT_CHATGPT_ORIGIN, type DotsFetch } from "./transport.js";

export interface OpenAiDotsAdapterOptions {
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly authFilePath?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly fetchImpl?: DotsFetch | undefined;
  readonly httpTimeoutMs?: number | undefined;
  readonly cancelGraceMs?: number | undefined;
  readonly roomWsPollIntervalMs?: number | undefined;
  readonly roomDegradedPollIntervalMs?: number | undefined;
  readonly roomWsSilentThresholdMs?: number | undefined;
  readonly roomSettleDelayMs?: number | undefined;
  readonly celsiusPingIntervalMs?: number | undefined;
  readonly celsiusReconnectMinMs?: number | undefined;
  readonly celsiusReconnectMaxMs?: number | undefined;
  readonly quotaTtlMs?: number | undefined;
  readonly quotaTimeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

const READY_INSPECTION: HarnessInspection = harnessInspectionSchema.parse({
  status: "ready",
  catalog: OPENAI_DOTS_MODEL_CATALOG,
  capabilities: ROOM_DOTS_SESSION_CAPABILITIES,
});

export class OpenAiDotsAdapter implements HarnessAdapter {
  readonly harnessId: HarnessId = OPENAI_DOTS_HARNESS_ID;
  readonly sessionImport: HarnessSessionImportCapability;

  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #baseUrl: string;
  readonly #auth: CodexReadOnlyAuthProvider;
  readonly #calpico: CalpicoClient;
  readonly #quota: OpenAiDotsQuotaController;
  readonly #importScope: SessionImportScope;
  readonly #options: OpenAiDotsAdapterOptions;
  readonly #sessions = new Set<RoomDotsSession>();

  #cachedEntitlement: {
    readonly fingerprint: string;
    readonly dots: readonly CalpicoDot[];
  } | null = null;
  #closed = false;

  constructor(options: OpenAiDotsAdapterOptions = {}) {
    this.#options = options;
    this.#environment = options.environment ?? process.env;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_CHATGPT_ORIGIN).replace(/\/+$/u, "");

    this.#auth = new CodexReadOnlyAuthProvider({
      environment: this.#environment,
      authFilePath: options.authFilePath,
      now: options.now,
    });

    this.#calpico = new CalpicoClient({
      auth: this.#auth,
      baseUrl: this.#baseUrl,
      fetchImpl: options.fetchImpl,
      environment: this.#environment,
      timeoutMs: options.httpTimeoutMs,
      now: options.now,
    });

    this.#quota = new OpenAiDotsQuotaController({
      auth: this.#auth,
      baseUrl: this.#baseUrl,
      fetchImpl: options.fetchImpl,
      environment: this.#environment,
      ttlMs: options.quotaTtlMs,
      timeoutMs: options.quotaTimeoutMs,
      now: options.now,
      onCreditsChanged: () => this.#notifySessionsCreditsChanged(),
    });

    this.#importScope = new SessionImportScope({
      closedMessage: "OpenAI Dots Adapter is closed",
      unavailableMessage: "Unable to list OpenAI Dots rooms from chatgpt.com",
      notFoundMessage: "Selected OpenAI Dot was not found on this account",
    });

    this.sessionImport = {
      listCandidates: () => this.#importScope.read((signal) => this.#listDotCandidates(signal)),
      resolveCandidate: (nativeSessionId) =>
        this.#importScope.resolve((signal) => this.#resolveDotCandidate(nativeSessionId, signal)),
    };
  }

  /** Exposed for focused diagnostics and tests. */
  get authProvider(): CodexReadOnlyAuthProvider {
    return this.#auth;
  }

  get calpicoClient(): CalpicoClient {
    return this.#calpico;
  }

  inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return Promise.resolve(null);
    return this.#quota.inspectAccount(input);
  }

  accountCacheVersion(): string | null {
    if (this.#closed) return null;
    return this.#quota.cacheVersion;
  }

  credits(): AccountCreditsSnapshot | null {
    if (this.#closed) return null;
    return this.#quota.credits();
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    if (this.#closed) return Promise.resolve(null);
    return this.#quota.refreshCredits();
  }

  async inspect(input?: InspectHarnessInput): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "unavailable",
        error: makeHarnessError("invalidState", "OpenAI Dots adapter is closed"),
      };
    }

    let credential;
    try {
      credential = await this.#auth.getCredential({ forceReload: input?.refresh === true });
    } catch (error) {
      this.#cachedEntitlement = null;
      return {
        status: "unavailable",
        error: toHarnessError(error, "inspect"),
      };
    }

    // Verify Dots entitlement via `/backend-api/tbo?limit=25` (403/404 -> configurationRequired).
    if (input?.refresh || this.#cachedEntitlement?.fingerprint !== credential.fingerprint) {
      try {
        const listed = await this.#calpico.listDots({ limit: 25 });
        this.#cachedEntitlement = {
          fingerprint: credential.fingerprint,
          dots: listed.items,
        };
      } catch (error) {
        this.#cachedEntitlement = null;
        const mapped = toHarnessError(error, "inspect", [credential.accessToken]);
        return {
          status:
            mapped.code === "authenticationRequired" || mapped.code === "configurationRequired"
              ? "unavailable"
              : "error",
          error: mapped,
        };
      }
    }

    return READY_INSPECTION;
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) {
      return {
        ok: false,
        error: makeHarnessError("invalidState", "OpenAI Dots adapter is closed"),
      };
    }

    if (input.kind === "fork") {
      return {
        ok: false,
        error: makeHarnessError("unsupported", "OpenAI Dots does not support session fork"),
      };
    }

    if (input.kind === "rollbackLastTurn") {
      return {
        ok: false,
        error: makeHarnessError("unsupported", "OpenAI Dots does not support rolling back turns"),
      };
    }

    let credential;
    try {
      credential = await this.#auth.getCredential();
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "open") };
    }

    if (input.kind === "create") {
      if (input.executionPolicy === "unattended-full-access") {
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "OpenAI Dots runs in a cloud environment and does not support local unattended-full-access execution",
          ),
        };
      }
      const unsupportedModel =
        input.model !== undefined && input.model.id !== OPENAI_DOTS_DEFAULT_MODEL_ID;
      if (unsupportedModel || input.thinkingOptionId || input.permissionModeId) {
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "OpenAI Dots uses its cloud Dot configuration and does not support selecting models, thinking options, or local permission modes",
          ),
        };
      }

      let dots: readonly CalpicoDot[];
      if (this.#cachedEntitlement?.fingerprint === credential.fingerprint) {
        dots = this.#cachedEntitlement.dots;
      } else {
        try {
          const listed = await this.#calpico.listDots({ limit: 25 });
          this.#cachedEntitlement = {
            fingerprint: credential.fingerprint,
            dots: listed.items,
          };
          dots = listed.items;
        } catch (error) {
          return { ok: false, error: toHarnessError(error, "open", [credential.accessToken]) };
        }
      }

      const targetDot = dots.find((dot) => dot.isPrimary) ?? dots[0];
      if (!targetDot) {
        return {
          ok: false,
          error: makeHarnessError(
            "configurationRequired",
            "No OpenAI Dot found on this ChatGPT account. Create your Dot at https://chatgpt.com/dots first.",
          ),
        };
      }

      return {
        ok: true,
        value: this.#createRoomSession({
          dotId: targetDot.id,
          roomId: targetDot.messagingRoomId,
          dotMeta: targetDot,
          deferNativeRefUntilFirstTurn: true,
        }),
      };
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

    const parsed = parseDotsRoomSessionId(input.nativeRef.nativeSessionId);
    if (!parsed) {
      return {
        ok: false,
        error: makeHarnessError(
          "invalidRequest",
          `Invalid OpenAI Dots session ID '${input.nativeRef.nativeSessionId}'. Expected 'room:<dotId>:<roomId>'.`,
        ),
      };
    }

    const dotMeta = this.#cachedEntitlement?.dots.find(
      (dot) => dot.id === parsed.dotId || dot.messagingRoomId === parsed.roomId,
    );
    return {
      ok: true,
      value: this.#createRoomSession({
        dotId: parsed.dotId,
        roomId: parsed.roomId,
        dotMeta,
        deferNativeRefUntilFirstTurn: false,
      }),
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cachedEntitlement = null;
    this.#quota.close();
    await this.#importScope.close();
    const open = [...this.#sessions];
    this.#sessions.clear();
    await Promise.allSettled(open.map((session) => session.close()));
  }

  #createRoomSession(params: {
    readonly dotId: string;
    readonly roomId: string;
    readonly dotMeta?: CalpicoDot | undefined;
    readonly deferNativeRefUntilFirstTurn: boolean;
  }): RoomDotsSession {
    const roomSession = new RoomDotsSession({
      harnessId: this.harnessId,
      dotId: params.dotId,
      roomId: params.roomId,
      dotMeta: params.dotMeta,
      deferNativeRefUntilFirstTurn: params.deferNativeRefUntilFirstTurn,
      auth: this.#auth,
      calpico: this.#calpico,
      environment: this.#environment,
      origin: this.#baseUrl,
      wsPollIntervalMs: this.#options.roomWsPollIntervalMs,
      degradedPollIntervalMs: this.#options.roomDegradedPollIntervalMs,
      wsSilentThresholdMs: this.#options.roomWsSilentThresholdMs,
      settleDelayMs: this.#options.roomSettleDelayMs,
      cancelGraceMs: this.#options.cancelGraceMs,
      celsiusPingIntervalMs: this.#options.celsiusPingIntervalMs,
      celsiusReconnectMinMs: this.#options.celsiusReconnectMinMs,
      celsiusReconnectMaxMs: this.#options.celsiusReconnectMaxMs,
      now: this.#options.now,
      onTurnCompleted: () => this.#quota.schedulePassiveRefresh(),
      onClose: () => {
        this.#sessions.delete(roomSession);
      },
    });
    this.#sessions.add(roomSession);
    return roomSession;
  }

  async #listDotCandidates(signal: AbortSignal): Promise<HarnessSessionImportCandidate[]> {
    const credential = await this.#auth.getCredential();
    const listed = await this.#calpico.listDots({ limit: 25, signal });
    this.#cachedEntitlement = {
      fingerprint: credential.fingerprint,
      dots: listed.items,
    };

    const ordered = [
      ...listed.items.filter((dot) => dot.isPrimary),
      ...listed.items.filter((dot) => !dot.isPrimary),
    ];

    const fallbackCwd = os.homedir() || "/";
    const candidates: HarnessSessionImportCandidate[] = [];
    for (const dot of ordered) {
      const displayTitle =
        dot.isPrimary && !/^\[?Primary\]?\b/iu.test(dot.displayName)
          ? `[Primary] ${dot.displayName}`
          : dot.displayName;
      const candidate = sessionImportCandidate({
        nativeSessionId: formatRoomSessionId(dot.id, dot.messagingRoomId),
        cwd: fallbackCwd,
        title: sessionImportTitle(displayTitle),
        updatedAt: dot.updatedAtMs,
        running: null,
      });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  async #resolveDotCandidate(
    nativeSessionId: string,
    signal: AbortSignal,
  ): Promise<HarnessSessionImportSource | null> {
    const candidates = await this.#listDotCandidates(signal);
    const matched = candidates.find((candidate) => candidate.nativeSessionId === nativeSessionId);
    if (!matched) return null;
    return {
      candidate: matched,
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: this.harnessId,
        nativeSessionId: matched.nativeSessionId,
        formatVersion: 1,
      }),
    };
  }

  #notifySessionsCreditsChanged(): void {
    for (const session of this.#sessions) {
      session.notifyAccountCreditsChanged();
    }
  }
}
