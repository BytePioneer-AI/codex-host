import { sign } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { DataDir } from "./store.ts";
import type { AccessTokenStore } from "./access-tokens.ts";
import { normalizedAddress, type RequestTrust } from "./request-trust.ts";
import { relayIdentity } from "./remote-relay/identity.ts";
import { completeServerHandshake, RELAY_V2_MAX_FRAME_BYTES } from "./remote-relay-v2/crypto.ts";
import { attachRelayV2Bridge } from "./remote-relay-v2/bridge.ts";
import { rawDataToBuffer } from "./peer-relay-v2-dial.ts";
import { LAN_PATH, privateV4, transcript } from "./peer-lan.ts";
export { LAN_PATH };
interface ListenerOptions {
  tokens: AccessTokenStore | undefined;
  data: DataDir;
  nodeId: string;
  version: string;
  port: () => number;
  enabled: () => boolean;
  trust: RequestTrust;
}
export class PeerLanListener {
  private readonly server = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_V2_MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });
  constructor(private readonly options: ListenerOptions) {
    options.tokens?.onRevoked((id) => {
      if (!id.startsWith("project:")) this.disconnect();
    });
  }
  get enabled() {
    return this.options.enabled() && !!this.options.tokens;
  }
  disconnect() {
    for (const ws of this.server.clients) ws.terminate();
  }
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const { trust, tokens, data, nodeId, version, port } = this.options;
    const address = normalizedAddress(req.socket.localAddress);
    if (
      !this.enabled ||
      !tokens ||
      this.server.clients.size >= 16 ||
      req.url !== LAN_PATH ||
      req.headers.origin ||
      req.headers.authorization ||
      req.headers.cookie ||
      !trust.isDirectRemoteSocket(req.socket) ||
      !privateV4(address) ||
      !privateV4(normalizedAddress(req.socket.remoteAddress)) ||
      req.headers.host !== new URL("http://" + address + ":" + String(port())).host
    ) {
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => {
      const timer = setTimeout(() => ws.terminate(), 2500);
      ws.once("close", () => clearTimeout(timer));
      ws.on("error", () => ws.terminate());
      ws.once("message", (dataFrame, binary) => {
        clearTimeout(timer);
        try {
          const secret = tokens.existingHostSecret();
          if (!this.enabled || !binary || !secret) return ws.terminate();
          const identity = relayIdentity(data);
          const clientHelloFrame = rawDataToBuffer(dataFrame);
          const { serverHelloFrame, cipher } = completeServerHandshake({
            clientHelloFrame,
            hostId: "lan-v1:" + identity.id,
            pskCandidates: [secret],
            appVersion: version,
            peerId: nodeId,
          });
          const signature = sign(
            null,
            transcript(clientHelloFrame, serverHelloFrame),
            identity.privateKey,
          );
          ws.send(Buffer.concat([identity.publicKey, signature, serverHelloFrame]));
          attachRelayV2Bridge({
            ws,
            cipher,
            authToken: secret,
            localPort: port,
            lanPeer: true,
            resumeGraceMs: 0,
          });
        } catch {
          ws.terminate();
        }
      });
    });
  }
}
