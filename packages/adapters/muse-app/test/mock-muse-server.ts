import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { WebSocketServer, type WebSocket } from "ws";

import {
  NoiseChunkAssembler,
  NoiseXXResponder,
  PbWriter,
  decodeServiceRequestPayload,
  encodeServiceBodyChunkFrames,
  encodeServiceResponseFrames,
  type CipherState,
  type DecodedClientFrame,
  type ServiceName,
} from "../src/index.js";

export interface MockMuseAccount {
  cookieToken: string;
  viewerId: string;
  email: string;
  name: string;
}

export interface MockMuseStreamClient {
  readonly ws: WebSocket;
  readonly send: CipherState;
  readonly streamId: bigint;
  sendNdjson(obj: Record<string, unknown>, endBody?: boolean): void;
}

export interface MockMuseRequestContext {
  readonly service: ServiceName;
  readonly streamId: bigint;
  readonly verb: string;
  readonly path: string;
  readonly headers: Array<[string, string]>;
  readonly body: Uint8Array;
  readonly query: URLSearchParams;
  readonly pathname: string;
  readonly ws: WebSocket;
  readonly send: CipherState;
  sendJson(status: number, data: unknown, endBody?: boolean): void;
  sendBinary(status: number, body: Uint8Array, contentType?: string, maxChunk?: number): void;
  startNdjson(ack: Record<string, unknown>, endBody?: boolean): MockMuseStreamClient;
}

export interface MockMuseServerOptions {
  accounts?: MockMuseAccount[];
  cvmChallenge?: boolean;
  delegationNotary?: boolean;
  onGatewayRequest?: (ctx: MockMuseRequestContext) => void | Promise<void>;
}

export class MockMuseServer {
  readonly #httpServer: http.Server;
  readonly #wss: WebSocketServer;
  readonly #sockets = new Set<WebSocket>();

  readonly accounts: MockMuseAccount[];
  cvmChallenge: boolean;
  delegationNotary: boolean;
  nextAuthCheckResponses: Array<{ status: number; body: Record<string, unknown> }> = [];
  controlPlaneCalls: Array<{ method: string; path: string; cookie: string | undefined }> = [];
  gatewayQueries: URLSearchParams[] = [];
  gatewayCalls: Array<{ service: ServiceName; verb: string; path: string; body: unknown }> = [];
  activeSubscriptions: MockMuseStreamClient[] = [];
  onGatewayRequest?: (ctx: MockMuseRequestContext) => void | Promise<void>;

  baseUrl = "";
  noiseUrl = "";

  constructor(options: MockMuseServerOptions = {}) {
    this.accounts = options.accounts ?? [
      {
        cookieToken: "sess-alpha",
        viewerId: "viewer-alpha-1",
        email: "alpha@muse.test",
        name: "Alpha User",
      },
    ];
    this.cvmChallenge = Boolean(options.cvmChallenge);
    this.delegationNotary = Boolean(options.delegationNotary);
    this.onGatewayRequest = options.onGatewayRequest;

    this.#httpServer = http.createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
    this.#wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    this.#httpServer.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/v1/noise") {
        socket.destroy();
        return;
      }
      this.gatewayQueries.push(url.searchParams);
      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        this.#handleNoiseConnection(ws);
      });
    });
  }

  get openSocketCount(): number {
    return this.#sockets.size;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = this.#httpServer.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.noiseUrl = `ws://127.0.0.1:${port}/v1/noise`;
  }

  dropAllSockets(): void {
    for (const ws of this.#sockets) {
      ws.terminate();
    }
    this.activeSubscriptions = [];
  }

  async close(): Promise<void> {
    this.dropAllSockets();
    this.#wss.close();
    await new Promise<void>((resolve) => this.#httpServer.close(() => resolve()));
  }

  #findAccount(cookieHeader: string | undefined): MockMuseAccount | undefined {
    if (!cookieHeader) return undefined;
    return this.accounts.find((account) =>
      cookieHeader.includes(`hatch_sess=${account.cookieToken}`),
    );
  }

  async #handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const cookie = req.headers.cookie;
    this.controlPlaneCalls.push({ method: req.method ?? "GET", path: url.pathname, cookie });

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/api/auth/check" && this.nextAuthCheckResponses.length > 0) {
      const scripted = this.nextAuthCheckResponses.shift()!;
      reply(scripted.status, scripted.body);
      return;
    }

    const account = this.#findAccount(cookie);
    if (!account) {
      reply(401, { ok: false, error: "unauthorized" });
      return;
    }

    if (url.pathname === "/api/auth/check") {
      reply(200, { ok: true, viewer_id: account.viewerId });
      return;
    }
    if (url.pathname === "/api/session") {
      reply(200, {
        authenticated: true,
        user: { id: account.viewerId, email: account.email, name: account.name },
      });
      return;
    }
    if (url.pathname === "/api/hatch/vm/wake") {
      reply(200, { ok: true });
      return;
    }
    if (url.pathname === "/api/hatch/lease-vm") {
      reply(200, {
        status: "assigned",
        vmId: `vm-${account.viewerId}`,
        vmName: `vm-${account.viewerId}`,
        gatewayUrl: `wss://vm-${account.viewerId}.metaaivm.com/`,
      });
      return;
    }
    if (url.pathname === "/api/hatch/token") {
      reply(200, {
        token: `tok-${account.viewerId}`,
        ...(this.delegationNotary ? {} : { notary_token: `notary-${account.viewerId}` }),
      });
      return;
    }
    if (url.pathname === "/api/hatch/noise-notary-token") {
      reply(200, {
        notaryToken: this.delegationNotary
          ? `delegation.cvm-token-${account.viewerId}`
          : `notary-${account.viewerId}`,
      });
      return;
    }
    reply(404, { error: "not_found" });
  }

  #handleNoiseConnection(ws: WebSocket): void {
    this.#sockets.add(ws);
    ws.binaryType = "nodebuffer";

    const responder = new NoiseXXResponder();
    let phase: "msg1" | "msg3" | "transport" = "msg1";
    let sendCipher: CipherState | null = null;
    let recvCipher: CipherState | null = null;
    const assembler = new NoiseChunkAssembler();
    let serialSend: Promise<void> = Promise.resolve();

    const sendFrames = (frames: Uint8Array[]) => {
      serialSend = serialSend
        .then(() => {
          if (ws.readyState !== ws.OPEN) return;
          for (const frame of frames) ws.send(frame);
        })
        .catch(() => undefined);
    };

    ws.on("close", () => {
      this.#sockets.delete(ws);
      this.activeSubscriptions = this.activeSubscriptions.filter((sub) => sub.ws !== ws);
      responder.destroy();
      sendCipher?.destroy();
      recvCipher?.destroy();
    });

    ws.on("message", (raw: Buffer) => {
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      if (phase === "msg1") {
        responder.readMessage1(bytes);
        const payload2 = this.cvmChallenge
          ? new PbWriter()
              .bytes(1, Buffer.from("attestation"))
              .uint(2, 1)
              .bytes(3, new Uint8Array(randomBytes(32)))
              .finish()
          : new PbWriter().bytes(1, Buffer.from("standard-non-tee")).finish();
        const msg2 = responder.writeMessage2(payload2);
        phase = "msg3";
        ws.send(msg2);
        return;
      }
      if (phase === "msg3") {
        responder.readMessage3(bytes);
        [sendCipher, recvCipher] = responder.split();
        responder.destroy();
        phase = "transport";
        return;
      }
      if (!recvCipher || !sendCipher) return;
      const plain = recvCipher.decryptWithAd(new Uint8Array(0), bytes);
      const whole = assembler.push(plain);
      if (!whole) return;
      const decoded: DecodedClientFrame | null = decodeServiceRequestPayload(whole);
      if (!decoded || decoded.kind !== "request") return;

      const parsedUrl = new URL(decoded.path, "http://muse.local");
      let parsedBody: unknown = null;
      if (decoded.body.length > 0) {
        try {
          parsedBody = JSON.parse(new TextDecoder().decode(decoded.body));
        } catch {
          parsedBody = decoded.body;
        }
      }
      this.gatewayCalls.push({
        service: decoded.service,
        verb: decoded.verb,
        path: decoded.path,
        body: parsedBody,
      });

      const activeSend = sendCipher;
      const ctx: MockMuseRequestContext = {
        service: decoded.service,
        streamId: decoded.streamId,
        verb: decoded.verb,
        path: decoded.path,
        headers: decoded.headers,
        body: decoded.body,
        query: parsedUrl.searchParams,
        pathname: parsedUrl.pathname,
        ws,
        send: activeSend,
        sendJson: (status, data, endBody = true) => {
          sendFrames(
            encodeServiceResponseFrames(activeSend, {
              streamId: decoded.streamId,
              status,
              headers: [["Content-Type", "application/json"]],
              body: new TextEncoder().encode(JSON.stringify(data)),
              endBody,
            }),
          );
        },
        sendBinary: (status, body, contentType = "application/octet-stream", maxChunk) => {
          sendFrames(
            encodeServiceResponseFrames(
              activeSend,
              {
                streamId: decoded.streamId,
                status,
                headers: [["Content-Type", contentType]],
                body,
                endBody: true,
              },
              maxChunk,
            ),
          );
        },
        startNdjson: (ack, endBody = false) => {
          sendFrames(
            encodeServiceResponseFrames(activeSend, {
              streamId: decoded.streamId,
              status: 200,
              headers: [["Content-Type", "application/x-ndjson"]],
              body: new TextEncoder().encode(`${JSON.stringify(ack)}\n`),
              endBody,
            }),
          );
          const client: MockMuseStreamClient = {
            ws,
            send: activeSend,
            streamId: decoded.streamId,
            sendNdjson: (obj, end = false) => {
              sendFrames(
                encodeServiceBodyChunkFrames(activeSend, {
                  streamId: decoded.streamId,
                  data: new TextEncoder().encode(`${JSON.stringify(obj)}\n`),
                  endBody: end,
                }),
              );
            },
          };
          if (!endBody) this.activeSubscriptions.push(client);
          return client;
        },
      };

      if (parsedUrl.pathname === "/api/ping") {
        ctx.sendJson(200, { ok: true, pong: true });
        return;
      }
      if (this.onGatewayRequest) {
        void Promise.resolve(this.onGatewayRequest(ctx)).catch(() => undefined);
      } else {
        ctx.sendJson(200, { ok: true });
      }
    });
  }
}
