import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import path from "node:path";

import { describeAuthError, parseHarnessAccountCredits } from "@codexhost/harness-adapter";
import type {
  HarnessAdapter,
  HarnessError,
  HarnessOutput,
  HarnessSession,
  InspectHarnessAccountInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";

import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessAccountInspectParamsSchema,
  harnessAccountListParamsSchema,
  harnessAccountSnapshotSchema,
  harnessAdapterAuthStatusSchema,
  harnessSessionImportCandidateSchema,
  type HarnessAuthDiagnostic,
  type HarnessId,
  type HarnessModelCatalog,
  type HarnessSessionImportCandidate,
  harnessPluginIdSchema,
  nativeSessionRefSchema,
  sameHarnessModelRef,
  catalogModelForRef,
} from "@codexhost/shared-contracts";
import { consumeBrokerFrames, writeBrokerFrame } from "./framing.js";
import { brokerRequestOrder, BrokerRequestQueue } from "./request-queue.js";
import {
  HARNESS_BROKER_EXTERNAL_CLIENT_CONFLICT_ERROR_CODE,
  HARNESS_BROKER_MAX_FRAME_BYTES,
  HARNESS_BROKER_MAX_PENDING_REQUESTS,
  HARNESS_BROKER_MAX_RESPONSE_BYTES,
  HARNESS_BROKER_PROTOCOL_VERSION,
  HARNESS_BROKER_RETIRING_ERROR_CODE,
  harnessBrokerHelloSchema,
  harnessBrokerDescriptorSchema,
  harnessBrokerRequestSchema,
  protocolError,
  type HarnessBrokerDescriptorV1,
  type HarnessBrokerError,
  type HarnessBrokerRequest,
} from "./protocol.js";
import {
  adapterReadSnapshotSchema,
  brokerAuthHandleParamsSchema,
  brokerCommandInvocationSchema,
  brokerHostCommandSchema,
  brokerInspectInputSchema,
  brokerNormalizeStoredModelRefSchema,
  brokerNormalizeStoredThinkingOptionIdSchema,
  brokerOpenInputSchema,
  brokerSessionImportListParamsSchema,
  brokerSessionImportResolveParamsSchema,
  brokerSessionImportSourceSchema,
  sessionCommandExecuteParamsSchema,
  sessionExecuteParamsSchema,
  sessionParamsSchema,
  sessionReadCapabilitiesParamsSchema,
  subagentReadSnapshotSchema,
} from "./validation.js";

interface ServerSession {
  id: string;
  generation: number;
  owner: string;
  cwd: string;
  additionalDirectories?: readonly string[];
  environment?: OpenSessionInput["environment"];
  nativeId?: string;
  nativeRef?: HarnessSession["initialState"]["nativeRef"];
  nativeWriterRef?: HarnessSession["nativeWriterRef"];
  writerKey?: string;
  awaitingNativeIdentity: boolean;
  provisionalWriterLease: boolean;
  bootstrapTurnId?: string;
  session: HarnessSession;
  outputTask: Promise<void>;
  forwarderEpoch: number;
  faulted: boolean;
  selection: {
    model?: HarnessSession["initialState"]["effectiveModel"];
    thinkingOptionId?: HarnessSession["initialState"]["effectiveThinkingOptionId"];
    permissionModeId?: HarnessSession["initialState"]["effectivePermissionModeId"];
  };
}

interface ConnectionState {
  id: string;
  socket: Socket;
  authenticated: boolean;
  maxResponseBytes: number;
  inputSequence: number;
  outputSequence: number;
  sessions: Set<string>;
  sessionImportCandidates?: readonly HarnessSessionImportCandidate[];
  queue: BrokerRequestQueue;
  queuedFrames: number;
  closed: boolean;
}

export interface HarnessBrokerServer {
  readonly descriptor: HarnessBrokerDescriptorV1;
  close(): Promise<void>;
}

const accountInspectionInput = harnessAccountInspectParamsSchema.omit({ harnessId: true });
function accountInspectionArgs(params: unknown): [] | [InspectHarnessAccountInput] {
  const { refresh, allowCredentialRefresh, billingSourceId } = accountInspectionInput.parse(params);
  const input: InspectHarnessAccountInput = {};
  if (refresh !== undefined) input.refresh = refresh;
  if (allowCredentialRefresh !== undefined) input.allowCredentialRefresh = allowCredentialRefresh;
  if (billingSourceId) input.billingSourceId = billingSourceId;
  return Object.keys(input).length ? [input] : [];
}

function harnessError(message: string, retryable = true): HarnessError {
  return { code: "unavailable", message, retryable, stage: "harnessBroker" };
}

function brokerAuthError(error: unknown, input: unknown) {
  const params = brokerAuthHandleParamsSchema.safeParse(input);
  const { message, ...value } = describeAuthError(error, { params: params.data });
  const conflict =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE;
  // Older clients strictly validate the error object and ignore the optional response value.
  const failure = protocolError(message);
  if (conflict) failure.code = HARNESS_BROKER_EXTERNAL_CLIENT_CONFLICT_ERROR_CODE;
  return { ok: false as const, error: failure, value };
}

function isAuthenticationTerminal(output: HarnessOutput): boolean {
  return (
    output.kind === "event" &&
    output.event.type === "turn.completed" &&
    output.event.outcome.status === "failed" &&
    output.event.outcome.error.code === "authenticationRequired"
  );
}

function nativeWriterKey(nativeSessionId: string): string {
  return nativeSessionId;
}

async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const metadata = await lstat(directory);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error("Harness broker directory must be a real directory");
  }
  if (process.getuid && metadata.uid !== process.getuid()) {
    throw new Error("Harness broker directory belongs to another user");
  }
  await chmod(directory, 0o700);
  const hardened = await lstat(directory);
  if ((hardened.mode & 0o077) !== 0) {
    throw new Error("Harness broker directory must be owner-only");
  }
}

function processIsAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertNoLiveDescriptor(descriptorPath: string): Promise<void> {
  try {
    const metadata = await lstat(descriptorPath);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error("Harness broker descriptor path must be a regular file");
    }
    if (process.platform !== "win32") {
      if ((metadata.mode & 0o077) !== 0 || (process.getuid && metadata.uid !== process.getuid())) {
        throw new Error("Harness broker descriptor is not owner-only");
      }
    }
    const descriptor = harnessBrokerDescriptorSchema.parse(
      JSON.parse(await readFile(descriptorPath, "utf8")),
    );
    if (processIsAlive(descriptor.ownerPid)) {
      throw new Error("Harness broker descriptor already has a live owner");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function publishDescriptor(
  descriptorPath: string,
  descriptor: HarnessBrokerDescriptorV1,
): Promise<void> {
  const temporary = `${descriptorPath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(descriptor)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, descriptorPath);
  if (process.platform !== "win32") await chmod(descriptorPath, 0o600);
}

async function restoreSelection(
  record: Pick<ServerSession, "selection" | "cwd">,
  adapter: HarnessAdapter,
  session: HarnessSession,
) {
  const initial = session.initialState;
  const selection = { ...record.selection };
  const readCatalog = async () => {
    const live = session.modelCatalog?.();
    if (live) return live;
    const inspection = await adapter.inspect({ cwd: record.cwd });
    return inspection.status === "ready" ? inspection.catalog : undefined;
  };
  let catalog: HarnessModelCatalog | undefined;
  if (
    selection.model &&
    !sameHarnessModelRef(selection.model, initial.effectiveModel) &&
    adapter.normalizeStoredModelRef
  ) {
    try {
      catalog = await readCatalog();
      if (catalog && !catalogModelForRef(catalog, selection.model)) {
        const model = await adapter.normalizeStoredModelRef(selection.model, catalog);
        if (model && catalogModelForRef(catalog, model)) selection.model = model;
      }
    } catch {
      // Let the native Session validate the original Model.
    }
  }
  const switchModel =
    selection.model &&
    !sameHarnessModelRef(initial.effectiveModel, selection.model) &&
    session.capabilities.configuration.selectModel;
  if (selection.model && switchModel) {
    const selected = await session.execute({
      type: "model.select",
      model: selection.model,
    });
    if (!selected.ok) {
      await session.close().catch(() => undefined);
      return selected;
    }
    // An activeModel catalog must be read again after the switch.
    catalog = undefined;
  }
  if (
    selection.thinkingOptionId &&
    (switchModel || selection.thinkingOptionId !== initial.effectiveThinkingOptionId) &&
    session.capabilities.configuration.selectThinkingOption
  ) {
    if (adapter.normalizeStoredThinkingOptionId) {
      try {
        const current = catalog ?? (await readCatalog());
        const model = switchModel ? selection.model : (initial.effectiveModel ?? selection.model);
        const entry = catalogModelForRef(current, model);
        const supported = entry?.supportedThinkingOptionIds;
        if (current && !supported?.includes(selection.thinkingOptionId)) {
          const id = await adapter.normalizeStoredThinkingOptionId(
            selection.thinkingOptionId,
            current,
            model,
          );
          if (
            id &&
            ((!switchModel && id === initial.effectiveThinkingOptionId) ||
              supported?.includes(id) ||
              (entry && !supported && current.thinkingOptionsScope === "activeModel"))
          )
            selection.thinkingOptionId = id;
        }
      } catch {
        // Let the native Session validate the original Thinking option.
      }
    }
    if (switchModel || selection.thinkingOptionId !== initial.effectiveThinkingOptionId) {
      const selected = await session.execute({
        type: "thinking.select",
        thinkingOptionId: selection.thinkingOptionId,
      });
      if (!selected.ok) {
        await session.close().catch(() => undefined);
        return selected;
      }
    }
  }
  if (selection.permissionModeId && session.capabilities.configuration.selectPermissionMode) {
    const selected = await session.execute({
      type: "permissionMode.select",
      permissionModeId: selection.permissionModeId,
    });
    if (!selected.ok) {
      await session.close().catch(() => undefined);
      return selected;
    }
  }
  if (!switchModel && initial.effectiveModel) selection.model = initial.effectiveModel;
  if (!session.capabilities.configuration.selectThinkingOption) {
    if (!switchModel && initial.effectiveThinkingOptionId) {
      selection.thinkingOptionId = initial.effectiveThinkingOptionId;
    } else {
      delete selection.thinkingOptionId;
    }
  } else if (!switchModel && !selection.thinkingOptionId && initial.effectiveThinkingOptionId) {
    selection.thinkingOptionId = initial.effectiveThinkingOptionId;
  }
  return { ok: true as const, value: selection };
}

function sessionMetadata(record: ServerSession, adapter: HarnessAdapter): object {
  const initialState = { ...record.session.initialState };
  if (
    record.selection.model &&
    !sameHarnessModelRef(initialState.effectiveModel, record.selection.model)
  ) {
    delete initialState.resolvedModelLabel;
    delete initialState.effectiveThinkingOptionId;
    delete initialState.availableThinkingOptions;
  }
  if (
    record.selection.thinkingOptionId &&
    initialState.effectiveThinkingOptionId !== record.selection.thinkingOptionId
  ) {
    delete initialState.availableThinkingOptions;
  }
  return {
    sessionId: record.id,
    sessionGeneration: record.generation,
    capabilities: record.session.capabilities,
    readCapabilities: true,
    acceptsSteerConfirmation: true,
    readBackgroundWork: record.session.hasBackgroundWork !== undefined,
    stopBackgroundWork: record.session.stopBackgroundWork !== undefined,
    readAccountCredits: record.session.readAccountCredits !== undefined,
    supportsIndependentSnapshotRead:
      typeof adapter.readSnapshot === "function" &&
      record.session.supportsIndependentSnapshotRead !== false,
    initialState: {
      ...initialState,
      ...(record.nativeRef ? { nativeRef: record.nativeRef } : {}),
      ...(record.selection.model ? { effectiveModel: record.selection.model } : {}),
      ...(record.selection.thinkingOptionId
        ? { effectiveThinkingOptionId: record.selection.thinkingOptionId }
        : {}),
      ...(record.selection.permissionModeId
        ? { effectivePermissionModeId: record.selection.permissionModeId }
        : {}),
    },
    initialUsage: record.session.initialUsage,
    commands: record.session.commands !== undefined,
  };
}

async function socketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection(socketPath);
    const finish = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function prepareUnixSocketPath(socketPath: string): Promise<void> {
  try {
    const metadata = await lstat(socketPath);
    if (metadata.isSymbolicLink() || !metadata.isSocket()) {
      throw new Error("Harness broker socket path must not replace a non-socket entry");
    }
    if (process.getuid && metadata.uid !== process.getuid()) {
      throw new Error("Harness broker socket belongs to another user");
    }
    if (await socketAcceptsConnections(socketPath)) {
      throw new Error("Harness broker socket is already active");
    }
    await rm(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function startHarnessBrokerServer(input: {
  descriptorPath: string;
  socketPath: string;
  adapter: HarnessAdapter;
  generation?: string;
  token?: string;
  /**
   * Retire after this long with no open Session and no request, or right after an
   * inspection reports the Harness unusable. The broker then refuses new requests as
   * retryable, unpublishes itself and calls `onRetire` so its owner can exit.
   */
  idle?: { timeoutMs: number; onRetire(): void };
}): Promise<HarnessBrokerServer> {
  harnessPluginIdSchema.parse(input.adapter.harnessId);
  if (
    process.platform !== "win32" &&
    path.dirname(input.descriptorPath) !== path.dirname(input.socketPath)
  ) {
    throw new Error("Harness broker descriptor and socket must share one private directory");
  }
  if (process.platform === "darwin" && Buffer.byteLength(input.socketPath) > 103) {
    throw new Error("Harness broker Unix socket path is too long for macOS");
  }
  await privateDirectory(path.dirname(input.descriptorPath));
  await assertNoLiveDescriptor(input.descriptorPath);
  if (process.platform !== "win32") await prepareUnixSocketPath(input.socketPath);

  const generation = input.generation ?? randomUUID();
  const token = input.token ?? randomBytes(32).toString("hex");
  const descriptor: HarnessBrokerDescriptorV1 = {
    schemaVersion: 1,
    protocolVersion: HARNESS_BROKER_PROTOCOL_VERSION,
    harnessId: input.adapter.harnessId,
    generation,
    ownerPid: process.pid,
    socketPath: input.socketPath,
    token,
  };
  const sessions = new Map<string, ServerSession>();
  const activeAuthLogins = new Map<string, { connectionId: string; harnessId: HarnessId }>();
  const nativeWriters = new Map<string, string>();
  let provisionalNativeWriter: string | undefined;
  // Wait for an in-flight create to report its write identity rather than returning a
  // spurious busy error. Only legacy Sessions without an identity retain the global guard.
  let openingCreate: Promise<undefined> | undefined;
  const connections = new Set<ConnectionState>();
  let closed = false;
  let retiring = false;
  let retireWhenIdle = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const busy = (): boolean =>
    sessions.size > 0 ||
    activeAuthLogins.size > 0 ||
    openingCreate !== undefined ||
    [...connections].some((connection) => connection.queuedFrames > 0);
  const retire = (): void => {
    if (retiring || closed || !input.idle) return;
    retiring = true;
    clearTimeout(idleTimer);
    // Unpublish first so new clients start a replacement instead of reconnecting here.
    server.close();
    void rm(input.descriptorPath, { force: true }).finally(() => input.idle?.onRetire());
  };
  // Re-arm after every frame and Session change. Never retires while any Session is
  // open or any request is queued, so a refused request was never processed.
  const scheduleIdle = (): void => {
    clearTimeout(idleTimer);
    if (!input.idle || retiring || closed || busy()) return;
    idleTimer = setTimeout(
      () => {
        if (!busy()) retire();
      },
      retireWhenIdle ? 0 : input.idle.timeoutMs,
    );
    idleTimer.unref?.();
  };

  const server: Server = net.createServer((socket) => {
    const state: ConnectionState = {
      id: randomUUID(),
      socket,
      authenticated: false,
      maxResponseBytes: HARNESS_BROKER_MAX_FRAME_BYTES,
      inputSequence: 0,
      outputSequence: 0,
      sessions: new Set(),
      queue: new BrokerRequestQueue(),
      queuedFrames: 0,
      closed: false,
    };
    connections.add(state);
    socket.on("error", () => {
      state.closed = true;
      socket.destroy();
    });

    const send = async (frame: object): Promise<void> => {
      const writing = writeBrokerFrame(
        socket,
        {
          version: HARNESS_BROKER_PROTOCOL_VERSION,
          generation,
          sequence: state.outputSequence + 1,
          ...frame,
        },
        state.maxResponseBytes,
      );
      state.outputSequence += 1;
      await writing;
    };
    const respond = async (
      request: HarnessBrokerRequest,
      result:
        | { ok: true; value: unknown }
        | { ok: false; error: HarnessBrokerError; value?: HarnessAuthDiagnostic },
    ): Promise<void> => {
      await send({ kind: "response", id: request.id, ...result });
    };

    const releaseProvisionalWriter = (record: ServerSession): void => {
      if (record.provisionalWriterLease && provisionalNativeWriter === record.id) {
        provisionalNativeWriter = undefined;
      }
      record.provisionalWriterLease = false;
      record.awaitingNativeIdentity = false;
    };

    const forwardOutputs = async (
      record: ServerSession,
      nativeSession: HarnessSession,
      sessionGeneration: number,
      forwarderEpoch: number,
    ): Promise<void> => {
      const isCurrent = (): boolean =>
        sessions.get(record.id) === record &&
        record.session === nativeSession &&
        record.generation === sessionGeneration &&
        record.forwarderEpoch === forwarderEpoch;
      try {
        for await (const output of nativeSession.outputs) {
          if (!isCurrent()) break;
          if (output.kind === "event" && output.event.type === "session.state.changed") {
            const state = output.event.state;
            const observedNativeId = state.nativeRef?.nativeSessionId;
            const expectedRef = record.nativeWriterRef ?? record.nativeRef;
            if (
              state.nativeRef &&
              (state.nativeRef.harnessId !== input.adapter.harnessId ||
                (expectedRef &&
                  (expectedRef.harnessId !== state.nativeRef.harnessId ||
                    expectedRef.nativeSessionId !== state.nativeRef.nativeSessionId ||
                    expectedRef.formatVersion !== state.nativeRef.formatVersion)))
            ) {
              record.faulted = true;
              releaseProvisionalWriter(record);
              await send({
                kind: "output",
                sessionId: record.id,
                sessionGeneration,
                output: {
                  kind: "event",
                  event: {
                    type: "session.faulted",
                    error: {
                      code: "protocolError",
                      message: "Native Harness Session identity changed after open",
                      retryable: false,
                      stage: "harnessBroker.identity",
                    },
                  },
                },
              });
              await nativeSession.close().catch(() => undefined);
              break;
            }
            if (observedNativeId && !record.writerKey) {
              const writerKey = nativeWriterKey(observedNativeId);
              const owner = nativeWriters.get(writerKey);
              if (owner && owner !== record.id) {
                record.faulted = true;
                releaseProvisionalWriter(record);
                await send({
                  kind: "output",
                  sessionId: record.id,
                  sessionGeneration,
                  output: {
                    kind: "event",
                    event: {
                      type: "session.faulted",
                      error: {
                        code: "sessionBusy",
                        message: "Native Harness Session already has an active writer",
                        retryable: true,
                        stage: "harnessBroker.identity",
                      },
                    },
                  },
                });
                await nativeSession.close().catch(() => undefined);
                break;
              }
              nativeWriters.set(writerKey, record.id);
              record.nativeId = observedNativeId;
              record.nativeRef = state.nativeRef;
              record.writerKey = writerKey;
              releaseProvisionalWriter(record);
            }
            if (state.nativeRef) {
              record.nativeId = state.nativeRef.nativeSessionId;
              record.nativeRef = state.nativeRef;
              releaseProvisionalWriter(record);
            }
            const switched =
              state.effectiveModel &&
              !sameHarnessModelRef(state.effectiveModel, record.selection.model);
            if (state.effectiveModel) record.selection.model = state.effectiveModel;
            if (state.effectiveThinkingOptionId) {
              record.selection.thinkingOptionId = state.effectiveThinkingOptionId;
            } else if (switched || state.availableThinkingOptions !== undefined) {
              delete record.selection.thinkingOptionId;
            }
            if (state.effectivePermissionModeId) {
              record.selection.permissionModeId = state.effectivePermissionModeId;
            }
          }
          const authenticationTerminal = isAuthenticationTerminal(output);
          if (output.kind === "event" && output.event.type === "session.faulted") {
            record.faulted = true;
            releaseProvisionalWriter(record);
          }
          if (authenticationTerminal) {
            record.faulted = true;
            releaseProvisionalWriter(record);
          }
          await send({
            kind: "output",
            sessionId: record.id,
            sessionGeneration,
            output,
          });
          if (authenticationTerminal) {
            await nativeSession.close().catch(() => undefined);
            break;
          }
        }
      } catch {
        if (isCurrent()) {
          record.faulted = true;
          releaseProvisionalWriter(record);
        }
      }
    };

    const closeRecord = async (record: ServerSession): Promise<void> => {
      if (sessions.get(record.id) !== record) return;
      sessions.delete(record.id);
      scheduleIdle();
      state.sessions.delete(record.id);
      record.forwarderEpoch += 1;
      const nativeSession = record.session;
      const outputTask = record.outputTask;
      await nativeSession.close().catch(() => undefined);
      await outputTask.catch(() => undefined);
      if (record.writerKey && nativeWriters.get(record.writerKey) === record.id) {
        nativeWriters.delete(record.writerKey);
      }
      releaseProvisionalWriter(record);
    };

    const requireSession = (params: unknown): ServerSession => {
      const candidate = params as { sessionId?: unknown; sessionGeneration?: unknown };
      const parsed = sessionParamsSchema.parse({
        sessionId: candidate.sessionId,
        sessionGeneration: candidate.sessionGeneration,
      });
      const record = sessions.get(parsed.sessionId);
      if (!record || record.owner !== state.id)
        throw new Error("Harness broker Session is unavailable");
      if (record.generation !== parsed.sessionGeneration) {
        throw new Error("Harness broker Session generation is stale");
      }
      return record;
    };

    const handleRequest = async (request: HarnessBrokerRequest): Promise<unknown> => {
      if (closed || state.closed) throw new Error("Harness broker connection is closed");
      if (request.method === "adapter.open") retireWhenIdle = false;
      if (request.method === "adapter.credits") {
        const { refresh } = harnessAccountListParamsSchema.parse(request.params);
        const value =
          refresh && input.adapter.refreshCredits
            ? await input.adapter.refreshCredits()
            : input.adapter.credits?.();
        const credits = parseHarnessAccountCredits(value);
        if (value != null && !credits) throw new Error("Invalid account credits snapshot");
        return credits;
      }
      if (request.method === "adapter.inspectAccount") {
        const args = accountInspectionArgs(request.params);
        const account = await input.adapter.inspectAccount?.(...args);
        return harnessAccountSnapshotSchema.nullable().parse(account ?? null);
      }
      if (request.method === "adapter.inspectAccounts") {
        const args = accountInspectionArgs(request.params);
        const raw = input.adapter.inspectAccounts
          ? await input.adapter.inspectAccounts(...args)
          : [await input.adapter.inspectAccount?.(...args)].filter((entry) => entry != null);
        return raw
          .map((entry) => harnessAccountSnapshotSchema.safeParse(entry))
          .filter((parsed) => parsed.success)
          .map((parsed) => parsed.data);
      }
      if (request.method === "adapter.auth.preflightMutation") {
        const auth = input.adapter.auth;
        if (!auth) {
          throw new Error("Harness authentication is unavailable on this broker");
        }
        const params = brokerAuthHandleParamsSchema.parse(request.params);
        if (params.harnessId !== input.adapter.harnessId) {
          throw new Error("Harness authentication request belongs to another Harness");
        }
        retireWhenIdle = false;
        const preflight = await auth.preflightMutation?.(params);
        scheduleIdle();
        return preflight && typeof preflight.mutatesLiveCredential === "boolean"
          ? { mutatesLiveCredential: preflight.mutatesLiveCredential }
          : null;
      }
      if (request.method === "adapter.auth.handle") {
        const auth = input.adapter.auth;
        if (!auth) {
          throw new Error("Harness authentication is unavailable on this broker");
        }
        const params = brokerAuthHandleParamsSchema.parse(request.params);
        if (params.harnessId !== input.adapter.harnessId) {
          throw new Error("Harness authentication request belongs to another Harness");
        }
        retireWhenIdle = false;
        const status = harnessAdapterAuthStatusSchema.parse(await auth.handle(params));
        const activeLogin = status.activeLogin;
        if (activeLogin && (activeLogin.state === "starting" || activeLogin.state === "waiting")) {
          const existingOwner = activeAuthLogins.get(activeLogin.loginId);
          const shouldOwn = params.action === "loginStart" || existingOwner === undefined;
          if (closed || (state.closed && (shouldOwn || existingOwner?.connectionId === state.id))) {
            activeAuthLogins.delete(activeLogin.loginId);
            void auth
              .handle({
                harnessId: params.harnessId,
                action: "loginCancel",
                loginId: activeLogin.loginId,
              })
              .catch(() => undefined);
          } else if (!state.closed && shouldOwn) {
            activeAuthLogins.set(activeLogin.loginId, {
              connectionId: state.id,
              harnessId: params.harnessId,
            });
          }
        } else {
          if (activeLogin) {
            activeAuthLogins.delete(activeLogin.loginId);
          }
          if (
            params.action === "loginCancel" ||
            params.action === "loginStatus" ||
            params.action === "loginSubmit"
          ) {
            activeAuthLogins.delete(params.loginId);
          }
        }
        scheduleIdle();
        return status;
      }
      if (request.method === "adapter.inspect") {
        const parsed = brokerInspectInputSchema.parse(request.params);
        const inspection = await input.adapter.inspect({
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          ...(parsed.refresh !== undefined ? { refresh: parsed.refresh } : {}),
          ...(parsed.purpose !== undefined ? { purpose: parsed.purpose } : {}),
          ...(parsed.credentialAccess !== undefined
            ? { credentialAccess: parsed.credentialAccess }
            : {}),
        });
        // An unusable Harness gains nothing from a resident broker; exit once idle.
        retireWhenIdle = inspection.status !== "ready";
        return inspection;
      }
      if (request.method === "adapter.normalizeStoredThinkingOptionId") {
        const { id, catalog, model } = brokerNormalizeStoredThinkingOptionIdSchema.parse(
          request.params,
        );
        return (await input.adapter.normalizeStoredThinkingOptionId?.(id, catalog, model)) ?? null;
      }
      if (request.method === "adapter.normalizeStoredModelRef") {
        const { ref, catalog } = brokerNormalizeStoredModelRefSchema.parse(request.params);
        return (await input.adapter.normalizeStoredModelRef?.(ref, catalog)) ?? null;
      }
      if (request.method === "adapter.sessionImport.list") {
        const { limit, offset } = brokerSessionImportListParamsSchema.parse(request.params);
        const capability = input.adapter.sessionImport;
        if (!capability?.resolveCandidate) {
          return {
            ok: false,
            error: {
              code: "unsupported",
              message: "Harness Session import is unavailable",
              retryable: false,
            },
          };
        }
        if (offset === 0) {
          delete state.sessionImportCandidates;
          const result = await capability.listCandidates();
          if (!result.ok) return result;
          state.sessionImportCandidates = result.value.map((candidate) =>
            harnessSessionImportCandidateSchema.parse(candidate),
          );
        }
        const candidates = state.sessionImportCandidates;
        if (!candidates) {
          return {
            ok: false,
            error: {
              code: "invalidState",
              message: "Session import snapshot is unavailable; refresh the list",
              retryable: true,
            },
          };
        }
        const page = candidates.slice(offset, offset + limit);
        const total = candidates.length;
        if (offset + page.length >= total) delete state.sessionImportCandidates;
        return { ok: true, value: { candidates: page, total } };
      }
      if (request.method === "adapter.sessionImport.resolve") {
        const { nativeSessionId } = brokerSessionImportResolveParamsSchema.parse(request.params);
        const capability = input.adapter.sessionImport;
        if (!capability?.resolveCandidate) {
          return {
            ok: false,
            error: {
              code: "unsupported",
              message: "Harness Session import is unavailable",
              retryable: false,
            },
          };
        }
        const result = await capability.resolveCandidate(nativeSessionId);
        if (!result.ok) return result;
        const source = brokerSessionImportSourceSchema.safeParse(result.value);
        if (
          !source.success ||
          source.data.nativeRef.harnessId !== input.adapter.harnessId ||
          source.data.candidate.nativeSessionId !== nativeSessionId
        ) {
          return {
            ok: false,
            error: protocolError("Session import source identity does not match"),
          };
        }
        return { ok: true, value: source.data };
      }
      if (request.method === "adapter.readSnapshot") {
        const readSnapshot = input.adapter.readSnapshot;
        if (!readSnapshot) {
          return {
            ok: false,
            error: {
              code: "unsupported",
              message: "Harness cold history read is unavailable",
              retryable: false,
            },
          };
        }
        const params = adapterReadSnapshotSchema.parse(request.params);
        if (params.nativeRef.harnessId !== input.adapter.harnessId) {
          return {
            ok: false,
            error: protocolError("Native Session belongs to another Harness"),
          };
        }
        return readSnapshot.call(input.adapter, {
          nativeRef: params.nativeRef,
          cwd: params.cwd,
          ...(params.environment ? { environment: params.environment } : {}),
        });
      }
      if (request.method === "adapter.subagent.readSnapshot") {
        const subagents = input.adapter.subagents;
        if (!subagents)
          return { ok: false, error: harnessError("Harness subagents are unavailable", false) };
        const params = subagentReadSnapshotSchema.parse(request.params);
        if (params.parent.harnessId !== input.adapter.harnessId)
          return { ok: false, error: protocolError("Subagent parent belongs to another Harness") };
        return subagents.readSnapshot(params);
      }
      if (request.method === "adapter.open") {
        while (openingCreate) await openingCreate;
        if (closed || state.closed) throw new Error("Harness broker connection is closed");
        const parsed = brokerOpenInputSchema.parse(request.params);
        const recovery = parsed.kind === "resume" && parsed.restoreSelection ? parsed : undefined;
        const openInput = (
          recovery
            ? {
                kind: "resume",
                nativeRef: recovery.nativeRef,
                cwd: recovery.cwd,
                ...(recovery.additionalDirectories?.length
                  ? { additionalDirectories: recovery.additionalDirectories }
                  : {}),
                ...(recovery.environment ? { environment: recovery.environment } : {}),
              }
            : parsed
        ) as OpenSessionInput;
        const sourceRef =
          openInput.kind === "create"
            ? undefined
            : openInput.kind === "resume"
              ? openInput.nativeRef
              : openInput.sourceRef;
        const sourceNativeId = sourceRef?.nativeSessionId;
        if (sourceRef && sourceRef.harnessId !== input.adapter.harnessId)
          return { ok: false, error: protocolError("Native Session belongs to another Harness") };
        // Fork reads the source; only its derived Session claims a new writer below.
        // Do not reserve or release the source's existing write identity for a Fork.
        const sourceKey =
          sourceNativeId && openInput.kind !== "fork" ? nativeWriterKey(sourceNativeId) : undefined;
        if (sourceKey && nativeWriters.has(sourceKey)) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Native Harness Session already has an active writer",
              retryable: true,
              stage: "harnessBroker.open",
            },
          };
        }
        if (provisionalNativeWriter) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Native Harness Session identity claim is already pending",
              retryable: true,
              stage: "harnessBroker.open",
            },
          };
        }
        const openReservation = randomUUID();
        if (sourceKey) nativeWriters.set(sourceKey, openReservation);
        const provisionalReservation = openInput.kind === "create" ? openReservation : undefined;
        if (provisionalReservation) provisionalNativeWriter = provisionalReservation;
        const releaseOpenReservations = (): void => {
          if (sourceKey && nativeWriters.get(sourceKey) === openReservation) {
            nativeWriters.delete(sourceKey);
          }
          if (provisionalReservation && provisionalNativeWriter === provisionalReservation) {
            provisionalNativeWriter = undefined;
          }
        };
        const createSettled =
          openInput.kind === "create" ? Promise.withResolvers<undefined>() : undefined;
        if (createSettled) openingCreate = createSettled.promise;
        try {
          const opened = await input.adapter.open(openInput).catch((error: unknown) => {
            releaseOpenReservations();
            throw error;
          });
          if (!opened.ok) {
            releaseOpenReservations();
            return opened;
          }
          if (closed || state.closed) {
            releaseOpenReservations();
            await opened.value.close().catch(() => undefined);
            return { ok: false, error: harnessError("Harness broker connection closed") };
          }
          const openedRef = opened.value.initialState.nativeRef;
          if (openedRef && openedRef.harnessId !== input.adapter.harnessId) {
            releaseOpenReservations();
            await opened.value.close().catch(() => undefined);
            return {
              ok: false,
              error: protocolError("Adapter opened a Session for another Harness"),
            };
          }
          if (
            sourceRef &&
            (!openedRef ||
              openedRef.harnessId !== sourceRef.harnessId ||
              openedRef.formatVersion !== sourceRef.formatVersion ||
              (openInput.kind === "resume" &&
                openedRef.nativeSessionId !== sourceRef.nativeSessionId))
          ) {
            releaseOpenReservations();
            await opened.value.close().catch(() => undefined);
            return {
              ok: false,
              error: {
                code: "protocolError",
                message: "Native Harness Session identity did not match the requested open",
                retryable: false,
                stage: "harnessBroker.open",
              },
            };
          }
          const parsedWriterRef = nativeSessionRefSchema.safeParse(
            opened.value.nativeWriterRef ?? openedRef,
          );
          const writerRef = parsedWriterRef.success ? parsedWriterRef.data : undefined;
          if (
            (opened.value.nativeWriterRef && !writerRef) ||
            (writerRef &&
              (writerRef.harnessId !== input.adapter.harnessId ||
                (openedRef &&
                  (writerRef.nativeSessionId !== openedRef.nativeSessionId ||
                    writerRef.formatVersion !== openedRef.formatVersion))))
          ) {
            releaseOpenReservations();
            await opened.value.close().catch(() => undefined);
            return {
              ok: false,
              error: protocolError("Adapter write identity did not match the opened Session"),
            };
          }
          const nativeId = openedRef?.nativeSessionId;
          const nativeKey = writerRef ? nativeWriterKey(writerRef.nativeSessionId) : undefined;
          const nativeOwner = nativeKey ? nativeWriters.get(nativeKey) : undefined;
          if (nativeOwner && nativeOwner !== openReservation) {
            releaseOpenReservations();
            await opened.value.close().catch(() => undefined);
            return {
              ok: false,
              error: {
                code: "sessionBusy",
                message: "Native Harness Session already has an active writer",
                retryable: true,
                stage: "harnessBroker.open",
              },
            };
          }
          const delayedCreateIdentity = openInput.kind === "create" && !nativeKey;
          const additionalDirectories = openInput.additionalDirectories;
          const record: ServerSession = {
            id: openReservation,
            generation: 1,
            owner: state.id,
            cwd: openInput.cwd,
            ...(additionalDirectories?.length ? { additionalDirectories } : {}),
            ...(openInput.environment ? { environment: openInput.environment } : {}),
            ...(nativeId ? { nativeId } : {}),
            ...(opened.value.initialState.nativeRef
              ? { nativeRef: opened.value.initialState.nativeRef }
              : {}),
            ...(nativeKey ? { writerKey: nativeKey, nativeWriterRef: writerRef } : {}),
            awaitingNativeIdentity: delayedCreateIdentity,
            provisionalWriterLease: delayedCreateIdentity,
            session: opened.value,
            outputTask: Promise.resolve(),
            forwarderEpoch: 1,
            faulted: false,
            selection: {
              ...(opened.value.initialState.effectiveModel
                ? { model: opened.value.initialState.effectiveModel }
                : {}),
              ...(opened.value.initialState.effectiveThinkingOptionId
                ? { thinkingOptionId: opened.value.initialState.effectiveThinkingOptionId }
                : {}),
              ...(opened.value.initialState.effectivePermissionModeId
                ? { permissionModeId: opened.value.initialState.effectivePermissionModeId }
                : {}),
            },
          };
          if (recovery) {
            const restored = await restoreSelection(
              {
                cwd: recovery.cwd,
                selection: {
                  model: recovery.model,
                  thinkingOptionId: recovery.thinkingOptionId,
                  permissionModeId: recovery.permissionModeId,
                },
              },
              input.adapter,
              opened.value,
            ).catch(async (error: unknown) => {
              releaseOpenReservations();
              await opened.value.close().catch(() => undefined);
              throw error;
            });
            if (!restored.ok || closed || state.closed) {
              releaseOpenReservations();
              if (!restored.ok) return restored;
              await opened.value.close().catch(() => undefined);
              return { ok: false, error: harnessError("Harness broker connection closed") };
            }
            record.selection = restored.value;
          }
          sessions.set(record.id, record);
          state.sessions.add(record.id);
          if (nativeKey) nativeWriters.set(nativeKey, record.id);
          if (sourceKey && sourceKey !== nativeKey && nativeWriters.get(sourceKey) === record.id) {
            nativeWriters.delete(sourceKey);
          }
          if (
            !record.provisionalWriterLease &&
            provisionalNativeWriter === provisionalReservation
          ) {
            provisionalNativeWriter = undefined;
          }
          record.outputTask = forwardOutputs(
            record,
            opened.value,
            record.generation,
            record.forwarderEpoch,
          );
          return { ok: true, value: sessionMetadata(record, input.adapter) };
        } finally {
          if (createSettled) {
            openingCreate = undefined;
            createSettled.resolve(undefined);
          }
        }
      }
      if (request.method === "session.execute") {
        const parsed = sessionExecuteParamsSchema.parse(request.params);
        const record = requireSession(parsed);
        const command = brokerHostCommandSchema.parse(parsed.command);
        if (record.awaitingNativeIdentity && !record.writerKey) {
          const isBootstrapTurn =
            command.type === "turn.start" &&
            record.provisionalWriterLease &&
            record.bootstrapTurnId === undefined;
          const isBootstrapTurnContinuation =
            record.bootstrapTurnId !== undefined &&
            ((command.type === "turn.cancel" && command.turnId === record.bootstrapTurnId) ||
              command.type === "interaction.respond");
          if (!isBootstrapTurn && !isBootstrapTurnContinuation) {
            return {
              ok: false,
              error: {
                code: "sessionBusy",
                message: "Native Harness Session identity has not been claimed yet",
                retryable: true,
                stage: "harnessBroker.identity",
              },
            };
          }
          if (command.type === "turn.start") record.bootstrapTurnId = command.turnId;
        }
        let result;
        if (command.type === "turn.start") result = await record.session.execute(command);
        else if (command.type === "turn.steer") result = await record.session.execute(command);
        else if (command.type === "turn.cancel") result = await record.session.execute(command);
        else if (command.type === "interaction.respond") {
          result = await record.session.execute({
            type: command.type,
            interactionId: command.interactionId,
            response:
              command.response.type === "question"
                ? {
                    type: "question",
                    answers: command.response.answers,
                    ...(command.response.cancelled !== undefined
                      ? { cancelled: command.response.cancelled }
                      : {}),
                  }
                : command.response,
          });
        } else if (command.type === "model.select") result = await record.session.execute(command);
        else if (command.type === "thinking.select") result = await record.session.execute(command);
        else result = await record.session.execute(command);
        if (
          !result.ok &&
          command.type === "turn.start" &&
          record.awaitingNativeIdentity &&
          record.bootstrapTurnId === command.turnId
        ) {
          delete record.bootstrapTurnId;
        }
        if (result.ok) {
          // Model and Thinking are confirmed by native state only. A successful no-op
          // may carry an alias and emit no state change.
          if (command.type === "permissionMode.select")
            record.selection.permissionModeId = command.permissionModeId;
        }
        return result;
      }
      if (request.method === "session.readCapabilities") {
        const params = sessionReadCapabilitiesParamsSchema.parse(request.params);
        const { session } = requireSession(params);
        return session.readCapabilities
          ? session.readCapabilities(
              params.requireConfirmation ? { requireConfirmation: true } : undefined,
            )
          : session.capabilities;
      }
      if (request.method === "session.readBackgroundWork") {
        return requireSession(request.params).session.hasBackgroundWork?.() ?? false;
      }
      if (request.method === "session.stopBackgroundWork") {
        const record = requireSession(request.params);
        return record.session.stopBackgroundWork
          ? record.session.stopBackgroundWork()
          : {
              ok: false,
              error: {
                code: "unsupported",
                message: "Harness Session does not support stopping background work",
                retryable: false,
                stage: "harnessBroker",
              },
            };
      }
      if (request.method === "session.readAccountCredits") {
        return parseHarnessAccountCredits(
          await requireSession(request.params).session.readAccountCredits?.(),
        );
      }
      if (request.method === "session.readSnapshot") {
        return requireSession(request.params).session.readSnapshot();
      }
      if (request.method === "session.refreshUsage") {
        const record = requireSession(request.params);
        const refreshUsage = (
          record.session as HarnessSession & { refreshUsage?: () => Promise<void> }
        ).refreshUsage;
        if (refreshUsage) await refreshUsage.call(record.session);
        return null;
      }
      if (request.method === "session.commands.list") {
        const commands = requireSession(request.params).session.commands;
        return commands
          ? commands.list()
          : { ok: false, error: harnessError("Commands unavailable", false) };
      }
      if (request.method === "session.commands.execute") {
        const parsed = sessionCommandExecuteParamsSchema.parse(request.params);
        const commands = requireSession(parsed).session.commands;
        const command = brokerCommandInvocationSchema.parse(parsed.command);
        return commands
          ? commands.execute({
              turnId: command.turnId,
              commandId: command.commandId,
              ...(command.arguments ? { arguments: command.arguments } : {}),
              composerSuggestions: command.composerSuggestions,
            })
          : { ok: false, error: harnessError("Commands unavailable", false) };
      }
      if (request.method === "session.reopen") {
        const record = requireSession(request.params);
        if (!record.faulted) {
          return { ok: true, value: sessionMetadata(record, input.adapter) };
        }
        if (!record.nativeRef) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Faulted Harness Session has no authoritative native identity",
              retryable: false,
              stage: "harnessBroker.reopen",
            },
          };
        }
        const nativeRef = record.nativeRef;
        const oldSession = record.session;
        const oldOutputTask = record.outputTask;
        record.forwarderEpoch += 1;
        await oldSession.close().catch(() => undefined);
        await oldOutputTask.catch(() => undefined);
        const reopened = await input.adapter.open({
          kind: "resume",
          cwd: record.cwd,
          ...(record.additionalDirectories?.length
            ? { additionalDirectories: record.additionalDirectories }
            : {}),
          nativeRef,
          ...(record.environment ? { environment: record.environment } : {}),
        });
        if (!reopened.ok) return reopened;
        const reopenedRef = reopened.value.initialState.nativeRef;
        if (
          !reopenedRef ||
          reopenedRef.harnessId !== nativeRef.harnessId ||
          reopenedRef.nativeSessionId !== nativeRef.nativeSessionId ||
          reopenedRef.formatVersion !== nativeRef.formatVersion
        ) {
          await reopened.value.close().catch(() => undefined);
          return {
            ok: false,
            error: {
              code: "protocolError",
              message: "Aqua Harness broker reopen changed the native Session identity",
              retryable: false,
              stage: "harnessBroker.reopen",
            },
          };
        }
        const restored = await restoreSelection(record, input.adapter, reopened.value);
        if (!restored.ok) return restored;
        record.selection = restored.value;
        record.session = reopened.value;
        record.generation += 1;
        record.faulted = false;
        record.outputTask = forwardOutputs(
          record,
          reopened.value,
          record.generation,
          record.forwarderEpoch,
        );
        return { ok: true, value: sessionMetadata(record, input.adapter) };
      }
      const record = requireSession(request.params);
      await closeRecord(record);
      return null;
    };

    const dispatch = async (request: HarnessBrokerRequest): Promise<void> => {
      if (state.closed) return;
      if (retiring) {
        await respond(request, {
          ok: false,
          error: {
            code: HARNESS_BROKER_RETIRING_ERROR_CODE,
            message: "Harness broker is exiting; retry on a new broker",
            retryable: true,
          },
        });
        return;
      }
      try {
        await respond(request, { ok: true, value: await handleRequest(request) });
      } catch (error) {
        await respond(request, {
          ok: false,
          error: protocolError(error instanceof Error ? error.message : String(error)),
        });
      }
    };
    consumeBrokerFrames(
      socket,
      (raw) => {
        state.queuedFrames += 1;
        clearTimeout(idleTimer);
        if (state.queuedFrames > HARNESS_BROKER_MAX_PENDING_REQUESTS) {
          state.closed = true;
          socket.destroy();
          return;
        }
        const release = (): void => {
          state.queuedFrames -= 1;
          scheduleIdle();
        };
        if (!state.authenticated) {
          void state.queue
            .run("serial", async () => {
              const hello = harnessBrokerHelloSchema.safeParse(raw);
              if (
                !hello.success ||
                hello.data.generation !== generation ||
                hello.data.token !== token
              ) {
                socket.destroy();
                return;
              }
              state.maxResponseBytes = Math.min(
                hello.data.maxResponseBytes ?? HARNESS_BROKER_MAX_FRAME_BYTES,
                HARNESS_BROKER_MAX_RESPONSE_BYTES,
              );
              state.authenticated = true;
              state.inputSequence = 1;
              await send({
                kind: "response",
                id: randomUUID(),
                ok: true,
                value: {
                  ready: true,
                  supportsRestoreSelection: true,
                  supportsAdditionalDirectories: true,
                  supportsCreatePrewarm: true,
                },
              });
            })
            .finally(release)
            .catch(() => {
              socket.destroy();
            });
          return;
        }
        const parsed = harnessBrokerRequestSchema.safeParse(raw);
        if (
          !parsed.success ||
          parsed.data.generation !== generation ||
          parsed.data.sequence !== state.inputSequence + 1
        ) {
          socket.destroy();
          return;
        }
        state.inputSequence = parsed.data.sequence;
        if (
          parsed.data.method === "adapter.auth.handle" ||
          parsed.data.method === "adapter.auth.preflightMutation"
        ) {
          // Run interactive auth RPCs off state.queue so they never block sessions or loginCancel.
          void (async () => {
            try {
              await respond(parsed.data, { ok: true, value: await handleRequest(parsed.data) });
            } catch (error) {
              await respond(parsed.data, brokerAuthError(error, parsed.data.params));
            } finally {
              release();
            }
          })().catch(() => {
            socket.destroy();
          });
          return;
        }
        void state.queue
          .run(brokerRequestOrder(parsed.data.method, parsed.data.params), () =>
            dispatch(parsed.data),
          )
          .finally(release)
          .catch(() => {
            socket.destroy();
          });
      },
      () => socket.destroy(),
    );

    socket.once("close", () => {
      state.closed = true;
      connections.delete(state);
      for (const sessionId of [...state.sessions]) {
        const record = sessions.get(sessionId);
        if (record) void closeRecord(record);
      }
      for (const [loginId, entry] of [...activeAuthLogins]) {
        if (entry.connectionId !== state.id) continue;
        activeAuthLogins.delete(loginId);
        if (input.adapter.auth) {
          void input.adapter.auth
            .handle({ harnessId: entry.harnessId, action: "loginCancel", loginId })
            .catch(() => undefined);
        }
      }
      scheduleIdle();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  try {
    if (process.platform !== "win32") await chmod(input.socketPath, 0o600);
    await publishDescriptor(input.descriptorPath, descriptor);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") await rm(input.socketPath, { force: true });
    throw error;
  }
  scheduleIdle();

  return {
    descriptor,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearTimeout(idleTimer);
      for (const connection of connections) connection.socket.destroy();
      for (const record of sessions.values()) record.forwarderEpoch += 1;
      await Promise.all(
        [...sessions.values()].map((record) => record.session.close().catch(() => undefined)),
      );
      await Promise.all(
        [...sessions.values()].map((record) => record.outputTask.catch(() => undefined)),
      );
      const pendingAuthLogins = [...activeAuthLogins.entries()];
      activeAuthLogins.clear();
      if (input.adapter.auth && pendingAuthLogins.length > 0) {
        await Promise.all(
          pendingAuthLogins.map(([loginId, entry]) =>
            input.adapter
              .auth!.handle({ harnessId: entry.harnessId, action: "loginCancel", loginId })
              .catch(() => undefined),
          ),
        );
      }
      await Promise.resolve(input.adapter.auth?.dispose?.()).catch(() => undefined);
      await input.adapter.close().catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") await rm(input.socketPath, { force: true });
      await rm(input.descriptorPath, { force: true });
    },
  };
}
