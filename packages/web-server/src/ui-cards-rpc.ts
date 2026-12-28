import {
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
  remotePeerHostIdSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { remoteGroupRoomIdentity } from "./groups.ts";
import { remoteSessionIdentity } from "./remote-sessions.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

export const UI_CARDS_CHANGED_WEB_EVENT = "codexhost/ui-cards-changed";

export type UiCardsHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

export interface UiCardsPeerChangeEvent {
  readonly hostId: string;
  readonly cardId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
}

export interface UiCardsPeerSource {
  peerHost(hostId: string): UiCardsHostClient | undefined;
  onUiCardChange?(listener: (event: UiCardsPeerChangeEvent) => void): () => void;
}

const WEB_UI_CARD_RPC_METHODS = [
  UI_CARDS_LIST_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function resolveTarget(
  rawArgs: unknown,
  localHost: UiCardsHostClient,
  peers?: UiCardsPeerSource,
): { readonly host: UiCardsHostClient; readonly params: Record<string, unknown> } {
  const params = asRecord(rawArgs);
  let targetHostId: string | undefined;

  if (typeof params.hostId === "string") {
    const trimmed = params.hostId.trim();
    delete params.hostId;
    if (trimmed.length > 0 && trimmed !== "local") {
      const parsed = remotePeerHostIdSchema.safeParse(trimmed);
      if (!parsed.success) {
        throw new RpcError("remote/host-invalid", "Invalid remote hostId");
      }
      targetHostId = parsed.data;
    }
  } else if (params.hostId === undefined) {
    delete params.hostId;
  }

  if (typeof params.threadId === "string") {
    const remoteThread = remoteSessionIdentity(params.threadId);
    if (remoteThread !== undefined) {
      if (targetHostId !== undefined && targetHostId !== remoteThread.hostId) {
        throw new RpcError("remote/host-mismatch", "Remote threadId hostId mismatch");
      }
      targetHostId = remoteThread.hostId;
      params.threadId = remoteThread.threadId;
    }
  }

  if (typeof params.roomId === "string") {
    const remoteRoom = remoteGroupRoomIdentity(params.roomId);
    if (remoteRoom !== undefined) {
      if (targetHostId !== undefined && targetHostId !== remoteRoom.hostId) {
        throw new RpcError("remote/host-mismatch", "Remote roomId hostId mismatch");
      }
      targetHostId = remoteRoom.hostId;
      params.roomId = remoteRoom.roomId;
    }
  }

  if (targetHostId === undefined) {
    return { host: localHost, params };
  }
  const peerHost = peers?.peerHost(targetHostId);
  if (!peerHost) {
    throw new RpcError("remote/host-unavailable", `Remote Host ${targetHostId} is unavailable`);
  }
  return { host: peerHost, params };
}

/**
 * Bridges Web UI `POST api/codexhost/uiCards/*` RPCs and `codexhost/ui-cards-changed`
 * EventHub notifications across the local shared Host and paired remote Peers.
 */
export class WebUiCards {
  private readonly unsubscribeLocal: (() => void) | undefined;
  private readonly unsubscribeRemote: (() => void) | undefined;
  private closed = false;

  constructor(
    private readonly host: UiCardsHostClient,
    private readonly events: Pick<EventHub, "emit">,
    private readonly peers?: UiCardsPeerSource,
  ) {
    this.unsubscribeLocal = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "ui-cards-changed") {
        this.events.emit(UI_CARDS_CHANGED_WEB_EVENT, {
          ...(event.cardId !== undefined ? { cardId: event.cardId } : {}),
          ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
          ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
        });
      } else if (event.type === "hello") {
        this.events.emit(UI_CARDS_CHANGED_WEB_EVENT, {});
      }
    });
    this.unsubscribeRemote = peers?.onUiCardChange?.((event) => {
      if (this.closed) return;
      this.events.emit(UI_CARDS_CHANGED_WEB_EVENT, {
        hostId: event.hostId,
        ...(event.cardId !== undefined ? { cardId: event.cardId } : {}),
        ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
        ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
      });
    });
  }

  register(rpc: RpcRegistry): void {
    for (const method of WEB_UI_CARD_RPC_METHODS) {
      rpc.register(method, async (args) => {
        const { host, params } = resolveTarget(args, this.host, this.peers);
        return host.request(method, params);
      });
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribeLocal?.();
    this.unsubscribeRemote?.();
  }
}

export function createWebUiCards(
  host: UiCardsHostClient,
  events: Pick<EventHub, "emit">,
  peers?: UiCardsPeerSource,
): WebUiCards {
  return new WebUiCards(host, events, peers);
}
