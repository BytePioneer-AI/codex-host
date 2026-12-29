import { readdir, open } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import {
  clientChannelDescriptorSchema,
  clientChannelEventSchema,
  clientThreadSnapshotSchema,
  harnessInstallationRequestTimeoutMs,
  hostExtensionRequestTimeoutMs,
  AGENT_ROLES_CAPABILITY,
  GROUP_ROOMS_CAPABILITY,
  SCHEDULES_CAPABILITY,
  UI_CARDS_CAPABILITY,
  ARTIFACTS_CAPABILITY,
  GROUP_TURN_NOTIFICATIONS_CAPABILITY,
  HARNESS_ACCOUNTS_CHANGED_CAPABILITY,
  LIVE_DELTA_CAPABILITY,
  COMPOSER_SUGGESTION_CAPABILITY,
  RELATED_THREADS_CHANGED_CAPABILITY,
  THREAD_SECTION_CAPABILITY,
  WATCH_SETS_CHANGED_CAPABILITY,
  jsonRpcErrorSchema,
  type ClientChannelDescriptor,
  type ClientChannelCursor,
  type ClientChannelEvent,
  type ClientChannelResponse,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
} from "@codexhost/shared-contracts";
import { CodexHomeMismatchError } from "./codex-home-match.js";

export type HostClientUpdate = ClientChannelEvent | { type: "connection"; online: boolean };
export async function discoverHostClientChannel(
  directory: string,
): Promise<ClientChannelDescriptor | null> {
  const candidates: ClientChannelDescriptor[] = [];
  for (const name of await readdir(directory).catch(() => [])) {
    if (!/^host-\d+(?:-[0-9a-f-]+)?\.json$/u.test(name)) continue;
    try {
      const handle = await open(
        path.join(directory, name),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.size > 4096 ||
          (process.platform !== "win32" &&
            (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
        )
          continue;
        const descriptor = clientChannelDescriptorSchema.parse(
          JSON.parse(await handle.readFile("utf8")),
        );
        process.kill(descriptor.pid, 0);
        candidates.push(descriptor);
      } finally {
        await handle.close();
      }
    } catch {
      /* Dead, foreign, malformed or inaccessible endpoints are not owners. */
    }
  }
  return candidates.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
}

/** Read-only reconnects and bounded invalidation replay. Mutations are never retried. */
export class HostClientChannel {
  /** Local pre-send failure, distinct from numeric Host replies and uncertain in-flight outcomes. */
  static readonly disconnectedCode = "host/disconnected";
  private descriptor: ClientChannelDescriptor;
  private verifiedDescriptor: ClientChannelDescriptor | undefined;
  private cursor: ClientChannelCursor | undefined;
  private history: Array<Exclude<ClientChannelEvent, { type: "hello" }>> = [];
  private controller: AbortController | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Map<
    (update: HostClientUpdate) => void,
    { liveDelta: boolean; composerSuggestion: boolean }
  >();
  private stopped = false;
  private online = false;
  private generation = 0;
  private readonly ready = Promise.withResolvers<undefined>();
  private started = false;
  constructor(
    private readonly directory: string,
    descriptor: ClientChannelDescriptor,
    private readonly ensureOwner?: () => Promise<void>,
    private readonly options?: {
      readonly validateDescriptor?: (descriptor: ClientChannelDescriptor) => boolean;
      readonly onCodexHomeMismatch?: () => void;
    },
  ) {
    this.descriptor = descriptor;
  }
  subscribe(
    listener: (update: HostClientUpdate) => void,
    after?: ClientChannelCursor,
    options?: { liveDelta?: boolean; composerSuggestion?: boolean },
  ): () => void {
    const liveDelta = options?.liveDelta === true;
    const composerSuggestion = options?.composerSuggestion === true;
    listener({ type: "connection", online: this.online });
    const cursor = this.cursor;
    if (this.online && cursor) {
      const oldest = this.history[0]?.cursor.sequence ?? cursor.sequence + 1;
      const replay =
        after?.epoch === cursor.epoch &&
        after.sequence >= oldest - 1 &&
        after.sequence <= cursor.sequence;
      listener({ type: "hello", version: 1, cursor, reset: !replay });
      if (replay)
        for (const event of this.history)
          if (
            event.cursor.sequence > after.sequence &&
            (event.type !== "item-delta" || liveDelta) &&
            (event.type !== "composer-suggestion" || composerSuggestion)
          )
            listener(event);
    }
    this.listeners.set(listener, { liveDelta, composerSuggestion });
    return () => this.listeners.delete(listener);
  }
  private publish(update: HostClientUpdate) {
    const isDelta = update.type === "item-delta";
    const isSuggestion = update.type === "composer-suggestion";
    for (const [listener, options] of this.listeners) {
      if (isDelta && !options.liveDelta) continue;
      if (isSuggestion && !options.composerSuggestion) continue;
      try {
        listener(update);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }
  start(): Promise<void> {
    if (!this.started) {
      this.started = true;
      void this.connect();
    }
    return this.ready.promise;
  }
  private async connect(): Promise<void> {
    if (this.stopped) return;
    const controller = new AbortController();
    const { signal } = controller;
    this.controller = controller;
    this.generation++;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    // Retire the connection on abort even if the transport never settles a pending read.
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(deadline);
        if (this.controller !== controller) return;
        this.controller = undefined;
        this.online = false;
        this.ready.reject(new Error("Host event connection unavailable"));
        if (!this.stopped) {
          this.retry = setTimeout(() => {
            void this.connect();
          }, 1000);
          this.retry.unref();
          this.publish({ type: "connection", online: false });
        }
        void reader?.cancel().catch(() => {});
      },
      { once: true },
    );
    try {
      await this.ensureOwner?.();
      signal.throwIfAborted();
      deadline = setTimeout(() => controller.abort(), 5000);
      const descriptor = await discoverHostClientChannel(this.directory);
      signal.throwIfAborted();
      if (!descriptor) throw new Error("Host unavailable");
      this.descriptor = descriptor;
      const url = new URL(`http://127.0.0.1:${descriptor.port}/v1/events`);
      url.searchParams.set(THREAD_SECTION_CAPABILITY, "1");
      url.searchParams.set(GROUP_ROOMS_CAPABILITY, "1");
      url.searchParams.set(SCHEDULES_CAPABILITY, "1");
      url.searchParams.set(UI_CARDS_CAPABILITY, "1");
      url.searchParams.set(ARTIFACTS_CAPABILITY, "1");
      url.searchParams.set(AGENT_ROLES_CAPABILITY, "1");
      url.searchParams.set(GROUP_TURN_NOTIFICATIONS_CAPABILITY, "1");
      url.searchParams.set(HARNESS_ACCOUNTS_CHANGED_CAPABILITY, "1");
      url.searchParams.set(RELATED_THREADS_CHANGED_CAPABILITY, "1");
      url.searchParams.set(WATCH_SETS_CHANGED_CAPABILITY, "1");
      url.searchParams.set(LIVE_DELTA_CAPABILITY, "1");
      url.searchParams.set(COMPOSER_SUGGESTION_CAPABILITY, "1");
      if (this.cursor) {
        url.searchParams.set("epoch", this.cursor.epoch);
        url.searchParams.set("after", String(this.cursor.sequence));
      }
      const response = await fetch(url, {
        redirect: "error",
        headers: { authorization: `Bearer ${descriptor.token}` },
        signal,
      });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      clearTimeout(deadline);
      deadline = setTimeout(() => controller.abort(), 45_000);
      if (!response.ok || !response.body) throw new Error("Host event channel refused");
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!signal.aborted) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) throw new Error("Host event channel ended");
        clearTimeout(deadline);
        deadline = setTimeout(() => controller.abort(), 45_000);
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > 256 * 1024) throw new Error("Host event frame exceeds limit");
        let end: number;
        while (!signal.aborted && (end = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          const event = clientChannelEventSchema.parse(JSON.parse(line));
          if (event.type === "hello") {
            if (event.cursor.epoch !== descriptor.epoch)
              throw new Error("Host descriptor generation changed");
            if (this.options?.validateDescriptor?.(descriptor) === false) {
              this.ready.reject(new Error("Host Codex home scope changed"));
              this.close();
              return;
            }
            this.verifiedDescriptor = descriptor;
            if (event.reset || !this.cursor) {
              this.cursor = event.cursor;
              this.history = [];
            }
            this.online = true;
            this.ready.resolve(undefined);
            this.publish({ type: "connection", online: true });
            this.publish(event);
          } else if (event.type === "item-delta" || event.type === "composer-suggestion") {
            if (
              !this.cursor ||
              event.cursor.epoch !== this.cursor.epoch ||
              (event.cursor.sequence !== this.cursor.sequence &&
                event.cursor.sequence !== this.cursor.sequence + 1)
            )
              throw new Error("Host event sequence gap");
            if (event.cursor.sequence === this.cursor.sequence + 1) {
              this.cursor = event.cursor;
              this.history.push(event);
              if (this.history.length > 512) this.history.shift();
            }
            this.publish(event);
          } else {
            if (
              !this.cursor ||
              event.cursor.epoch !== this.cursor.epoch ||
              event.cursor.sequence !== this.cursor.sequence + 1
            )
              throw new Error("Host event sequence gap");
            this.cursor = event.cursor;
            this.history.push(event);
            if (this.history.length > 512) this.history.shift();
            this.publish(event);
          }
        }
      }
    } catch (error) {
      // A replacement owner can fail the home check before it sends a hello.
      if (!signal.aborted && error instanceof CodexHomeMismatchError) {
        this.ready.reject(error);
        this.close();
        this.options?.onCodexHomeMismatch?.();
      }
      // Transport errors and timeouts share the abort cleanup above.
    } finally {
      controller.abort();
    }
  }
  private async post<T>(
    route: string,
    body: unknown,
    timeoutMs = 120_000,
    options: { readonly retryOnTransportError?: boolean } = {},
  ): Promise<T> {
    const connection = this.controller;
    if (this.stopped || !this.online || !connection || connection.signal.aborted)
      throw Object.assign(
        new Error("CH is disconnected; reconnect before submitting an operation"),
        {
          code: HostClientChannel.disconnectedCode,
        },
      );
    const generation = this.generation;
    const maxAttempts = options.retryOnTransportError === true ? 2 : 1;
    let response!: Response;
    let value!: { result?: T; error?: { code?: number; message?: string } };
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      try {
        response = await fetch(`http://127.0.0.1:${this.descriptor.port}${route}`, {
          redirect: "error",
          method: "POST",
          headers: {
            authorization: `Bearer ${this.descriptor.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([connection.signal, timeoutSignal]),
        });
        const parsed: unknown = await response.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("Invalid Host reply");
        value = parsed as typeof value;
        break;
      } catch {
        const canRetry =
          attempt < maxAttempts &&
          !this.stopped &&
          this.online &&
          generation === this.generation &&
          !connection.signal.aborted &&
          !timeoutSignal.aborted;
        if (canRetry) continue;
        if (
          timeoutSignal.aborted &&
          !connection.signal.aborted &&
          !this.stopped &&
          this.online &&
          generation === this.generation
        ) {
          throw Object.assign(
            new Error(
              "CH request timed out; the Host is still connected. Operation outcome may be unknown; verify before retrying.",
            ),
            { code: -32093 },
          );
        }
        throw Object.assign(
          new Error(
            "CH connection lost; operation outcome may be unknown. Do not retry automatically.",
          ),
          { code: -32093 },
        );
      }
    }
    if (generation !== this.generation || !this.online || this.stopped)
      throw Object.assign(new Error("Obsolete Host reply; resynchronize after reconnecting"), {
        code: -32094,
      });
    if (Object.hasOwn(value, "error") && !Object.hasOwn(value, "result")) {
      const error = jsonRpcErrorSchema.safeParse(value.error);
      if (error.success)
        throw Object.assign(new Error(error.data.message), {
          code: error.data.code,
          ...(error.data.data !== undefined ? { data: error.data.data } : {}),
        });
    }
    if (!response.ok || Object.hasOwn(value, "error") || !Object.hasOwn(value, "result"))
      throw Object.assign(new Error("Invalid Host reply; operation outcome may be unknown"), {
        code: -32093,
      });
    return value.result as T;
  }
  request<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    return this.post(
      "/v1/rpc",
      { method, params },
      timeoutMs ??
        harnessInstallationRequestTimeoutMs(method, params) ??
        hostExtensionRequestTimeoutMs(method) ??
        120_000,
    );
  }
  async followThread(
    threadId: string,
    signal: AbortSignal,
    onDisconnect?: () => void,
  ): Promise<void> {
    if (!this.nativeThreadFollowSupported) return;
    const connection = this.controller;
    if (!this.online || !connection) throw new Error("CH is disconnected");
    const url = new URL(`http://127.0.0.1:${this.descriptor.port}/v1/follow`);
    url.searchParams.set("threadId", threadId);
    const followSignal = AbortSignal.any([signal, connection.signal]);
    const response = await fetch(url, {
      redirect: "error",
      headers: { authorization: `Bearer ${this.descriptor.token}` },
      signal: followSignal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Host refused Thread observation");
    }
    const reader = response.body.getReader();
    const drain = async () => {
      // The body carries heartbeat bytes only.
      while (!(await reader.read()).done) {}
    };
    const disconnected = () => {
      if (!followSignal.aborted) onDisconnect?.();
    };
    void drain().then(disconnected, disconnected);
  }

  get nativeThreadFollowSupported(): boolean {
    return this.descriptor.capabilities?.nativeThreadFollow === 1;
  }
  get peerDelegationSupported(): boolean {
    return this.descriptor.capabilities?.peerDelegation === 1;
  }
  get epoch(): string {
    return this.descriptor.epoch;
  }
  get nativeCodexHome(): string | undefined {
    return (this.verifiedDescriptor ?? this.descriptor).nativeCodexHome;
  }
  get nativeCodexHomeScope(): ClientChannelDescriptor["nativeCodexHomeScope"] {
    return (this.verifiedDescriptor ?? this.descriptor).nativeCodexHomeScope;
  }
  get nativeCodexHomeSource(): ClientChannelDescriptor["nativeCodexHomeSource"] {
    return (this.verifiedDescriptor ?? this.descriptor).nativeCodexHomeSource;
  }
  /** Options are opt-in; an older Host ignores them and returns full Turns. */
  async snapshot(
    threadId: string,
    options: ClientSnapshotOptions = {},
  ): Promise<ClientThreadSnapshot> {
    const generation = this.generation;
    const snapshot = clientThreadSnapshotSchema.parse(
      await this.post("/v1/snapshot", { ...options, threadId }, 120_000, {
        retryOnTransportError: true,
      }),
    );
    if (
      snapshot.thread.id !== threadId ||
      snapshot.interactions.some((request) => request.threadId !== threadId)
    )
      throw new Error("Host snapshot belongs to another Thread");
    if (
      generation !== this.generation ||
      !this.online ||
      snapshot.cursor.epoch !== this.descriptor.epoch
    )
      throw Object.assign(new Error("Obsolete Host snapshot; resynchronize after reconnecting"), {
        code: -32094,
      });
    return snapshot;
  }
  respond(input: ClientChannelResponse): Promise<{ resolved: boolean }> {
    return this.post("/v1/respond", input);
  }
  close(): void {
    this.stopped = true;
    this.online = false;
    clearTimeout(this.retry);
    this.controller?.abort();
    this.publish({ type: "connection", online: false });
    this.listeners.clear();
  }
}
