// SPDX-License-Identifier: LGPL-3.0-only

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  GROK_API_BASE,
  GROK_SERVICE,
  buildGrokConnectHeaders,
  sendableDeviceTimeZone,
  type GrokHeaderAuth,
} from "./checksum.js";
import {
  MAX_WATCH_FRAME_BYTES,
  encodeConnectEnvelope,
  parseRetryAfterMs,
  readConnectJsonStream,
} from "./connect-stream.js";
import { GrokConnectError } from "./errors.js";

export { MAX_WATCH_FRAME_BYTES, encodeConnectEnvelope };

export const GROK_DASHBOARD_SERVICE = "aiserver.v1.DashboardService";
export const DEFAULT_DASHBOARD_TIMEOUT_MS = 8_000;

export interface GrokUnaryOptions {
  readonly service?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxAttempts?: number | undefined;
}

export const GROK_USER_MESSAGE_INITIATOR = { UNSPECIFIED: 0, USER: 1, CARD_ACTION: 4 } as const;
export const GROK_MESSAGE_SOURCE = {
  UNSPECIFIED: 0,
  DESKTOP: 1,
  IOS: 2,
  ANDROID: 3,
  WEB: 4,
} as const;
export const GROK_SEND_SOURCE = { UNSPECIFIED: 0, CHAT: 1, QUICK_BAR: 2 } as const;
export const GROK_CARD_ANSWER_KIND: Record<string, number> = {
  UNSPECIFIED: 0,
  APPROVE: 1,
  DENY: 2,
  CHOOSE: 3,
  SUBMIT: 4,
  ALWAYS: 5,
  ESCALATE: 8,
};

export interface GrokConnectClientOptions {
  readonly baseUrl?: string | undefined;
  readonly auth: GrokHeaderAuth;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly clientVersion?: string | undefined;
  readonly clientOs?: string | undefined;
  readonly ghostMode?: boolean | undefined;
  readonly timeZone?: string | undefined;
  readonly boxNamespace?: string | undefined;
  readonly checksumFn?: ((machineId: string) => string) | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface GrokWatchCursor {
  readonly agent_id: string;
  readonly generation?: number | undefined;
  readonly after_updated_seq?: string | number | undefined;
  readonly session_id?: string | undefined;
}

export interface GrokAgentSummary {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly updatedAtMs?: number | undefined;
  readonly awaitingUserResponse?: boolean | undefined;
  readonly isRunning?: boolean | undefined;
  readonly isPrimary?: boolean | undefined;
}

export function extractGrokAgents(payload: unknown): GrokAgentSummary[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const rawList =
    (Array.isArray(root["agents"]) && root["agents"]) ||
    (Array.isArray(root["rows"]) && root["rows"]) ||
    (Array.isArray(root["agent"]) && root["agent"]) ||
    [];
  const agents: GrokAgentSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const id = String(
      raw["agentId"] ?? raw["agent_id"] ?? raw["legacyAgentId"] ?? raw["id"] ?? "",
    ).trim();
    if (!id) continue;
    const name = String(raw["name"] ?? raw["title"] ?? "Grok Bot").trim() || "Grok Bot";
    const description = typeof raw["description"] === "string" ? raw["description"] : undefined;
    const rawUpdated =
      raw["updatedAtMs"] ??
      raw["updated_at_ms"] ??
      raw["lastActivityAtMs"] ??
      raw["last_activity_at_ms"];
    const updatedAtMs =
      typeof rawUpdated === "number" && Number.isFinite(rawUpdated) && rawUpdated > 0
        ? rawUpdated
        : typeof rawUpdated === "string" && /^\d+$/u.test(rawUpdated)
          ? Number(rawUpdated)
          : undefined;
    const awaitingUserResponse = Boolean(
      raw["awaitingUserResponse"] ?? raw["awaiting_user_response"],
    );
    const isRunning =
      typeof raw["isRunning"] === "boolean"
        ? raw["isRunning"]
        : typeof raw["is_running"] === "boolean"
          ? raw["is_running"]
          : undefined;
    const roleStr = typeof raw["role"] === "string" ? raw["role"].trim().toLowerCase() : "";
    const isPrimary =
      raw["isPrimary"] === true ||
      raw["is_primary"] === true ||
      raw["isDefault"] === true ||
      raw["is_default"] === true ||
      roleStr === "primary" ||
      roleStr === "default" ||
      roleStr === "main";
    agents.push({
      id,
      name,
      description,
      updatedAtMs,
      awaitingUserResponse,
      isRunning,
      ...(isPrimary ? { isPrimary: true } : {}),
    });
  }
  return agents;
}

export class GrokConnectClient {
  readonly #baseUrl: string;
  readonly #options: GrokConnectClientOptions;
  readonly #fetchImpl: typeof fetch;
  readonly #requestTimeoutMs: number;

  constructor(options: GrokConnectClientOptions) {
    this.#options = options;
    this.#baseUrl = (options.baseUrl ?? GROK_API_BASE).replace(/\/+$/u, "");
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 25_000;
  }

  get accessToken(): string {
    return this.#options.auth.accessToken;
  }

  get machineId(): string | undefined {
    return this.#options.auth.machineId;
  }

  #headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...buildGrokConnectHeaders({
        auth: this.#options.auth,
        clientVersion: this.#options.clientVersion,
        clientOs: this.#options.clientOs,
        ghostMode: this.#options.ghostMode,
        boxNamespace: this.#options.boxNamespace,
        checksumFn: this.#options.checksumFn,
      }),
      ...extra,
    };
  }

  #sendMessageTimezoneHeader(): Record<string, string> | undefined {
    const tz = sendableDeviceTimeZone(
      this.#options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    return tz ? { "x-cursor-timezone": tz } : undefined;
  }

  async unary<TReq extends object, TRes = Record<string, unknown>>(
    method: string,
    body: TReq,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
    options?: GrokUnaryOptions,
  ): Promise<TRes> {
    const service = options?.service ?? GROK_SERVICE;
    const url = `${this.#baseUrl}/${service}/${method}`;
    const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        const backoffMs = Math.round(
          350 * Math.pow(1.8, attempt - 1) * (0.85 + Math.random() * 0.3),
        );
        const waitMs =
          lastError instanceof GrokConnectError && lastError.retryAfterMs
            ? Math.min(15_000, Math.max(backoffMs, lastError.retryAfterMs))
            : backoffMs;
        await delay(waitMs, undefined, { signal });
      }
      signal?.throwIfAborted();
      try {
        const deadline = AbortSignal.timeout(timeoutMs);
        const res = await this.#fetchImpl(url, {
          method: "POST",
          headers: this.#headers(extraHeaders),
          body: JSON.stringify(body ?? {}),
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        const text = await res.text();
        if (!res.ok) {
          let code: string | undefined;
          try {
            const parsed = JSON.parse(text) as { code?: string; error?: { code?: string } };
            code = parsed.code ?? parsed.error?.code;
          } catch {
            // Plain text error body
          }
          const err = new GrokConnectError(
            res.status,
            text,
            code,
            parseRetryAfterMs(res.headers, text),
          );
          if (
            (res.status === 429 ||
              res.status === 502 ||
              res.status === 503 ||
              res.status === 504) &&
            attempt + 1 < maxAttempts
          ) {
            lastError = err;
            continue;
          }
          throw err;
        }
        if (!text) return {} as TRes;
        try {
          return JSON.parse(text) as TRes;
        } catch {
          throw new GrokConnectError(res.status, `Non-JSON response: ${text.slice(0, 200)}`);
        }
      } catch (error) {
        lastError = error;
        if (signal?.aborted || error instanceof GrokConnectError) throw error;
        if (attempt + 1 >= maxAttempts) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Grok Bot ConnectRPC request failed");
  }

  #dashboardUnaryOptions(options?: {
    timeoutMs?: number | undefined;
    maxAttempts?: number | undefined;
  }): GrokUnaryOptions {
    return {
      service: GROK_DASHBOARD_SERVICE,
      timeoutMs:
        options?.timeoutMs ?? Math.min(this.#requestTimeoutMs, DEFAULT_DASHBOARD_TIMEOUT_MS),
      maxAttempts: options?.maxAttempts ?? 1,
    };
  }

  getSandUsageStatus(
    signal?: AbortSignal,
    options?: { timeoutMs?: number | undefined; maxAttempts?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "GetSandUsageStatus",
      {},
      signal,
      undefined,
      this.#dashboardUnaryOptions(options),
    );
  }

  getCurrentPeriodUsage(
    req: Record<string, unknown> = {},
    signal?: AbortSignal,
    options?: { timeoutMs?: number | undefined; maxAttempts?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "GetCurrentPeriodUsage",
      req,
      signal,
      undefined,
      this.#dashboardUnaryOptions(options),
    );
  }

  getMe(
    signal?: AbortSignal,
    options?: { timeoutMs?: number | undefined; maxAttempts?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return this.unary("GetMe", {}, signal, undefined, this.#dashboardUnaryOptions(options));
  }

  listSandBankedResets(
    signal?: AbortSignal,
    options?: { timeoutMs?: number | undefined; maxAttempts?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ListSandBankedResets",
      {},
      signal,
      undefined,
      this.#dashboardUnaryOptions(options),
    );
  }

  getSandEnterpriseSpendLimit(
    teamId: number,
    signal?: AbortSignal,
    options?: { timeoutMs?: number | undefined; maxAttempts?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "GetSandEnterpriseSpendLimit",
      { team_id: teamId },
      signal,
      undefined,
      this.#dashboardUnaryOptions(options),
    );
  }

  listAgents(
    req: { role?: string | undefined; includeTeamAgents?: boolean | undefined } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ListGrokBotAgents",
      {
        ...(req.role ? { role: req.role } : {}),
        include_team_agents: req.includeTeamAgents ?? true,
        added_team_agents_only: false,
      },
      signal,
    );
  }

  createAgent(
    req: {
      agentId?: string | undefined;
      name?: string | undefined;
      description?: string | undefined;
    } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const agentId = req.agentId ?? randomUUID();
    const name = (req.name?.trim() || "Grok Bot").slice(0, 80);
    return this.unary(
      "CreateGrokBotAgent",
      {
        legacy_agent_id: agentId,
        agent_id: agentId,
        name,
        description: req.description ?? "",
        title: name,
        avatar_shape: "sparkle",
        avatar_color: "violet",
        harness: 2,
        create_intent: 1,
        create_caller: 5,
      },
      signal,
    );
  }

  sendUserMessage(
    req: {
      agentId: string;
      messageId: string;
      text: string;
      sessionId?: string | undefined;
      machineId?: string | undefined;
      sentAtMs?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "SendGrokBotUserMessage",
      {
        agent_id: req.agentId,
        message_id: req.messageId,
        text: req.text,
        sent_at_ms: req.sentAtMs ?? Date.now(),
        is_fork: false,
        attachment_paths: [],
        attachment_names: [],
        session_id: req.sessionId ?? "",
        machine_id: req.machineId ?? this.#options.auth.machineId ?? "",
        initiator: GROK_USER_MESSAGE_INITIATOR.USER,
        source: GROK_MESSAGE_SOURCE.DESKTOP,
        send_source: GROK_SEND_SOURCE.CHAT,
        renders_mcp_elicitation_forms: true,
      },
      signal,
      this.#sendMessageTimezoneHeader(),
    );
  }

  getSendStatus(
    req: { agentId: string; messageId: string; sessionId?: string | undefined },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "GetGrokBotSendStatus",
      { agent_id: req.agentId, message_id: req.messageId, session_id: req.sessionId ?? "" },
      signal,
    );
  }

  listTranscriptEntries(
    req: {
      agentId: string;
      sessionId?: string | undefined;
      limit?: number | undefined;
      beforeSeq?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ListGrokBotTranscriptEntries",
      {
        agent_id: req.agentId,
        session_id: req.sessionId ?? "",
        limit: req.limit ?? 50,
        ...(req.beforeSeq ? { before_seq: req.beforeSeq } : {}),
      },
      signal,
    );
  }

  interruptAgentRun(
    req: { agentId: string; sessionId?: string | undefined },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "InterruptGrokBotAgentRun",
      { agent_id: req.agentId, session_id: req.sessionId ?? "" },
      signal,
    );
  }

  resolveAutoReview(
    req: {
      agentId: string;
      requestId: string;
      resolution: number;
      sessionId?: string | undefined;
      approvalPlatform?: string | undefined;
      approvedCommand?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ResolveGrokBotAutoReviewApproval",
      {
        agent_id: req.agentId,
        request_id: req.requestId,
        resolution: req.resolution,
        approval_platform: req.approvalPlatform || "desktop",
        ...(req.approvedCommand ? { approved_command: req.approvedCommand } : {}),
        ...(req.sessionId ? { session_id: req.sessionId } : {}),
      },
      signal,
    );
  }

  resolveLocalTool(
    req: {
      agentId: string;
      entryId?: string | undefined;
      requestId: string;
      resolution: number;
      sessionId?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ResolveGrokBotLocalToolPermission",
      {
        agent_id: req.agentId,
        entry_id: req.entryId ?? req.requestId,
        request_id: req.requestId,
        resolution: req.resolution,
        ...(req.sessionId ? { session_id: req.sessionId } : {}),
      },
      signal,
    );
  }

  resolveConnectorGrant(
    req: {
      agentId: string;
      entryId?: string | undefined;
      requestId: string;
      resolution: number;
      sessionId?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ResolveGrokBotConnectorGrant",
      {
        agent_id: req.agentId,
        request_id: req.requestId,
        resolution: req.resolution,
        ...(req.sessionId ? { session_id: req.sessionId } : {}),
        ...(req.entryId ? { entry_id: req.entryId } : {}),
      },
      signal,
    );
  }

  resolveVirtualCard(
    req: {
      agentId: string;
      entryId?: string | undefined;
      requestId: string;
      resolution: number;
      paymentMethodId?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "ResolveGrokBotVirtualCardApproval",
      {
        agent_id: req.agentId,
        entry_id: req.entryId ?? req.requestId,
        request_id: req.requestId,
        resolution: req.resolution,
        ...(req.paymentMethodId ? { payment_method_id: req.paymentMethodId } : {}),
        pay_another_way: false,
      },
      signal,
    );
  }

  respondWidget(
    req: { agentId: string; entryId: string; value: string; sessionId?: string | undefined },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "RespondGrokBotWidget",
      {
        agent_id: req.agentId,
        entry_id: req.entryId,
        value: req.value,
        session_id: req.sessionId ?? "",
      },
      signal,
    );
  }

  dismissWidget(
    req: { agentId: string; entryId: string; sessionId?: string | undefined },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "DismissGrokBotWidget",
      { agent_id: req.agentId, entry_id: req.entryId, session_id: req.sessionId ?? "" },
      signal,
    );
  }

  submitUserForm(
    req: {
      agentId: string;
      entryId: string;
      values: Record<string, string>;
      sessionId?: string | undefined;
      saveToVault?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "SubmitGrokBotUserForm",
      {
        agent_id: req.agentId,
        entry_id: req.entryId,
        values: req.values,
        session_id: req.sessionId ?? "",
        platform: 1,
        save_to_vault: req.saveToVault === true,
        vault_target: req.saveToVault ? 1 : 0,
      },
      signal,
    );
  }

  submitSecret(
    req: { agentId: string; entryId: string; value: string; sessionId?: string | undefined },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.unary(
      "SubmitGrokBotSecret",
      {
        agent_id: req.agentId,
        entry_id: req.entryId,
        value: req.value,
        session_id: req.sessionId ?? "",
      },
      signal,
    );
  }

  answerMessagingCard(
    req: {
      cardId: string;
      version: number;
      answer: string | number;
      optionId?: string | undefined;
      values?: Record<string, string> | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const answerNum =
      typeof req.answer === "number"
        ? req.answer
        : (GROK_CARD_ANSWER_KIND[req.answer] ?? GROK_CARD_ANSWER_KIND["APPROVE"]);
    return this.unary(
      "AnswerGrokBotMessagingCard",
      {
        card_id: req.cardId,
        version: req.version,
        answer: answerNum,
        option_id: req.optionId ?? "",
        values: req.values ?? {},
      },
      signal,
    );
  }

  /** Server-streaming `WatchGrokBotTranscripts` (`application/connect+json` 5-byte framed stream). */
  async *watchTranscripts(
    req: {
      cursors: readonly GrokWatchCursor[];
      includeUnlistedAgents?: boolean | undefined;
      inlineBodyMaxBytes?: number | undefined;
    },
    signal?: AbortSignal,
    onOpen?: () => void,
  ): AsyncGenerator<Record<string, unknown>, void, void> {
    signal?.throwIfAborted();
    const url = `${this.#baseUrl}/${GROK_SERVICE}/WatchGrokBotTranscripts`;
    const envelope = encodeConnectEnvelope({
      cursors: req.cursors,
      include_unlisted_agents: req.includeUnlistedAgents ?? true,
      inline_body_max_bytes: req.inlineBodyMaxBytes ?? 262_144,
    });
    const res = await this.#fetchImpl(url, {
      method: "POST",
      headers: this.#headers({
        "content-type": "application/connect+json",
        accept: "application/connect+json",
      }),
      body: Buffer.from(envelope),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let code: string | undefined;
      try {
        code = (JSON.parse(text) as { code?: string }).code;
      } catch {
        // Plain text
      }
      throw new GrokConnectError(res.status, text, code, parseRetryAfterMs(res.headers, text));
    }
    if (!res.body) return;
    signal?.throwIfAborted();
    onOpen?.();
    yield* readConnectJsonStream(res.body, signal);
  }
}
