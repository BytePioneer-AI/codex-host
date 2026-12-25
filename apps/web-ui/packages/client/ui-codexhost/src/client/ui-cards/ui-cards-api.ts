import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  uiCardsDismissResultSchema,
  uiCardsGetResultSchema,
  uiCardsListResultSchema,
  uiCardsSubmitResultSchema,
  type UiCardSubmission,
  type UiCardsDismissResult,
  type UiCardsGetResult,
  type UiCardsListParams,
  type UiCardsListResult,
  type UiCardsSubmitResult,
} from "@codexhost/shared-contracts";

export const UI_CARDS_CHANGED_EVENTS = ["codexhost/ui-cards-changed", "ui-cards-changed"] as const;

export interface UiCardsChangedEventPayload {
  readonly cardId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly hostId?: string | undefined;
}

export class UiCardsApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "UiCardsApiError";
  }
}

function normalizeHostId(hostId: string | undefined): string | undefined {
  const trimmed = hostId?.trim();
  if (!trimmed || trimmed === "local") return undefined;
  return trimmed;
}

/** Build the controlled HTTP proxy URL for a UI Card image asset. */
export function buildUiCardAssetUrl(assetId: string, hostId?: string): string {
  const base = `/api/ui-cards/assets/${encodeURIComponent(assetId)}`;
  const normalizedHostId = normalizeHostId(hostId);
  return normalizedHostId === undefined
    ? base
    : `${base}?hostId=${encodeURIComponent(normalizedHostId)}`;
}

async function callUiCardsRpc<T>(
  method: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method,
      payload: { args },
    }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    const status = response.status;
    const code =
      status === 401 || status === 403
        ? "gateway/access-denied"
        : status === 408 || status === 429 || status >= 500
          ? "gateway/http"
          : "gateway/http-error";
    throw new UiCardsApiError(`HTTP ${String(status)}`, code);
  }

  const envelope = (await response.json()) as {
    result?:
      | { ok: true; value: unknown }
      | { ok: false; error: { message: string; code: string; details?: unknown } };
  };

  if (!envelope.result) {
    throw new UiCardsApiError("Invalid UI cards RPC envelope.", "gateway/invalid-response");
  }
  if (!envelope.result.ok) {
    const { message, code, details } = envelope.result.error;
    throw new UiCardsApiError(message, code, details);
  }
  return envelope.result.value as T;
}

export async function listUiCards(
  params: UiCardsListParams & { readonly hostId?: string | undefined },
  signal?: AbortSignal,
): Promise<UiCardsListResult> {
  const normalizedHostId = normalizeHostId(params.hostId);
  const args: Record<string, unknown> = {
    ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
    ...(params.roomId !== undefined ? { roomId: params.roomId } : {}),
    ...(params.status !== undefined ? { status: params.status } : {}),
    ...(normalizedHostId !== undefined ? { hostId: normalizedHostId } : {}),
  };
  const raw = await callUiCardsRpc<unknown>(UI_CARDS_LIST_METHOD, args, signal);
  return uiCardsListResultSchema.parse(raw);
}

export async function getUiCard(
  cardId: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<UiCardsGetResult> {
  const normalizedHostId = normalizeHostId(options?.hostId);
  const args: Record<string, unknown> = {
    cardId,
    ...(normalizedHostId !== undefined ? { hostId: normalizedHostId } : {}),
  };
  const raw = await callUiCardsRpc<unknown>(UI_CARDS_GET_METHOD, args, options?.signal);
  return uiCardsGetResultSchema.parse(raw);
}

export async function submitUiCard(
  cardId: string,
  submission: UiCardSubmission,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<UiCardsSubmitResult> {
  const normalizedHostId = normalizeHostId(options?.hostId);
  const args: Record<string, unknown> = {
    cardId,
    submission,
    ...(normalizedHostId !== undefined ? { hostId: normalizedHostId } : {}),
  };
  const raw = await callUiCardsRpc<unknown>(UI_CARDS_SUBMIT_METHOD, args, options?.signal);
  return uiCardsSubmitResultSchema.parse(raw);
}

export async function dismissUiCard(
  cardId: string,
  reason?: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<UiCardsDismissResult> {
  const normalizedHostId = normalizeHostId(options?.hostId);
  const args: Record<string, unknown> = {
    cardId,
    ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
    ...(normalizedHostId !== undefined ? { hostId: normalizedHostId } : {}),
  };
  const raw = await callUiCardsRpc<unknown>(UI_CARDS_DISMISS_METHOD, args, options?.signal);
  return uiCardsDismissResultSchema.parse(raw);
}

export function parseUiCardsChangedEvent(raw: unknown): UiCardsChangedEventPayload {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.cardId === "string" && record.cardId.length > 0
      ? { cardId: record.cardId }
      : {}),
    ...(typeof record.threadId === "string" && record.threadId.length > 0
      ? { threadId: record.threadId }
      : {}),
    ...(typeof record.roomId === "string" && record.roomId.length > 0
      ? { roomId: record.roomId }
      : {}),
    ...(typeof record.hostId === "string" && record.hostId.length > 0
      ? { hostId: record.hostId }
      : {}),
  };
}
