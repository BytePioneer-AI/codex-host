import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import {
  jsonRpcRequestSchema,
  parseJsonFrame,
  readLfFrames,
  encodeJsonFrame,
  type JsonObject,
  type JsonRpcId,
} from "@codexhost/protocol-core";
import {
  THREAD_TREE_WATCH_METHOD,
  THREAD_TREE_UNWATCH_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
} from "@codexhost/shared-contracts";
import type { RemoteAppServerSession, RemoteAppServerSessionStreams } from "./remote-app-server.js";
import { object, rpcId, StreamThreadPeer, type SharedThreadPeer } from "./shared-thread-peer.js";
import {
  SHARED_SECTIONS_CHANGED_METHOD,
  SHARED_SECTIONS_WATCH_METHOD,
} from "./external-thread-sections.js";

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
  readonly #peer = new StreamThreadPeer(this.output, this.input, () => this.input.end());
  readonly #prefix = `shared-interaction:${randomUUID()}:`;
  readonly #interactions = new Map<string, { nativeId: JsonRpcId; message: JsonObject }>();
  readonly #clients = new Map<(message: JsonObject) => void, () => void>();
  readonly #treeClients = new Map<
    string,
    { publish: (message: JsonObject) => void; includeDelegations: boolean }
  >();
  readonly #sectionClients = new Set<(message: JsonObject) => void>();
  #closed = false;
  readonly #receipts = new Map<string, { fingerprint: string; result: Promise<JsonObject> }>();

  constructor() {
    this.#peer.subscribe((message) => {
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
    });
    // Only the owner subscribes to this long-lived promise. Viewer close callbacks
    // live in the removable client registry, not in accumulating Promise reactions.
    void this.#peer.closed.then(() => this.close());
  }

  #request(method: string, params: JsonObject): Promise<JsonObject> {
    const key =
      method === "turn/start" && typeof params.clientUserMessageId === "string"
        ? `${params.threadId}\u0000${params.clientUserMessageId}`
        : null;
    if (!key) return this.#peer.request(method, params);
    const fingerprint = JSON.stringify(params);
    const existing = this.#receipts.get(key);
    if (existing)
      return existing.fingerprint === fingerprint
        ? existing.result
        : Promise.resolve({
            error: { code: -32602, message: "Message ID was already used with different input" },
          });
    const result = this.#peer.request(method, params);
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
        await this.#peer.respond({ ...message, id: pending.nativeId });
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

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#peer.close();
    for (const close of this.#clients.values()) close();
    this.#receipts.clear();
    this.#interactions.clear();
  }
}
