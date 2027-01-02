import { createHash, createPublicKey, verify } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { WebSocket } from "ws";
import { deriveId } from "@codexhost/remote-relay/protocol";
import type { RemotePeerManifest } from "@codexhost/shared-contracts";
import { Agent } from "node:http";
import type { PeerRecord } from "./peer-host-store.ts";
import { networkAccessUrls } from "./network-urls.ts";
import {
  completeClientHandshake,
  createClientHello,
  RELAY_V2_MAX_FRAME_BYTES,
  type RelayV2Cipher,
} from "./remote-relay-v2/crypto.ts";
import { rawDataToBuffer } from "./peer-relay-v2-dial.ts";

export const LAN_PATH = "/api/peer/v1/lan";
export const LAN_MANIFEST = "/api/peer/v1/manifest";
export function transcript(client: Buffer, server: Buffer) {
  return createHash("sha256").update("codexhost-lan-v1:").update(client).update(server).digest();
}
export function privateV4(ip: string) {
  const [a, b = 0] = ip.split(".").map(Number);
  return isIPv4(ip) && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}
function ipv4Number(ip: string) {
  return ip.split(".").reduce((n, b) => (n << 8) | Number(b), 0);
}
export function lanCandidates(
  manifest: Pick<RemotePeerManifest, "shareOrigins">,
  interfaces = networkInterfaces(),
) {
  const local = new Set(
    networkAccessUrls("0.0.0.0", 80, interfaces)
      .filter((e) => e.kind === "lan")
      .map((e) => new URL(e.url).hostname),
  );
  const ips = Object.values(interfaces).flatMap((entries) => entries ?? []);
  const origins = new Set<string>();
  for (const entry of manifest.shareOrigins ?? []) {
    if (entry.kind !== "lan" || !URL.canParse(entry.origin)) continue;
    const { origin, hostname, protocol } = new URL(entry.origin);
    if (
      protocol !== "http:" ||
      origin !== entry.origin ||
      !privateV4(hostname) ||
      ips.some((i) => i.address === hostname)
    )
      continue;
    const addr = ipv4Number(hostname);
    if (
      ips.some((i) => {
        if (!local.has(i.address) || !privateV4(i.address)) return false;
        const mask = ipv4Number(i.netmask);
        return (
          mask !== 0 &&
          (addr & mask) === (ipv4Number(i.address) & mask) &&
          (addr & ~mask) !== 0 &&
          (addr & ~mask) !== ~mask
        );
      })
    )
      origins.add(origin);
    if (origins.size === 3) break;
  }
  return [...origins];
}

export const lanNetwork = {
  interfaces: networkInterfaces,
  retryDelay: (round: number) =>
    Math.round(Math.min(120_000, 2000 * 2 ** Math.min(round, 6)) * (0.75 + Math.random() * 0.25)),
  connect: (url: URL) =>
    new WebSocket(url, {
      agent: new Agent({ keepAlive: false }),
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: RELAY_V2_MAX_FRAME_BYTES,
      handshakeTimeout: 2000,
    }),
};

interface Session {
  readonly connected: boolean;
  close(): void;
}
export class PeerLanRoute<T extends Session> {
  private socket?: WebSocket;
  private session?: T;
  private activeOrigin?: string;
  private retry?: NodeJS.Timeout;
  private origins: string[] = [];
  private nodeId: string | undefined;
  private stopped = false;
  private failures = 0;
  constructor(
    private readonly peer: { hostId: string; token: string },
    private readonly changed: () => void,
    private readonly attach: (ws: WebSocket, cipher: RelayV2Cipher) => T,
  ) {}
  get active() {
    return this.session?.connected ? this.session : undefined;
  }
  sync({
    record,
    manifest,
    state,
  }: {
    record: PeerRecord;
    manifest?: RemotePeerManifest | undefined;
    state: string;
  }) {
    if (this.stopped) return;
    const enabled =
      record.enabled &&
      record.preferLan &&
      record.token === this.peer.token &&
      record.relayV2?.hostId === this.peer.hostId &&
      (state === "connected" || (state !== "auth-error" && this.origins.length > 0)) &&
      manifest?.capabilities?.lanDirect === 1 &&
      record.nodeId &&
      record.nodeId === manifest.nodeId;
    const origins = enabled ? lanCandidates(manifest, lanNetwork.interfaces()) : [];
    if (this.nodeId === record.nodeId && this.origins.join() === origins.join()) return;
    const wasActive = !!this.active;
    if (
      wasActive &&
      this.nodeId === record.nodeId &&
      this.activeOrigin &&
      origins.includes(this.activeOrigin)
    ) {
      this.origins = origins;
      return;
    }
    this.reset();
    this.failures = 0;
    this.origins = origins;
    this.nodeId = record.nodeId;
    if (origins.length) this.dial(0);
    if (wasActive) this.changed();
  }
  private dial(index: number) {
    const origin = this.origins[index];
    if (!origin || !this.nodeId) return;
    // A laptop may have left the original subnet during the cooldown.
    if (
      !lanCandidates({ shareOrigins: [{ kind: "lan", origin }] }, lanNetwork.interfaces()).length
    ) {
      this.scheduleRetry(index);
      return;
    }
    const url = new URL(LAN_PATH, origin);
    url.protocol = "ws:";
    const ws = lanNetwork.connect(url);
    this.socket = ws;
    const timeout = setTimeout(() => ws.terminate(), 2500);
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      clearTimeout(timeout);
      if (this.socket !== ws) return;
      delete this.socket;
      this.session?.close();
      delete this.session;
      delete this.activeOrigin;
      this.scheduleRetry(this.origins.indexOf(origin));
      this.changed();
    });
    ws.once("open", () => {
      if (this.socket !== ws) return;
      // Separate the LAN proof from the ordinary relay handshake.
      const hostId = "lan-v1:" + this.peer.hostId;
      const psk = this.peer.token;
      const hello = createClientHello({ hostId, psk });
      ws.once("message", (data, binary) => {
        if (!binary || this.socket !== ws) return ws.terminate();
        try {
          const frame = rawDataToBuffer(data);
          const key = frame.subarray(0, 32);
          const serverHelloFrame = frame.subarray(96);
          if (key.length !== 32 || deriveId(key) !== this.peer.hostId) return ws.terminate();
          const publicKey = createPublicKey({
            format: "jwk",
            key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") },
          });
          if (
            !verify(
              null,
              transcript(hello.frame, serverHelloFrame),
              publicKey,
              frame.subarray(32, 96),
            )
          )
            return ws.terminate();
          const { meta, cipher } = completeClientHandshake({
            ...hello,
            hostId,
            psk,
            serverHelloFrame,
          });
          if (this.stopped || ws.readyState !== WebSocket.OPEN || meta.peerId !== this.nodeId)
            return ws.terminate();
          clearTimeout(timeout);
          this.session = this.attach(ws, cipher);
          this.activeOrigin = origin;
          this.failures = 0;
          this.changed();
        } catch {
          ws.terminate();
        }
      });
      ws.send(hello.frame);
    });
  }
  private scheduleRetry(index: number) {
    const next = (index + 1) % this.origins.length;
    this.retry = setTimeout(
      () => this.dial(next),
      next === 0 ? lanNetwork.retryDelay(this.failures++) : 500,
    );
    this.retry.unref();
  }
  private reset() {
    const ws = this.socket;
    delete this.socket;
    delete this.activeOrigin;
    clearTimeout(this.retry);
    this.session?.close();
    delete this.session;
    ws?.terminate();
  }
  close() {
    this.stopped = true;
    this.reset();
  }
}
