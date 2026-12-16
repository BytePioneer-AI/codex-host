/** Web SSE transport for page-owned client entry reconciliation and rebuilt code replacement. */
import type { Context } from "@deepseek-ai/cordis";
import type { PluginsEventParseResult } from "../events.ts";
import { EVENTS_ROUTE, parsePluginsEventFrame } from "../events.ts";

export type { PluginsEventFrame } from "../events.ts";

/** Cordis plugin name. */
export const name = "client-hmr";

/** Required service: the client module system whose entry controller handles received frames. */
export const inject = ["modules"];

const LOCK_AND_CHANNEL_NAME = "codexhost:client-hmr:v1";

function scopedHmrChannelName(): string {
  const g = (
    globalThis as {
      __CODEXHOST_RELAY_V2__?: { hostId?: unknown; getState?: () => { hostId?: unknown } };
    }
  ).__CODEXHOST_RELAY_V2__;
  if (typeof g !== "object" || g === null) return LOCK_AND_CHANNEL_NAME;
  let hostId = typeof g.hostId === "string" ? g.hostId.trim() : "";
  if (!hostId) {
    try {
      const fromState = g.getState?.()?.hostId;
      hostId = typeof fromState === "string" ? fromState.trim() : "";
    } catch {
      hostId = "";
    }
  }
  return hostId ? `${LOCK_AND_CHANNEL_NAME}:${encodeURIComponent(hostId)}` : LOCK_AND_CHANNEL_NAME;
}

type HmrBroadcastPayload = { readonly type: "frame"; readonly raw: string };

function canCoordinateAcrossTabs(): boolean {
  return (
    typeof BroadcastChannel === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function"
  );
}

/**
 * Forward graph snapshots and rebuilds to the page's shared serial controller.
 * @param ctx - Plugin context with the client module system.
 */
export function apply(ctx: Context): void {
  const entries = ctx.modules.entries;
  const handle = (frame: Extract<PluginsEventParseResult, { kind: "frame" }>["frame"]): void => {
    if (frame.type === "shell") {
      location.reload();
      return;
    }
    const run =
      frame.type === "graph"
        ? Promise.resolve().then(() => entries.sync(frame.graph))
        : entries.reload(frame.id, frame.rev);
    void run.catch((error: unknown) => {
      ctx.logger.error(error);
    });
  };

  const parseFrame = (
    raw: string,
  ): Extract<PluginsEventParseResult, { kind: "frame" }>["frame"] | undefined => {
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      // Wire boundary: a malformed transport frame is dropped loudly.
      ctx.logger.warn(`client-hmr: unparseable event frame: ${raw}`);
      return undefined;
    }
    const parsed = parsePluginsEventFrame(value);
    if (parsed.kind === "invalid") {
      ctx.logger.warn(`client-hmr: invalid event frame: ${raw}`);
      return undefined;
    }
    return parsed.kind === "frame" ? parsed.frame : undefined;
  };

  const openSources = (receive: (event: MessageEvent<string>) => void): (() => void) => {
    const source = new EventSource(EVENTS_ROUTE);
    source.addEventListener("message", receive);
    // CodexHost's static shell has a separate development-only reload channel;
    // graph and rebuilt delivery remain entirely on the official transport.
    const shell = (globalThis as { __CODEXHOST_DEV_WEB_UI__?: boolean }).__CODEXHOST_DEV_WEB_UI__
      ? new EventSource("plugins/shell-events")
      : undefined;
    shell?.addEventListener("message", receive);
    return () => {
      source.close();
      shell?.close();
    };
  };

  ctx.effect(() => {
    if (!canCoordinateAcrossTabs()) {
      return openSources((event) => {
        const frame = parseFrame(event.data);
        if (frame) handle(frame);
      });
    }

    // Coordinate across same-origin tabs via Web Locks + BroadcastChannel so N open
    // tabs never exhaust the browser's 6-connection per-origin HTTP/1.1 pool.
    const doc = typeof document === "undefined" ? undefined : document;
    const lockAndChannelName = scopedHmrChannelName();
    const channel = new BroadcastChannel(lockAndChannelName);
    let disposed = false;
    let isLeader = false;
    let lockAbort: AbortController | undefined;
    let releaseLock: (() => void) | undefined;
    let closeSources: (() => void) | undefined;

    const closeActiveSources = (): void => {
      closeSources?.();
      closeSources = undefined;
    };

    const stopLeadership = (): void => {
      isLeader = false;
      closeActiveSources();
      lockAbort?.abort();
      lockAbort = undefined;
      const release = releaseLock;
      releaseLock = undefined;
      release?.();
    };

    const startLeadership = (): void => {
      if (disposed || doc?.visibilityState === "hidden" || isLeader || lockAbort !== undefined) {
        return;
      }
      const controller = new AbortController();
      lockAbort = controller;
      void navigator.locks
        .request(lockAndChannelName, { signal: controller.signal }, async () => {
          if (disposed || controller.signal.aborted || doc?.visibilityState === "hidden") return;
          isLeader = true;
          closeSources = openSources((event) => {
            if (disposed || !isLeader) return;
            const frame = parseFrame(event.data);
            if (!frame) return;
            // Broadcast before handling so follower tabs receive shell reloads before this tab navigates.
            try {
              channel.postMessage({ type: "frame", raw: event.data } satisfies HmrBroadcastPayload);
            } catch {
              // Ignore closed-channel races during teardown.
            }
            handle(frame);
          });
          await new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
        })
        .catch(() => {
          // Expected AbortError when the tab hides or disposes before acquiring leadership.
        })
        .finally(() => {
          if (lockAbort === controller) lockAbort = undefined;
        });
    };

    const onChannelMessage = (event: MessageEvent<unknown>): void => {
      if (disposed || isLeader) return;
      const payload = event.data as Partial<HmrBroadcastPayload> | null | undefined;
      if (payload?.type !== "frame" || typeof payload.raw !== "string") return;
      const frame = parseFrame(payload.raw);
      if (frame) handle(frame);
    };
    channel.addEventListener("message", onChannelMessage);

    const onVisibilityChange = (): void => {
      if (disposed) return;
      if (doc?.visibilityState === "hidden") {
        stopLeadership();
        return;
      }
      startLeadership();
    };
    doc?.addEventListener("visibilitychange", onVisibilityChange);

    startLeadership();

    return () => {
      disposed = true;
      stopLeadership();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      channel.removeEventListener("message", onChannelMessage);
      channel.close();
    };
  }, "client-hmr: event source");
}
