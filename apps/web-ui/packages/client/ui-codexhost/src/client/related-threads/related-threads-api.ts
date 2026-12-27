import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_LIST_METHOD,
  RELATED_THREADS_READ_METHOD,
  RELATED_THREADS_SIDE_CHAT_CREATE_METHOD,
  RELATED_THREADS_SIDE_CHAT_DELETE_METHOD,
  RELATED_THREADS_SIDE_CHAT_INTERRUPT_METHOD,
  RELATED_THREADS_SIDE_CHAT_SEND_METHOD,
  RELATED_THREADS_TURN_DIFFS_METHOD,
} from "@codexhost/shared-contracts/constants";
import type {
  RelatedSideChatTarget,
  RelatedSideChatActionResponse,
  RelatedSideChatCreateRequest,
  RelatedSideChatCreateResponse,
  RelatedSideChatInterruptRequest,
  RelatedSideChatInterruptResponse,
  RelatedSideChatSendRequest,
  RelatedSideChatSendResponse,
  RelatedThreadFollowFrame,
  RelatedThreadFollowRequest,
  RelatedThreadListRequest,
  RelatedThreadListResponse,
  RelatedThreadProbeResponse,
  RelatedThreadReadRequest,
  RelatedThreadReadResponse,
  RelatedThreadTurnDiffsRequest,
  RelatedThreadTurnDiffsResponse,
  WebFileDiff,
} from "@codexhost/shared-contracts";

export const RELATED_PARENT_UNAVAILABLE = "related-thread/parent-unavailable";

// Retry only recognised transient failures. Unknown server errors and denied relations stay closed.
const RETRYABLE_READ_ERRORS = new Set([
  "host/resync",
  "host/offline",
  "host/disconnected",
  "host/unavailable",
  "host/timeout",
  "gateway/http",
  "gateway/internal",
  "auth/rate-limited",
  "related-thread/stale-epoch",
  "related-thread/stream-unavailable",
]);

export function isRetryableRelatedThreadReadError(code: string): boolean {
  return RETRYABLE_READ_ERRORS.has(code);
}

export class RelatedThreadsApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "RelatedThreadsApiError";
  }
}

async function callRelatedRpc<T>(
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
    throw new RelatedThreadsApiError(`HTTP ${String(status)}`, code);
  }
  const envelope = (await response.json()) as {
    result:
      | { ok: true; value: T }
      | { ok: false; error: { message: string; code: string; details?: unknown } };
  };
  if (!envelope.result.ok) {
    const { message, code, details } = envelope.result.error;
    throw new RelatedThreadsApiError(message, code, details);
  }
  return envelope.result.value;
}

export function listRelatedThreads(
  request: RelatedThreadListRequest,
  signal?: AbortSignal,
): Promise<RelatedThreadListResponse> {
  return callRelatedRpc<RelatedThreadListResponse>(
    RELATED_THREADS_LIST_METHOD,
    request as unknown as Record<string, unknown>,
    signal,
  );
}

export function readRelatedThread(
  request: Extract<RelatedThreadReadRequest, { probe?: false | undefined }>,
  signal?: AbortSignal,
): Promise<RelatedThreadReadResponse> {
  return callRelatedRpc<RelatedThreadReadResponse>(
    RELATED_THREADS_READ_METHOD,
    request as unknown as Record<string, unknown>,
    signal,
  );
}

export async function readRelatedThreadTurnDiffs(
  request: RelatedThreadTurnDiffsRequest,
  signal?: AbortSignal,
): Promise<WebFileDiff[]> {
  const response = await callRelatedRpc<RelatedThreadTurnDiffsResponse>(
    RELATED_THREADS_TURN_DIFFS_METHOD,
    request as unknown as Record<string, unknown>,
    signal,
  );
  return response.diffs;
}

export function probeHiddenRelatedThread(
  childId: string,
  signal?: AbortSignal,
): Promise<RelatedThreadProbeResponse> {
  return callRelatedRpc<RelatedThreadProbeResponse>(
    RELATED_THREADS_READ_METHOD,
    { hostId: "local", childId, probe: true },
    signal,
  );
}

export function createSideChat(
  request: RelatedSideChatCreateRequest,
  signal?: AbortSignal,
): Promise<RelatedSideChatCreateResponse> {
  return callRelatedRpc<RelatedSideChatCreateResponse>(
    RELATED_THREADS_SIDE_CHAT_CREATE_METHOD,
    request as unknown as Record<string, unknown>,
    signal,
  );
}

export function sendSideChatMessage(
  request: RelatedSideChatSendRequest,
  signal?: AbortSignal,
): Promise<RelatedSideChatSendResponse> {
  return callRelatedRpc<RelatedSideChatSendResponse>(
    RELATED_THREADS_SIDE_CHAT_SEND_METHOD,
    request as unknown as Record<string, unknown>,
    signal,
  );
}

export function deleteSideChat({
  hostId,
  parentId,
  childId,
}: RelatedSideChatTarget): Promise<RelatedSideChatActionResponse> {
  return callRelatedRpc(RELATED_THREADS_SIDE_CHAT_DELETE_METHOD, { hostId, parentId, childId });
}

export function interruptSideChat(
  request: RelatedSideChatInterruptRequest,
  signal?: AbortSignal,
): Promise<RelatedSideChatInterruptResponse> {
  return callRelatedRpc<RelatedSideChatInterruptResponse>(
    RELATED_THREADS_SIDE_CHAT_INTERRUPT_METHOD,
    request as unknown as Record<string, unknown>,
    signal,
  );
}

export interface SideChatModelOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface SideChatModelGroup {
  readonly id: string;
  readonly name: string;
  readonly defaultModelId?: string;
  readonly defaultModelLabel?: string;
  readonly models: readonly SideChatModelOption[];
}

export interface SideChatModelCatalog {
  readonly groups: readonly SideChatModelGroup[];
  readonly default?: { readonly provider: string; readonly model: string };
}

const SIDE_CHAT_MODEL_CATALOG_TTL_MS = 30_000;
let sideChatModelCatalogCache:
  { readonly value: SideChatModelCatalog; readonly expiresAt: number } | undefined;
let sideChatModelCatalogFlight:
  | {
      readonly controller: AbortController;
      readonly promise: Promise<SideChatModelCatalog>;
      callers: number;
    }
  | undefined;

let sideChatModelCatalogGeneration = 0;

export function clearSideChatModelCatalogCache(): void {
  sideChatModelCatalogGeneration += 1;
  sideChatModelCatalogCache = undefined;
  sideChatModelCatalogFlight = undefined;
}

export async function loadSideChatModelCatalog(
  signal?: AbortSignal,
): Promise<SideChatModelCatalog> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  if (sideChatModelCatalogCache !== undefined && Date.now() < sideChatModelCatalogCache.expiresAt) {
    return sideChatModelCatalogCache.value;
  }
  if (sideChatModelCatalogFlight === undefined) {
    const controller = new AbortController();
    const generation = sideChatModelCatalogGeneration;
    const created = {
      controller,
      promise: Promise.resolve({ groups: [] }) as Promise<SideChatModelCatalog>,
      callers: 0,
    };
    const promise = (async (): Promise<SideChatModelCatalog> => {
      try {
        const value = await callRelatedRpc<SideChatModelCatalog>(
          "session/modelCatalog",
          { hostId: "local" },
          controller.signal,
        );
        if (
          generation === sideChatModelCatalogGeneration &&
          sideChatModelCatalogFlight === created
        ) {
          sideChatModelCatalogCache = {
            value,
            expiresAt: Date.now() + SIDE_CHAT_MODEL_CATALOG_TTL_MS,
          };
        }
        return value;
      } catch (error) {
        if (error instanceof RelatedThreadsApiError && error.code === "host/no-harness") {
          return { groups: [] };
        }
        throw error;
      }
    })().finally(() => {
      if (sideChatModelCatalogFlight === created) {
        sideChatModelCatalogFlight = undefined;
      }
    });
    created.promise = promise;
    sideChatModelCatalogFlight = created;
  }
  const active = sideChatModelCatalogFlight;
  active.callers += 1;
  if (signal === undefined) {
    return active.promise;
  }
  return new Promise<SideChatModelCatalog>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      active.callers -= 1;
      if (active.callers <= 0) {
        if (sideChatModelCatalogFlight === active) {
          sideChatModelCatalogFlight = undefined;
        }
        active.controller.abort(signal.reason);
      }
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    active.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function resolveMuxWebSocketUrl(): string {
  const globals = globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } };
  const base =
    globals.__DSH_TRANSPORT__?.streamBaseUrl ??
    (typeof document !== "undefined" ? document.baseURI : window.location.href);
  const url = new URL("api/remote.mux", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export interface FollowRelatedThreadCallbacks {
  readonly onFrame: (frame: RelatedThreadFollowFrame) => void;
  readonly onError: (code: string, message: string) => void;
  readonly onClose?: (reason: "end" | "disconnect") => void;
}

/**
 * Subscribe to the authenticated `/api/remote.mux` private stream for one verified related Thread.
 * Returns a disposer that closes the stream cleanly without stopping the underlying Thread.
 */
export function followRelatedThread(
  request: RelatedThreadFollowRequest,
  callbacks: FollowRelatedThreadCallbacks,
): () => void {
  const pending = new AbortController();
  const readSnapshot = () => {
    void readRelatedThread(request, pending.signal).then(
      (snapshot) => {
        if (pending.signal.aborted) return;
        callbacks.onFrame({
          type: "snapshot",
          epoch: snapshot.epoch,
          summary: snapshot.summary,
          turns: snapshot.turns,
          nextCursor: snapshot.nextCursor,
          hasOlder: snapshot.hasOlder,
          liveSupported: false,
          ...(snapshot.bodyUnavailableReason
            ? { bodyUnavailableReason: snapshot.bodyUnavailableReason }
            : {}),
        });
      },
      (error: unknown) => {
        if (pending.signal.aborted) return;
        const code =
          error instanceof RelatedThreadsApiError
            ? error.code
            : "related-thread/stream-unavailable";
        callbacks.onError(code, error instanceof Error ? error.message : String(error));
      },
    );
  };

  if (typeof WebSocket === "undefined") {
    readSnapshot();
    return () => pending.abort();
  }

  const streamId = randomUUID();
  let finished = false;
  let receivedSnapshot = false;
  let terminalUnavailable = false;
  // Browsers normally dispatch error followed by close; a silent pre-frame close also needs the
  // HTTP fallback. Signal the disconnect once so the store can back off independently of HTTP.
  const onDisconnect = () => {
    if (pending.signal.aborted || finished) return;
    finished = true;
    if (terminalUnavailable) {
      callbacks.onClose?.("end");
      return;
    }
    callbacks.onClose?.("disconnect");
    if (!receivedSnapshot && !pending.signal.aborted) readSnapshot();
  };

  let socket: WebSocket;
  try {
    socket = new WebSocket(resolveMuxWebSocketUrl());
  } catch {
    onDisconnect();
    return () => pending.abort();
  }

  socket.addEventListener("open", () => {
    if (pending.signal.aborted || finished) {
      socket.close();
      return;
    }
    socket.send(
      JSON.stringify({
        type: "open",
        streamId,
        endpoint: RELATED_THREADS_FOLLOW_METHOD,
        payload: { args: request },
      }),
    );
  });

  socket.addEventListener("message", (event) => {
    if (pending.signal.aborted || finished) return;
    let parsed: {
      type?: string;
      streamId?: string;
      value?: unknown;
      error?: { code?: string; message?: string };
    };
    try {
      parsed = JSON.parse(String(event.data)) as typeof parsed;
    } catch {
      return;
    }
    if (parsed.streamId !== streamId) return;
    if (parsed.type === "item" && parsed.value && typeof parsed.value === "object") {
      const frame = parsed.value as RelatedThreadFollowFrame;
      if (frame.type === "snapshot") receivedSnapshot = true;
      // A verified archived parent may become visible again on this same subscription.
      terminalUnavailable =
        (frame.type === "unavailable" &&
          frame.code !== RELATED_PARENT_UNAVAILABLE &&
          !isRetryableRelatedThreadReadError(frame.code)) ||
        (frame.type === "status" && frame.state === "unavailable");
      callbacks.onFrame(frame);
    } else if (parsed.type === "error") {
      finished = true;
      callbacks.onClose?.("end");
      callbacks.onError(
        parsed.error?.code ?? "related-thread/unavailable",
        parsed.error?.message ?? "Related thread stream failed.",
      );
      socket.close();
    } else if (parsed.type === "end") {
      finished = true;
      callbacks.onClose?.("end");
      socket.close();
    }
  });

  socket.addEventListener("close", onDisconnect);
  socket.addEventListener("error", onDisconnect);

  return () => {
    if (pending.signal.aborted) return;
    pending.abort();
    if (socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "cancel", streamId }));
      } catch {
        // Ignore cancel errors.
      }
    }
    try {
      socket.close();
    } catch {
      // Ignore close errors.
    }
  };
}
