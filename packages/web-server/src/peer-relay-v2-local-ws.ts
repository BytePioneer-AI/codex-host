import type { IncomingMessage } from "node:http";
import type { WebSocket, RawData } from "ws";
import { WsFragmentAssembler } from "./remote-relay-v2/ws-fragments.ts";
import {
  MUX_WS_MAX_MESSAGE_BYTES,
  MUX_WS_OPEN,
  MUX_WS_CLOSE,
  truncateWsCloseReason,
  type MuxFrame,
} from "./remote-relay-v2/crypto.ts";
import { rawDataToBuffer, isSendableWsCloseCode } from "./peer-relay-v2-dial.ts";
const MAX_PENDING_WS_FRAMES = 64;
export interface PendingWsStream {
  ws: WebSocket;
  opened: boolean;
  closed: boolean;
  pending: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Buffer }>;
  rxAssembler: WsFragmentAssembler;
}

/** Bind a local upgrade to one session for the full lifetime of this socket. */
export function attachLocalWs(
  req: IncomingMessage,
  localWs: WebSocket,
  streamId: number,
  streams: Map<number, PendingWsStream>,
  send: (frame: MuxFrame) => boolean,
  payload: (id: number, data: Buffer, binary: boolean) => void,
) {
  const entry: PendingWsStream = {
    ws: localWs,
    opened: false,
    closed: false,
    pending: [],
    rxAssembler: new WsFragmentAssembler(MUX_WS_MAX_MESSAGE_BYTES),
  };
  streams.set(streamId, entry);

  const rawProtocols = req.headers["sec-websocket-protocol"];
  const protocols =
    typeof rawProtocols === "string"
      ? rawProtocols
          .split(",")
          .map((v) => v.trim())
          .filter((v) => v.length > 0)
      : [];

  const opened = send({
    type: MUX_WS_OPEN,
    streamId,
    open: {
      path: req.url && req.url.startsWith("/") ? req.url : "/",
      protocols,
      acceptEncoding: "gzip",
    },
  });
  if (!opened) {
    entry.closed = true;
    streams.delete(streamId);
    localWs.close(1011, "Relay v2 session unavailable");
    return;
  }

  localWs.on("message", (data: RawData, isBinary: boolean) => {
    if (entry.closed) return;
    const buf = rawDataToBuffer(data);
    if (buf.length > MUX_WS_MAX_MESSAGE_BYTES) {
      localWs.close(1009, "message too large");
      return;
    }
    if (!entry.opened) {
      if (entry.pending.length < MAX_PENDING_WS_FRAMES) {
        entry.pending.push(
          isBinary ? { kind: "binary", data: buf } : { kind: "text", text: buf.toString("utf8") },
        );
      }
      return;
    }
    payload(streamId, buf, isBinary);
  });

  localWs.once("close", (code, reason) => {
    if (entry.closed) return;
    entry.closed = true;
    streams.delete(streamId);
    send({
      type: MUX_WS_CLOSE,
      streamId,
      code: isSendableWsCloseCode(code) ? code : 1000,
      reason: truncateWsCloseReason(reason.toString("utf8")),
    });
  });

  localWs.on("error", () => {
    if (entry.closed) return;
    entry.closed = true;
    streams.delete(streamId);
    send({ type: MUX_WS_CLOSE, streamId, code: 1011, reason: "local websocket error" });
  });
}
