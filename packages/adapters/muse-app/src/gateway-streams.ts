// SPDX-License-Identifier: MIT
// Stream table and NDJSON framing manager for MuseNativeGateway.

import { TextDecoder } from "node:util";

import { MuseProtocolError, type MuseRiskGuard } from "./errors.js";
import type { MuseMethodSpec } from "./methods.js";
import type { InboundNoiseFrame, ServiceName } from "./protobuf.js";

const MAX_NDJSON_LINE_CHARS = 16 * 1024 * 1024;

export interface MuseSubscriptionHandle {
  readonly ack: Promise<Record<string, unknown>>;
  readonly done: Promise<void>;
  cancel(reason?: string): void;
}

export interface UnaryStreamResponse {
  status: number;
  body: Uint8Array;
  headers: Array<[string, string]>;
}

export interface PendingGatewayStream {
  service: ServiceName;
  subscription: boolean;
  status?: number | undefined;
  responseHeaders: Array<[string, string]>;
  chunks: Uint8Array[];
  receivedBytes: number;
  lineBuffer: string;
  decoder: TextDecoder;
  ackSeen: boolean;
  resolveUnary?: ((response: UnaryStreamResponse) => void) | undefined;
  rejectUnary?: ((error: Error) => void) | undefined;
  onAck?: ((ack: Record<string, unknown>) => void) | undefined;
  onEvent?: ((event: Record<string, unknown>) => void) | undefined;
  onDone?: ((error?: Error) => void) | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
  removeAbort?: (() => void) | undefined;
}

export interface GatewayStreamManagerCallbacks {
  readonly riskGuard: MuseRiskGuard;
  readonly onForceRefresh: () => void;
  readonly sendReset: (service: ServiceName, streamId: bigint, reason: string) => void;
}

export class GatewayStreamManager {
  readonly #streams = new Map<bigint, PendingGatewayStream>();
  readonly #callbacks: GatewayStreamManagerCallbacks;

  constructor(callbacks: GatewayStreamManagerCallbacks) {
    this.#callbacks = callbacks;
  }

  register(streamId: bigint, stream: PendingGatewayStream): void {
    this.#streams.set(streamId, stream);
  }

  delete(streamId: bigint): void {
    this.#streams.delete(streamId);
  }

  handleFrame(frame: InboundNoiseFrame): void {
    const stream = this.#streams.get(frame.streamId);
    if (!stream) return;

    if (frame.kind === "reset") {
      this.finish(
        frame.streamId,
        new MuseProtocolError(`Stream reset (${frame.code} ${frame.reason})`, "reset"),
      );
      return;
    }

    if (frame.kind === "response") {
      if (stream.status !== undefined) {
        this.cancel(
          frame.streamId,
          stream,
          new MuseProtocolError("Duplicate Noise response headers", "http", {
            status: frame.status,
          }),
        );
        return;
      }
      stream.status = frame.status;
      stream.responseHeaders = frame.headers;
      if (frame.status === 401 || frame.status === 403) {
        const invalidated = this.#callbacks.riskGuard.recordAuthFailure(
          `noise: HTTP ${frame.status}`,
        );
        this.#callbacks.onForceRefresh();
        this.finish(
          frame.streamId,
          new MuseProtocolError(`Gateway HTTP ${frame.status}`, "signed_out", {
            status: frame.status,
            ...(invalidated ? { riskLevel: "needs_login" as const } : {}),
            retryable: !invalidated,
          }),
        );
        return;
      }
      if (frame.body.length > 0) this.#feed(frame.streamId, stream, frame.body);
      if (frame.endBody) this.finish(frame.streamId);
      return;
    }

    if (stream.status === undefined) {
      this.cancel(
        frame.streamId,
        stream,
        new MuseProtocolError("Noise body chunk arrived before headers", "http"),
      );
      return;
    }
    if (frame.data.length > 0) this.#feed(frame.streamId, stream, frame.data);
    if (frame.endBody) this.finish(frame.streamId);
  }

  #feed(streamId: bigint, stream: PendingGatewayStream, data: Uint8Array): void {
    if (
      !stream.subscription ||
      (stream.status !== undefined && (stream.status < 200 || stream.status >= 300))
    ) {
      stream.chunks.push(data);
      stream.receivedBytes += data.length;
      return;
    }
    stream.lineBuffer += stream.decoder.decode(data, { stream: true });
    let newlineIndex = stream.lineBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = stream.lineBuffer.slice(0, newlineIndex).trim();
      stream.lineBuffer = stream.lineBuffer.slice(newlineIndex + 1);
      if (line.length > MAX_NDJSON_LINE_CHARS) {
        this.cancel(
          streamId,
          stream,
          new MuseProtocolError("NDJSON event line exceeded limit", "payload_too_large"),
        );
        return;
      }
      if (line) this.#dispatchNdjsonLine(stream, line);
      if (this.#streams.get(streamId) !== stream) return;
      newlineIndex = stream.lineBuffer.indexOf("\n");
    }
  }

  #dispatchNdjsonLine(stream: PendingGatewayStream, line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      parsed = value as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed.type === "event") stream.onEvent?.(parsed);
    else if (!stream.ackSeen) {
      stream.ackSeen = true;
      stream.onAck?.(parsed);
    } else stream.onEvent?.(parsed);
  }

  finish(streamId: bigint, error?: Error): void {
    const stream = this.#streams.get(streamId);
    if (!stream) return;
    this.#streams.delete(streamId);
    if (stream.timer) clearTimeout(stream.timer);
    stream.removeAbort?.();

    if (stream.subscription) {
      let terminalError = error;
      if (
        !terminalError &&
        (stream.status === undefined || stream.status < 200 || stream.status >= 300)
      ) {
        const detail = Buffer.concat(stream.chunks).toString("utf8").trim().slice(0, 200);
        terminalError = new MuseProtocolError(
          `HTTP ${stream.status ?? 0}${detail ? ` ${detail}` : ""}`,
          "http",
          { ...(stream.status !== undefined ? { status: stream.status } : {}) },
        );
      }
      if (!terminalError) {
        const tail = (stream.lineBuffer + stream.decoder.decode()).trim();
        if (tail) this.#dispatchNdjsonLine(stream, tail);
      }
      stream.onDone?.(terminalError);
      return;
    }

    if (error) {
      stream.rejectUnary?.(error);
      return;
    }
    const body = new Uint8Array(stream.receivedBytes);
    let offset = 0;
    for (const chunk of stream.chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
    stream.resolveUnary?.({ status: stream.status ?? 0, body, headers: stream.responseHeaders });
  }

  cancel(streamId: bigint, stream: PendingGatewayStream, error: unknown): void {
    if (this.#streams.get(streamId) !== stream) return;
    const normalized =
      error instanceof Error
        ? error
        : new MuseProtocolError(String(error ?? "cancelled"), "closed");
    this.finish(streamId, normalized);
    this.#callbacks.sendReset(stream.service, streamId, normalized.message);
  }

  failAll(error: Error): void {
    for (const id of [...this.#streams.keys()]) {
      this.finish(id, error);
    }
  }

  createUnaryStream(
    method: string,
    built: { spec: MuseMethodSpec; service: ServiceName; path: string; body: Uint8Array },
    timeoutMs: number,
    enqueueSend: (
      service: ServiceName,
      verb: string,
      path: string,
      body: Uint8Array,
      register: (id: bigint) => void,
    ) => Promise<bigint>,
    signal?: AbortSignal,
  ): Promise<UnaryStreamResponse> {
    return new Promise<UnaryStreamResponse>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new MuseProtocolError(`${method} aborted`, "closed"));
        return;
      }
      let assignedId: bigint | undefined;
      const stream: PendingGatewayStream = {
        service: built.service,
        subscription: false,
        responseHeaders: [],
        chunks: [],
        receivedBytes: 0,
        lineBuffer: "",
        decoder: new TextDecoder(),
        ackSeen: false,
        resolveUnary: resolve,
        rejectUnary: reject,
      };
      enqueueSend(built.service, built.spec.httpMethod, built.path, built.body, (id) => {
        assignedId = id;
        this.register(id, stream);
        stream.timer = setTimeout(
          () => this.cancel(id, stream, new MuseProtocolError(`${method} timed out`, "timeout")),
          timeoutMs,
        );
        stream.timer.unref();
        if (signal) {
          const onAbort = () =>
            this.cancel(id, stream, new MuseProtocolError(`${method} aborted`, "closed"));
          signal.addEventListener("abort", onAbort, { once: true });
          stream.removeAbort = () => signal.removeEventListener("abort", onAbort);
        }
      }).catch((error) => {
        if (assignedId !== undefined) this.delete(assignedId);
        reject(error);
      });
    });
  }

  async createSubscriptionStream(
    method: string,
    built: { spec: MuseMethodSpec; service: ServiceName; path: string; body: Uint8Array },
    timeoutMs: number,
    onEvent: (event: Record<string, unknown>) => void,
    enqueueSend: (
      service: ServiceName,
      verb: string,
      path: string,
      body: Uint8Array,
      register: (id: bigint) => void,
    ) => Promise<bigint>,
  ): Promise<MuseSubscriptionHandle> {
    let resolveAck!: (value: Record<string, unknown>) => void;
    let rejectAck!: (error: Error) => void;
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const ack = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveAck = resolve;
      rejectAck = reject;
    });
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    ack.catch(() => undefined);
    done.catch(() => undefined);

    let streamId: bigint | undefined;
    const stream: PendingGatewayStream = {
      service: built.service,
      subscription: true,
      responseHeaders: [],
      chunks: [],
      receivedBytes: 0,
      lineBuffer: "",
      decoder: new TextDecoder(),
      ackSeen: false,
      onAck: (value) => {
        if (stream.timer) {
          clearTimeout(stream.timer);
          stream.timer = undefined;
        }
        if (value.ok === false || value.success === false) {
          const err = new MuseProtocolError(
            `${method}: rejected (${String(value.error ?? "error")})`,
            "http",
            { ...(stream.status !== undefined ? { status: stream.status } : {}) },
          );
          if (streamId !== undefined) this.cancel(streamId, stream, err);
          return;
        }
        resolveAck(value);
      },
      onEvent,
      onDone: (error) => {
        if (error || !stream.ackSeen) {
          const err =
            error ??
            new MuseProtocolError(`${method}: stream ended before acknowledgement`, "http", {
              ...(stream.status !== undefined ? { status: stream.status } : {}),
            });
          rejectAck(err);
          rejectDone(err);
        } else resolveDone();
      },
    };

    const assignedId = await enqueueSend(
      built.service,
      built.spec.httpMethod,
      built.path,
      built.body,
      (id) => {
        streamId = id;
        this.register(id, stream);
        stream.timer = setTimeout(
          () =>
            this.cancel(
              id,
              stream,
              new MuseProtocolError(`${method} acknowledgement timed out`, "timeout"),
            ),
          timeoutMs,
        );
        stream.timer.unref();
      },
    );

    return {
      ack,
      done,
      cancel: (reason?: string) =>
        this.cancel(assignedId, stream, new MuseProtocolError(reason ?? "cancelled", "closed")),
    };
  }
}
