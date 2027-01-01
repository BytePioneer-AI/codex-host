// SPDX-License-Identifier: LGPL-3.0-only
// Calpico / Dots REST HTTP client (`chatgpt.com/backend-api/tbo`, `/messaging/rooms/*`, `/celsius/ws/user`).

import type { CodexReadOnlyAuthProvider, OpenAiDotsCredential } from "./auth.js";
import { OpenAiDotsError, sanitizeDotsDiagnostic } from "./errors.js";
import {
  DEFAULT_CHATGPT_ORIGIN,
  buildDotsHeaders,
  dotsHttpRequest,
  isCloudflareChallengeResponse,
  parseRetryAfterMs,
  type DotsFetch,
} from "./transport.js";

/** Calpico messaging rooms API strictly enforces `limit <= 32` (HTTP 422 above 32). */
export const MAX_CALPICO_ROOM_MESSAGES_LIMIT = 32;
const DEFAULT_DOTS_LIST_LIMIT = 25;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export interface CalpicoDot {
  readonly id: string;
  readonly displayName: string;
  readonly messagingRoomId: string;
  readonly activeRootThreadId?: string | undefined;
  readonly isPrimary: boolean;
  readonly status?: string | undefined;
  readonly isPaused: boolean;
  readonly cloudBrowserEnabled: boolean;
  readonly updatedAtMs: number;
  readonly ownerAccountUserId?: string | undefined;
  readonly dotAccountUserId?: string | undefined;
}

export interface CalpicoRoomMessage {
  readonly id: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly role: string;
  readonly accountUserId?: string | undefined;
  readonly text: string;
  readonly attachments: readonly unknown[];
  readonly metadata?: Record<string, unknown> | undefined;
  readonly replyTo?: string | undefined;
  readonly requestId?: string | undefined;
  readonly deletedAt?: string | null | undefined;
}

export interface CalpicoRoomMessagePage {
  readonly items: readonly CalpicoRoomMessage[];
  readonly prevCursor: string | null;
  readonly nextCursor: string | null;
}

export interface CalpicoClientOptions {
  readonly auth: CodexReadOnlyAuthProvider;
  readonly baseUrl?: string | undefined;
  readonly fetchImpl?: DotsFetch | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e11 ? Math.floor(value * 1_000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Classifies whether a Calpico room message was authored by the Dot assistant or the human user.
 * In real Calpico rooms, Dot replies frequently carry `role: "user"` while identifying the Dot
 * via `account_user_id` (`calpico*` / matching the Dot member ID) and `message_metadata.turn_trigger`.
 */
export function isCalpicoAssistantMessage(
  message: Pick<CalpicoRoomMessage, "role" | "accountUserId" | "metadata" | "requestId">,
  context?: {
    readonly ownerAccountUserId?: string | undefined;
    readonly dotAccountUserId?: string | undefined;
    readonly ownedRequestIds?: ReadonlySet<string> | undefined;
  },
): boolean {
  const role = message.role.trim().toLowerCase();
  if (role === "assistant" || role === "model" || role === "bot" || role === "dot") {
    return true;
  }
  if (message.requestId && context?.ownedRequestIds?.has(message.requestId)) {
    return false;
  }
  if (context?.dotAccountUserId && message.accountUserId === context.dotAccountUserId) {
    return true;
  }
  if (
    context?.ownerAccountUserId &&
    message.accountUserId &&
    message.accountUserId !== context.ownerAccountUserId
  ) {
    return true;
  }
  if (message.accountUserId && /^calpico/iu.test(message.accountUserId)) {
    return true;
  }
  if (message.metadata && typeof message.metadata.turn_trigger === "string") {
    return true;
  }
  return false;
}

export function normalizeCalpicoDot(raw: unknown): CalpicoDot | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const messagingRoomId = nonEmptyString(raw.messaging_room_id);
  if (!id || !messagingRoomId) return null;

  const isPrimary = raw.is_primary === true;
  const displayName = nonEmptyString(raw.display_name) ?? (isPrimary ? "Primary Dot" : id);
  const ownerAccountUserId = nonEmptyString(raw.owner_account_user_id);

  let dotAccountUserId: string | undefined;
  const roomPreview = isRecord(raw.messaging_room_preview) ? raw.messaging_room_preview : null;
  const members = Array.isArray(roomPreview?.members) ? roomPreview.members : [];
  for (const member of members) {
    if (!isRecord(member)) continue;
    const memberUserId = nonEmptyString(member.account_user_id);
    if (!memberUserId) continue;
    if (
      nonEmptyString(member.aeon_id) ||
      (ownerAccountUserId && memberUserId !== ownerAccountUserId)
    ) {
      dotAccountUserId = memberUserId;
      break;
    }
  }

  const updatedAtMs =
    parseTimestampMs(raw.updated_at) ||
    parseTimestampMs(roomPreview?.updated_at) ||
    parseTimestampMs(raw.created_at);

  return {
    id,
    displayName,
    messagingRoomId,
    ...(nonEmptyString(raw.active_root_thread_id)
      ? { activeRootThreadId: nonEmptyString(raw.active_root_thread_id) }
      : {}),
    isPrimary,
    ...(nonEmptyString(raw.status) ? { status: nonEmptyString(raw.status) } : {}),
    isPaused: raw.is_paused === true,
    cloudBrowserEnabled: raw.cloud_browser_enabled === true,
    updatedAtMs,
    ...(ownerAccountUserId ? { ownerAccountUserId } : {}),
    ...(dotAccountUserId ? { dotAccountUserId } : {}),
  };
}

export function normalizeCalpicoRoomMessage(raw: unknown): CalpicoRoomMessage | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  if (!id) return null;
  const content = isRecord(raw.content) ? raw.content : null;
  const text =
    typeof content?.text === "string"
      ? content.text
      : typeof raw.text === "string"
        ? raw.text
        : typeof raw.preview === "string"
          ? raw.preview
          : "";
  const attachments = Array.isArray(content?.attachments) ? content.attachments : [];
  const createdAtMs = parseTimestampMs(raw.created_at);
  const updatedAtMs = parseTimestampMs(raw.updated_at) || createdAtMs;
  const role = nonEmptyString(raw.role) ?? "user";
  const accountUserId = nonEmptyString(raw.account_user_id);
  const metadata = isRecord(raw.message_metadata) ? raw.message_metadata : undefined;
  const replyTo = nonEmptyString(raw.reply_to);
  const requestId = nonEmptyString(raw.request_id);
  const deletedAt = raw.deleted_at === null ? null : nonEmptyString(raw.deleted_at);

  return {
    id,
    createdAtMs,
    updatedAtMs,
    role,
    ...(accountUserId ? { accountUserId } : {}),
    text,
    attachments,
    ...(metadata ? { metadata } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(requestId ? { requestId } : {}),
    ...(deletedAt !== undefined ? { deletedAt } : {}),
  };
}

export function clampRoomMessagesLimit(limit?: number): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return MAX_CALPICO_ROOM_MESSAGES_LIMIT;
  }
  return Math.max(1, Math.min(MAX_CALPICO_ROOM_MESSAGES_LIMIT, Math.floor(limit)));
}

export class CalpicoClient {
  readonly #auth: CodexReadOnlyAuthProvider;
  readonly #baseUrl: string;
  readonly #fetchImpl?: DotsFetch | undefined;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #timeoutMs: number;
  readonly #now: () => Date;

  constructor(options: CalpicoClientOptions) {
    this.#auth = options.auth;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_CHATGPT_ORIGIN).replace(/\/+$/u, "");
    this.#fetchImpl = options.fetchImpl;
    this.#environment = options.environment ?? process.env;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  async listDots(options?: {
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly items: readonly CalpicoDot[]; readonly cursor: string | null }> {
    const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? DEFAULT_DOTS_LIST_LIMIT)));
    const query = new URLSearchParams({ limit: String(limit) });
    if (options?.cursor) query.set("cursor", options.cursor);

    const parsed = await this.#requestJson(`/backend-api/tbo?${query.toString()}`, {
      method: "GET",
      signal: options?.signal,
      treat403And404AsDotsUnavailable: true,
    });
    const rec = isRecord(parsed) ? parsed : {};
    const rawItems = Array.isArray(rec.items) ? rec.items : [];
    const items: CalpicoDot[] = [];
    for (const rawItem of rawItems) {
      const normalized = normalizeCalpicoDot(rawItem);
      if (normalized) items.push(normalized);
    }
    const cursor = typeof rec.cursor === "string" && rec.cursor.trim() ? rec.cursor.trim() : null;
    return { items, cursor };
  }

  async listRoomMessages(
    roomId: string,
    options?: {
      readonly limit?: number | undefined;
      readonly cursor?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<CalpicoRoomMessagePage> {
    const limit = clampRoomMessagesLimit(options?.limit);
    const query = new URLSearchParams({ limit: String(limit) });
    if (options?.cursor) query.set("cursor", options.cursor);

    const parsed = await this.#requestJson(
      `/backend-api/messaging/rooms/${encodeURIComponent(roomId)}/messages?${query.toString()}`,
      {
        method: "GET",
        signal: options?.signal,
      },
    );
    const rec = isRecord(parsed) ? parsed : {};
    const rawItems = Array.isArray(rec.items) ? rec.items : [];
    const items: CalpicoRoomMessage[] = [];
    for (const rawItem of rawItems) {
      const normalized = normalizeCalpicoRoomMessage(rawItem);
      if (normalized && !normalized.deletedAt) items.push(normalized);
    }
    const prevCursor =
      typeof rec.prev_cursor === "string" && rec.prev_cursor.trim() ? rec.prev_cursor.trim() : null;
    const nextCursor =
      typeof rec.next_cursor === "string" && rec.next_cursor.trim() ? rec.next_cursor.trim() : null;
    return { items, prevCursor, nextCursor };
  }

  async postRoomMessage(
    roomId: string,
    text: string,
    options: {
      readonly requestId: string;
      readonly idempotencyToken: string;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<CalpicoRoomMessage | null> {
    const parsed = await this.#requestJson(
      `/backend-api/messaging/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        method: "POST",
        body: {
          content: { text, attachments: [] },
          request_id: options.requestId,
          idempotency_token: options.idempotencyToken,
        },
        signal: options.signal,
      },
    );
    if (isRecord(parsed) && isRecord(parsed.message)) {
      return normalizeCalpicoRoomMessage(parsed.message);
    }
    return normalizeCalpicoRoomMessage(parsed);
  }

  async pauseDotRuntime(
    dotId: string,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<void> {
    await this.#requestJson(`/backend-api/tbo/${encodeURIComponent(dotId)}/runtime/pause`, {
      method: "POST",
      body: {},
      signal: options?.signal,
      allowEmptyBody: true,
    });
  }

  async fetchCelsiusWsUrl(options?: {
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly websocketUrl: string; readonly credential: OpenAiDotsCredential }> {
    const { data, credential } = await this.#requestJsonWithCredential(
      "/backend-api/celsius/ws/user",
      {
        method: "GET",
        signal: options?.signal,
      },
    );
    const rec = isRecord(data) ? data : {};
    const websocketUrl = nonEmptyString(rec.websocket_url);
    if (!websocketUrl) {
      throw new OpenAiDotsError("Celsius WS endpoint did not return a websocket_url", "protocol", {
        retryable: false,
      });
    }
    return { websocketUrl, credential };
  }

  async #requestJson(
    apiPath: string,
    options: {
      readonly method: "GET" | "POST";
      readonly body?: Record<string, unknown> | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly treat403And404AsDotsUnavailable?: boolean | undefined;
      readonly allowEmptyBody?: boolean | undefined;
    },
  ): Promise<unknown> {
    const { data } = await this.#requestJsonWithCredential(apiPath, options);
    return data;
  }

  async #requestJsonWithCredential(
    apiPath: string,
    options: {
      readonly method: "GET" | "POST";
      readonly body?: Record<string, unknown> | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly treat403And404AsDotsUnavailable?: boolean | undefined;
      readonly allowEmptyBody?: boolean | undefined;
    },
  ): Promise<{ readonly data: unknown; readonly credential: OpenAiDotsCredential }> {
    let credential = await this.#auth.getCredential();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers = buildDotsHeaders({
        accessToken: credential.accessToken,
        accountId: credential.accountId,
        origin: this.#baseUrl,
        ...(options.body !== undefined ? { contentType: "application/json" } : {}),
      });
      const response = await dotsHttpRequest({
        url: `${this.#baseUrl}${apiPath}`,
        method: options.method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        timeoutMs: this.#timeoutMs,
        signal: options.signal,
        fetchImpl: this.#fetchImpl,
        environment: this.#environment,
        secrets: [credential.accessToken],
      });

      if (response.status === 401) {
        if (attempt === 0) {
          const reloaded = await this.#auth.reloadAfterUnauthorized(credential.accessToken);
          if (reloaded) {
            credential = reloaded;
            continue;
          }
        }
        throw new OpenAiDotsError(
          "OpenAI Dots rejected your local ChatGPT OAuth token (HTTP 401). Sign in to Codex to refresh your session.",
          "auth_unauthorized",
          { status: 401, retryable: false },
        );
      }

      if (
        options.treat403And404AsDotsUnavailable &&
        (response.status === 403 || response.status === 404)
      ) {
        if (
          response.status === 403 &&
          isCloudflareChallengeResponse(
            response.status,
            response.headers["content-type"],
            response.text,
          )
        ) {
          throw new OpenAiDotsError(
            "ChatGPT returned a Cloudflare verification challenge for OpenAI Dots.",
            "http",
            { status: 403, retryable: true },
          );
        }
        throw new OpenAiDotsError(
          "OpenAI Dots is not enabled for this ChatGPT account (requires a Pro, Business, or Enterprise plan).",
          "dots_unavailable",
          { status: response.status, retryable: false },
        );
      }

      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(
          response.headers["retry-after"],
          this.#now().getTime(),
        );
        const resetsAt =
          retryAfterMs !== undefined
            ? new Date(this.#now().getTime() + retryAfterMs).toISOString()
            : undefined;
        throw new OpenAiDotsError(
          "OpenAI Dots rate limit reached (HTTP 429). Please retry shortly.",
          "rate_limited",
          { status: 429, retryable: true, resetsAt },
        );
      }

      if (
        isCloudflareChallengeResponse(
          response.status,
          response.headers["content-type"],
          response.text,
        )
      ) {
        throw new OpenAiDotsError(
          `ChatGPT returned an HTML challenge (HTTP ${response.status})`,
          "http",
          { status: response.status, retryable: true },
        );
      }

      if (response.status === 404) {
        throw new OpenAiDotsError(
          `OpenAI Dots resource not found (HTTP 404)`,
          "session_not_found",
          {
            status: 404,
            retryable: false,
          },
        );
      }

      if (response.status < 200 || response.status >= 300) {
        const detail = sanitizeDotsDiagnostic(response.text.slice(0, 200), [
          credential.accessToken,
        ]);
        throw new OpenAiDotsError(
          `OpenAI Dots HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
          "http",
          { status: response.status },
        );
      }

      if (!response.text.trim()) {
        if (options.allowEmptyBody) return { data: {}, credential };
        return { data: {}, credential };
      }

      try {
        return { data: JSON.parse(response.text), credential };
      } catch (error) {
        throw new OpenAiDotsError("OpenAI Dots returned invalid JSON response", "protocol", {
          retryable: false,
          cause: error,
        });
      }
    }

    throw new OpenAiDotsError(
      "OpenAI Dots authentication failed after reloading local credentials.",
      "auth_unauthorized",
      { status: 401, retryable: false },
    );
  }
}
