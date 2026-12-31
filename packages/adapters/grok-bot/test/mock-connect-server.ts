// SPDX-License-Identifier: LGPL-3.0-only

import http from "node:http";
import type { AddressInfo } from "node:net";

import { encodeConnectEnvelope } from "../src/connect-client.js";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: unknown;
  readonly rawBody: string;
}

export interface WatchStreamHandle {
  readonly id: number;
  readonly requestBody: Record<string, unknown>;
  readonly headers: http.IncomingHttpHeaders;
  readonly closed: Promise<void>;
  sendFrame(frame: Record<string, unknown>, options?: { splitChunks?: boolean }): void;
  end(trailerError?: { code: string; message: string }): void;
  destroy(): void;
}

export function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature_placeholder`;
}

export class MockGrokConnectServer {
  readonly #server: http.Server;
  readonly requests: RecordedRequest[] = [];
  readonly watchStreams: WatchStreamHandle[] = [];
  readonly #watchWaiters: Array<(stream: WatchStreamHandle) => void> = [];

  #baseUrl = "";
  #nextStreamId = 1;

  onUnary?: (
    rpcMethod: string,
    body: Record<string, unknown>,
    headers: http.IncomingHttpHeaders,
  ) =>
    | Promise<{ status?: number; body: unknown; headers?: Record<string, string> }>
    | { status?: number; body: unknown; headers?: Record<string, string> };

  onHttp?: (
    req: http.IncomingMessage,
    url: URL,
    rawBody: string,
  ) =>
    | Promise<{ status?: number; body: unknown; headers?: Record<string, string> } | undefined>
    | { status?: number; body: unknown; headers?: Record<string, string> }
    | undefined;

  onWatchOpen?: (stream: WatchStreamHandle) => void;

  watchRejectStatus?: { status: number; body: unknown };

  constructor() {
    this.#server = http.createServer((req, res) => {
      void this.#handle(req, res);
    });
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.#server.address() as AddressInfo;
    this.#baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.#baseUrl;
  }

  async stop(): Promise<void> {
    for (const stream of this.watchStreams) {
      stream.destroy();
    }
    this.#server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  waitForWatchStream(index = this.watchStreams.length): Promise<WatchStreamHandle> {
    if (this.watchStreams.length > index) {
      return Promise.resolve(this.watchStreams[index]!);
    }
    return new Promise((resolve) => {
      const check = () => {
        if (this.watchStreams.length > index) {
          resolve(this.watchStreams[index]!);
          return;
        }
        this.#watchWaiters.push(() => check());
      };
      this.#watchWaiters.push(() => check());
    });
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.#baseUrl || "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuf = Buffer.concat(chunks);
    const rawBody = rawBuf.toString("utf8");

    if (url.pathname === "/aiserver.v1.GrokBotService/WatchGrokBotTranscripts") {
      let decodedRequest: Record<string, unknown> = {};
      if (rawBuf.length >= 5) {
        const len = rawBuf.readUInt32BE(1);
        const payload = rawBuf.subarray(5, 5 + len).toString("utf8");
        try {
          decodedRequest = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          decodedRequest = {};
        }
      }
      this.requests.push({
        method: req.method ?? "POST",
        path: url.pathname,
        headers: req.headers,
        body: decodedRequest,
        rawBody,
      });

      if (this.watchRejectStatus) {
        const { status, body } = this.watchRejectStatus;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(typeof body === "string" ? body : JSON.stringify(body));
        return;
      }

      res.writeHead(200, {
        "content-type": "application/connect+json",
        "transfer-encoding": "chunked",
      });
      res.flushHeaders();

      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      req.on("close", () => resolveClosed());
      res.on("close", () => resolveClosed());

      const handle: WatchStreamHandle = {
        id: this.#nextStreamId++,
        requestBody: decodedRequest,
        headers: req.headers,
        closed,
        sendFrame: (frame, opts) => {
          if (res.writableEnded || res.destroyed) return;
          const bytes = Buffer.from(encodeConnectEnvelope(frame, 0));
          if (opts?.splitChunks && bytes.length > 7) {
            res.write(bytes.subarray(0, 3));
            res.write(bytes.subarray(3, 7));
            res.write(bytes.subarray(7));
          } else {
            res.write(bytes);
          }
        },
        end: (trailerError) => {
          if (res.writableEnded || res.destroyed) return;
          const trailer = trailerError ? { error: trailerError } : {};
          res.write(Buffer.from(encodeConnectEnvelope(trailer, 0x02)));
          res.end();
        },
        destroy: () => {
          if (!res.destroyed) res.destroy();
          resolveClosed();
        },
      };

      this.watchStreams.push(handle);
      this.onWatchOpen?.(handle);
      const waiters = this.#watchWaiters.splice(0);
      for (const notify of waiters) notify(handle);
      return;
    }

    let parsedBody: unknown = rawBody;
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    } else {
      parsedBody = {};
    }

    this.requests.push({
      method: req.method ?? "GET",
      path: url.pathname + url.search,
      headers: req.headers,
      body: parsedBody,
      rawBody,
    });

    if (this.onHttp) {
      const custom = await this.onHttp(req, url, rawBody);
      if (custom) {
        res.writeHead(custom.status ?? 200, {
          "content-type": "application/json",
          ...(custom.headers ?? {}),
        });
        res.end(typeof custom.body === "string" ? custom.body : JSON.stringify(custom.body));
        return;
      }
    }

    const rpcPrefix = "/aiserver.v1.GrokBotService/";
    if (url.pathname.startsWith(rpcPrefix) && this.onUnary) {
      const rpcMethod = url.pathname.slice(rpcPrefix.length);
      const result = await this.onUnary(
        rpcMethod,
        (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<string, unknown>,
        req.headers,
      );
      res.writeHead(result.status ?? 200, {
        "content-type": "application/json",
        ...(result.headers ?? {}),
      });
      res.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "not_found", message: `Unhandled ${url.pathname}` }));
  }
}
