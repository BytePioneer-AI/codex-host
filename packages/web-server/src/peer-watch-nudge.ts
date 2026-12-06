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

export function isWatchRelevantPeerMethod(method: string): boolean {
  return WATCH_RELEVANT_METHODS.has(method);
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
}): { close(): void } {
  const { hostId, peerRealtime, sendNudge } = options;
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  let closed = false;
  let hostWidePending = false;
  const pendingThreadIds = new Set<string>();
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
    if (hostWidePending) {
      hostWidePending = false;
      pendingThreadIds.clear();
      fire({ hostId });
      return;
    }
    if (pendingThreadIds.size === 0) return;
    const threadIds = [...pendingThreadIds];
    pendingThreadIds.clear();
    for (const threadId of threadIds) {
      fire({ hostId, threadId });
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
      hostWidePending = true;
      pendingThreadIds.clear();
      scheduleFlush();
      return;
    }
    if (event.type === "changed" && isWatchRelevantPeerMethod(event.method)) {
      if (!hostWidePending) {
        pendingThreadIds.add(event.threadId);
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
      hostWidePending = false;
      pendingThreadIds.clear();
    },
  };
}
