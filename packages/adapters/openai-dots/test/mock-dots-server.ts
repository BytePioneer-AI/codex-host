// SPDX-License-Identifier: LGPL-3.0-only
// Local HTTP + Celsius WebSocket mock gateway for OpenAI Dots tests.

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

export interface MockDotRecord {
  id: string;
  display_name: string;
  messaging_room_id: string;
  active_root_thread_id?: string;
  is_primary: boolean;
  status?: string;
  is_paused?: boolean;
  cloud_browser_enabled?: boolean;
  updated_at: string;
  owner_account_user_id?: string;
  messaging_room_preview?: {
    id: string;
    members: Array<{ account_user_id: string; aeon_id?: string | null }>;
  };
}

export interface MockRoomMessageRecord {
  id: string;
  created_at: string;
  updated_at: string;
  role: string;
  account_user_id?: string;
  content: { text: string; attachments: unknown[] };
  message_metadata?: Record<string, unknown>;
  reply_to?: string | null;
  request_id?: string | null;
  preview?: string;
}

export interface MockDotsServerOptions {
  readonly validTokens?: readonly string[];
  readonly dots?: MockDotRecord[];
  readonly roomMessages?: Record<string, MockRoomMessageRecord[]>;
  readonly tboStatus?: number;
  readonly whamStatus?: number;
  readonly whamRetryAfter?: string;
  readonly whamPayload?: Record<string, unknown>;
  readonly celsiusRejectStatus?: number;
  readonly onRoomPostMessage?: (input: {
    roomId: string;
    text: string;
    requestId: string;
    idempotencyToken: string;
    pushCelsius: (payload: unknown) => void;
    addMessage: (msg: MockRoomMessageRecord) => void;
  }) => void;
}

export function createMockJwt(options: {
  readonly accountId: string;
  readonly sub?: string;
  readonly expSeconds?: number;
  readonly email?: string;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: options.sub ?? "user-test-1",
      exp: options.expSeconds ?? Math.floor(Date.now() / 1000) + 3600,
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      "https://api.openai.com/auth": {
        chatgpt_account_id: options.accountId,
      },
      ...(options.email ? { "https://api.openai.com/profile": { email: options.email } } : {}),
    }),
  ).toString("base64url");
  return `${header}.${payload}.mock-sig`;
}

export class MockDotsServer {
  readonly validTokens: Set<string>;
  dots: MockDotRecord[];
  roomMessages: Map<string, MockRoomMessageRecord[]>;
  tboStatus: number;
  whamStatus: number;
  whamRetryAfter?: string | undefined;
  whamPayload: Record<string, unknown>;
  celsiusRejectStatus?: number | undefined;
  onRoomPostMessage?: MockDotsServerOptions["onRoomPostMessage"];

  readonly receivedRequests: Array<{ method: string; url: string; auth?: string; body?: unknown }> =
    [];
  readonly pausedDotIds: string[] = [];
  readonly celsiusSubscriptions: unknown[] = [];

  #httpServer: http.Server | null = null;
  #celsiusWss: WebSocketServer | null = null;
  #celsiusSockets = new Set<WebSocket>();
  #msgCounter = 100;
  #port = 0;

  constructor(options: MockDotsServerOptions = {}) {
    this.validTokens = new Set(options.validTokens ?? []);
    this.dots = options.dots ? [...options.dots] : [];
    this.roomMessages = new Map(
      Object.entries(options.roomMessages ?? {}).map(([roomId, items]) => [roomId, [...items]]),
    );
    this.tboStatus = options.tboStatus ?? 200;
    this.whamStatus = options.whamStatus ?? 200;
    this.whamRetryAfter = options.whamRetryAfter;
    this.whamPayload = options.whamPayload ?? {
      email: "tester@example.com",
      plan_type: "pro",
      rate_limit: {
        primary_window: {
          used_percent: 25,
          limit_window_seconds: 18_000,
          reset_at: Math.floor(Date.now() / 1000) + 3600,
        },
        secondary_window: {
          used_percent: 10,
          limit_window_seconds: 604_800,
          reset_at: Math.floor(Date.now() / 1000) + 86_400,
        },
      },
      credits: { has_credits: false, unlimited: false, balance: null },
      rate_limit_reset_credits: { available_count: 1 },
    };
    this.celsiusRejectStatus = options.celsiusRejectStatus;
    this.onRoomPostMessage = options.onRoomPostMessage;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  get celsiusWsUrl(): string {
    return `ws://127.0.0.1:${this.#port}/celsius`;
  }

  async start(): Promise<void> {
    this.#celsiusWss = new WebSocketServer({ noServer: true });
    this.#celsiusWss.on("connection", (ws) => this.#handleCelsiusSocket(ws));

    this.#httpServer = http.createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
    this.#httpServer.on("upgrade", (req, socket, head) => {
      this.#handleUpgrade(req, socket, head);
    });

    await new Promise<void>((resolve) => {
      this.#httpServer!.listen(0, "127.0.0.1", () => {
        this.#port = (this.#httpServer!.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const ws of this.#celsiusSockets) {
      try {
        ws.terminate();
      } catch {
        // Ignore cleanup failure.
      }
    }
    this.#celsiusSockets.clear();
    await Promise.all([
      new Promise<void>((resolve) =>
        this.#celsiusWss ? this.#celsiusWss.close(() => resolve()) : resolve(),
      ),
      new Promise<void>((resolve) =>
        this.#httpServer ? this.#httpServer.close(() => resolve()) : resolve(),
      ),
    ]);
    this.#celsiusWss = null;
    this.#httpServer = null;
  }

  pushCelsiusEvent(payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const ws of this.#celsiusSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  addRoomMessage(roomId: string, msg: MockRoomMessageRecord): void {
    const list = this.roomMessages.get(roomId) ?? [];
    const existingIndex = list.findIndex((item) => item.id === msg.id);
    if (existingIndex >= 0) list[existingIndex] = msg;
    else list.push(msg);
    this.roomMessages.set(roomId, list);
  }

  #isTokenAllowed(token: string | undefined): boolean {
    if (this.validTokens.size === 0) return Boolean(token);
    return Boolean(token && this.validTokens.has(token));
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.baseUrl);
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody: unknown;
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }

    this.receivedRequests.push({
      method: req.method ?? "GET",
      url: `${url.pathname}${url.search}`,
      auth: token,
      body: parsedBody,
    });

    if (!this.#isTokenAllowed(token)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/backend-api/tbo") {
      if (this.tboStatus !== 200) {
        res.writeHead(this.tboStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Dots unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: this.dots, cursor: null }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/backend-api/celsius/ws/user") {
      if (this.celsiusRejectStatus && this.celsiusRejectStatus !== 200) {
        res.writeHead(this.celsiusRejectStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Celsius rejected" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ websocket_url: this.celsiusWsUrl }));
      return;
    }

    const roomMessagesMatch = /^\/backend-api\/messaging\/rooms\/([^/]+)\/messages$/u.exec(
      url.pathname,
    );
    if (roomMessagesMatch) {
      const roomId = decodeURIComponent(roomMessagesMatch[1]!);
      if (req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "32");
        if (!Number.isFinite(limit) || limit > 32 || limit < 1) {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "limit must be <= 32" }));
          return;
        }
        const items = (this.roomMessages.get(roomId) ?? []).slice(-limit);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items, prev_cursor: null, next_cursor: null }));
        return;
      }
      if (req.method === "POST") {
        const body = (parsedBody ?? {}) as {
          content?: { text?: string };
          request_id?: string;
          idempotency_token?: string;
        };
        const text = body.content?.text ?? "";
        const requestId = body.request_id ?? `req-${this.#msgCounter}`;
        const idempotencyToken = body.idempotency_token ?? requestId;
        const nowIso = new Date().toISOString();
        const userMsg: MockRoomMessageRecord = {
          id: `user-msg-${this.#msgCounter++}`,
          created_at: nowIso,
          updated_at: nowIso,
          role: "user",
          account_user_id: "user-owner-1",
          content: { text, attachments: [] },
          request_id: requestId,
          preview: text,
        };
        this.addRoomMessage(roomId, userMsg);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(userMsg));

        this.onRoomPostMessage?.({
          roomId,
          text,
          requestId,
          idempotencyToken,
          pushCelsius: (payload) => this.pushCelsiusEvent(payload),
          addMessage: (msg) => this.addRoomMessage(roomId, msg),
        });
        return;
      }
    }

    const pauseMatch = /^\/backend-api\/tbo\/([^/]+)\/runtime\/pause$/u.exec(url.pathname);
    if (req.method === "POST" && pauseMatch) {
      this.pausedDotIds.push(decodeURIComponent(pauseMatch[1]!));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/backend-api/wham/usage") {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.whamRetryAfter) headers["Retry-After"] = this.whamRetryAfter;
      res.writeHead(this.whamStatus, headers);
      res.end(JSON.stringify(this.whamStatus === 200 ? this.whamPayload : { detail: "error" }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "Not found" }));
  }

  #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", this.baseUrl);
    if (url.pathname === "/celsius") {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
      if (this.celsiusRejectStatus) {
        socket.write(`HTTP/1.1 ${this.celsiusRejectStatus} Rejected\r\n\r\n`);
        socket.destroy();
        return;
      }
      if (!this.#isTokenAllowed(token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.#celsiusWss!.handleUpgrade(req, socket, head, (ws) => {
        this.#celsiusWss!.emit("connection", ws, req);
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  }

  #handleCelsiusSocket(ws: WebSocket): void {
    this.#celsiusSockets.add(ws);
    ws.on("message", (raw) => {
      try {
        this.celsiusSubscriptions.push(JSON.parse(raw.toString("utf8")));
      } catch {
        // Ignore non-JSON frames.
      }
    });
    ws.on("close", () => {
      this.#celsiusSockets.delete(ws);
    });
  }
}
