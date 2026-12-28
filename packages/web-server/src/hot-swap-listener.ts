/**
 * In-process TCP listener hot-swapper for an `http.Server`.
 *
 * Accepts TCP sockets on a replaceable `net.Server` and feeds them into the single `http.Server`
 * via `emit("connection", socket)`. Closing the old `net.Server` stops accepting on the previous
 * bind address immediately while keeping established HTTP keep-alive and upgraded WebSocket
 * connections alive across `127.0.0.1` <-> `0.0.0.0` switches.
 */
import type { Server as HttpServer } from "node:http";
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_RETRY_DELAYS_MS = [25, 75, 150] as const;

export type SwitchHostResult =
  | {
      readonly status: "unchanged";
      readonly host: string;
      readonly port: number;
    }
  | {
      readonly status: "switched";
      readonly host: string;
      readonly previousHost: string;
      readonly port: number;
    }
  | {
      readonly status: "rolled-back";
      readonly host: string;
      readonly port: number;
      readonly error: NodeJS.ErrnoException;
    }
  | {
      readonly status: "failed";
      readonly host: string;
      readonly port: number;
      readonly error: NodeJS.ErrnoException;
      readonly rollbackError: NodeJS.ErrnoException;
    };

export interface HotSwapListenerOptions {
  /** Delays (ms) between retries when rebinding encounters a transient bind conflict. */
  readonly retryDelaysMs?: readonly number[];
  /** Optional listener factory used in unit tests to inject controlled bind failures. */
  readonly createListener?: (onConnection: (socket: Socket) => void) => NetServer;
}

export function isBindConflictError(error: unknown): error is NodeJS.ErrnoException {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EADDRINUSE" || code === "EACCES";
}

function asErrno(error: unknown): NodeJS.ErrnoException {
  return error instanceof Error ? (error as NodeJS.ErrnoException) : new Error(String(error));
}

export class HotSwapListener {
  private readonly retryDelaysMs: readonly number[];
  private readonly createListener: (onConnection: (socket: Socket) => void) => NetServer;
  private activeServer: NetServer | undefined;
  private currentHost: string | undefined;
  private currentPort: number | undefined;
  private closed = false;
  private httpLifecycleInitialized = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly httpServer: HttpServer,
    options: HotSwapListenerOptions = {},
  ) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.createListener =
      options.createListener ??
      ((onConnection) => createNetServer({ noDelay: true }, onConnection));
  }

  get host(): string | undefined {
    return this.currentHost;
  }

  get port(): number | undefined {
    return this.currentPort;
  }

  async listen(port: number, host: string): Promise<{ host: string; port: number }> {
    if (this.closed) throw new Error("HTTP listener is closed");
    if (host.trim() === "") throw new Error("HTTP listener host must not be empty");
    if (this.activeServer !== undefined) throw new Error("HTTP listener is already listening");
    const server = await this.tryBind(host, port);
    if (this.closed) {
      server.close();
      throw new Error("HTTP listener is closed");
    }
    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("HTTP listener did not bind to a TCP port");
    }
    this.activeServer = server;
    this.currentHost = host;
    this.currentPort = address.port;
    return { host: this.currentHost, port: this.currentPort };
  }

  switchHost(targetHost: string): Promise<SwitchHostResult> {
    const run = this.queue.then(() => this.performSwitch(targetHost));
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.closed = true;
    const server = this.activeServer;
    this.activeServer = undefined;
    server?.close();
    this.httpServer.close();
  }

  private async performSwitch(targetHost: string): Promise<SwitchHostResult> {
    if (this.closed) throw new Error("HTTP listener is closed");
    if (targetHost.trim() === "") throw new Error("HTTP listener host must not be empty");
    if (
      this.activeServer === undefined ||
      this.currentHost === undefined ||
      this.currentPort === undefined
    ) {
      throw new Error("HTTP listener is not active");
    }
    if (targetHost === this.currentHost) {
      return { status: "unchanged", host: this.currentHost, port: this.currentPort };
    }

    const previousHost = this.currentHost;
    const port = this.currentPort;
    const previousServer = this.activeServer;
    this.activeServer = undefined;
    // Stops accepting new connections on the old address while preserving live HTTP/WS sockets.
    previousServer.close();

    try {
      const nextServer = await this.bindWithRetry(targetHost, port, true);
      if (this.closed) {
        nextServer.close();
        throw new Error("HTTP listener is closed");
      }
      this.activeServer = nextServer;
      this.currentHost = targetHost;
      return { status: "switched", host: targetHost, previousHost, port };
    } catch (bindError) {
      const error = asErrno(bindError);
      if (this.closed) {
        return { status: "failed", host: previousHost, port, error, rollbackError: error };
      }
      try {
        const restored = await this.bindWithRetry(previousHost, port, false);
        if (this.closed) {
          restored.close();
          throw new Error("HTTP listener is closed");
        }
        this.activeServer = restored;
        this.currentHost = previousHost;
        return { status: "rolled-back", host: previousHost, port, error };
      } catch (restoreError) {
        return {
          status: "failed",
          host: previousHost,
          port,
          error,
          rollbackError: asErrno(restoreError),
        };
      }
    }
  }

  private async bindWithRetry(
    host: string,
    port: number,
    closeIdleOnConflict: boolean,
  ): Promise<NetServer> {
    let lastError: unknown;
    let closedIdle = false;
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      if (this.closed) throw new Error("HTTP listener is closed");
      if (attempt > 0) {
        await delay(this.retryDelaysMs[attempt - 1]!);
        if (this.closed) throw new Error("HTTP listener is closed");
      }
      try {
        return await this.tryBind(host, port);
      } catch (error) {
        lastError = error;
        if (!isBindConflictError(error) || attempt === this.retryDelaysMs.length) {
          throw error;
        }
        if (closeIdleOnConflict && !closedIdle) {
          closedIdle = true;
          this.httpServer.closeIdleConnections();
        }
      }
    }
    throw lastError;
  }

  private tryBind(host: string, port: number): Promise<NetServer> {
    return new Promise((resolve, reject) => {
      const listener = this.createListener((socket) => {
        this.httpServer.emit("connection", socket);
      });
      const onError = (error: NodeJS.ErrnoException) => {
        listener.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        listener.off("error", onError);
        listener.on("error", (error) => {
          console.error("[http] listener error", error);
        });
        if (!this.httpLifecycleInitialized) {
          this.httpLifecycleInitialized = true;
          this.httpServer.emit("listening");
        }
        resolve(listener);
      };
      listener.once("error", onError);
      listener.once("listening", onListening);
      listener.listen(port, host);
    });
  }
}
