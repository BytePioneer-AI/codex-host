import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";

import type { JsonObject } from "@codexhost/protocol-core";
import {
  isDesktopSshHostId,
  THREAD_REFERENCE_SOURCE_HOST_PARAM,
  threadReferenceSourceHost,
} from "@codexhost/shared-contracts";

import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../official-app-server-connection.js";
import { hasCompletedOfficialTurn } from "../official-thread-read.js";
import {
  OfficialStartupError,
  officialStartupReason,
  type StartupReason,
} from "../official-process-lifecycle.js";
import { isManagedOfficialDeveloperInstructions } from "../ui-cards-prompt.js";
import type { OfficialRoleReplay, RoleInsertion } from "./official-role-replay.js";
import { CodexRuntime, type CodexRuntimeOutput } from "./codex-runtime.js";
import {
  canInheritOfficialForkModel,
  isUnconfiguredExternalModelList,
} from "./native-thread-controls.js";
import { OfficialAdmissionError, type OfficialWorkGate } from "./official-work-gate.js";

/** Created synchronously so a failed start never hides an owned, possibly live process. */
export interface OwnedOfficialBackend {
  readonly processId?: number | undefined;
  /** A relay explicitly reports whether its execution owner consumes the context. */
  readonly forwardsThreadReferenceContext?: boolean;
  readonly closed: Promise<OfficialAppServerExit>;
  start(): Promise<void>;
  connect(): Promise<OfficialAppServerConnection>;
  stop(): Promise<void>;
}
export interface OfficialClientSession {
  configure(params: JsonObject): void;
  initialize(params: JsonObject): Promise<JsonObject>;
  hasProtocolInitialization(): boolean;
  request(
    method: string,
    params: JsonObject,
    beforeSend?: () => void,
    onRequestId?: (id: string) => void,
    receipt?: RoleInsertion,
  ): Promise<JsonObject>;
  unsubscribeIdleThread(threadId: string): Promise<JsonObject>;
  knowsThread(threadId: string): boolean;
  send(value: JsonObject, receipt?: RoleInsertion): Promise<void>;
  close(): void;
}
interface PendingTurnStart {
  receipt?: RoleInsertion;
  threadId: string;
  completedTurnIds: Set<string>;
}

interface Pending {
  id: string | number;
  method: string;
  params: JsonObject;
  turnStart?: PendingTurnStart;
  receipt?: RoleInsertion;
  snapshotOrdinal?: number;
  finish(): void;
}
interface Client {
  id: string;
  role: "task" | "management";
  output: CodexRuntimeOutput;
  onBackendStopped?: () => void;
  runtime?: CodexRuntime;
  connecting?: Promise<CodexRuntime>;
  initializing?: Promise<JsonObject>;
  initialization?: JsonObject;
  initializationResult?: JsonObject;
  pending: Map<string, Pending>;
  pendingTurnStarts: Set<PendingTurnStart>;
  serverRequests: Map<string, { nativeId: string | number; threadId: string | undefined }>;
  threads: Map<string, { params: JsonObject; generation: number; restoring?: Promise<void> }>;
}
interface PendingRoleStore {
  getPendingRoleInstructions(threadId: string): string | undefined;
  removePendingRoleInstructions(threadId: string): Promise<void>;
}
export interface OfficialRuntimeOwnerOptions {
  createBackend(): OwnedOfficialBackend;
  diagnosticOutput: Writable;
  gate: OfficialWorkGate;
}
const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const requestKey = (id: string | number): string => JSON.stringify([typeof id, id]);
class OfficialThreadRestorationError extends Error {}
export class RetiredOfficialServerRequestError extends Error {
  constructor() {
    super("Retired official server request");
  }
}
const COMPLETED_TURNS_LIMIT = 256;
const MAX_SNAPSHOT_COMPLETED_TO_REMEMBER = 8;
const RESUME_FIELDS = new Set([
  "model",
  "modelProvider",
  "serviceTier",
  "cwd",
  "runtimeWorkspaceRoots",
  "approvalPolicy",
  "approvalsReviewer",
  "sandbox",
  "permissions",
  "config",
  "baseInstructions",
  "developerInstructions",
  "personality",
]);

function pendingTurnStart(method: string, params: JsonObject): PendingTurnStart | undefined {
  if (
    (method === "turn/start" || method === "thread/queue/start") &&
    typeof params.threadId === "string"
  )
    return { threadId: params.threadId, completedTurnIds: new Set() };
}

/** One process owner, many native client connections; never a per-Account pool. */
export class OfficialRuntimeOwner {
  roleReplay?: OfficialRoleReplay;
  readonly gate: OfficialWorkGate;
  readonly #factory: () => OwnedOfficialBackend;
  readonly #diagnosticOutput: Writable;
  readonly #clients = new Set<Client>();
  readonly #roleStores = new Set<PendingRoleStore>();
  readonly #turnCompletedListeners = new Set<(threadId: string, turn: JsonObject) => void>();
  readonly #notificationListeners = new Set<(method: string, params: JsonObject) => void>();
  readonly #clientRequestSentListeners = new Set<(method: string, params: JsonObject) => void>();
  /** Observed active official Turns per Thread, keyed by Turn ID -> live observer clients. */
  readonly #activeTurns = new Map<string, Map<string | null, Set<Client>>>();
  /** Observer sets established by a native start reply or notification, not just a history read. */
  readonly #nativeStarts = new WeakSet<Set<Client>>();
  /** Start acknowledged but not yet visible in notifications or active history. */
  readonly #startingTurns = new WeakSet<Set<Client>>();
  readonly #executionHosts = new WeakMap<Set<Client>, string>();
  /** Bounded set of recently completed `threadId\0turnId` pairs to reject late starts/responses. */
  readonly #completedTurns = new Set<string>();
  /** Per-Thread ordinal of the latest observed Turn start, from the shared event sequence. A
   * snapshot sent after it may clear the Thread's Turns; one sent before it may not. */
  readonly #threadStartOrdinal = new Map<string, number>();
  #nextEventOrdinal = 0;
  readonly #threadModelSettings = new Map<string, JsonObject & { model: string }>();
  #backend: OwnedOfficialBackend | undefined;
  #generation = 0;
  #pendingControlRequests = 0;
  #hasStartedSuccessfully = false;
  #phase: "stopped" | "starting" | "running" | "stopping" | "unavailable" = "stopped";
  #starting: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #lastStartupFailureReason: StartupReason | undefined;

  constructor(input: OfficialRuntimeOwnerOptions) {
    this.#factory = input.createBackend;
    this.#diagnosticOutput = input.diagnosticOutput;
    this.gate = input.gate;
  }
  get generation(): number {
    return this.#generation;
  }

  // Remote Control connections share one backing store. Detach only the registering client.
  registerPendingRoleStore(store: PendingRoleStore): () => void {
    this.#roleStores.add(store);
    return () => this.#roleStores.delete(store);
  }

  get #roleStore(): PendingRoleStore | undefined {
    return this.#roleStores.values().next().value;
  }

  async #discardPendingRole(threadId: string): Promise<void> {
    try {
      await this.#roleStore?.removePendingRoleInstructions(threadId);
    } catch {
      this.#diagnosticOutput.write(
        "codexhost: could not remove pending native Role instructions\n",
      );
    }
  }

  onTurnCompleted(listener: (threadId: string, turn: JsonObject) => void): () => void {
    this.#turnCompletedListeners.add(listener);
    return () => this.#turnCompletedListeners.delete(listener);
  }

  onNotification(listener: (method: string, params: JsonObject) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  onClientRequestSent(listener: (method: string, params: JsonObject) => void): () => void {
    this.#clientRequestSentListeners.add(listener);
    return () => this.#clientRequestSentListeners.delete(listener);
  }

  hasPendingTurnStart(threadId: string): boolean {
    return [...this.#clients].some((client) =>
      [...client.pendingTurnStarts].some((pending) => pending.threadId === threadId),
    );
  }

  get activeThreadIds(): readonly string[] {
    return [...this.#activeTurns.keys()];
  }

  get pendingTurnStartThreadIds(): readonly string[] {
    const ids = new Set<string>();
    for (const client of this.#clients) {
      for (const pending of client.pendingTurnStarts) {
        ids.add(pending.threadId);
      }
    }
    return [...ids];
  }

  get hasActiveWork(): boolean {
    return this.gate.busy || this.#activeTurns.size > 0;
  }

  // Management RPCs bypass work admission but still need their connection until they settle.
  get busyForRestart(): boolean {
    return this.hasActiveWork || this.#pendingControlRequests > 0;
  }

  hasActiveTurn(threadId: string): boolean {
    return this.#activeTurns.has(threadId);
  }

  hasPendingServerRequest(threadId: string): boolean {
    for (const client of this.#clients)
      for (const request of client.serverRequests.values())
        if (request.threadId === threadId) return true;
    return false;
  }

  hasLiveActiveTurn(threadId: string): boolean {
    const active = this.#activeTurns.get(threadId);
    if (!active || active.size === 0) return false;
    for (const observers of active.values()) {
      if (this.#hasLiveObserver(observers)) return true;
    }
    return false;
  }

  activeTurnId(threadId: string): string | undefined {
    const active = this.#activeTurns.get(threadId);
    if (!active || active.size === 0) return undefined;
    let candidate: string | undefined;
    for (const id of active.keys()) {
      if (id === null) continue;
      if (candidate !== undefined) return undefined;
      candidate = id;
    }
    return candidate;
  }

  isTurnCompleted(threadId: string, turnId: string): boolean {
    return this.#completedTurns.has(`${threadId}\u0000${turnId}`);
  }

  executionHostId(threadId: string): string | undefined {
    if (!this.running) return undefined;
    const turnId = this.activeTurnId(threadId);
    const observers = turnId && this.#activeTurns.get(threadId)?.get(turnId);
    return observers && this.#hasLiveObserver(observers)
      ? this.#executionHosts.get(observers)
      : undefined;
  }

  get running(): boolean {
    return this.#phase === "running";
  }

  get supportsThreadReferenceContext(): boolean {
    return this.running && this.#backend?.forwardsThreadReferenceContext !== false;
  }

  /** Stays true when a confirmed generation is retired or its replacement fails to start. */
  get hasStartedSuccessfully(): boolean {
    return this.#hasStartedSuccessfully;
  }

  start(): Promise<void> {
    if (this.#starting) return this.#starting;
    if (this.#backend || this.#phase !== "stopped")
      return Promise.reject(new OfficialAdmissionError("unavailable"));
    this.#phase = "starting";
    let backend: OwnedOfficialBackend;
    try {
      backend = this.#factory();
    } catch (error) {
      this.#phase = "stopped";
      const reason = officialStartupReason(error);
      this.#logStartupFailure(reason);
      return Promise.reject(
        new OfficialAdmissionError("unavailable", new OfficialStartupError(reason)),
      );
    }
    this.#backend = backend;
    const generation = ++this.#generation;
    this.#threadModelSettings.clear();
    void backend.closed.then(() => {
      if (this.#backend !== backend || this.#phase === "stopping") return;
      // Keep ownership until the backend stop path completes.
      this.#unavailable();
      void this.stop().catch(() => undefined);
    });
    const starting = (async () => {
      try {
        await backend.start();
        if (this.#phase !== "starting") throw new OfficialAdmissionError("unavailable");
        const clients = [...this.#clients];
        // The Host management protocol must be initialized before Desktop can attach
        // to a managed listener. This also makes cold-start verification independent
        // of Desktop's initialize timing.
        clients.sort((left, right) =>
          left.role === right.role ? 0 : left.role === "management" ? -1 : 1,
        );
        for (const client of clients) {
          // Attach output immediately. Native notifications and early process
          // failure must not be lost merely because Desktop initialize has not arrived.
          try {
            await this.#connection(client);
            if (client.initialization) await this.#initialize(client, client.initialization);
          } catch (error) {
            if (this.#clients.has(client)) throw error;
          }
        }
        if (generation !== this.#generation || this.#phase !== "starting")
          throw new OfficialAdmissionError("unavailable");
        this.#phase = "running";
        this.#hasStartedSuccessfully = true;
        this.#lastStartupFailureReason = undefined;
      } catch (error) {
        this.#unavailable();
        const reason = officialStartupReason(error);
        this.#logStartupFailure(reason);
        throw new OfficialAdmissionError(
          "unavailable",
          error instanceof OfficialStartupError ? error : new OfficialStartupError(reason),
        );
      }
    })();
    this.#starting = starting;
    void starting.then(
      () => {
        this.#starting = undefined;
      },
      () => {
        this.#starting = undefined;
      },
    );
    return starting;
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    let retired = false;
    const stopping = (async () => {
      if (this.#starting) await this.#starting.catch(() => undefined);
      const backend = this.#backend;
      if (!backend) {
        this.#phase = "stopped";
        return;
      }
      this.#phase = "stopping";
      if (this.gate.phase === "ready") this.gate.unavailable();
      for (const client of this.#clients) this.#retire(client);
      try {
        await backend.stop();
        // stop() must itself reject unconfirmed exit; this wait is an additional proof.
        await backend.closed;
        for (const client of this.#clients) {
          client.runtime?.close();
          delete client.runtime;
          delete client.initializationResult;
          delete client.connecting;
          delete client.initializing;
        }
        this.#backend = undefined;
        this.#activeTurns.clear();
        this.#completedTurns.clear();
        this.#threadStartOrdinal.clear();
        this.#phase = "stopped";
        retired = true;
      } catch {
        this.#unavailable();
        throw new OfficialAdmissionError("unavailable");
      }
    })();
    this.#stopping = stopping;
    void stopping.then(
      () => {
        this.#stopping = undefined;
        // A process generation retires only after actual exit proof, not socket
        // closure. Notify attached clients after releasing the stop barrier.
        if (retired)
          for (const client of [...this.#clients]) {
            try {
              client.onBackendStopped?.();
            } catch {
              /* observer isolation */
            }
          }
      },
      () => {
        this.#stopping = undefined;
      },
    );
    return stopping;
  }

  attach(output: CodexRuntimeOutput, onBackendStopped?: () => void): OfficialClientSession {
    return this.#attach("task", output, onBackendStopped);
  }

  attachManagement(output: CodexRuntimeOutput): OfficialClientSession {
    return this.#attach("management", output);
  }

  #attach(
    role: Client["role"],
    output: CodexRuntimeOutput,
    onBackendStopped?: () => void,
  ): OfficialClientSession {
    const client: Client = {
      id: randomUUID(),
      role,
      output,
      ...(onBackendStopped ? { onBackendStopped } : {}),
      pending: new Map(),
      pendingTurnStarts: new Set(),
      serverRequests: new Map(),
      threads: new Map(),
    };
    this.#clients.add(client);
    return {
      configure: (params) => this.#configure(client, params),
      initialize: (params) => this.#initialize(client, params),
      hasProtocolInitialization: () => client.initialization !== undefined,
      request: (method, params, beforeSend, onRequestId, receipt) =>
        this.#request(
          client,
          method,
          structuredClone(params),
          beforeSend,
          false,
          onRequestId,
          receipt,
        ),
      unsubscribeIdleThread: (threadId) =>
        this.#request(client, "thread/unsubscribe", { threadId }, undefined, true),
      knowsThread: (threadId) => client.threads.has(threadId),
      send: (value, receipt) => this.#send(client, structuredClone(value), receipt),
      close: () => {
        this.#clients.delete(client);
        this.#removeObserver(client);
        this.#retire(client);
        client.runtime?.close();
      },
    };
  }

  /** Management-only requests; work admission cannot use this as a routing shortcut. */
  async controlRequest(method: string, params: JsonObject): Promise<JsonObject> {
    const client = [...this.#clients].find(
      (candidate) =>
        candidate.role === "management" &&
        candidate.initializationResult &&
        candidate.runtime?.generation === this.#generation,
    );
    if (!client || this.#phase !== "running") throw new OfficialAdmissionError("unavailable");
    this.#pendingControlRequests++;
    try {
      const runtime = await this.#connection(client);
      const response = await runtime.request(method, params);
      if (
        client.runtime !== runtime ||
        runtime.generation !== this.#generation ||
        this.#phase !== "running"
      )
        throw new OfficialAdmissionError("unavailable");
      return response;
    } finally {
      this.#pendingControlRequests--;
    }
  }

  #configure(client: Client, params: JsonObject): void {
    if (client.initialization && JSON.stringify(client.initialization) !== JSON.stringify(params))
      throw new Error("Official client initialization parameters changed");
    client.initialization = structuredClone(params);
  }

  async #initialize(client: Client, params: JsonObject): Promise<JsonObject> {
    this.#configure(client, params);
    if (client.initializationResult) return client.initializationResult;
    if (client.initializing) return client.initializing;
    const pending = (async () => {
      const runtime = await this.#connection(client);
      const response = await runtime.request("initialize", client.initialization ?? params);
      if (response.error) throw new OfficialStartupError("protocol initialization failed");
      await runtime.send({ method: "initialized" });
      if (client.runtime !== runtime || runtime.generation !== this.#generation)
        throw new OfficialAdmissionError("unavailable");
      client.initializationResult = response;
      return response;
    })();
    client.initializing = pending;
    try {
      return await pending;
    } finally {
      if (client.initializing === pending) delete client.initializing;
    }
  }

  async #connection(client: Client): Promise<CodexRuntime> {
    if (
      !this.#clients.has(client) ||
      !this.#backend ||
      !["starting", "running"].includes(this.#phase)
    )
      throw new OfficialAdmissionError("unavailable");
    if (client.runtime) return client.runtime;
    if (client.connecting) return client.connecting;
    const backend = this.#backend;
    const generation = this.#generation;
    const pending = (async () => {
      const connection = await backend.connect();
      if (
        backend !== this.#backend ||
        !this.#clients.has(client) ||
        !["starting", "running"].includes(this.#phase)
      ) {
        connection.close();
        throw new OfficialAdmissionError("unavailable");
      }
      const runtime = new CodexRuntime({
        generation,
        connection,
        diagnosticOutput: this.#diagnosticOutput,
        onOutput: (event) => this.#output(client, event),
        onClosed: (error) => {
          if (
            error &&
            this.#clients.has(client) &&
            generation === this.#generation &&
            this.#phase !== "stopping"
          )
            this.#unavailable();
        },
      });
      client.runtime = runtime;
      return runtime;
    })();
    client.connecting = pending;
    try {
      return await pending;
    } finally {
      if (client.connecting === pending) delete client.connecting;
    }
  }

  async #request(
    client: Client,
    method: string,
    params: JsonObject,
    beforeSend?: () => void,
    waitForReply = false,
    onRequestId?: (id: string) => void,
    receipt?: RoleInsertion,
  ): Promise<JsonObject> {
    this.#checkMethod(method);
    const finish = this.gate.admit();
    const turnStart = pendingTurnStart(method, params);
    if (turnStart && receipt) turnStart.receipt = receipt;
    let response: JsonObject | undefined;
    try {
      const runtime = await this.#connection(client);
      const forwarded = await this.#prepareParams(client, runtime, method, params);
      const snapshotOrdinal = this.#snapshotOrdinal(method, params);
      beforeSend?.();
      if (turnStart) client.pendingTurnStarts.add(turnStart);
      if (
        receipt &&
        typeof params.threadId === "string" &&
        (method === "thread/queue/add" || method === "thread/queue/update")
      ) {
        this.roleReplay?.stageQueued(params.threadId, receipt);
      }
      response = await runtime.request(method, forwarded, waitForReply, onRequestId);
      if (
        !this.#clients.has(client) ||
        client.runtime !== runtime ||
        runtime.generation !== this.#generation ||
        this.#phase !== "running"
      )
        throw new OfficialAdmissionError("unavailable");
      const cleanup = this.#remember(client, method, params, response, turnStart, snapshotOrdinal);
      if (cleanup) await cleanup;
      await this.roleReplay?.response(method, params, response, receipt);
      return response;
    } finally {
      if (turnStart) client.pendingTurnStarts.delete(turnStart);
      finish();
    }
  }

  async #send(client: Client, value: JsonObject, receipt?: RoleInsertion): Promise<void> {
    if (typeof value.method !== "string") {
      const request =
        typeof value.id === "string" ? client.serverRequests.get(value.id) : undefined;
      if (
        request === undefined ||
        !client.runtime ||
        client.runtime.generation !== this.#generation
      )
        throw new RetiredOfficialServerRequestError();
      await client.runtime.send({ ...value, id: request.nativeId });
      client.serverRequests.delete(String(value.id));
      return;
    }
    if (value.method === "initialized") return;
    if (typeof value.id !== "string" && typeof value.id !== "number")
      throw new Error("Official methods require a request ID");
    const method = value.method;
    const params = object(value.params) ? value.params : {};
    this.#checkMethod(method);
    const finish = this.gate.admit();
    const turnStart = pendingTurnStart(method, params);
    if (turnStart && receipt) turnStart.receipt = receipt;
    let pendingKey: string | undefined;
    try {
      const runtime = await this.#connection(client);
      const forwarded = await this.#prepareParams(client, runtime, method, params);
      if (object(value.params)) value = { ...value, params: forwarded };
      const snapshotOrdinal = this.#snapshotOrdinal(method, params);
      if (typeof value.id === "string" || typeof value.id === "number") {
        const key = requestKey(value.id);
        if (client.pending.has(key)) throw new Error("Duplicate official request ID");
        pendingKey = key;
        if (turnStart) client.pendingTurnStarts.add(turnStart);
        client.pending.set(pendingKey, {
          id: value.id,
          method,
          params,
          ...(turnStart ? { turnStart } : {}),
          ...(receipt ? { receipt } : {}),
          ...(snapshotOrdinal !== undefined ? { snapshotOrdinal } : {}),
          finish,
        });
      }
      for (const listener of this.#clientRequestSentListeners) listener(method, params);
      if (
        receipt &&
        typeof params.threadId === "string" &&
        (method === "thread/queue/add" || method === "thread/queue/update")
      ) {
        this.roleReplay?.stageQueued(params.threadId, receipt);
      }
      await runtime.send(value);
      if (!pendingKey) finish();
    } catch (error) {
      if (turnStart) client.pendingTurnStarts.delete(turnStart);
      if (pendingKey) client.pending.delete(pendingKey);
      finish();
      throw error;
    }
  }

  #logStartupFailure(reason: StartupReason): void {
    if (this.#lastStartupFailureReason === reason) return;
    this.#lastStartupFailureReason = reason;
    this.#diagnosticOutput.write(`codexhost: official Codex failed to start (${reason})\n`);
  }

  #checkMethod(method: string): void {
    if (method === "initialize") {
      throw new Error("Initialization cannot use the ordinary request path");
    }
  }

  // All native connections (including Desktop and relay clients) can be first to reload a Thread.
  async #resumeParams(
    client: Client,
    runtime: CodexRuntime,
    params: JsonObject,
  ): Promise<JsonObject> {
    const { threadId } = params;
    if (
      typeof threadId !== "string" ||
      client.threads.get(threadId)?.generation === runtime.generation
    )
      return params;
    const instructions = this.#roleStore?.getPendingRoleInstructions(threadId);
    if (instructions === undefined) return params;
    if (params.path != null || params.history != null)
      throw new OfficialThreadRestorationError("Pending Role requires resume by Thread ID");
    // A crash may leave pending text on disk even after native completion.
    if (
      await hasCompletedOfficialTurn((method, params) => runtime.request(method, params), threadId)
    ) {
      await this.#discardPendingRole(threadId);
      return params;
    }
    if (
      !isManagedOfficialDeveloperInstructions(instructions) ||
      (params.developerInstructions != null && params.developerInstructions !== instructions)
    )
      throw new OfficialThreadRestorationError("Could not restore native Role instructions");
    return { ...params, developerInstructions: instructions };
  }

  #forwardParams(method: string, params: JsonObject): JsonObject {
    if (method === "thread/fork") return this.#forkParams(params);
    if (
      (method !== "turn/start" && method !== "turn/steer") ||
      this.#backend?.forwardsThreadReferenceContext
    )
      return params;
    // A relay carries the context to its execution owner. Stock Codex does not receive it.
    const context = params.additionalContext;
    const hasContext =
      object(context) && Object.hasOwn(context, THREAD_REFERENCE_SOURCE_HOST_PARAM);
    if (!hasContext && !Object.hasOwn(params, THREAD_REFERENCE_SOURCE_HOST_PARAM)) return params;
    const forwarded = { ...params };
    delete forwarded[THREAD_REFERENCE_SOURCE_HOST_PARAM];
    if (hasContext) {
      const remaining = { ...context };
      delete remaining[THREAD_REFERENCE_SOURCE_HOST_PARAM];
      if (Object.keys(remaining).length) forwarded.additionalContext = remaining;
      else delete forwarded.additionalContext;
    }
    return forwarded;
  }

  async #output(client: Client, event: Parameters<CodexRuntimeOutput>[0]): Promise<void> {
    if (
      !this.#clients.has(client) ||
      event.generation !== this.#generation ||
      !["running", "starting"].includes(this.#phase)
    )
      return;
    const value = event.value;
    if (!object(value)) return client.output(event);
    let changed = false;
    if (object(value.params) && typeof value.params.threadId === "string") {
      const threadId = value.params.threadId;
      if (this.roleReplay && !("id" in value)) {
        changed = await this.roleReplay.notification(value.method, value.params, (hash) => {
          for (const observer of this.#clients) {
            for (const start of observer.pendingTurnStarts) {
              if (start.threadId === threadId && start.receipt?.sha256 === hash)
                return start.receipt;
            }
          }
          return undefined;
        });
      }
      if (value.method === "turn/started") {
        const turn = object(value.params.turn) ? value.params.turn : null;
        const turnId = turn && typeof turn.id === "string" ? turn.id : null;
        if (!turnId || !this.isTurnCompleted(value.params.threadId, turnId)) {
          this.#markActiveTurn(client, value.params.threadId, turnId, "turn/started");
        }
      }
      if (
        !("id" in value) &&
        typeof value.method === "string" &&
        value.method !== "turn/completed"
      ) {
        for (const listener of this.#notificationListeners) {
          listener(value.method, value.params);
        }
      }
      if (value.method === "turn/completed") {
        const turn = object(value.params.turn) ? value.params.turn : null;
        const turnId = turn && typeof turn.id === "string" ? turn.id : null;
        if (turnId && turn) {
          this.#rememberCompletedTurn(value.params.threadId, turnId);
          for (const attached of this.#clients) {
            for (const pending of attached.pendingTurnStarts) {
              if (pending.threadId === value.params.threadId) pending.completedTurnIds.add(turnId);
            }
          }
          const active = this.#activeTurns.get(value.params.threadId);
          if (active) {
            active.delete(turnId);
            if (active.size === 0) this.#activeTurns.delete(value.params.threadId);
          }
          for (const listener of this.#turnCompletedListeners)
            listener(value.params.threadId, turn);
          if (
            turn.status === "completed" &&
            this.#roleStore?.getPendingRoleInstructions(value.params.threadId) !== undefined
          )
            await this.#discardPendingRole(value.params.threadId);
        } else {
          this.#activeTurns.delete(value.params.threadId);
        }
      }
      if (value.method === "thread/closed") {
        this.#clearThreadActiveTurns(value.params.threadId);
        this.#threadStartOrdinal.delete(value.params.threadId);
        client.threads.delete(value.params.threadId);
        this.#threadModelSettings.delete(value.params.threadId);
      }
      if (value.method === "thread/settings/updated" && object(value.params.threadSettings)) {
        this.#rememberModelSettings(value.params.threadId, value.params.threadSettings);
        this.#clearStaleResumeOverrides(value.params.threadId);
      }
    }
    if (value.method === "serverRequest/resolved" && object(value.params)) {
      const nativeId = value.params.requestId;
      const match = [...client.serverRequests].find(([, request]) => request.nativeId === nativeId);
      if (match) {
        client.serverRequests.delete(match[0]);
        const projected = { ...value, params: { ...value.params, requestId: match[0] } };
        return client.output({
          ...event,
          value: projected,
          frame: Buffer.from(`${JSON.stringify(projected)}\n`),
        });
      }
      // A client can retire only a request identity it was shown.
      return;
    }
    if (typeof value.id === "string" || typeof value.id === "number") {
      if (typeof value.method === "string") {
        const id = `codexhost:server:${client.id}:${event.generation}:${randomUUID()}`;
        client.serverRequests.set(id, {
          nativeId: value.id,
          threadId:
            object(value.params) && typeof value.params.threadId === "string"
              ? value.params.threadId
              : undefined,
        });
        const projected = { ...value, id };
        return client.output({
          ...event,
          value: projected,
          frame: Buffer.from(`${JSON.stringify(projected)}\n`),
        });
      }
      const pending = client.pending.get(requestKey(value.id));
      if (pending) {
        if (this.roleReplay)
          changed = await this.roleReplay.response(
            pending.method,
            pending.params,
            value,
            pending.receipt ?? pending.turnStart?.receipt,
          );
        if (pending.turnStart) client.pendingTurnStarts.delete(pending.turnStart);
        const cleanup = this.#remember(
          client,
          pending.method,
          pending.params,
          value,
          pending.turnStart,
          pending.snapshotOrdinal,
        );
        client.pending.delete(requestKey(value.id));
        if (cleanup) await cleanup;
        pending.finish();
        if (
          client.role === "task" &&
          !("result" in value) &&
          isUnconfiguredExternalModelList(pending.method, pending.params, value.error)
        ) {
          const projected: JsonObject = { ...value, result: { data: [], nextCursor: null } };
          delete projected.error;
          return client.output({
            ...event,
            value: projected,
            frame: Buffer.from(`${JSON.stringify(projected)}\n`),
          });
        }
      }
    }
    await client.output(
      changed ? { ...event, frame: Buffer.from(JSON.stringify(value) + "\n") } : event,
    );
  }

  #hasLiveObserver(observers: Set<Client>): boolean {
    for (const observer of observers) {
      if (this.#clients.has(observer)) return true;
    }
    return false;
  }

  #removeObserver(client: Client, threadId?: string): void {
    if (threadId !== undefined) {
      const active = this.#activeTurns.get(threadId);
      if (!active) return;
      for (const observers of active.values()) observers.delete(client);
      return;
    }
    for (const active of this.#activeTurns.values()) {
      for (const observers of active.values()) observers.delete(client);
    }
  }

  #markActiveTurn(
    client: Client,
    threadId: string,
    turnId: string | null,
    source: "reply" | "turn/started",
  ): void {
    let active = this.#activeTurns.get(threadId);
    if (!active) {
      active = new Map();
      this.#activeTurns.set(threadId, active);
    }
    // Any Turn observed only by already-disconnected clients cannot deliver a completion here.
    for (const [existingId, observers] of active) {
      if (existingId === turnId) continue;
      if (!this.#hasLiveObserver(observers)) active.delete(existingId);
    }
    if (turnId !== null) {
      active.delete(null);
      let observers = active.get(turnId);
      if (!observers) {
        observers = new Set();
        active.set(turnId, observers);
        if (source === "reply") this.#startingTurns.add(observers);
      }
      this.#nativeStarts.add(observers);
      if (source === "turn/started") this.#startingTurns.delete(observers);
      observers.add(client);
    } else if (active.size === 0) {
      active.set(null, new Set([client]));
    }
    this.#threadStartOrdinal.set(threadId, ++this.#nextEventOrdinal);
  }

  #snapshotOrdinal(method: string, params: JsonObject): number | undefined {
    if (
      typeof params.threadId === "string" &&
      (method === "thread/read" ||
        method === "thread/resume" ||
        (method === "thread/turns/list" &&
          params.sortDirection === "desc" &&
          params.cursor == null))
    )
      return ++this.#nextEventOrdinal;
  }

  #reconcileThreadSnapshot(
    client: Client,
    method: "thread/read" | "thread/resume" | "thread/turns/list",
    threadId: string,
    thread: JsonObject,
    snapshotOrdinal: number,
    snapshotIncludesTurns: boolean,
  ): void {
    const active = this.#activeTurns.get(threadId);
    const newerStart = (this.#threadStartOrdinal.get(threadId) ?? 0) > snapshotOrdinal;
    // A successful resume attaches this client to the active turns in this same snapshot.
    // An unrelated read from a detached client cannot revive a disconnected observer.
    const subscribed =
      method === "thread/resume" || client.threads.get(threadId)?.generation === this.#generation;
    const snapshotActiveIds = new Set<string>();
    const historyOnly = new Map<string, number>();
    let confirmedStart = 0;
    const snapshotCompletedIds = new Set<string>();
    if (Array.isArray(thread.turns)) {
      for (const entry of thread.turns) {
        if (!object(entry) || typeof entry.id !== "string") continue;
        const startedAt =
          typeof entry.startedAt === "number" &&
          Number.isFinite(entry.startedAt) &&
          entry.startedAt > 0
            ? entry.startedAt
            : undefined;
        if (entry.status === "inProgress" || entry.status === "running") {
          snapshotActiveIds.add(entry.id);
          if (startedAt === undefined) continue;
          const observers = active?.get(entry.id);
          if (!observers || !this.#nativeStarts.has(observers)) {
            historyOnly.set(entry.id, startedAt);
          } else if (subscribed || this.#hasLiveObserver(observers)) {
            confirmedStart = Math.max(confirmedStart, startedAt);
          }
        } else if (
          entry.status === "completed" ||
          entry.status === "failed" ||
          entry.status === "interrupted" ||
          entry.status === "cancelled"
        ) {
          // An unfinished rollout can look interrupted before turn/started. Automatic
          // queue consumption may have no start reply at all.
          if (entry.status === "interrupted" && entry.completedAt == null) {
            const observers = active?.get(entry.id);
            if (!observers || newerStart || this.#isStarting(observers)) continue;
          }
          snapshotCompletedIds.add(entry.id);
          if (startedAt !== undefined) confirmedStart = Math.max(confirmedStart, startedAt);
        }
      }
    }
    if (active) {
      for (const existingId of [...active.keys()]) {
        if (existingId === null) continue;
        if (snapshotCompletedIds.has(existingId)) {
          active.delete(existingId);
          this.#rememberCompletedTurn(threadId, existingId);
        } else if (this.isTurnCompleted(threadId, existingId)) {
          active.delete(existingId);
        }
      }
      if (active.size === 0) this.#activeTurns.delete(threadId);
    }
    for (const recentId of [...snapshotCompletedIds].slice(-MAX_SNAPSHOT_COMPLETED_TO_REMEMBER)) {
      this.#rememberCompletedTurn(threadId, recentId);
    }
    if (newerStart) return;
    // An interrupted process can leave older inProgress rows behind. Prune them before
    // checking for idle, keeping ties and independently observed starts ambiguous.
    const reportedActive = snapshotActiveIds.size > 0;
    for (const [id, startedAt] of historyOnly) {
      if (startedAt < confirmedStart) snapshotActiveIds.delete(id);
    }
    const statusType = object(thread.status) ? thread.status.type : undefined;
    const noActiveTurnsConfirmed = statusType !== "notLoaded" || snapshotIncludesTurns;
    if (
      (statusType === "idle" ||
        statusType === "systemError" ||
        (statusType === "notLoaded" && noActiveTurnsConfirmed)) &&
      snapshotActiveIds.size === 0
    ) {
      // An idle read can still describe the previous Turn just after a start reply.
      this.#clearThreadActiveTurns(
        threadId,
        statusType === "idle",
        statusType === "idle" && !snapshotIncludesTurns,
      );
      return;
    }
    if (statusType === "active" && reportedActive) {
      let current = this.#activeTurns.get(threadId);
      if (current) {
        for (const existingId of [...current.keys()]) {
          if (existingId === null || !snapshotActiveIds.has(existingId)) {
            current.delete(existingId);
          }
        }
      }
      let discovered = false;
      for (const activeId of snapshotActiveIds) {
        if (snapshotCompletedIds.has(activeId) || this.isTurnCompleted(threadId, activeId))
          continue;
        if (!current) {
          current = new Map();
          this.#activeTurns.set(threadId, current);
        }
        let observers = current.get(activeId);
        if (!observers) {
          observers = new Set();
          current.set(activeId, observers);
          discovered = true;
        }
        if (this.#startingTurns.delete(observers)) discovered = true;
        if (subscribed) observers.add(client);
      }
      if (current && current.size === 0) {
        this.#activeTurns.delete(threadId);
      }
      // A Turn learned from this snapshot counts as started when the snapshot was sent:
      // an idle snapshot sent earlier must not clear it, while a later one still may.
      if (discovered)
        this.#threadStartOrdinal.set(
          threadId,
          Math.max(this.#threadStartOrdinal.get(threadId) ?? 0, snapshotOrdinal),
        );
    }
  }

  #isStarting(observers: Set<Client>): boolean {
    return this.#startingTurns.has(observers) && this.#hasLiveObserver(observers);
  }

  #clearThreadActiveTurns(threadId: string, keepStarting = false, keepLive = false): void {
    const active = this.#activeTurns.get(threadId);
    if (!active) return;
    for (const [existingId, observers] of active) {
      if (keepStarting && this.#isStarting(observers)) continue;
      if (keepLive && this.#hasLiveObserver(observers)) continue;
      if (existingId !== null) this.#rememberCompletedTurn(threadId, existingId);
      active.delete(existingId);
    }
    if (active.size === 0) this.#activeTurns.delete(threadId);
  }

  #rememberCompletedTurn(threadId: string, turnId: string): void {
    const key = `${threadId}\u0000${turnId}`;
    this.#completedTurns.delete(key);
    this.#completedTurns.add(key);
    while (this.#completedTurns.size > COMPLETED_TURNS_LIMIT) {
      const oldest = this.#completedTurns.values().next().value;
      if (oldest === undefined) break;
      this.#completedTurns.delete(oldest);
    }
  }

  #remember(
    client: Client,
    method: string,
    params: JsonObject,
    response: JsonObject,
    turnStart?: PendingTurnStart,
    snapshotOrdinal?: number,
  ): void | Promise<void> {
    if (response.error) return;
    if (object(response.result)) {
      const turn = object(response.result.turn) ? response.result.turn : null;
      const turnId = turn && typeof turn.id === "string" ? turn.id : null;
      const activeStatus =
        turn !== null &&
        (turn.status === "inProgress" ||
          turn.status === "running" ||
          (turn.status === undefined && turnId !== null));
      if (
        turnStart &&
        activeStatus &&
        (!turnId ||
          (!turnStart.completedTurnIds.has(turnId) &&
            !this.isTurnCompleted(turnStart.threadId, turnId)))
      ) {
        this.#markActiveTurn(client, turnStart.threadId, turnId, "reply");
        if (turnId) this.#rememberExecutionHost(turnStart.threadId, turnId, params);
      }
      if (
        method === "turn/steer" &&
        typeof params.threadId === "string" &&
        typeof response.result.turnId === "string"
      ) {
        this.#rememberExecutionHost(params.threadId, response.result.turnId, params);
      }
      if (
        (method === "thread/read" || method === "thread/resume") &&
        typeof params.threadId === "string" &&
        object(response.result.thread) &&
        response.result.thread.id === params.threadId &&
        snapshotOrdinal !== undefined
      ) {
        this.#reconcileThreadSnapshot(
          client,
          method,
          params.threadId,
          response.result.thread,
          snapshotOrdinal,
          method === "thread/resume" ? params.excludeTurns !== true : params.includeTurns === true,
        );
      }
      if (
        method === "thread/turns/list" &&
        typeof params.threadId === "string" &&
        client.threads.get(params.threadId)?.generation === this.#generation &&
        snapshotOrdinal !== undefined &&
        Array.isArray(response.result.data)
      ) {
        this.#reconcileThreadSnapshot(
          client,
          method,
          params.threadId,
          { status: { type: "active" }, turns: response.result.data },
          snapshotOrdinal,
          true,
        );
      }
    }
    if (
      ["thread/archive", "thread/unsubscribe", "thread/delete"].includes(method) &&
      typeof params.threadId === "string"
    ) {
      const threadId = params.threadId;
      if (method === "thread/unsubscribe") {
        this.#removeObserver(client, threadId);
      } else {
        this.#clearThreadActiveTurns(threadId);
        this.#threadStartOrdinal.delete(threadId);
      }
      client.threads.delete(threadId);
      const stillSubscribedByPeer =
        method === "thread/unsubscribe" &&
        [...this.#clients].some((other) => other.threads.has(threadId));
      if (!stillSubscribedByPeer) this.#threadModelSettings.delete(threadId);
      if (method === "thread/delete" && object(response.result))
        return this.#discardPendingRole(threadId);
    }
    if (
      !["thread/start", "thread/resume", "thread/fork"].includes(method) ||
      !object(response.result) ||
      !object(response.result.thread)
    )
      return;
    const id = response.result.thread.id;
    if (typeof id !== "string" || (method === "thread/fork" && id === params.threadId)) return;
    this.#rememberModelSettings(id, response.result);
    // Do not retain history/path: native resume can ignore threadId when those are supplied.
    // A pending Role has native persisted settings. Replaying old overrides on a backend
    // restart could undo a later permission change.
    const resume =
      this.#roleStore?.getPendingRoleInstructions(id) !== undefined
        ? {}
        : (Object.fromEntries(
            Object.entries(params).filter(([key]) => RESUME_FIELDS.has(key)),
          ) as JsonObject);
    client.threads.set(id, {
      params: { ...structuredClone(resume), threadId: id, excludeTurns: true },
      generation: this.#generation,
    });
  }

  #rememberModelSettings(threadId: string, settings: JsonObject): void {
    if (typeof settings.model !== "string" || !settings.model.trim()) return;
    const previous = this.#threadModelSettings.get(threadId);
    const sameModel = previous?.model === settings.model;
    const confirmed: JsonObject & { model: string } = { model: settings.model };
    for (const field of ["modelProvider", "serviceTier"] as const) {
      const fallback = field === "modelProvider" || sameModel ? previous?.[field] : undefined;
      const value = settings[field] === undefined ? fallback : settings[field];
      if (typeof value === "string" || (field === "serviceTier" && value === null))
        confirmed[field] = value;
    }
    const effort =
      settings.reasoningEffort !== undefined ? settings.reasoningEffort : settings.effort;
    if (typeof effort === "string") confirmed.effort = effort;
    else if (effort === undefined && sameModel && previous?.effort !== undefined)
      confirmed.effort = previous.effort;
    this.#threadModelSettings.set(threadId, confirmed);
  }

  #clearStaleResumeOverrides(threadId: string): void {
    for (const attached of this.#clients) {
      const subscription = attached.threads.get(threadId);
      if (!subscription) continue;
      if (
        object(subscription.params.config) &&
        Object.hasOwn(subscription.params.config, "model_reasoning_effort")
      ) {
        const nextConfig: JsonObject = { ...subscription.params.config };
        delete nextConfig.model_reasoning_effort;
        if (Object.keys(nextConfig).length > 0) {
          subscription.params.config = nextConfig;
        } else {
          delete subscription.params.config;
        }
      }
      for (const field of [
        "permissions",
        "approvalPolicy",
        "approvalsReviewer",
        "sandbox",
      ] as const) {
        delete subscription.params[field];
      }
    }
  }

  #forkParams(params: JsonObject): JsonObject {
    // Desktop can omit its source Model from Fork, making native Codex use the
    // global default. Only fill omitted settings from this generation's native
    // confirmations; explicit selections and path/history forks remain native.
    if (!canInheritOfficialForkModel(params)) return params;
    const config = object(params.config) ? params.config : {};
    const source = this.#threadModelSettings.get(params.threadId);
    if (!source) return params;
    const inherited: JsonObject = { ...params, model: source.model };
    if (source.modelProvider !== undefined) inherited.modelProvider = source.modelProvider;
    if (
      params.serviceTier === undefined &&
      !Object.hasOwn(config, "service_tier") &&
      source.serviceTier !== undefined
    )
      inherited.serviceTier = source.serviceTier;
    if (source.effort !== undefined && !Object.hasOwn(config, "model_reasoning_effort"))
      inherited.config = { ...config, model_reasoning_effort: source.effort };
    return inherited;
  }

  async #prepareParams(
    client: Client,
    runtime: CodexRuntime,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject> {
    if (method === "thread/resume") return this.#resumeParams(client, runtime, params);
    try {
      await this.#restore(client, runtime, method, params);
    } catch (error) {
      if (
        method !== "thread/fork" ||
        !canInheritOfficialForkModel(params) ||
        !(error instanceof OfficialThreadRestorationError)
      )
        throw error;
    }
    return this.#forwardParams(method, params);
  }

  async #restore(
    client: Client,
    runtime: CodexRuntime,
    method: string,
    params: JsonObject,
  ): Promise<void> {
    if (
      typeof params.threadId !== "string" ||
      !(
        method.startsWith("turn/") ||
        method.startsWith("thread/realtime/") ||
        method === "thread/compact/start" ||
        method === "thread/queue/start" ||
        method === "thread/shellCommand" ||
        method === "thread/settings/update" ||
        (method === "thread/fork" && canInheritOfficialForkModel(params)) ||
        method === "thread/rollback" ||
        method === "thread/revert" ||
        method.startsWith("thread/backgroundTerminals/")
      )
    )
      return;
    const threadId = params.threadId;
    const subscription = client.threads.get(threadId);
    if (!subscription || subscription.generation === runtime.generation) return;
    if (subscription.restoring) return subscription.restoring;
    const restoring = (async () => {
      const resume = await this.#resumeParams(client, runtime, subscription.params);
      const response = await runtime.request("thread/resume", resume);
      if (
        response.error ||
        !object(response.result) ||
        !object(response.result.thread) ||
        response.result.thread.id !== params.threadId
      )
        throw new OfficialThreadRestorationError("Official Thread restoration failed");
      if (client.runtime !== runtime || runtime.generation !== this.#generation)
        throw new OfficialAdmissionError("unavailable");
      this.#rememberModelSettings(threadId, response.result);
      subscription.generation = runtime.generation;
    })();
    subscription.restoring = restoring;
    try {
      await restoring;
    } finally {
      if (subscription.restoring === restoring) delete subscription.restoring;
    }
  }

  #retire(client: Client): void {
    client.runtime?.retire();
    for (const subscription of client.threads.values()) delete subscription.restoring;
    for (const pending of client.pending.values()) {
      pending.finish();
      const value: JsonObject = {
        id: pending.id,
        error: { code: -32001, message: "Official connection retired; retry explicitly" },
      };
      void client
        .output({
          generation: this.#generation,
          value,
          frame: Buffer.from(`${JSON.stringify(value)}\n`),
        })
        .catch(() => undefined);
    }
    client.pending.clear();
    client.pendingTurnStarts.clear();
    client.serverRequests.clear();
  }

  #rememberExecutionHost(threadId: string, turnId: string, params: JsonObject): void {
    const observers = this.#activeTurns.get(threadId)?.get(turnId);
    if (!observers) return;
    const hostId = threadReferenceSourceHost(params);
    if (isDesktopSshHostId(hostId)) this.#executionHosts.set(observers, hostId);
  }

  #unavailable(): void {
    this.#phase = "unavailable";
    for (const client of this.#clients) {
      this.#retire(client);
      client.runtime?.close();
    }
    this.gate.unavailable();
  }
}
