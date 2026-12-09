import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_LIST_METHOD,
  RELATED_THREADS_READ_METHOD,
  type RelatedThreadFollowFrame,
  type RelatedThreadFollowRequest,
  type RelatedThreadListRequest,
  type RelatedThreadListResponse,
  type RelatedThreadProbeResponse,
  type RelatedThreadReadRequest,
  type RelatedThreadReadResponse,
} from "@codexhost/shared-contracts";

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
    throw new RelatedThreadsApiError(`HTTP ${String(response.status)}`, "gateway/http");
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

function resolveMuxWebSocketUrl(): string {
  const url = new URL("api/remote.mux", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export interface FollowRelatedThreadCallbacks {
  readonly onFrame: (frame: RelatedThreadFollowFrame) => void;
  readonly onError: (code: string, message: string) => void;
  readonly onClose?: () => void;
}

/**
 * Subscribe to the authenticated `/api/remote.mux` private stream for one verified related Thread.
 * Returns a disposer that closes the stream cleanly without stopping the underlying Thread.
 */
export function followRelatedThread(
  request: RelatedThreadFollowRequest,
  callbacks: FollowRelatedThreadCallbacks,
): () => void {
  if (typeof WebSocket === "undefined") {
    let disposed = false;
    void readRelatedThread(request).then(
      (snapshot) => {
        if (disposed) return;
        callbacks.onFrame({
          type: "snapshot",
          epoch: snapshot.epoch,
          summary: snapshot.summary,
          turns: snapshot.turns,
          nextCursor: snapshot.nextCursor,
          hasOlder: snapshot.hasOlder,
          liveSupported: false,
        });
      },
      (error: unknown) => {
        if (disposed) return;
        const code = error instanceof RelatedThreadsApiError ? error.code : "related-thread/error";
        callbacks.onError(code, error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      disposed = true;
    };
  }

  const streamId = randomUUID();
  let disposed = false;
  let receivedAnyFrame = false;
  let socket: WebSocket;
  try {
    socket = new WebSocket(resolveMuxWebSocketUrl());
  } catch (error) {
    callbacks.onError(
      "related-thread/stream-unavailable",
      error instanceof Error ? error.message : String(error),
    );
    return () => {};
  }

  socket.addEventListener("open", () => {
    if (disposed) {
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
    if (disposed) return;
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
      receivedAnyFrame = true;
      callbacks.onFrame(parsed.value as RelatedThreadFollowFrame);
    } else if (parsed.type === "error") {
      callbacks.onError(
        parsed.error?.code ?? "related-thread/unavailable",
        parsed.error?.message ?? "Related thread stream failed.",
      );
      socket.close();
    } else if (parsed.type === "end") {
      callbacks.onClose?.();
      socket.close();
    }
  });

  socket.addEventListener("close", () => {
    if (disposed) return;
    if (receivedAnyFrame) {
      callbacks.onFrame({ type: "status", state: "reconnecting" });
    }
    callbacks.onClose?.();
  });

  socket.addEventListener("error", () => {
    if (disposed) return;
    if (!receivedAnyFrame) {
      // Fall back to one-shot read if the WebSocket fails before delivering a snapshot.
      void readRelatedThread(request).then(
        (snapshot) => {
          if (disposed) return;
          callbacks.onFrame({
            type: "snapshot",
            epoch: snapshot.epoch,
            summary: snapshot.summary,
            turns: snapshot.turns,
            nextCursor: snapshot.nextCursor,
            hasOlder: snapshot.hasOlder,
            liveSupported: false,
          });
        },
        (error: unknown) => {
          if (disposed) return;
          const code =
            error instanceof RelatedThreadsApiError ? error.code : "related-thread/unavailable";
          callbacks.onError(code, error instanceof Error ? error.message : String(error));
        },
      );
    }
  });

  return () => {
    if (disposed) return;
    disposed = true;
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
