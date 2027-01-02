import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import net, { type Socket } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import {
  HarnessOutputChannel,
  parseHostUsage,
  type HarnessAdapter,
  type HarnessAuthCapability,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessInspection,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionImportCapability,
  type HarnessSessionState,
  type HostCommand,
  type HostThreadSnapshot,
  type HostUsage,
  type InspectHarnessInput,
  type InspectHarnessAccountInput,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type OpenSessionInput,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessPluginIdSchema,
  type HarnessId,
  harnessAccountSnapshotSchema,
  type HarnessAccountSnapshot,
  harnessAdapterAuthStatusSchema,
  harnessAuthDiagnosticSchema,
  type HarnessAuthDiagnostic,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  accountCreditsSnapshotSchema,
  type AccountCreditsSnapshot,
  harnessInspectionSchema,
  harnessModelRefSchema,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOptionId,
  harnessThinkingOptionIdSchema,
  harnessSessionCapabilitiesSchema,
  type HarnessCommandCatalog,
} from "@codexhost/shared-contracts";

import { consumeBrokerFrames, writeBrokerFrame } from "./framing.js";
import { createBrokerSessionImportCapability } from "./session-import-client.js";
import { brokerRequestOrder, BrokerRequestQueue } from "./request-queue.js";
import {
  defaultHarnessBrokerDescriptorPath,
  harnessBrokerLaunchAgentLabel,
  harnessBrokerLaunchAgentPlistPath,
} from "./paths.js";
import {
  HARNESS_BROKER_EXTERNAL_CLIENT_CONFLICT_ERROR_CODE,
  HARNESS_BROKER_MAX_RESPONSE_BYTES,
  HARNESS_BROKER_RETIRING_ERROR_CODE,
  HARNESS_BROKER_PROTOCOL_VERSION,
  HARNESS_BROKER_REQUEST_TIMEOUT_MS,
  harnessBrokerDescriptorSchema,
  harnessBrokerHelloValueSchema,
  harnessBrokerServerFrameSchema,
  type HarnessBrokerDescriptorV1,
  type HarnessBrokerError,
  type HarnessBrokerMethod,
} from "./protocol.js";
import {
  harnessErrorSchema,
  harnessOutputSchema,
  harnessSessionStateSchema,
} from "./validation.js";

interface SessionMetadata {
  sessionId: string;
  sessionGeneration: number;
  capabilities: HarnessSessionCapabilities;
  readCapabilities: boolean;
  acceptsSteerConfirmation: boolean;
  readBackgroundWork: boolean;
  stopBackgroundWork: boolean;
  readAccountCredits: boolean;
  supportsIndependentSnapshotRead: boolean;
  initialState: HarnessSessionState;
  initialUsage: HostUsage | null;
  commands: boolean;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

function unavailable(message: string, retryable = true): HarnessError {
  return { code: "unavailable", message, retryable, stage: "harnessBroker" };
}

function failedInspection(message: string): HarnessInspection {
  return { status: "unavailable", error: unavailable(message) };
}

function isAuthenticationTerminal(output: HarnessOutput): boolean {
  return (
    output.kind === "event" &&
    output.event.type === "turn.completed" &&
    output.event.outcome.status === "failed" &&
    output.event.outcome.error.code === "authenticationRequired"
  );
}

function parseHarnessResult<T>(value: unknown): HarnessResult<T> {
  if (!value || typeof value !== "object" || !("ok" in value)) {
    return {
      ok: false,
      error: {
        ...unavailable("Harness broker returned an invalid result", false),
        code: "protocolError",
      },
    };
  }
  const result = value as { ok: boolean; value?: T; error?: unknown };
  if (result.ok) return { ok: true, value: result.value as T };
  const error = harnessErrorSchema.safeParse(result.error);
  if (!error.success) {
    return {
      ok: false,
      error: {
        ...unavailable("Harness broker returned an invalid error", false),
        code: "protocolError",
      },
    };
  }
  const parsed = error.data;
  return {
    ok: false,
    error: {
      code: parsed.code,
      message: parsed.message,
      retryable: parsed.retryable,
      ...(parsed.resetsAt ? { resetsAt: parsed.resetsAt } : {}),
      ...(parsed.diagnostic ? { diagnostic: parsed.diagnostic } : {}),
      ...(parsed.stage ? { stage: parsed.stage } : {}),
      ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
      ...(parsed.stderrTail ? { stderrTail: parsed.stderrTail } : {}),
    },
  };
}

function parseSessionMetadata(value: unknown): SessionMetadata {
  if (!value || typeof value !== "object")
    throw new Error("Harness broker Session metadata is invalid");
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.sessionId !== "string" || typeof candidate.sessionGeneration !== "number") {
    throw new Error("Harness broker Session identity is invalid");
  }
  const state = harnessSessionStateSchema.parse(candidate.initialState);
  return {
    sessionId: candidate.sessionId,
    sessionGeneration: candidate.sessionGeneration,
    capabilities: harnessSessionCapabilitiesSchema.parse(candidate.capabilities),
    readCapabilities: candidate.readCapabilities === true,
    acceptsSteerConfirmation: candidate.acceptsSteerConfirmation === true,
    readBackgroundWork: candidate.readBackgroundWork === true,
    stopBackgroundWork: candidate.stopBackgroundWork === true,
    readAccountCredits: candidate.readAccountCredits === true,
    supportsIndependentSnapshotRead: candidate.supportsIndependentSnapshotRead === true,
    initialState: state,
    initialUsage: candidate.initialUsage === null ? null : parseHostUsage(candidate.initialUsage),
    commands: candidate.commands === true,
  };
}

async function readDescriptor(descriptorPath: string): Promise<HarnessBrokerDescriptorV1> {
  const metadata = await lstat(descriptorPath);
  if (metadata.isSymbolicLink())
    throw new Error("Aqua Harness broker descriptor must not be a symlink");
  if (!metadata.isFile()) throw new Error("Aqua Harness broker descriptor is not a file");
  if (process.platform !== "win32") {
    if ((metadata.mode & 0o077) !== 0)
      throw new Error("Aqua Harness broker descriptor is not owner-only");
    if (process.getuid && metadata.uid !== process.getuid()) {
      throw new Error("Aqua Harness broker descriptor belongs to another user");
    }
  }
  const descriptor = harnessBrokerDescriptorSchema.parse(
    JSON.parse(await readFile(descriptorPath, "utf8")),
  );
  if (process.platform === "darwin" && Buffer.byteLength(descriptor.socketPath) > 103) {
    throw new Error("Aqua Harness broker socket path is too long for macOS");
  }
  if (process.platform !== "win32") {
    const socket = await lstat(descriptor.socketPath);
    if (socket.isSymbolicLink() || !socket.isSocket()) {
      throw new Error("Aqua Harness broker endpoint is not a Unix socket");
    }
    if ((socket.mode & 0o077) !== 0 || (process.getuid && socket.uid !== process.getuid())) {
      throw new Error("Aqua Harness broker endpoint is not owner-only");
    }
  }
  try {
    process.kill(descriptor.ownerPid, 0);
  } catch {
    throw new BrokerNotRunningError("its owner process has exited");
  }
  return descriptor;
}

/** No broker process is serving: not started yet, exited when idle, or never registered. */
class BrokerNotRunningError extends Error {}

/** The broker refused a request unprocessed because it is exiting; it is safe to retry. */
class BrokerRetiringError extends Error {}

/** The request frame could not be written, so the broker never received it. */
class BrokerRequestNotDeliveredError extends Error {}

/** The broker replied cleanly with a framed RPC error; the connection itself remains healthy. */
class BrokerResponseError extends Error {
  readonly authDiagnostic?: HarnessAuthDiagnostic | undefined;

  constructor(
    readonly brokerError: HarnessBrokerError,
    value: unknown,
  ) {
    super(brokerError.message);
    if (value !== undefined)
      this.authDiagnostic = harnessAuthDiagnosticSchema.safeParse(value).data;
  }
}

/** The native CLI is absent on this Mac, so no broker is started for it. */
class HarnessNotInstalledError extends Error {}

const BROKER_NOT_RUNNING_CODES = new Set(["ENOENT", "ECONNREFUSED"]);
const BROKER_START_TIMEOUT_MS = 15_000;
const BROKER_START_POLL_MS = 250;
/** Longer timeout for mutating auth RPCs (e.g. macOS Keychain first-time unlock prompts). */
const BROKER_AUTH_MUTATION_TIMEOUT_MS = 60_000;

function classifyConnectFailure(error: unknown): Error {
  if (error instanceof BrokerNotRunningError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code && BROKER_NOT_RUNNING_CODES.has(code)) {
    return new BrokerNotRunningError(
      code === "ENOENT"
        ? "its descriptor or socket is missing"
        : "its socket refused the connection",
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

function describeBrokerFailure(error: unknown, harnessId: HarnessId): string {
  if (error instanceof BrokerNotRunningError) {
    return (
      `The ${harnessId} Aqua Harness broker on this Mac could not be started (${error.message}). ` +
      "Keep the desktop user logged in, then repair the remote service or run on this Mac: " +
      `codexhost broker install --harness ${harnessId}`
    );
  }
  return error instanceof Error ? error.message : String(error);
}

function runLaunchctl(arguments_: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("/bin/launchctl", arguments_, { timeout: 10_000 }, (error) => resolve(!error));
  });
}

/** Starts the registered LaunchAgent in the console user's Aqua session; idempotent. */
async function startBrokerLaunchAgent(
  harnessId: HarnessId,
  environment: NodeJS.ProcessEnv,
  prepareMissing: boolean,
): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const target = `gui/${uid}/${harnessBrokerLaunchAgentLabel(harnessId)}`;
  if (await runLaunchctl(["kickstart", target])) return;
  const plist = harnessBrokerLaunchAgentPlistPath(environment, harnessId);
  const launcher = environment.CODEXHOST_LAUNCHER_EXECUTABLE;
  const runtime = environment.CODEXHOST_HOST_RUNTIME_PATH;
  if (
    prepareMissing &&
    launcher &&
    path.isAbsolute(launcher) &&
    runtime &&
    path.isAbsolute(runtime)
  ) {
    // A local update can introduce a broker without reinstalling the SSH listener.
    // Prepare only the missing plist, without replacing or stopping another owner's job.
    try {
      await lstat(plist);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await promisify(execFile)(
        launcher,
        [
          "broker",
          "prepare",
          "--harness",
          harnessId,
          "--node",
          process.execPath,
          "--host-runtime",
          runtime,
        ],
        { timeout: 10_000 },
      );
    }
  }
  // Not loaded (e.g. booted out by an older release): register the installed plist
  // again. A missing plist leaves the broker unavailable with an actionable error.
  await runLaunchctl(["bootstrap", `gui/${uid}`, plist]);
  await runLaunchctl(["kickstart", target]);
}

// A steer is acknowledged only when native input is actually consumed, which can wait through a
// long model step; it must outlive the default request deadline.
const HARNESS_BROKER_STEER_TIMEOUT_MS = 5 * 60_000;

class BrokerConnection {
  #onClose: (() => void) | undefined;

  onClose(callback: () => void): void {
    this.#onClose = callback;
    if (this.#closed) callback();
  }
  readonly #descriptor: HarnessBrokerDescriptorV1;
  readonly #socket: Socket;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #sessions = new Map<string, BrokeredHarnessSession>();
  // Responses that arrive after their caller gave up. They are ignored instead of faulting
  // the whole connection, so one slow native reply cannot kill every Session on it.
  readonly #abandoned = new Set<string>();
  readonly #requestQueue = new BrokerRequestQueue();
  #requestCount = 0;
  #inputSequence = 1;
  #outputSequence = 0;
  #supportsRestoreSelection = false;
  #supportsAdditionalDirectories = false;
  #supportsCreatePrewarm = false;
  #closed = false;
  #failed = false;

  private constructor(descriptor: HarnessBrokerDescriptorV1, socket: Socket) {
    this.#descriptor = descriptor;
    this.#socket = socket;
    consumeBrokerFrames(
      socket,
      (raw) => this.#frame(raw),
      (error) => this.#fail(error),
      HARNESS_BROKER_MAX_RESPONSE_BYTES,
    );
    socket.once("close", () => this.#fail(new Error("Aqua Harness broker connection closed")));
    socket.once("error", (error) => this.#fail(error));
  }

  static async connect(descriptorPath: string, harnessId: HarnessId): Promise<BrokerConnection> {
    let descriptor: HarnessBrokerDescriptorV1;
    let socket: Socket;
    let connecting: Socket | undefined;
    try {
      descriptor = await readDescriptor(descriptorPath);
      if (descriptor.harnessId !== harnessId)
        throw new Error("Aqua broker belongs to another Harness");
      connecting = net.createConnection(descriptor.socketPath);
      const pending = connecting;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out connecting to Aqua Harness broker")),
          HARNESS_BROKER_REQUEST_TIMEOUT_MS,
        );
        pending.once("connect", () => {
          clearTimeout(timeout);
          resolve();
        });
        pending.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });
      socket = pending;
    } catch (error) {
      connecting?.destroy();
      throw classifyConnectFailure(error);
    }
    const connection = new BrokerConnection(descriptor, socket);
    try {
      const write = writeBrokerFrame(socket, {
        version: HARNESS_BROKER_PROTOCOL_VERSION,
        generation: descriptor.generation,
        sequence: 1,
        kind: "hello",
        token: descriptor.token,
        maxResponseBytes: HARNESS_BROKER_MAX_RESPONSE_BYTES,
      });
      const [helloValue] = await Promise.all([connection.#waitForHello(), write]);
      const parsedHello = harnessBrokerHelloValueSchema.safeParse(helloValue);
      connection.#supportsRestoreSelection =
        parsedHello.success && parsedHello.data.supportsRestoreSelection === true;
      connection.#supportsAdditionalDirectories =
        parsedHello.success && parsedHello.data.supportsAdditionalDirectories === true;
      connection.#supportsCreatePrewarm =
        parsedHello.success && parsedHello.data.supportsCreatePrewarm === true;
    } catch (error) {
      connection.close();
      throw error;
    }
    return connection;
  }

  #waitForHello(): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const id = "__hello__";
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("Aqua Harness broker authentication timed out"));
      }, HARNESS_BROKER_REQUEST_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timeout });
    });
  }

  get supportsRestoreSelection(): boolean {
    return this.#supportsRestoreSelection;
  }

  get supportsAdditionalDirectories(): boolean {
    return this.#supportsAdditionalDirectories;
  }

  get supportsCreatePrewarm(): boolean {
    return this.#supportsCreatePrewarm;
  }

  register(session: BrokeredHarnessSession): void {
    if (this.#closed)
      throw new Error("Aqua Harness broker connection closed while opening Session");
    this.#sessions.set(session.sessionId, session);
  }

  get closed(): boolean {
    return this.#closed;
  }

  unregister(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.#sessions.values()].map((session) => session.close()));
    this.close();
  }

  async request(
    method: HarnessBrokerMethod,
    params: unknown,
    timeoutMs = HARNESS_BROKER_REQUEST_TIMEOUT_MS,
    beforeSend?: () => void,
  ): Promise<unknown> {
    if (this.#closed) throw new Error("Aqua Harness broker connection is closed");
    const order = brokerRequestOrder(method, params);
    if (this.#requestCount >= this.#requestQueue.clientLimit(order)) {
      const message = "Aqua Harness broker request limit exceeded";
      // A confirmed steer refused before writing the frame is safe to keep in the group queue.
      if (typeof order === "object" && order.confirmation)
        return { ok: false, error: unavailable(message) };
      throw new Error(message);
    }
    this.#requestCount += 1;
    try {
      // Queue time must not consume the request's timeout.
      return await this.#requestQueue.run(order, () => {
        beforeSend?.();
        return this.#sendRequest(method, params, timeoutMs);
      });
    } finally {
      this.#requestCount -= 1;
    }
  }

  async #sendRequest(
    method: HarnessBrokerMethod,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.#closed)
      throw new BrokerRequestNotDeliveredError("Aqua Harness broker connection is closed");
    this.#inputSequence += 1;
    const id = randomUUID();
    const response = new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        this.#abandoned.add(id);
        reject(new Error(`Aqua Harness broker ${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timeout });
    });
    // A disconnect can reject the response before the socket write callback runs.
    // Observe it now, but return the original promise so the caller still sees the error.
    response.catch(() => undefined);
    try {
      await writeBrokerFrame(this.#socket, {
        version: HARNESS_BROKER_PROTOCOL_VERSION,
        generation: this.#descriptor.generation,
        sequence: this.#inputSequence,
        kind: "request",
        id,
        method,
        params,
      });
    } catch (error) {
      const pending = this.#pending.get(id);
      if (pending) clearTimeout(pending.timeout);
      this.#pending.delete(id);
      throw new BrokerRequestNotDeliveredError(
        error instanceof Error ? error.message : String(error),
      );
    }
    return response;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.destroy();
    this.#fail(new Error("Aqua Harness broker connection closed"));
  }

  #frame(raw: unknown): void {
    if (this.#closed) return;
    const frame = harnessBrokerServerFrameSchema.parse(raw);
    if (
      frame.generation !== this.#descriptor.generation ||
      frame.sequence !== this.#outputSequence + 1
    ) {
      this.#fail(new Error("Aqua Harness broker response generation or sequence is invalid"));
      return;
    }
    this.#outputSequence = frame.sequence;
    if (frame.kind === "output") {
      this.#sessions.get(frame.sessionId)?.acceptOutput(frame.sessionGeneration, frame.output);
      return;
    }
    if (this.#outputSequence === 1) {
      const hello = this.#pending.get("__hello__");
      if (hello) {
        clearTimeout(hello.timeout);
        this.#pending.delete("__hello__");
        if (frame.ok) hello.resolve(frame.value);
        else hello.reject(new Error(frame.error?.message ?? "Broker authentication failed"));
      }
      return;
    }
    const pending = this.#pending.get(frame.id);
    if (!pending) {
      // A caller that already timed out is not a protocol fault; its reply is simply late.
      if (this.#abandoned.delete(frame.id)) return;
      this.#fail(new Error("Aqua Harness broker returned an unknown response ID"));
      return;
    }
    clearTimeout(pending.timeout);
    this.#pending.delete(frame.id);
    if (frame.ok) pending.resolve(frame.value);
    else if (frame.error?.code === HARNESS_BROKER_RETIRING_ERROR_CODE)
      pending.reject(new BrokerRetiringError(frame.error.message));
    else if (frame.error?.code === HARNESS_BROKER_EXTERNAL_CLIENT_CONFLICT_ERROR_CODE)
      pending.reject(
        Object.assign(new BrokerResponseError(frame.error, frame.value), {
          code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        }),
      );
    else
      pending.reject(
        frame.error
          ? new BrokerResponseError(frame.error, frame.value)
          : new Error("Broker request failed"),
      );
  }

  #fail(error: Error): void {
    if (this.#failed) return;
    this.#failed = true;
    if (!this.#closed) this.#closed = true;
    this.#socket.destroy();
    this.#onClose?.();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#abandoned.clear();
    for (const session of this.#sessions.values()) session.connectionFault(error);
  }
}

class BrokeredHarnessSession implements HarnessSession {
  readonly readBackgroundWork?: () => Promise<boolean>;
  stopBackgroundWork?: () => Promise<HarnessResult<void>>;
  readonly readAccountCredits?: () => Promise<AccountCreditsSnapshot | null>;
  readonly harnessId: HarnessId;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  #connection: BrokerConnection;
  readonly commands?: HarnessCommandCapability;
  #metadata: SessionMetadata;
  #faulted = false;
  #closed = false;
  #state: HarnessSessionState;
  #recovery: Promise<HarnessResult<void>> | undefined;

  constructor(
    connection: BrokerConnection,
    metadata: SessionMetadata,
    harnessId: HarnessId,
    readonly openInput: OpenSessionInput,
    readonly reconnect: () => Promise<BrokerConnection>,
    readonly onClose: () => void,
  ) {
    this.harnessId = harnessId;
    if (metadata.initialState.nativeRef && metadata.initialState.nativeRef.harnessId !== harnessId)
      throw new Error("Broker Session identity belongs to another Harness");
    this.#connection = connection;
    this.#metadata = metadata;
    if (metadata.readBackgroundWork) {
      this.readBackgroundWork = async () =>
        (await this.#request("session.readBackgroundWork", {})) !== false;
    }
    this.#syncStopBackgroundWork();
    if (metadata.readAccountCredits) {
      this.readAccountCredits = async () =>
        accountCreditsSnapshotSchema
          .nullable()
          .parse(await this.#request("session.readAccountCredits", {}));
    }
    this.#state = structuredClone(metadata.initialState);
    this.outputs = this.#channel.outputs;
    if (metadata.commands) {
      this.commands = {
        list: async () => {
          try {
            return parseHarnessResult(await this.#request("session.commands.list", {}));
          } catch (error) {
            return {
              ok: false,
              error: unavailable(error instanceof Error ? error.message : String(error)),
            };
          }
        },
        execute: async (
          command: HarnessCommandInvocation,
        ): Promise<HarnessResult<HarnessCommandAccepted>> => {
          try {
            return parseHarnessResult(await this.#request("session.commands.execute", { command }));
          } catch (error) {
            return {
              ok: false,
              error: unavailable(error instanceof Error ? error.message : String(error)),
            };
          }
        },
      };
    }
    connection.register(this);
  }

  get sessionId(): string {
    return this.#metadata.sessionId;
  }
  get capabilities(): HarnessSessionCapabilities {
    return this.#metadata.capabilities;
  }
  get supportsIndependentSnapshotRead(): boolean {
    return this.#metadata.supportsIndependentSnapshotRead;
  }
  get initialState(): HarnessSessionState {
    return this.#metadata.initialState;
  }
  get initialUsage(): HostUsage | null {
    return this.#metadata.initialUsage;
  }
  acceptOutput(generation: number, output: unknown): void {
    if (this.#closed || generation !== this.#metadata.sessionGeneration) return;
    const value = harnessOutputSchema.parse(output);
    if (value.kind === "event" && value.event.type === "session.state.changed") {
      const nativeRef = value.event.state.nativeRef ?? this.#state.nativeRef;
      this.#state = { ...structuredClone(value.event.state), ...(nativeRef ? { nativeRef } : {}) };
    }
    if (
      (value.kind === "event" && value.event.type === "session.faulted") ||
      isAuthenticationTerminal(value)
    ) {
      this.#faulted = true;
    }
    this.#channel.emit(value);
  }

  connectionFault(error: Error): void {
    if (this.#closed) return;
    this.#faulted = true;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.faulted", error: unavailable(error.message) },
    });
  }

  async readCapabilities(
    options?: Pick<TurnSteerCommand, "requireConfirmation">,
  ): Promise<HarnessSessionCapabilities> {
    // Older brokers cannot revalidate a live steer capability; keep stop-then-start there.
    if (!this.#metadata.readCapabilities) return { ...this.capabilities, steer: false };
    return harnessSessionCapabilitiesSchema.parse(
      await this.#request(
        "session.readCapabilities",
        this.#metadata.acceptsSteerConfirmation && options?.requireConfirmation === true
          ? { requireConfirmation: true }
          : {},
      ),
    );
  }

  async refreshUsage(): Promise<void> {
    await this.#request("session.refreshUsage", {});
  }
  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed)
      return { ok: false, error: unavailable("Aqua Harness broker Session is closed", false) };
    if (this.#connection.closed) {
      const recovered = await this.#ensureRecovery();
      if (!recovered.ok) return recovered;
    }
    try {
      return parseHarnessResult(await this.#request("session.readSnapshot", {}));
    } catch (error) {
      return {
        ok: false,
        error: unavailable(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(
    command: HostCommand,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
    >
  > {
    if (command.type === "turn.steer") return this.executeQueuedSteer(command);
    if (this.#closed)
      return { ok: false, error: unavailable("Aqua Harness broker Session is closed", false) };
    if (this.#faulted && command.type === "turn.start") {
      const recovered = await this.#ensureRecovery();
      if (!recovered.ok) return recovered;
    }
    try {
      return parseHarnessResult(await this.#request("session.execute", { command }));
    } catch (error) {
      return {
        ok: false,
        error: unavailable(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async executeQueuedSteer(
    command: TurnSteerCommand,
    beforeSend?: () => void,
  ): Promise<HarnessResult<TurnSteerAccepted>> {
    if (this.#closed)
      return { ok: false, error: unavailable("Aqua Harness broker Session is closed", false) };
    // Older brokers enforce strict command shapes and already wait for native admission.
    if (command.requireConfirmation && !this.#metadata.acceptsSteerConfirmation) {
      const { requireConfirmation: _flag, ...legacy } = command;
      command = legacy;
    }
    // A missing reply after writing cannot be reported as a refusal or retried.
    return parseHarnessResult(
      await this.#request(
        "session.execute",
        { command },
        HARNESS_BROKER_STEER_TIMEOUT_MS,
        beforeSend,
      ),
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#recovery?.catch(() => {});
    this.#connection.unregister(this.sessionId);
    await this.#request("session.close", {}).catch(() => undefined);
    this.#channel.end();
    this.onClose();
  }

  async #ensureRecovery(): Promise<HarnessResult<void>> {
    try {
      this.#recovery ??= this.#recover().finally(() => {
        this.#recovery = undefined;
      });
      return await this.#recovery;
    } catch (error) {
      return {
        ok: false,
        error: unavailable(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async #recover(): Promise<HarnessResult<void>> {
    const previous = this.#connection;
    const connection = previous.closed ? await this.reconnect() : previous;
    const nativeRef = this.#state.nativeRef;
    if (!nativeRef)
      return {
        ok: false,
        error: unavailable("Cannot recover a Session without confirmed native identity", false),
      };
    const result = parseHarnessResult<unknown>(
      await (connection === previous
        ? this.#request("session.reopen", {})
        : connection.request("adapter.open", {
            kind: "resume",
            ...(connection.supportsRestoreSelection ? { restoreSelection: true } : {}),
            cwd: this.openInput.cwd,
            ...(connection.supportsAdditionalDirectories &&
            this.openInput.additionalDirectories?.length
              ? { additionalDirectories: this.openInput.additionalDirectories }
              : {}),
            nativeRef,
            ...(this.openInput.environment ? { environment: this.openInput.environment } : {}),
            ...(this.#state.effectiveModel ? { model: this.#state.effectiveModel } : {}),
            ...(this.#state.effectiveThinkingOptionId
              ? { thinkingOptionId: this.#state.effectiveThinkingOptionId }
              : {}),
            ...(this.#state.effectivePermissionModeId
              ? { permissionModeId: this.#state.effectivePermissionModeId }
              : {}),
          })),
    );
    if (!result.ok) return result;
    const metadata = parseSessionMetadata(result.value),
      observed = metadata.initialState.nativeRef;
    if (
      this.#closed ||
      connection.closed ||
      !observed ||
      observed.harnessId !== nativeRef.harnessId ||
      observed.nativeSessionId !== nativeRef.nativeSessionId ||
      observed.formatVersion !== nativeRef.formatVersion
    ) {
      await connection
        .request("session.close", {
          sessionId: metadata.sessionId,
          sessionGeneration: metadata.sessionGeneration,
        })
        .catch(() => {});
      return {
        ok: false,
        error: unavailable(
          "Broker recovery did not preserve the live native Session identity",
          false,
        ),
      };
    }
    previous.unregister(this.sessionId);
    this.#connection = connection;
    this.#metadata = metadata;
    this.#syncStopBackgroundWork();
    this.#state = structuredClone(metadata.initialState);
    connection.register(this);
    this.#faulted = false;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.state.changed", state: structuredClone(this.#state) },
    });
    return { ok: true, value: undefined };
  }

  #syncStopBackgroundWork(): void {
    if (!this.#metadata.stopBackgroundWork) {
      delete this.stopBackgroundWork;
      return;
    }
    this.stopBackgroundWork ??= async () => {
      if (this.#closed) {
        return {
          ok: false,
          error: unavailable("Aqua Harness broker Session is closed", false),
        };
      }
      if (!this.#metadata.stopBackgroundWork) {
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: "Harness Session does not support stopping background work",
            retryable: false,
            stage: "harnessBroker",
          },
        };
      }
      try {
        return parseHarnessResult<void>(await this.#request("session.stopBackgroundWork", {}));
      } catch (error) {
        return {
          ok: false,
          error: unavailable(error instanceof Error ? error.message : String(error)),
        };
      }
    };
  }

  #request(
    method: HarnessBrokerMethod,
    extra: Record<string, unknown>,
    timeoutMs?: number,
    beforeSend?: () => void,
  ): Promise<unknown> {
    return this.#connection.request(
      method,
      {
        sessionId: this.#metadata.sessionId,
        sessionGeneration: this.#metadata.sessionGeneration,
        ...extra,
      },
      timeoutMs,
      beforeSend,
    );
  }
}

export class BrokeredHarnessAdapter implements HarnessAdapter {
  readonly #sessions = new Set<BrokeredHarnessSession>();
  readonly commandCatalog?: HarnessCommandCatalog;
  readonly liveCommandCatalog?: boolean;
  readonly supportsAdditionalDirectories?: boolean;
  readonly harnessId: HarnessId;
  readonly auth?: HarnessAuthCapability;
  readonly availabilityTimeoutMs?: number;
  readonly #availabilityRequestTimeoutMs?: number;
  readonly sessionImport?: HarnessSessionImportCapability;
  readonly credits?: () => AccountCreditsSnapshot | null;
  readonly refreshCredits?: () => Promise<AccountCreditsSnapshot | null>;
  readonly #descriptorPath: string;
  readonly #forwardEnvironment: boolean;
  readonly #isInstalled: (() => boolean) | undefined;
  readonly #startBroker: (() => Promise<void>) | undefined;
  readonly #startTimeoutMs: number;
  #connection: Promise<BrokerConnection> | null = null;
  #closed = false;
  #credits: AccountCreditsSnapshot | null = null;
  #creditsRefresh: Promise<AccountCreditsSnapshot | null> | null = null;

  async readSnapshot(
    input: Parameters<NonNullable<HarnessAdapter["readSnapshot"]>>[0],
  ): Promise<HarnessResult<HostThreadSnapshot>> {
    try {
      return parseHarnessResult<HostThreadSnapshot>(
        await this.#request(
          "adapter.readSnapshot",
          {
            nativeRef: input.nativeRef,
            cwd: input.cwd,
            environment: input.environment,
          },
          true,
        ),
      );
    } catch (error) {
      return { ok: false, error: this.#error(error) };
    }
  }

  readonly subagents = {
    readSnapshot: async (
      input: Parameters<NonNullable<HarnessAdapter["subagents"]>["readSnapshot"]>[0],
    ) => {
      try {
        return parseHarnessResult<HostThreadSnapshot>(
          await this.#request("adapter.subagent.readSnapshot", input),
        );
      } catch (error) {
        return { ok: false as const, error: this.#error(error) };
      }
    },
  };

  constructor(
    input: {
      harnessId?: string;
      /** Plugin-owned capability; defaults to true for existing Broker consumers. */
      accountCredits?: boolean;
      /** Request fresh native quota when the Host refreshes its credit cache. */
      refreshNativeCredits?: boolean;
      /** Enable only when the plugin implements native Session import in its broker. */
      sessionImport?: boolean;
      /** Enable when the plugin exposes unified in-app auth in its broker. */
      auth?: boolean;
      forwardDelegationEnvironment?: boolean;
      descriptorPath?: string;
      environment?: NodeJS.ProcessEnv;
      commandCatalog?: HarnessCommandCatalog;
      liveCommandCatalog?: boolean;
      supportsAdditionalDirectories?: boolean;
      /** Broker request budget for availability inspections. */
      availabilityTimeoutMs?: number;
      /** Cheap local check; a broker is never started for a CLI that is not installed. */
      isInstalled?: () => boolean;
      /**
       * Starts the broker when none is serving. Defaults to kickstarting the registered
       * macOS LaunchAgent unless an explicit descriptor path selects a custom broker.
       */
      startBroker?: (() => Promise<void>) | false;
      /** Materialize a newly introduced LaunchAgent on first use after a local update. */
      prepareMissingLaunchAgent?: boolean;
      startTimeoutMs?: number;
    } = {},
  ) {
    this.harnessId = harnessPluginIdSchema.parse(input.harnessId ?? "claude-code");
    if (input.auth) {
      this.auth = {
        preflightMutation: async (
          params: HarnessAuthParams,
        ): Promise<{ readonly mutatesLiveCredential?: boolean } | void> => {
          const value = await this.#request(
            "adapter.auth.preflightMutation",
            params,
            true,
            BROKER_AUTH_MUTATION_TIMEOUT_MS,
          );
          if (
            value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            typeof (value as { mutatesLiveCredential?: unknown }).mutatesLiveCredential ===
              "boolean"
          ) {
            return {
              mutatesLiveCredential: (value as { mutatesLiveCredential: boolean })
                .mutatesLiveCredential,
            };
          }
        },
        handle: async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
          const idempotent = params.action === "status" || params.action === "loginStatus";
          const needsLongTimeout =
            !idempotent || (params.action === "status" && params.refresh === true);
          const timeoutMs = needsLongTimeout
            ? BROKER_AUTH_MUTATION_TIMEOUT_MS
            : HARNESS_BROKER_REQUEST_TIMEOUT_MS;
          const value = await this.#request("adapter.auth.handle", params, idempotent, timeoutMs);
          const status = harnessAdapterAuthStatusSchema.parse(value);
          if (
            params.action === "switchAccount" ||
            params.action === "logout" ||
            status.activeLogin?.state === "succeeded" ||
            ((params.action === "loginStart" || params.action === "loginSubmit") &&
              !status.activeLogin &&
              status.authenticated)
          ) {
            this.#credits = null;
          }
          return status;
        },
      };
    }
    const availabilityTimeoutMs = input.availabilityTimeoutMs;
    if (
      availabilityTimeoutMs !== undefined &&
      Number.isFinite(availabilityTimeoutMs) &&
      availabilityTimeoutMs > 0
    ) {
      this.#availabilityRequestTimeoutMs = availabilityTimeoutMs;
      // The Host timer also includes connecting to the broker before the request starts.
      this.availabilityTimeoutMs = availabilityTimeoutMs + 15_000;
    }
    if (input.sessionImport) {
      this.sessionImport = createBrokerSessionImportCapability({
        harnessId: this.harnessId,
        request: async (method, params) =>
          parseHarnessResult(
            await this.#request(method, params, method === "adapter.sessionImport.resolve"),
          ),
        isClosed: () => this.#closed,
        error: (error) => this.#error(error),
      });
    }
    if (input.accountCredits !== false) {
      this.credits = () => this.#credits;
      this.refreshCredits = () => this.#refreshAccountCredits(input.refreshNativeCredits === true);
    }
    this.#forwardEnvironment = input.forwardDelegationEnvironment === true;
    if (input.commandCatalog) this.commandCatalog = input.commandCatalog;
    if (input.liveCommandCatalog) this.liveCommandCatalog = true;
    if (input.supportsAdditionalDirectories) this.supportsAdditionalDirectories = true;
    this.#descriptorPath =
      input.descriptorPath ?? defaultHarnessBrokerDescriptorPath(input.environment, this.harnessId);
    this.#isInstalled = input.isInstalled;
    const environment = input.environment ?? process.env;
    this.#startBroker =
      input.startBroker === false
        ? undefined
        : (input.startBroker ??
          (process.platform === "darwin" && !input.descriptorPath
            ? () =>
                startBrokerLaunchAgent(
                  this.harnessId,
                  environment,
                  input.prepareMissingLaunchAgent === true,
                )
            : undefined));
    this.#startTimeoutMs = input.startTimeoutMs ?? BROKER_START_TIMEOUT_MS;
  }

  #refreshAccountCredits(refreshNative: boolean): Promise<AccountCreditsSnapshot | null> {
    if (this.#closed) return Promise.resolve(null);
    if (this.#creditsRefresh) return this.#creditsRefresh;
    this.#creditsRefresh = this.#readCredits(refreshNative).finally(() => {
      this.#creditsRefresh = null;
    });
    return this.#creditsRefresh;
  }

  async #readCredits(refreshNative: boolean): Promise<AccountCreditsSnapshot | null> {
    try {
      const value = await this.#request(
        "adapter.credits",
        refreshNative ? { refresh: true } : {},
        true,
      );
      const credits = accountCreditsSnapshotSchema.nullable().parse(value);
      if (!this.#closed) this.#credits = credits;
    } catch {
      // Optional telemetry: retain the last valid snapshot if the broker cannot read it.
    }
    return this.#credits;
  }

  async inspectAccount(
    input: InspectHarnessAccountInput = {},
  ): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return null;
    try {
      const value = await this.#request("adapter.inspectAccount", { ...input }, true);
      return harnessAccountSnapshotSchema.nullable().parse(value);
    } catch {
      return null;
    }
  }

  async inspectAccounts(
    input: InspectHarnessAccountInput = {},
  ): Promise<readonly HarnessAccountSnapshot[]> {
    if (this.#closed) return [];
    try {
      const value = await this.#request("adapter.inspectAccounts", { ...input }, true);
      if (!Array.isArray(value)) return [];
      return value.map((entry) => harnessAccountSnapshotSchema.parse(entry));
    } catch {
      if (input.billingSourceId) return [];
      const account = await this.inspectAccount(input);
      return account ? [account] : [];
    }
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed) return failedInspection("Aqua Harness broker adapter is closed");
    try {
      const timeoutMs =
        input.purpose === "availability" ? this.#availabilityRequestTimeoutMs : undefined;
      return harnessInspectionSchema.parse(
        await this.#request("adapter.inspect", input, true, timeoutMs),
      );
    } catch (error) {
      this.#connection = null;
      if (error instanceof HarnessNotInstalledError)
        return { status: "notInstalled", error: this.#error(error) };
      return failedInspection(describeBrokerFailure(error, this.harnessId));
    }
  }

  async normalizeStoredThinkingOptionId(
    id: HarnessThinkingOptionId,
    catalog: HarnessModelCatalog,
    model?: HarnessModelRef,
  ) {
    const result = await this.#request(
      "adapter.normalizeStoredThinkingOptionId",
      { id, catalog, model },
      true,
    );
    return harnessThinkingOptionIdSchema.nullable().parse(result) ?? undefined;
  }

  async normalizeStoredModelRef(ref: HarnessModelRef, catalog: HarnessModelCatalog) {
    const result = await this.#request("adapter.normalizeStoredModelRef", { ref, catalog }, true);
    return harnessModelRefSchema.nullable().parse(result) ?? undefined;
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed)
      return { ok: false, error: unavailable("Aqua Harness broker adapter is closed", false) };
    const safeInput = { ...input } as OpenSessionInput & {
      environment?: Record<string, string | undefined>;
    };
    delete safeInput.environment;
    if (this.#forwardEnvironment && input.environment) {
      const allowed = [
        "CODEXHOST_CLI_PATH",
        "CODEXHOST_CLI_NODE_PATH",
        "CODEXHOST_RUNTIME_ENDPOINT",
        "CODEXHOST_RUNTIME_TOKEN",
        "CODEXHOST_THREAD_ID",
      ];
      const environment = Object.fromEntries(
        Object.entries(input.environment).filter(
          ([key, value]) => allowed.includes(key) && value !== undefined,
        ),
      );
      if (Object.keys(environment).length) safeInput.environment = environment;
    }
    let connection: BrokerConnection | undefined;
    try {
      let value: unknown;
      for (let attempt = 0; ; attempt += 1) {
        connection = await this.#connect();
        const requestInput =
          safeInput.kind === "create" && safeInput.prewarm && !connection.supportsCreatePrewarm
            ? (({ prewarm: _prewarm, ...rest }) => rest)(safeInput)
            : safeInput;
        try {
          const wireInput = (() => {
            if (
              connection.supportsAdditionalDirectories ||
              !("additionalDirectories" in requestInput)
            ) {
              return requestInput;
            }
            const { additionalDirectories: _ignored, ...rest } = requestInput;
            void _ignored;
            return rest;
          })();
          value = await connection.request("adapter.open", wireInput);
          break;
        } catch (error) {
          // Only a refusal or an undelivered frame proves the open never ran; a plain
          // disconnect may have created a native Session, so it is reported, not repeated.
          if (
            attempt > 0 ||
            this.#closed ||
            !(
              error instanceof BrokerRetiringError ||
              error instanceof BrokerRequestNotDeliveredError
            )
          )
            throw error;
          this.#connection = null;
        }
      }
      const result = parseHarnessResult<unknown>(value);
      if (!result.ok) return result;
      const session = new BrokeredHarnessSession(
        connection,
        parseSessionMetadata(result.value),
        this.harnessId,
        safeInput,
        () => this.#connect(),
        () => {
          this.#sessions.delete(session);
        },
      );
      this.#sessions.add(session);
      return { ok: true, value: session };
    } catch (error) {
      if (!(error instanceof BrokerResponseError)) {
        connection?.close();
        this.#connection = null;
      }
      return { ok: false, error: this.#error(error) };
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#credits = null;
    await Promise.allSettled([...this.#sessions].map((session) => session.close()));
    this.#sessions.clear();
    const connection = await this.#connection?.catch(() => null);
    await connection?.dispose();
    this.#connection = null;
  }

  #error(error: unknown): HarnessError {
    if (error instanceof HarnessNotInstalledError)
      return {
        code: "notInstalled",
        message: error.message,
        retryable: false,
        stage: "harnessBroker",
      };
    if (error instanceof BrokerResponseError) {
      const parsed = harnessErrorSchema.safeParse(error.brokerError);
      if (parsed.success) {
        return {
          code: parsed.data.code,
          message: parsed.data.message,
          retryable: parsed.data.retryable,
          stage: parsed.data.stage ?? "harnessBroker",
        };
      }
    }
    return unavailable(describeBrokerFailure(error, this.harnessId));
  }

  /**
   * Sends one adapter-level request. A broker that retired between requests refuses it
   * unprocessed, so it is retried once on a fresh broker. Idempotent reads also retry
   * once after a plain disconnect.
   */
  async #request(
    method: HarnessBrokerMethod,
    params: unknown,
    idempotent = false,
    timeoutMs?: number,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const connection = await this.#connect();
      try {
        return await connection.request(method, params, timeoutMs);
      } catch (error) {
        const retryable =
          error instanceof BrokerRetiringError ||
          error instanceof BrokerRequestNotDeliveredError ||
          (idempotent && connection.closed);
        if (attempt > 0 || !retryable || this.#closed) throw error;
        this.#connection = null;
      }
    }
  }

  #connect(): Promise<BrokerConnection> {
    if (this.#closed) return Promise.reject(new Error("Aqua Harness broker adapter is closed"));
    if (!this.#connection) {
      // Re-read the descriptor on the next caller request after service restart, idle
      // exit or initial unavailability. Never start a background discovery/retry loop.
      const pending = this.#establish()
        .then((connection) => {
          connection.onClose(() => {
            if (this.#connection === pending) this.#connection = null;
          });
          return connection;
        })
        .catch((error) => {
          if (this.#connection === pending) this.#connection = null;
          throw error;
        });
      this.#connection = pending;
    }
    return this.#connection;
  }

  async #establish(): Promise<BrokerConnection> {
    try {
      return await BrokerConnection.connect(this.#descriptorPath, this.harnessId);
    } catch (error) {
      if (!(error instanceof BrokerNotRunningError) || !this.#startBroker) throw error;
    }
    if (this.#isInstalled && !this.#isInstalled()) {
      throw new HarnessNotInstalledError(`${this.harnessId} is not installed on this Mac`);
    }
    // Start on demand, re-issuing the idempotent start while polling: a retiring broker
    // may still own the agent and exit only after the first start request.
    const deadline = Date.now() + this.#startTimeoutMs;
    for (;;) {
      await this.#startBroker();
      try {
        return await BrokerConnection.connect(this.#descriptorPath, this.harnessId);
      } catch (error) {
        if (!(error instanceof BrokerNotRunningError) || Date.now() >= deadline) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, BROKER_START_POLL_MS));
    }
  }
}
