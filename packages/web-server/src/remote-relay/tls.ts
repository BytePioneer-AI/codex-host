import type { Server } from "node:http";
import {
  createServer as createHttp2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Stream,
} from "node:http2";
import { Duplex } from "node:stream";
import { createSecureContext, createServer as createTlsServer, type SecureContext } from "node:tls";
import { readClientHello } from "@codexhost/remote-relay/client-hello";
import {
  connectionWindowSize,
  headers,
  paths,
  streamWindowSize,
} from "@codexhost/remote-relay/protocol";
import type { RequestTrust } from "../request-trust.ts";
import { HTTP_KEEP_ALIVE_TIMEOUT } from "../http-server.ts";

/** Bound how long a half-closed relay stream waits for peer EOF after all response bytes flush. */
const HALF_CLOSE_TIMEOUT_MS = 15_000;
/** Shared deadline for reading ClientHello and completing the server-side TLS handshake. */
export const RELAY_TLS_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * Bridges an outer HTTP/2 relay stream to Node's TLS server without letting a normal TLS socket
 * teardown call `stream.destroy()` while the remote side is still draining buffered bytes.
 */
function createRelayTlsTransport(
  stream: ServerHttp2Stream,
  halfCloseTimeoutMs: number,
): { transport: Duplex; abort: () => void } {
  let aborted = false;
  let halfCloseTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelPendingWrite: (() => void) | undefined;

  const clearTimers = () => {
    if (halfCloseTimer !== undefined) {
      clearTimeout(halfCloseTimer);
      halfCloseTimer = undefined;
    }
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const abort = () => {
    aborted = true;
  };

  const pumpRead = () => {
    if (transport.destroyed || transport.readableEnded || stream.destroyed) return;
    while (stream.readableLength > 0) {
      const chunk = stream.read() as Buffer | null;
      if (!chunk) break;
      if (!transport.push(chunk)) return;
    }
    if (stream.readableEnded && stream.readableLength === 0 && !transport.readableEnded) {
      transport.push(null);
    }
  };

  const onStreamEnd = () => {
    clearTimers();
    if (!transport.destroyed && !transport.readableEnded) {
      transport.push(null);
    }
  };

  const onStreamAbort = () => {
    aborted = true;
    clearTimers();
    if (!transport.destroyed) transport.destroy();
  };

  const onStreamError = (err: Error) => {
    aborted = true;
    clearTimers();
    if (!transport.destroyed) transport.destroy(err);
  };

  const onStreamClose = () => {
    clearTimers();
    if (!transport.destroyed) {
      if (stream.rstCode !== 0 || !stream.readableEnded) aborted = true;
      transport.destroy();
    }
  };

  const transport = new Duplex({
    read() {
      pumpRead();
      if (!transport.destroyed && !transport.readableEnded && !stream.destroyed) {
        stream.read(0);
      }
    },
    write(chunk, encoding, callback) {
      if (stream.destroyed || stream.writableEnded) {
        callback(new Error("Relay stream closed"));
        return;
      }
      if (stream.write(chunk, encoding)) {
        callback();
        return;
      }
      let settled = false;
      const cleanup = () => {
        stream.off("drain", onDrain);
        stream.off("close", onClose);
        stream.off("error", onError);
        if (cancelPendingWrite === cancel) cancelPendingWrite = undefined;
      };
      const finish = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(err ?? null);
      };
      const cancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
      };
      const onDrain = () => finish(null);
      const onClose = () => finish(new Error("Relay stream closed"));
      const onError = (err: Error) => finish(err);
      cancelPendingWrite = cancel;
      stream.once("drain", onDrain);
      stream.once("close", onClose);
      stream.once("error", onError);
    },
    final(callback) {
      if (stream.destroyed || stream.writableFinished) {
        callback();
        return;
      }
      let settled = false;
      const finish = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        stream.off("finish", onFinish);
        stream.off("close", onClose);
        stream.off("error", onError);
        callback(err ?? null);
      };
      const onFinish = () => finish(null);
      const onClose = () => finish(null);
      const onError = (err: Error) => finish(err);
      stream.once("finish", onFinish);
      stream.once("close", onClose);
      stream.once("error", onError);
      if (!stream.writableEnded) {
        stream.end();
      }
    },
    destroy(err, callback) {
      stream.off("readable", pumpRead);
      stream.off("end", onStreamEnd);
      stream.off("aborted", onStreamAbort);
      stream.off("error", onStreamError);
      stream.off("close", onStreamClose);
      cancelPendingWrite?.();
      cancelPendingWrite = undefined;

      const graceful = !err && !aborted && transport.writableEnded;
      if (!graceful) {
        clearTimers();
        if (!stream.destroyed) stream.destroy(err ?? undefined);
        callback(err);
        return;
      }

      if (!stream.destroyed) {
        const armHalfCloseTimer = () => {
          if (drainTimer !== undefined) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          if (stream.destroyed || stream.readableEnded || halfCloseTimer !== undefined) return;
          halfCloseTimer = setTimeout(() => {
            halfCloseTimer = undefined;
            if (!stream.destroyed) stream.destroy();
          }, halfCloseTimeoutMs);
          halfCloseTimer.unref();
        };
        const cleanupHalfClose = () => {
          stream.off("finish", armHalfCloseTimer);
          stream.off("end", cleanupHalfClose);
          stream.off("close", cleanupHalfClose);
          clearTimers();
        };
        if (!stream.writableEnded) {
          stream.end();
        }
        if (stream.writableFinished) {
          armHalfCloseTimer();
        } else {
          stream.once("finish", armHalfCloseTimer);
          drainTimer = setTimeout(() => {
            drainTimer = undefined;
            if (!stream.destroyed) stream.destroy();
          }, HTTP_KEEP_ALIVE_TIMEOUT);
          drainTimer.unref();
        }
        stream.once("end", cleanupHalfClose);
        stream.once("close", cleanupHalfClose);
        stream.resume();
      }
      callback(null);
    },
  });

  stream.on("readable", pumpRead);
  stream.once("end", onStreamEnd);
  stream.once("aborted", onStreamAbort);
  stream.once("error", onStreamError);
  stream.once("close", onStreamClose);

  return { transport, abort };
}

/** Terminates phone and ACME TLS on relay streams without opening a listener. */
export class RelayTls {
  private context: SecureContext | undefined;
  private challenge: { hostname: string; context: SecureContext } | undefined;

  constructor(
    private readonly server: Server,
    private readonly trust: RequestTrust,
    private readonly halfCloseTimeoutMs = HALF_CLOSE_TIMEOUT_MS,
    private readonly handshakeTimeoutMs = RELAY_TLS_HANDSHAKE_TIMEOUT_MS,
  ) {}

  get available(): boolean {
    return this.context !== undefined;
  }

  useCertificate(context: SecureContext): void {
    this.context = context;
  }

  clear(): void {
    this.context = undefined;
  }

  setChallenge(hostname: string, cert: Buffer, key: Buffer): void {
    this.challenge = {
      hostname: hostname.toLowerCase(),
      context: createSecureContext({ cert, key, minVersion: "TLSv1.2" }),
    };
  }

  clearChallenge(): void {
    this.challenge = undefined;
  }

  accept(stream: ServerHttp2Stream, request: IncomingHttpHeaders, hostname: string): void {
    const deadline = setTimeout(() => stream.destroy(), this.handshakeTimeoutMs);
    stream.once("close", () => clearTimeout(deadline));
    void readClientHello(stream)
      .then(({ servername, alpn }) => {
        const challenge = alpn.length === 1 && alpn[0] === "acme-tls/1";
        const context = challenge
          ? this.challenge?.hostname === servername.toLowerCase()
            ? this.challenge.context
            : undefined
          : this.context;
        if (context === undefined) {
          stream.destroy();
          return;
        }
        // A TLS server completes Node's server-side handshake lifecycle before
        // HTTP/2 takes ownership. It has no listener; the relay stream is its input.
        const { transport, abort } = createRelayTlsTransport(stream, this.halfCloseTimeoutMs);
        const tls = createTlsServer({
          SNICallback: (_servername, callback) => callback(null, context),
          ALPNProtocols: challenge ? ["acme-tls/1"] : ["h2", "http/1.1"],
        });
        tls.on("tlsClientError", () => {
          abort();
          transport.destroy();
        });
        tls.once("secureConnection", (socket) => {
          // Do not inherit the tunnel's half-open mode and retain slots after browser EOF.
          socket.allowHalfOpen = false;
          socket.on("error", () => {
            abort();
            socket.destroy();
          });
          clearTimeout(deadline);
          if (challenge) {
            socket.end(() => socket.destroy());
            return;
          }
          const id = request[headers.connectionId];
          let reportedDay: string | undefined;
          const peer = {
            address: request[headers.clientAddress] as string,
            origin: `https://${hostname}`,
            authenticated: () => {
              const day = new Date().toISOString().slice(0, 10);
              if (typeof id !== "string" || reportedDay === day || stream.destroyed) return;
              try {
                stream.pushStream(
                  {
                    ":method": "GET",
                    ":path": paths.authenticated,
                    [headers.connectionId]: id,
                  },
                  (error, report) => {
                    if (error) {
                      if (reportedDay === day) reportedDay = undefined;
                      return;
                    }
                    report.on("error", () => {
                      if (reportedDay === day) reportedDay = undefined;
                      report.destroy();
                    });
                    try {
                      report.respond({ ":status": 204 });
                      report.end();
                    } catch {
                      if (reportedDay === day) reportedDay = undefined;
                      report.destroy();
                    }
                  },
                );
                reportedDay = day;
              } catch {
                // Telemetry must not affect login or access, including on older relay servers.
              }
            },
          };
          this.trust.relaySockets.set(socket, peer);
          if (socket.alpnProtocol === "h2") {
            // The inner browser connection needs upload credit too: the outer
            // tunnel's window does not enlarge HTTP/2 windows inside TLS.
            const http2 = createHttp2Server(
              { settings: { initialWindowSize: streamWindowSize } },
              (request, response) => {
                // Compatibility requests expose a per-stream socket proxy. Bind
                // this connection's relay identity before auth and shared routing.
                this.trust.relaySockets.set(request.socket, peer);
                this.server.emit("request", request, response);
              },
            );
            http2.on("session", (session) => {
              session.setLocalWindowSize(connectionWindowSize);
              session.setTimeout(HTTP_KEEP_ALIVE_TIMEOUT, () => session.close());
            });
            http2.emit("connection", socket);
          } else {
            // Includes WebSocket Upgrade; extended CONNECT is not advertised.
            this.server.emit("connection", socket);
          }
        });
        tls.emit("connection", transport);
      })
      .catch(() => stream.destroy());
  }
}
