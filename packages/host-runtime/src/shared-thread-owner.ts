import { randomUUID } from "node:crypto";
import { PassThrough, type Readable, type Writable } from "node:stream";
import {
  jsonRpcRequestSchema,
  parseJsonFrame,
  readLfFrames,
  encodeJsonFrame,
  writeJsonFrame,
  type JsonObject,
  type JsonRpcId,
} from "@codexhost/protocol-core";
import {
  harnessInstallationRequestTimeoutMs,
  THREAD_TREE_WATCH_METHOD,
  THREAD_TREE_UNWATCH_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
} from "@codexhost/shared-contracts";
import type { RemoteAppServerSession, RemoteAppServerSessionStreams } from "./remote-app-server.js";
import { object, rpcId, type SharedThreadPeer } from "./shared-thread-peer.js";
import {
  SHARED_SECTIONS_CHANGED_METHOD,
  SHARED_SECTIONS_WATCH_METHOD,
} from "./external-thread-sections.js";
import { isNewTaskAdmissionMethod } from "./update-recovery-manifest.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

const directInputRegistry = new WeakMap<Readable, () => AsyncIterable<JsonObject>>();
const directOutputRegistry = new WeakMap<Writable, (message: JsonObject) => boolean>();

/** Claim an in-process object stream for `SharedThreadOwner.input`, bypassing JSONL framing. */
export function claimDirectDesktopInput(stream: Readable): AsyncIterable<JsonObject> | null {
  const claim = directInputRegistry.get(stream);
  return claim ? claim() : null;
}

/** Look up an in-process object sink for `SharedThreadOwner.output`, bypassing JSONL framing. */
export function getDirectDesktopOutput(
  stream: Writable,
): ((message: JsonObject) => boolean) | null {
  return directOutputRegistry.get(stream) ?? null;
}

function withoutDelegations(envelope: JsonObject): JsonObject {
  if (!object(envelope.snapshot) || !Object.hasOwn(envelope.snapshot, "delegations"))
    return envelope;
  const snapshot = { ...envelope.snapshot };
  delete snapshot.delegations;
  return { ...envelope, snapshot };
}

/** One AppServerHost owns every external Session, independent of GUI connections. */
export class SharedThreadOwner {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly #requestPrefix = `shared:${randomUUID()}:`;
  readonly #pending = new Map<
    string,
    {
      resolve(value: JsonObject): void;
      reject(error: Error): void;
      timer: NodeJS.Timeout;
    }
  >();
  #sequence = 0;
  #directInputClaimed = false;
  #directInputEnded = false;
  readonly #directInputQueue: JsonObject[] = [];
  #directInputHead = 0;
  #directInputWaiter: (() => void) | null = null;
  readonly #directOutputQueue: JsonObject[] = [];
  #directOutputHead = 0;
  #directOutputScheduled = false;
  readonly #ownDataListeners: number;
  readonly #ownReadableListeners: number;
  readonly #prefix = `shared-interaction:${randomUUID()}:`;
  readonly #interactions = new Map<string, { nativeId: JsonRpcId; message: JsonObject }>();
  readonly #clients = new Map<(message: JsonObject) => void, () => void>();
  readonly #treeClients = new Map<
    string,
    { publish: (message: JsonObject) => void; includeDelegations: boolean }
  >();
  readonly #sectionClients = new Set<(message: JsonObject) => void>();
  #closed = false;
  #admissionClosed = false;
  readonly #receipts = new Map<string, { fingerprint: string; result: Promise<JsonObject> }>();

  constructor() {
    directInputRegistry.set(this.input, () => this.#claimDirectInput());
    directOutputRegistry.set(this.output, (message) => this.#enqueueDirectOutput(message));
    void this.#readRawOutput()
      .catch(() => undefined)
      .finally(() => this.close());
    this.#ownDataListeners = this.output.listenerCount("data");
    this.#ownReadableListeners = this.output.listenerCount("readable");
  }

  #wakeDirectInput(): void {
    const wake = this.#directInputWaiter;
    if (!wake) return;
    this.#directInputWaiter = null;
    wake();
  }

  #claimDirectInput(): AsyncIterable<JsonObject> {
    if (!this.#directInputClaimed) {
      this.#directInputClaimed = true;
      if (this.#closed || this.input.destroyed) {
        this.#directInputEnded = true;
      } else {
        // Also drain any raw JSONL frames written directly to `this.input` (e.g. external callers/tests).
        void (async () => {
          try {
            for await (const frame of readLfFrames(this.input)) {
              const message = parseJsonFrame(frame);
              if (object(message)) {
                this.#directInputQueue.push(message);
                this.#wakeDirectInput();
              }
            }
          } catch {
            // Stream destroyed or ended abruptly.
          } finally {
            this.#directInputEnded = true;
            this.#wakeDirectInput();
          }
        })();
      }
    }
    return {
      [Symbol.asyncIterator]: () => this.#iterateDirectInput(),
    };
  }

  async *#iterateDirectInput(): AsyncGenerator<JsonObject> {
    while (true) {
      if (this.#directInputHead < this.#directInputQueue.length) {
        const message = this.#directInputQueue[this.#directInputHead]!;
        this.#directInputHead += 1;
        if (this.#directInputHead === this.#directInputQueue.length) {
          this.#directInputQueue.length = 0;
          this.#directInputHead = 0;
        } else if (this.#directInputHead >= 64) {
          this.#directInputQueue.splice(0, this.#directInputHead);
          this.#directInputHead = 0;
        }
        yield message;
        continue;
      }
      if (this.#directInputEnded) return;
      await new Promise<void>((resolve) => {
        this.#directInputWaiter = resolve;
      });
    }
  }

  #hasExternalOutputReader(): boolean {
    return (
      this.output.listenerCount("data") > this.#ownDataListeners ||
      this.output.listenerCount("readable") > this.#ownReadableListeners
    );
  }

  #enqueueDirectOutput(message: JsonObject): boolean {
    if (
      this.#closed ||
      this.output.destroyed ||
      this.output.writableEnded ||
      this.output.writableLength > 0 ||
      this.#hasExternalOutputReader()
    ) {
      return false;
    }
    this.#directOutputQueue.push(message);
    if (!this.#directOutputScheduled) {
      this.#directOutputScheduled = true;
      queueMicrotask(() => this.#flushDirectOutput());
    }
    return true;
  }

  #flushDirectOutput(): void {
    this.#directOutputScheduled = false;
    while (!this.#closed && this.#directOutputHead < this.#directOutputQueue.length) {
      const message = this.#directOutputQueue[this.#directOutputHead]!;
      this.#directOutputHead += 1;
      this.#handleHostMessage(message);
    }
    this.#directOutputQueue.length = 0;
    this.#directOutputHead = 0;
  }

  async #readRawOutput(): Promise<void> {
    for await (const frame of readLfFrames(this.output)) {
      const message = parseJsonFrame(frame);
      if (!object(message)) throw new Error("Invalid shared Thread response");
      this.#handleHostMessage(message);
    }
  }

  #handleHostMessage(message: JsonObject): void {
    if (typeof message.method !== "string") {
      const pending = typeof message.id === "string" ? this.#pending.get(message.id) : undefined;
      if (pending) {
        this.#pending.delete(String(message.id));
        clearTimeout(pending.timer);
        pending.resolve(message);
      }
      return;
    }
    if (message.method === SHARED_SECTIONS_CHANGED_METHOD) {
      for (const listener of this.#sectionClients) listener(message);
      return;
    }
    if (message.method === THREAD_TREE_SNAPSHOT_METHOD) {
      const params = message.params;
      if (!object(params) || typeof params.subscriptionId !== "string") return;
      const client = this.#treeClients.get(params.subscriptionId);
      client?.publish(
        client.includeDelegations ? message : { ...message, params: withoutDelegations(params) },
      );
      return;
    }
    let event = message;
    if (rpcId(message.id)) {
      const id = `${this.#prefix}${message.id}`;
      event = { ...message, id };
      this.#interactions.set(id, { nativeId: message.id, message: event });
    } else if (message.method === "serverRequest/resolved" && object(message.params)) {
      const id = `${this.#prefix}${message.params.requestId}`;
      this.#interactions.delete(id);
      event = { ...message, params: { ...message.params, requestId: id } };
    }
    for (const listener of this.#clients.keys()) listener(event);
  }

  #sendToHost(message: JsonObject): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Shared Thread Host is disconnected"));
    if (this.#directInputClaimed) {
      if (this.#directInputEnded || this.input.destroyed || this.input.writableEnded) {
        return Promise.reject(new Error("Shared Thread Host is disconnected"));
      }
      this.#directInputQueue.push(message);
      this.#wakeDirectInput();
      return Promise.resolve();
    }
    return writeJsonFrame(this.input, message);
  }

  async #sendHostRequest(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.#closed) throw new Error("Shared Thread Host is disconnected");
    const id = `${this.#requestPrefix}${++this.#sequence}`;
    const result = new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.#pending.delete(id);
          reject(
            new Error(
              "Shared Thread request timed out; outcome is unknown; do not retry automatically",
            ),
          );
        },
        harnessInstallationRequestTimeoutMs(method, params) ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      this.#pending.set(id, { resolve, reject, timer });
    });
    // Attach the rejection handler before a write can yield or fail.
    void result.catch(() => undefined);
    try {
      await this.#sendToHost({ id, method, params });
      return await result;
    } catch (error) {
      const pending = this.#pending.get(id);
      if (pending) clearTimeout(pending.timer);
      this.#pending.delete(id);
      throw error;
    }
  }

  #request(method: string, params: JsonObject): Promise<JsonObject> {
    const key =
      method === "turn/start" && typeof params.clientUserMessageId === "string"
        ? `${params.threadId}\u0000${params.clientUserMessageId}`
        : null;
    if (!key) return this.#sendHostRequest(method, params);
    const fingerprint = JSON.stringify(params);
    const existing = this.#receipts.get(key);
    if (existing)
      return existing.fingerprint === fingerprint
        ? existing.result
        : Promise.resolve({
            error: { code: -32602, message: "Message ID was already used with different input" },
          });
    const result = this.#sendHostRequest(method, params);
    this.#receipts.set(key, { fingerprint, result });
    void result.then(
      (reply) => {
        if (reply.error) this.#receipts.delete(key);
        while (this.#receipts.size > 256) {
          const oldest = this.#receipts.keys().next().value;
          if (oldest === undefined) break;
          this.#receipts.delete(oldest);
        }
      },
      () => this.#receipts.delete(key),
    );
    return result;
  }

  connect(): SharedThreadPeer {
    const ended = Promise.withResolvers<undefined>();
    const listeners = new Set<(message: JsonObject) => void>();
    let closed = false;
    const publish = (message: JsonObject): void => {
      for (const listener of listeners) {
        try {
          listener(message);
        } catch {
          peer.close();
        }
      }
    };
    const peer: SharedThreadPeer = {
      closed: ended.promise,
      request: async (method, params) => {
        if (closed) throw new Error("Shared Thread client is closed");
        if (this.#admissionClosed && isNewTaskAdmissionMethod(method, params)) {
          return { error: { code: -32090, message: "CodexHost is stopping" } };
        }
        if (method === SHARED_SECTIONS_WATCH_METHOD) {
          this.#sectionClients.add(publish);
          return { result: {} };
        }
        if (method === THREAD_TREE_UNWATCH_METHOD) {
          const id = params.subscriptionId;
          if (typeof id !== "string" || this.#treeClients.get(id)?.publish !== publish)
            return { result: {} };
          this.#treeClients.delete(id);
        }
        if (method !== THREAD_TREE_WATCH_METHOD) return this.#request(method, params);
        const { includeDelegations, ...watchParams } = params;
        const response = await this.#request(method, watchParams);
        if (!object(response.result) || typeof response.result.subscriptionId !== "string") {
          return response;
        }
        const id = response.result.subscriptionId;
        if (closed) {
          void this.#request(THREAD_TREE_UNWATCH_METHOD, { subscriptionId: id }).catch(
            () => undefined,
          );
        } else {
          this.#treeClients.set(id, { publish, includeDelegations: includeDelegations === true });
        }
        // Published viewers use a strict snapshot schema and subscribe without options.
        return includeDelegations === true
          ? response
          : { ...response, result: withoutDelegations(response.result) };
      },
      respond: async (message) => {
        if (closed || typeof message.id !== "string") return;
        const pending = this.#interactions.get(message.id);
        if (!pending) return; // First answer wins, including simultaneous answers.
        // The owner's sequential input loop validates the answer, consumes
        // the interaction once and broadcasts serverRequest/resolved.
        await this.#sendToHost({ ...message, id: pending.nativeId });
      },
      subscribe: (listener) => {
        listeners.add(listener);
        for (const { message } of this.#interactions.values()) listener(message);
        return () => listeners.delete(listener);
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.#clients.delete(publish);
        this.#sectionClients.delete(publish);
        for (const [id, client] of this.#treeClients) {
          if (client.publish !== publish) continue;
          this.#treeClients.delete(id);
          if (!this.#closed)
            void this.#request(THREAD_TREE_UNWATCH_METHOD, { subscriptionId: id }).catch(
              () => undefined,
            );
        }
        listeners.clear();
        ended.resolve(undefined);
      },
    };
    this.#clients.set(publish, peer.close);
    if (this.#closed) peer.close();
    return peer;
  }

  /** Socket disconnect detaches a viewer; it never closes the owner or cancels work. */
  createSession(streams: RemoteAppServerSessionStreams): RemoteAppServerSession {
    const peer = this.connect();
    let detached = false;
    const send = (message: JsonObject): void => {
      if (detached || streams.output.destroyed) return;
      // The viewer transport bounds its queue independently of an in-flight frame.
      const failed = () => {
        peer.close();
        streams.input.destroy();
      };
      try {
        streams.output.write(encodeJsonFrame(message), (error) => {
          if (error) failed();
        });
      } catch {
        failed();
      }
    };
    const unsubscribe = peer.subscribe(send);
    return {
      run: async () => {
        try {
          for await (const frame of readLfFrames(streams.input, {
            maxFrameBytes: 128 * 1024 * 1024,
          })) {
            const message = parseJsonFrame(frame);
            const parsed = jsonRpcRequestSchema.safeParse(message);
            if (parsed.success) {
              const request = parsed.data;
              void peer.request(request.method, object(request.params) ? request.params : {}).then(
                (reply) => send({ ...reply, id: request.id }),
                () =>
                  send({
                    id: request.id,
                    error: {
                      code: -32090,
                      message: "Shared Thread Host disconnected; outcome may be unknown",
                    },
                  }),
              );
            } else if (object(message) && rpcId(message.id)) {
              await peer.respond(message);
            }
          }
          return 0;
        } finally {
          detached = true;
          unsubscribe();
          peer.close();
        }
      },
      disconnect: () => {
        detached = true;
        streams.input.destroy();
      },
      close: () => {
        detached = true;
        peer.close();
        streams.input.destroy();
      },
    };
  }

  /** Stop admitting new Turns or tasks before update recovery capture without closing active sessions. */
  beginShutdown(): void {
    this.#admissionClosed = true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Shared Thread Host disconnected; request outcome may be unknown"));
    }
    this.#pending.clear();
    this.#directInputEnded = true;
    this.#wakeDirectInput();
    this.#directOutputQueue.length = 0;
    this.#directOutputHead = 0;
    this.input.end();
    for (const close of this.#clients.values()) close();
    this.#receipts.clear();
    this.#interactions.clear();
  }
}
