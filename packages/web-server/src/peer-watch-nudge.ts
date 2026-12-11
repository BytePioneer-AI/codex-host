import type { HostClientUpdate } from "@codexhost/desktop-control";
import type { PeerWatchNudgeParams } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";

const DEFAULT_COALESCE_MS = 50;

const WATCH_RELEVANT_METHODS = new Set([
  "turn/completed",
  "thread/status/changed",
  "thread/deleted",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "codexhost/thread/questions/updated",
  "nativeInteractionError",
]);

const GROUP_EXTRA_RELEVANT_METHODS = new Set([
  "turn/started",
  "thread/compacted",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "serverRequest/resolved",
]);

export function isWatchRelevantPeerMethod(method: string): boolean {
  return WATCH_RELEVANT_METHODS.has(method);
}

export function isGroupRelevantPeerMethod(method: string): boolean {
  return WATCH_RELEVANT_METHODS.has(method) || GROUP_EXTRA_RELEVANT_METHODS.has(method);
}

/**
 * Translates a paired remote Peer's realtime invalidation stream into coalesced,
 * fire-and-forget watch nudges for the local Host Runtime.
 */
export function attachPeerWatchNudge(options: {
  hostId: string;
  peerRealtime: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe">;
  sendNudge: (params: PeerWatchNudgeParams) => Promise<unknown> | unknown;
  coalesceMs?: number;
  /** Also forward offline, compaction, deletion, and approval events for cross-host group monitors. */
  includeGroupEvents?: boolean;
}): { close(): void } {
  const { hostId, peerRealtime, sendNudge } = options;
  const includeGroupEvents = options.includeGroupEvents === true;
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  let closed = false;
  let hostWidePendingEvent: "online" | "offline" | undefined;
  const pendingThreadEvents = new Map<
    string,
    { event?: "changed" | "compacted" | "deleted"; method?: string }
  >();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const fire = (params: PeerWatchNudgeParams): void => {
    try {
      void Promise.resolve(sendNudge(params)).catch(() => undefined);
    } catch {
      // Best-effort wakeup; Host Runtime fallback polling covers transient delivery errors.
    }
  };

  const flush = (): void => {
    timer = undefined;
    if (closed) return;
    if (hostWidePendingEvent !== undefined) {
      const event = hostWidePendingEvent;
      hostWidePendingEvent = undefined;
      pendingThreadEvents.clear();
      fire(event === "offline" ? { hostId, event: "offline" } : { hostId });
      return;
    }
    if (pendingThreadEvents.size === 0) return;
    const entries = [...pendingThreadEvents.entries()];
    pendingThreadEvents.clear();
    for (const [threadId, entry] of entries) {
      fire({
        hostId,
        threadId,
        ...(entry.event !== undefined ? { event: entry.event } : {}),
        ...(entry.method !== undefined ? { method: entry.method } : {}),
      });
    }
  };

  const scheduleFlush = (): void => {
    if (closed) return;
    if (coalesceMs === 0) {
      flush();
      return;
    }
    if (timer !== undefined) return;
    timer = setTimeout(flush, coalesceMs);
    timer.unref?.();
  };

  const unsubscribe = peerRealtime.subscribe((event: HostClientUpdate) => {
    if (closed) return;
    if (event.type === "hello" || (event.type === "connection" && event.online)) {
      hostWidePendingEvent = "online";
      pendingThreadEvents.clear();
      scheduleFlush();
      return;
    }
    if (includeGroupEvents && event.type === "connection" && !event.online) {
      hostWidePendingEvent = "offline";
      pendingThreadEvents.clear();
      scheduleFlush();
      return;
    }
    if (
      event.type === "changed" &&
      (includeGroupEvents
        ? isGroupRelevantPeerMethod(event.method)
        : isWatchRelevantPeerMethod(event.method))
    ) {
      if (hostWidePendingEvent === undefined) {
        if (!includeGroupEvents) {
          pendingThreadEvents.set(event.threadId, {});
        } else {
          const prev = pendingThreadEvents.get(event.threadId);
          const nextKind: "changed" | "compacted" | "deleted" =
            event.method === "thread/deleted"
              ? "deleted"
              : event.method === "thread/compacted"
                ? "compacted"
                : "changed";
          if (prev?.event !== "deleted") {
            pendingThreadEvents.set(event.threadId, {
              event: prev?.event === "compacted" && nextKind === "changed" ? "compacted" : nextKind,
              method: event.method,
            });
          }
        }
      }
      scheduleFlush();
    }
  });

  return {
    close(): void {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      hostWidePendingEvent = undefined;
      pendingThreadEvents.clear();
    },
  };
}
