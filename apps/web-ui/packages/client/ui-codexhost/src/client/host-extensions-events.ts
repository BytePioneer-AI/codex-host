/**
 * Shared NDJSON event stream subscriber for `GET api/ch/v1/events`.
 *
 * Shares a single connection per browser tab via per-document ref-counting and coordinates
 * across visible same-origin tabs via Web Locks + BroadcastChannel so concurrent tabs do not
 * exhaust the browser's HTTP/1.1 per-origin connection pool.
 */
import {
  AGENT_ROLES_CAPABILITY,
  GROUP_ROOMS_CAPABILITY,
  THREAD_SECTION_CAPABILITY,
  type StateVector,
  type StateVectorKey,
} from "@codexhost/shared-contracts/constants";
import { ARTIFACTS_CAPABILITY } from "@codexhost/shared-contracts/artifacts";
import { UI_CARDS_CAPABILITY, type ClientChannelCursor } from "@codexhost/shared-contracts";
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";

const SYNC_BRIDGE_KEY = Symbol.for("codexhost.connection.sync-bridge.v1");
const PRIMARY_LIVENESS_WAIT_FALLBACK_MS = 2_000;
const EXTENSION_STREAM_STATE_KEYS: readonly StateVectorKey[] = [
  "extensionsRev",
  "modelsRev",
  "catalogRev",
];

interface ConnectionSyncBridge {
  readonly latestGeneration?: {
    readonly id: number;
    readonly stateVector: StateVector | undefined;
    readonly changedSubsystems: ReadonlySet<StateVectorKey> | undefined;
  };
  readonly livenessState: "idle" | "probing" | "reconnecting" | "confirmed";
  readonly livenessListeners: Set<() => void>;
}

function readConnectionSyncBridge(): ConnectionSyncBridge | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[SYNC_BRIDGE_KEY] as
    ConnectionSyncBridge | undefined;
}

export interface HostUiCardsChangedPayload {
  readonly cardId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
}

export interface HostArtifactsChangedPayload {
  readonly artifactId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly reason?: string | undefined;
}

export interface SubscribeHostExtensionEventsOptions {
  readonly document?: Document | undefined;
  readonly onExtensionsChanged?: (revision: number) => void;
  readonly onThreadTreeChanged?: (() => void) | undefined;
  readonly onGroupsChanged?: ((roomId?: string) => void) | undefined;
  readonly onUiCardsChanged?: ((payload: HostUiCardsChangedPayload) => void) | undefined;
  readonly onArtifactsChanged?: ((payload: HostArtifactsChangedPayload) => void) | undefined;
  readonly onHarnessInspectionChanged?:
    ((harnessId: string, directoryChanged?: boolean) => void) | undefined;
  readonly onReconnect?: (() => void) | undefined;
}

type EventListener = Omit<SubscribeHostExtensionEventsOptions, "document">;

type BroadcastPayload =
  | { readonly type: "extensions-changed"; readonly revision: number }
  | { readonly type: "thread-tree-changed" }
  | { readonly type: "groups-changed"; readonly roomId?: string }
  | {
      readonly type: "ui-cards-changed";
      readonly cardId?: string;
      readonly threadId?: string;
      readonly roomId?: string;
    }
  | {
      readonly type: "artifacts-changed";
      readonly artifactId?: string;
      readonly threadId?: string;
      readonly roomId?: string;
      readonly reason?: string;
    }
  | {
      readonly type: "harness-inspection-changed";
      readonly harnessId: string;
      readonly directoryChanged?: boolean;
    }
  | { readonly type: "reconnect" };

const THREAD_TREE_EVENT_PATTERN =
  /tree\/changed|handoff|pins\/changed|name\/updated|title|archiv|turn\/(started|completed)|status\/changed|questions\/updated|serverRequest\/resolved|thread\/start/u;

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const LOCK_AND_CHANNEL_NAME = "codexhost:host-extensions-events:v1";

interface SharedStreamHandle {
  subscribe(listener: EventListener): () => void;
}

// The Web bootstrap and the CodexHost UI plugin bundle this module separately.
// Put the ref-counted stream on the document so both bundles use the same connection.
const STREAM_KEY = Symbol.for("codexhost.host-extension-events.v1");
type StreamDocument = Document & { [STREAM_KEY]?: SharedStreamHandle };
let fallbackStream: SharedStreamHandle | undefined;

function canCoordinateAcrossTabs(): boolean {
  return (
    typeof BroadcastChannel === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function"
  );
}

function createSharedEventStream(
  doc: Document | undefined,
  onEmpty: () => void,
): SharedStreamHandle {
  const listeners = new Set<EventListener>();
  const crossTab = canCoordinateAcrossTabs();
  const lockAndChannelName = scopeRelayV2StorageKey(LOCK_AND_CHANNEL_NAME);
  const channel = crossTab ? new BroadcastChannel(lockAndChannelName) : undefined;

  let disposed = false;
  let isLeader = false;
  let hasConnectedOnce = false;
  let cursor: ClientChannelCursor | undefined;
  let streamAbort: AbortController | undefined;
  let lockAbort: AbortController | undefined;
  let releaseLock: (() => void) | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let livenessWaitCleanup: (() => void) | undefined;
  let lastObservedGenerationId = readConnectionSyncBridge()?.latestGeneration?.id;
  let backoffMs = INITIAL_BACKOFF_MS;

  const emitExtensionsChanged = (revision: number, propagate: boolean): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener.onExtensionsChanged?.(revision);
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({ type: "extensions-changed", revision } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const emitReconnect = (propagate: boolean): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener.onReconnect?.();
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({ type: "reconnect" } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const emitThreadTreeChanged = (propagate: boolean): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener.onThreadTreeChanged?.();
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({ type: "thread-tree-changed" } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const emitGroupsChanged = (roomId: string | undefined, propagate: boolean): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener.onGroupsChanged?.(roomId);
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({
          type: "groups-changed",
          ...(roomId === undefined ? {} : { roomId }),
        } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const emitUiCardsChanged = (payload: HostUiCardsChangedPayload, propagate: boolean): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener.onUiCardsChanged?.(payload);
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({
          type: "ui-cards-changed",
          ...(payload.cardId === undefined ? {} : { cardId: payload.cardId }),
          ...(payload.threadId === undefined ? {} : { threadId: payload.threadId }),
          ...(payload.roomId === undefined ? {} : { roomId: payload.roomId }),
        } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const emitArtifactsChanged = (payload: HostArtifactsChangedPayload, propagate: boolean): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener.onArtifactsChanged?.(payload);
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({
          type: "artifacts-changed",
          ...(payload.artifactId === undefined ? {} : { artifactId: payload.artifactId }),
          ...(payload.threadId === undefined ? {} : { threadId: payload.threadId }),
          ...(payload.roomId === undefined ? {} : { roomId: payload.roomId }),
          ...(payload.reason === undefined ? {} : { reason: payload.reason }),
        } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const emitHarnessInspectionChanged = (
    harnessId: string,
    propagate: boolean,
    directoryChanged?: boolean,
  ): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        if (directoryChanged === undefined) listener.onHarnessInspectionChanged?.(harnessId);
        else listener.onHarnessInspectionChanged?.(harnessId, directoryChanged);
      } catch {
        // Isolate subscriber errors.
      }
    }
    if (propagate && channel) {
      try {
        channel.postMessage({
          type: "harness-inspection-changed",
          harnessId,
          ...(directoryChanged === undefined ? {} : { directoryChanged }),
        } satisfies BroadcastPayload);
      } catch {
        // Ignore closed-channel races during teardown.
      }
    }
  };

  const cancelLivenessWait = (): void => {
    const cleanup = livenessWaitCleanup;
    livenessWaitCleanup = undefined;
    cleanup?.();
  };

  const clearReconnect = (): void => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const abortStream = (): void => {
    streamAbort?.abort();
    streamAbort = undefined;
  };

  const scheduleReconnect = (): void => {
    clearReconnect();
    if (disposed || !isLeader || doc?.visibilityState === "hidden") return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, delay);
  };

  const connect = async (): Promise<void> => {
    if (disposed || !isLeader || doc?.visibilityState === "hidden") return;
    abortStream();
    const controller = new AbortController();
    streamAbort = controller;

    const params = new URLSearchParams({
      [THREAD_SECTION_CAPABILITY]: "1",
      [GROUP_ROOMS_CAPABILITY]: "1",
      [AGENT_ROLES_CAPABILITY]: "1",
      [UI_CARDS_CAPABILITY]: "1",
      [ARTIFACTS_CAPABILITY]: "1",
    });
    if (cursor !== undefined) {
      params.set("epoch", cursor.epoch);
      params.set("after", String(cursor.sequence));
    }
    const query = `?${params.toString()}`;

    try {
      const response = await fetch(`api/ch/v1/events${query}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/x-ndjson" },
        signal: controller.signal,
      });

      // Project links have a scoped mux, without the Host-wide event feed.
      if (response.status === 403) {
        controller.abort();
        return;
      }
      if (!response.ok || response.body === null) {
        scheduleReconnect();
        return;
      }

      backoffMs = INITIAL_BACKOFF_MS;
      if (hasConnectedOnce && cursor === undefined) {
        emitReconnect(true);
      }
      hasConnectedOnce = true;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done || disposed || !isLeader || controller.signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            try {
              const raw: unknown = JSON.parse(line);
              if (
                typeof raw === "object" &&
                raw !== null &&
                typeof (raw as { cursor?: unknown }).cursor === "object" &&
                (raw as { cursor?: unknown }).cursor !== null
              ) {
                const rawCursor = (raw as { cursor: Record<string, unknown> }).cursor;
                if (
                  typeof rawCursor.epoch === "string" &&
                  typeof rawCursor.sequence === "number" &&
                  Number.isInteger(rawCursor.sequence) &&
                  rawCursor.sequence >= 0
                ) {
                  cursor = { epoch: rawCursor.epoch, sequence: rawCursor.sequence };
                  const event = raw as Record<string, unknown>;
                  if (event.type === "extensions-changed" && typeof event.revision === "number") {
                    emitExtensionsChanged(event.revision, true);
                  } else if (
                    event.type === "harness-inspection-changed" &&
                    typeof event.harnessId === "string"
                  ) {
                    emitHarnessInspectionChanged(
                      event.harnessId,
                      true,
                      typeof event.directoryChanged === "boolean"
                        ? event.directoryChanged
                        : undefined,
                    );
                  } else if (event.type === "groups-changed") {
                    emitGroupsChanged(
                      typeof event.roomId === "string" ? event.roomId : undefined,
                      true,
                    );
                  } else if (event.type === "ui-cards-changed") {
                    emitUiCardsChanged(
                      {
                        ...(typeof event.cardId === "string" ? { cardId: event.cardId } : {}),
                        ...(typeof event.threadId === "string" ? { threadId: event.threadId } : {}),
                        ...(typeof event.roomId === "string" ? { roomId: event.roomId } : {}),
                      },
                      true,
                    );
                  } else if (event.type === "artifacts-changed") {
                    emitArtifactsChanged(
                      {
                        ...(typeof event.artifactId === "string"
                          ? { artifactId: event.artifactId }
                          : {}),
                        ...(typeof event.threadId === "string" ? { threadId: event.threadId } : {}),
                        ...(typeof event.roomId === "string" ? { roomId: event.roomId } : {}),
                        ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
                      },
                      true,
                    );
                  } else if (
                    event.type === "changed" &&
                    typeof event.method === "string" &&
                    THREAD_TREE_EVENT_PATTERN.test(event.method)
                  ) {
                    emitThreadTreeChanged(true);
                  } else if (event.type === "hello" && event.reset === true) {
                    emitReconnect(true);
                  }
                }
              }
            } catch {
              // Ignore malformed heartbeat or non-JSON lines.
            }
          }
          newlineIndex = buffer.indexOf("\n");
        }
      }
    } catch {
      // Transport drop or abort; reconnect below if still active leader.
    } finally {
      if (streamAbort === controller) {
        streamAbort = undefined;
      }
      if (!disposed && isLeader && !controller.signal.aborted) {
        scheduleReconnect();
      }
    }
  };

  const stopLeadership = (): void => {
    isLeader = false;
    clearReconnect();
    abortStream();
    lockAbort?.abort();
    lockAbort = undefined;
    const release = releaseLock;
    releaseLock = undefined;
    release?.();
  };

  const startLeadership = (): void => {
    if (disposed || doc?.visibilityState === "hidden") return;
    if (!crossTab) {
      if (isLeader) return;
      isLeader = true;
      backoffMs = INITIAL_BACKOFF_MS;
      void connect();
      return;
    }
    if (isLeader || lockAbort !== undefined) return;
    const controller = new AbortController();
    lockAbort = controller;
    void navigator.locks
      .request(lockAndChannelName, { signal: controller.signal }, async () => {
        if (disposed || controller.signal.aborted || doc?.visibilityState === "hidden") return;
        isLeader = true;
        backoffMs = INITIAL_BACKOFF_MS;
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
          // If this tab takes over leadership without a resume cursor, resync subscribers.
          if (hasConnectedOnce && cursor === undefined) emitReconnect(false);
          void connect();
        });
      })
      .catch(() => {
        // Expected AbortError when tab hides or all subscribers disconnect before acquiring lock.
      })
      .finally(() => {
        if (lockAbort === controller) lockAbort = undefined;
      });
  };

  const onChannelMessage = (event: MessageEvent<unknown>): void => {
    if (disposed || isLeader) return;
    const payload = event.data as Partial<BroadcastPayload> | null | undefined;
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "extensions-changed" && typeof payload.revision === "number") {
      emitExtensionsChanged(payload.revision, false);
    } else if (payload.type === "thread-tree-changed") {
      emitThreadTreeChanged(false);
    } else if (payload.type === "groups-changed") {
      emitGroupsChanged(typeof payload.roomId === "string" ? payload.roomId : undefined, false);
    } else if (payload.type === "ui-cards-changed") {
      emitUiCardsChanged(
        {
          ...(typeof payload.cardId === "string" ? { cardId: payload.cardId } : {}),
          ...(typeof payload.threadId === "string" ? { threadId: payload.threadId } : {}),
          ...(typeof payload.roomId === "string" ? { roomId: payload.roomId } : {}),
        },
        false,
      );
    } else if (payload.type === "artifacts-changed") {
      emitArtifactsChanged(
        {
          ...(typeof payload.artifactId === "string" ? { artifactId: payload.artifactId } : {}),
          ...(typeof payload.threadId === "string" ? { threadId: payload.threadId } : {}),
          ...(typeof payload.roomId === "string" ? { roomId: payload.roomId } : {}),
          ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
        },
        false,
      );
    } else if (
      payload.type === "harness-inspection-changed" &&
      typeof payload.harnessId === "string"
    ) {
      emitHarnessInspectionChanged(
        payload.harnessId,
        false,
        typeof payload.directoryChanged === "boolean" ? payload.directoryChanged : undefined,
      );
    } else if (payload.type === "reconnect") {
      emitReconnect(false);
    }
  };
  channel?.addEventListener("message", onChannelMessage);

  const resumeAfterForeground = (): void => {
    if (disposed || doc?.visibilityState === "hidden") return;
    const bridge = readConnectionSyncBridge();
    const latestGeneration = bridge?.latestGeneration;
    if (latestGeneration !== undefined && latestGeneration.id !== lastObservedGenerationId) {
      lastObservedGenerationId = latestGeneration.id;
      const changed = latestGeneration.changedSubsystems;
      if (changed === undefined || EXTENSION_STREAM_STATE_KEYS.some((key) => changed.has(key))) {
        emitReconnect(false);
      }
    } else if (bridge === undefined && cursor === undefined && hasConnectedOnce) {
      emitReconnect(false);
    }
    startLeadership();
  };

  const waitForPrimaryLivenessThenResume = (): void => {
    cancelLivenessWait();
    const bridge = readConnectionSyncBridge();
    if (bridge === undefined || bridge.livenessState === "idle") {
      resumeAfterForeground();
      return;
    }
    let finished = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let deferTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (deferTimer !== undefined) clearTimeout(deferTimer);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      bridge.livenessListeners.delete(onLivenessChange);
      livenessWaitCleanup = undefined;
      resumeAfterForeground();
    };
    const onLivenessChange = (): void => {
      if (bridge.livenessState === "confirmed" || bridge.livenessState === "idle") finish();
    };
    const beginWait = (): void => {
      deferTimer = undefined;
      if (finished || disposed || doc?.visibilityState === "hidden") return;
      if (bridge.livenessState === "confirmed" || bridge.livenessState === "idle") {
        finish();
        return;
      }
      bridge.livenessListeners.add(onLivenessChange);
      fallbackTimer = setTimeout(finish, PRIMARY_LIVENESS_WAIT_FALLBACK_MS);
    };
    livenessWaitCleanup = () => {
      finished = true;
      if (deferTimer !== undefined) clearTimeout(deferTimer);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      bridge.livenessListeners.delete(onLivenessChange);
    };
    if (bridge.livenessState === "probing" || bridge.livenessState === "reconnecting") {
      beginWait();
    } else {
      // Yield one macrotask so Connection's visibilitychange handler can mark the primary
      // WebSocket probe active before this secondary stream issues foreground HTTP traffic.
      deferTimer = setTimeout(beginWait, 0);
    }
  };

  const onVisibilityChange = (): void => {
    if (disposed) return;
    if (doc?.visibilityState === "hidden") {
      cancelLivenessWait();
      lastObservedGenerationId = readConnectionSyncBridge()?.latestGeneration?.id;
      stopLeadership();
      return;
    }
    waitForPrimaryLivenessThenResume();
  };
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  startLeadership();

  const destroy = (): void => {
    if (disposed) return;
    disposed = true;
    cancelLivenessWait();
    stopLeadership();
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
    channel?.removeEventListener("message", onChannelMessage);
    channel?.close();
    onEmpty();
  };

  return {
    subscribe(listener: EventListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          destroy();
        }
      };
    },
  };
}

export function subscribeHostExtensionEvents(
  options: SubscribeHostExtensionEventsOptions,
): () => void {
  const { document, ...listener } = options;
  const doc: StreamDocument | undefined = document;
  let shared = doc ? doc[STREAM_KEY] : fallbackStream;
  if (!shared) {
    shared = createSharedEventStream(doc, () => {
      if (doc) delete doc[STREAM_KEY];
      else fallbackStream = undefined;
    });
    if (doc) doc[STREAM_KEY] = shared;
    else fallbackStream = shared;
  }
  return shared.subscribe(listener);
}
