import { retainRendererHostResponses } from "./renderer-host-response-ownership.js";
import { isolateRendererPrewarmConsumption } from "./renderer-prewarm-consumption.js";
import type { RendererDraftRole } from "./renderer-draft-role.js";

export interface DraftPrewarmPolicyTarget {
  [key: string]: unknown;
  addEventListener?: (type: string, listener: (event: Event) => void) => void;
  dispatchEvent?: (event: Event) => boolean;
  removeEventListener?: (type: string, listener: (event: Event) => void) => void;
}

export interface RendererHostRequestBridge {
  addRequestLifecycleListener?(listener: (event: unknown) => void): () => void;
  sendRequest(method: string, parameters: unknown, options?: unknown): unknown;
  prewarmThreadStart(parameters: unknown, options?: unknown): unknown;
  enqueueRequest(
    method: string,
    parameters: unknown,
    options?: unknown,
    dispatch?: (request: Record<string, unknown>) => void,
  ): unknown;
  onResult(id: unknown, result: unknown, metrics?: unknown): void;
  onError(id: unknown, error: unknown, metrics?: unknown): void;
}

export interface RendererHostRequestManager {
  onNotification(method: string, parameters: unknown): void;
  onRequest(request: Record<string, unknown>): void;
  dispatchAppServerResponse(method: string, response: Record<string, unknown>): unknown;
}

export interface RendererPrewarmedThreadManager {
  discardAllPrewarmedThreads(): void;
}

export function createDraftPrewarmPolicyBridge(
  manager: RendererHostRequestManager,
  bridge: RendererHostRequestBridge,
  hostId: string,
  target: DraftPrewarmPolicyTarget,
  prewarmedThreadManager: RendererPrewarmedThreadManager,
  isCurrentManager?: () => boolean,
  retainResponses: typeof retainRendererHostResponses = retainRendererHostResponses,
  isolateConsumption: typeof isolateRendererPrewarmConsumption = isolateRendererPrewarmConsumption,
  sendControlRequest?: (method: string, parameters: unknown) => unknown,
) {
  let disposed = false;
  const originalSend = bridge.sendRequest;
  // A local RPC manager queues logical requests itself. Its tunnel writes must
  // use a separate transport or a full logical queue can block its own replies.
  const controlSend = (method: string, parameters: unknown): unknown =>
    sendControlRequest
      ? sendControlRequest(method, parameters)
      : originalSend.call(bridge, method, parameters);
  const originalPrewarm = bridge.prewarmThreadStart;
  const originalOnNotification = manager.onNotification;
  const originalDispatchAppServerResponse = manager.dispatchAppServerResponse;
  let selectedModel: string | null = null;
  // Native discard clears the current pool but cannot cancel a thread/start
  // already in flight. Reject its late result so the previous Harness cannot
  // repopulate the next draft's prewarm cache after a selection change.
  let prewarmGeneration = 0;
  const externalPrewarms = new Set<string>();
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const isUnsupportedPosixBridgeSpawn = (value: unknown): boolean => {
    const marker = "AbsolutePathBuf deserialized without a base path";
    if (typeof value === "string") {
      return value.startsWith("Invalid request:") && value.includes(marker);
    }
    if (!isRecord(value)) return false;
    if (typeof value.message === "string" && value.message.includes(marker)) {
      if (value.code === -32600 || value.message.startsWith("Invalid request:")) return true;
    }
    return value.cause !== value && isUnsupportedPosixBridgeSpawn(value.cause);
  };
  const isRemoteControlHost = hostId.startsWith("remote-control:");
  const retireResponses = isRemoteControlHost ? () => {} : retainResponses(bridge, hostId, target);
  const knownExternalThreadIds = new Set<string>();
  const knownOfficialThreadIds = new Set<string>();
  const threadOwnershipResolutions = new Map<string, Promise<"external" | "codex">>();
  const createBridgeProcessHandle = (): string =>
    `codexhost-${
      typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`
    }`;
  let bridgeProcessHandle = createBridgeProcessHandle();
  const bridgeReadyMethod = "codexhost/remote-control-bridge/ready";
  const bridgeRequests = new Map<unknown, { method: string; parameters: unknown }>();
  const bridgeServerRequestIdPrefix = "codexhost/remote-control-bridge/server-request/";
  const bridgeServerRequests = new Map<string, unknown>();
  let nextBridgeServerRequestOrdinal = 1;
  let outputDecoders = {
    stdout: new TextDecoder(),
    stderr: new TextDecoder(),
  };
  const outputBuffers = { stdout: "", stderr: "" };
  let bridgeState: "idle" | "starting" | "ready" | "failed" | "disposed" = "idle";
  let bridgeReadyPromise: Promise<void> | null = null;
  let bridgeReadyResolve: (() => void) | null = null;
  let bridgeReadyReject: ((error: Error) => void) | null = null;
  let bridgeReadyTimeout: ReturnType<typeof globalThis.setTimeout> | null = null;
  let bridgeInitialization: Promise<void> | null = null;
  let writeTail = Promise.resolve();

  const transportError = (message: string, cause?: unknown): Error => {
    const error = new Error(`codexhost Remote Control bridge: ${message}`);
    if (cause !== undefined) Object.assign(error, { cause });
    return error;
  };
  const utf8Base64 = (value: string): string => {
    const bytes = new TextEncoder().encode(value);
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  };
  const utf16LeBase64 = (value: string): string => {
    let binary = "";
    for (let index = 0; index < value.length; index += 1) {
      const codeUnit = value.charCodeAt(index);
      binary += String.fromCharCode(codeUnit & 0xff, codeUnit >>> 8);
    }
    return btoa(binary);
  };
  const failBridge = (cause: unknown, terminateProcess = true): void => {
    if (bridgeState === "failed" || bridgeState === "disposed") return;
    const failedProcessHandle = bridgeProcessHandle;
    const terminate = terminateProcess && (bridgeState === "starting" || bridgeState === "ready");
    bridgeState = "failed";
    if (bridgeReadyTimeout !== null) globalThis.clearTimeout(bridgeReadyTimeout);
    bridgeReadyTimeout = null;
    const stderr = outputBuffers.stderr.trim().slice(-1_000);
    const error = transportError(
      `${cause instanceof Error ? cause.message : String(cause)}${stderr ? `; ${stderr}` : ""}`,
      cause,
    );
    bridgeReadyReject?.(error);
    bridgeReadyReject = null;
    bridgeReadyResolve = null;
    for (const requestId of bridgeRequests.keys()) bridge.onError(requestId, error);
    bridgeRequests.clear();
    if (isRemoteControlHost && terminate) {
      void Promise.resolve(
        controlSend("process/kill", { processHandle: failedProcessHandle }),
      ).catch(() => undefined);
    }
  };
  const resetFailedBridge = (): void => {
    if (bridgeState !== "failed") return;
    bridgeProcessHandle = createBridgeProcessHandle();
    outputDecoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    outputBuffers.stdout = "";
    outputBuffers.stderr = "";
    bridgeReadyPromise = null;
    bridgeReadyResolve = null;
    bridgeReadyReject = null;
    bridgeInitialization = null;
    writeTail = Promise.resolve();
    bridgeServerRequests.clear();
    nextBridgeServerRequestOrdinal = 1;
    bridgeState = "idle";
  };
  const rememberExternalThread = (value: unknown): void => {
    if (!isRecord(value) || typeof value.id !== "string") return;
    if (value.modelProvider === "codexhost" || value.cliVersion === "codexhost") {
      knownExternalThreadIds.add(value.id);
      knownOfficialThreadIds.delete(value.id);
    }
  };
  const observeBridgeResult = (
    request: { method: string; parameters: unknown } | undefined,
    result: unknown,
  ): void => {
    if (!request || !isRecord(result)) return;
    if (request.method === "thread/list" && Array.isArray(result.data)) {
      for (const thread of result.data) rememberExternalThread(thread);
      return;
    }
    if (
      request.method === "thread/start" ||
      request.method === "thread/read" ||
      request.method === "thread/resume"
    ) {
      rememberExternalThread(result.thread);
      return;
    }
    if (
      request.method === "codexhost/thread/inspect" &&
      isRecord(request.parameters) &&
      typeof request.parameters.threadId === "string"
    ) {
      if (result.owner === "external") {
        knownExternalThreadIds.add(request.parameters.threadId);
        knownOfficialThreadIds.delete(request.parameters.threadId);
      } else if (result.owner === "codex") {
        knownOfficialThreadIds.add(request.parameters.threadId);
        knownExternalThreadIds.delete(request.parameters.threadId);
      }
      return;
    }
    if (
      request.method === "thread/delete" &&
      isRecord(request.parameters) &&
      typeof request.parameters.threadId === "string"
    ) {
      knownExternalThreadIds.delete(request.parameters.threadId);
      knownOfficialThreadIds.delete(request.parameters.threadId);
    }
  };
  const handleBridgeFrame = (value: unknown): void => {
    if (!isRecord(value)) {
      failBridge("received a non-object app-server frame");
      return;
    }
    if (value.method === bridgeReadyMethod && value.id === undefined) {
      if (isRecord(value.params) && value.params.protocolVersion === 1) {
        bridgeState = "ready";
        if (bridgeReadyTimeout !== null) globalThis.clearTimeout(bridgeReadyTimeout);
        bridgeReadyTimeout = null;
        bridgeReadyResolve?.();
        bridgeReadyResolve = null;
        bridgeReadyReject = null;
      } else {
        failBridge("reported an unsupported protocol version");
      }
      return;
    }
    if (typeof value.method === "string" && value.id === undefined) {
      if (value.method === "thread/started" && isRecord(value.params)) {
        rememberExternalThread(value.params.thread);
      }
      originalOnNotification.call(manager, value.method, value.params);
      return;
    }
    if (typeof value.method === "string" && value.id !== undefined) {
      const outerRequestId = `${bridgeServerRequestIdPrefix}${bridgeProcessHandle}/${nextBridgeServerRequestOrdinal}`;
      nextBridgeServerRequestOrdinal += 1;
      bridgeServerRequests.set(outerRequestId, value.id);
      manager.onRequest({ ...value, id: outerRequestId });
      return;
    }
    if (value.id === undefined) {
      failBridge("received an app-server response without an id");
      return;
    }
    const request = bridgeRequests.get(value.id);
    bridgeRequests.delete(value.id);
    if ("error" in value) {
      bridge.onError(value.id, value.error, value.metrics);
      return;
    }
    observeBridgeResult(request, value.result);
    bridge.onResult(value.id, value.result, value.metrics);
  };
  const consumeBridgeOutput = (stream: "stdout" | "stderr", base64: string): void => {
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    outputBuffers[stream] += outputDecoders[stream].decode(bytes, { stream: true });
    if (stream === "stderr") {
      outputBuffers.stderr = outputBuffers.stderr.slice(-4_000);
      return;
    }
    while (true) {
      const newline = outputBuffers.stdout.indexOf("\n");
      if (newline < 0) break;
      const line = outputBuffers.stdout.slice(0, newline).trim();
      outputBuffers.stdout = outputBuffers.stdout.slice(newline + 1);
      if (!line) continue;
      try {
        handleBridgeFrame(JSON.parse(line));
      } catch (error) {
        failBridge(
          `emitted invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }
  };
  const handleOuterNotification = (method: string, parameters: unknown): boolean => {
    if (
      method === "process/exited" &&
      isRecord(parameters) &&
      parameters.processHandle === bridgeProcessHandle
    ) {
      const exitCode = typeof parameters.exitCode === "number" ? parameters.exitCode : "unknown";
      const stderr = typeof parameters.stderr === "string" ? parameters.stderr.trim() : "";
      failBridge(
        `process exited unexpectedly with code ${exitCode}${stderr ? `: ${stderr}` : ""}`,
        false,
      );
      return true;
    }
    if (
      method !== "process/outputDelta" ||
      !isRecord(parameters) ||
      parameters.processHandle !== bridgeProcessHandle ||
      (parameters.stream !== "stdout" && parameters.stream !== "stderr") ||
      typeof parameters.deltaBase64 !== "string"
    ) {
      return false;
    }
    if (parameters.capReached === true) {
      failBridge(`${parameters.stream} was truncated`);
      return true;
    }
    consumeBridgeOutput(parameters.stream, parameters.deltaBase64);
    return true;
  };
  const startBridge = (): Promise<void> => {
    if (!isRemoteControlHost) return Promise.resolve();
    if (bridgeReadyPromise) return bridgeReadyPromise;
    bridgeState = "starting";
    bridgeReadyPromise = new Promise<void>((resolve, reject) => {
      bridgeReadyResolve = resolve;
      bridgeReadyReject = reject;
    });
    bridgeReadyTimeout = globalThis.setTimeout(
      () => failBridge("startup timed out after 15000ms"),
      15_000,
    );
    // Windows PowerShell's native `-Command` argument is reparsed from the
    // CreateProcess command line. Passing the script as plain argv can split
    // drive-qualified values (for example, `C:\`) even though process/spawn
    // preserves its command vector. EncodedCommand keeps the script as one
    // opaque UTF-16LE argument across the Remote Control process boundary.
    const powershellScript =
      "$ErrorActionPreference = 'Stop'; " +
      "$descriptorPath = Join-Path $env:LOCALAPPDATA 'codexhost\\remote-control-bridge-v1.json'; " +
      "$descriptor = Get-Content -LiteralPath $descriptorPath -Raw | ConvertFrom-Json; " +
      "if ($descriptor.schemaVersion -ne 1) { throw 'Unsupported codexhost Remote Control descriptor' }; " +
      "$nodePath = [string]$descriptor.nodePath; " +
      "$runtimePath = [string]$descriptor.runtimePath; " +
      "if (-not [System.IO.Path]::IsPathRooted($nodePath) -or -not [System.IO.Path]::IsPathRooted($runtimePath)) { throw 'Invalid codexhost Remote Control runtime path' }; " +
      "$owner = Get-Process -Id ([int]$descriptor.ownerPid) -ErrorAction SilentlyContinue; " +
      "if ($null -eq $owner) { throw 'CodexHost Remote Control runtime is not running' }; " +
      "$env:CODEXHOST_REMOTE_CONTROL_BRIDGE_PIPE = [string]$descriptor.pipePath; " +
      "& $nodePath $runtimePath '--codexhost-remote-control-bridge'; " +
      "exit $LASTEXITCODE";
    const command = [
      "powershell.exe",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      utf16LeBase64(powershellScript),
    ];
    const startedProcessHandle = bridgeProcessHandle;
    try {
      const started = controlSend("process/spawn", {
        command,
        processHandle: startedProcessHandle,
        cwd: "C:\\",
        streamStdin: true,
        streamStdoutStderr: true,
        outputBytesCap: null,
        timeoutMs: null,
      });
      void Promise.resolve(started).catch((error) => {
        if (bridgeProcessHandle === startedProcessHandle) failBridge(error, false);
      });
    } catch (error) {
      failBridge(error);
    }
    return bridgeReadyPromise;
  };
  const writeBridgeFrame = (value: Record<string, unknown>): Promise<void> => {
    const operation = async (): Promise<void> => {
      await startBridge();
      if (bridgeState !== "ready") throw transportError("is not ready");
      await controlSend("process/writeStdin", {
        processHandle: bridgeProcessHandle,
        deltaBase64: utf8Base64(`${JSON.stringify(value)}\n`),
      });
    };
    const next = writeTail.then(operation, operation);
    writeTail = next.catch(() => undefined);
    return next;
  };
  const enqueueBridgeRequest = (method: string, parameters: unknown, options?: unknown): unknown =>
    bridge.enqueueRequest(method, parameters, options, (request) => {
      bridgeRequests.set(request.id, { method, parameters });
      void writeBridgeFrame(request).catch((error) => failBridge(error));
    });
  const initializeBridgeProtocol = (): Promise<unknown> => {
    const initialization = enqueueBridgeRequest("initialize", {
      clientInfo: {
        name: "codexhost_remote_control_bridge",
        title: "codexhost Remote Control bridge",
        version: "1",
      },
      capabilities: {
        experimentalApi: true,
        mcpServerOpenaiFormElicitation: true,
      },
    }) as Promise<unknown>;
    return new Promise<unknown>((resolve, reject) => {
      const timeout = globalThis.setTimeout(() => {
        const message = "initialization timed out after 15000ms";
        failBridge(message);
        reject(transportError(message));
      }, 15_000);
      void Promise.resolve(initialization).then(
        (value) => {
          globalThis.clearTimeout(timeout);
          resolve(value);
        },
        (error) => {
          globalThis.clearTimeout(timeout);
          reject(error);
        },
      );
    });
  };
  const initializeBridge = (): Promise<void> => {
    resetFailedBridge();
    if (bridgeInitialization) return bridgeInitialization;
    bridgeInitialization = startBridge()
      .then(() => initializeBridgeProtocol())
      .then(() => writeBridgeFrame({ method: "initialized", params: {} }));
    return bridgeInitialization;
  };
  const threadIdFromParameters = (parameters: unknown): string | null => {
    if (!isRecord(parameters)) return null;
    const value = parameters.threadId ?? parameters.conversationId;
    return typeof value === "string" ? value : null;
  };
  const isThreadScopedMethod = (method: string): boolean =>
    method.startsWith("thread/") || method.startsWith("turn/") || method.startsWith("review/");
  const resolveThreadOwnership = (threadId: string): Promise<"external" | "codex"> => {
    if (knownExternalThreadIds.has(threadId)) return Promise.resolve("external");
    if (knownOfficialThreadIds.has(threadId)) return Promise.resolve("codex");
    const pending = threadOwnershipResolutions.get(threadId);
    if (pending) return pending;
    const resolution = initializeBridge()
      .then(
        () =>
          enqueueBridgeRequest("codexhost/thread/ownership/list", {
            threadIds: [threadId],
          }) as Promise<unknown>,
      )
      .then((value) => {
        const ownerships = isRecord(value) && Array.isArray(value.threads) ? value.threads : null;
        const ownership = ownerships?.[0];
        if (
          !ownerships ||
          !isRecord(ownership) ||
          ownerships.length !== 1 ||
          ownership.threadId !== threadId ||
          (ownership.owner !== "external" && ownership.owner !== "codex")
        ) {
          throw transportError("Thread ownership lookup returned an invalid result");
        }
        if (ownership.owner === "external") {
          knownExternalThreadIds.add(threadId);
          knownOfficialThreadIds.delete(threadId);
          return "external" as const;
        }
        knownOfficialThreadIds.add(threadId);
        knownExternalThreadIds.delete(threadId);
        return "codex" as const;
      });
    threadOwnershipResolutions.set(threadId, resolution);
    const clearResolution = (): void => {
      if (threadOwnershipResolutions.get(threadId) === resolution) {
        threadOwnershipResolutions.delete(threadId);
      }
    };
    void resolution.then(clearResolution, clearResolution);
    return resolution;
  };
  const shouldResolveThreadOwnership = (method: string, parameters: unknown): string | null => {
    if (!isRemoteControlHost || method.startsWith("codexhost/") || !isThreadScopedMethod(method)) {
      return null;
    }
    const threadId = threadIdFromParameters(parameters);
    if (!threadId || knownExternalThreadIds.has(threadId) || knownOfficialThreadIds.has(threadId)) {
      return null;
    }
    return threadId;
  };
  const shouldUseBridge = (method: string, parameters: unknown): boolean => {
    if (!isRemoteControlHost) return false;
    if (method.startsWith("codexhost/")) return true;
    if (method === "thread/list") return true;
    if (method === "thread/start") {
      return (
        isRecord(parameters) &&
        typeof parameters.model === "string" &&
        parameters.model.startsWith("codexhost/")
      );
    }
    const threadId = threadIdFromParameters(parameters);
    if (threadId && knownExternalThreadIds.has(threadId)) return true;
    if (threadId && knownOfficialThreadIds.has(threadId)) return false;
    return (
      selectedModel !== null &&
      (method.startsWith("thread/") || method.startsWith("turn/") || method.startsWith("review/"))
    );
  };
  // A controlled POSIX Host has no Windows bridge. Its stock Thread remains Codex-owned.
  const inspectKnownOfficialThread = (threadId: string): Promise<unknown> =>
    Promise.resolve(
      originalSend.call(bridge, "thread/read", { threadId, includeTurns: false }),
    ).then((value) => {
      const thread = isRecord(value) ? value.thread : null;
      if (
        !isRecord(thread) ||
        thread.id !== threadId ||
        typeof thread.modelProvider !== "string" ||
        !thread.modelProvider ||
        thread.modelProvider === "codexhost" ||
        typeof thread.cliVersion !== "string" ||
        !thread.cliVersion ||
        thread.cliVersion === "codexhost"
      ) {
        knownOfficialThreadIds.delete(threadId);
        throw transportError("Native Thread response cannot establish Codex ownership");
      }
      return { owner: "codex", locked: true };
    });
  const routedSend = (method: string, parameters: unknown, options?: unknown): unknown => {
    const threadId = threadIdFromParameters(parameters);
    if (
      method === "turn/start" ||
      method === "thread/resume" ||
      method === "codexhost/thread/command/execute"
    ) {
      if (threadId) externalPrewarms.delete(threadId);
    }
    const sendBridged = (): Promise<unknown> =>
      initializeBridge().then(
        () => enqueueBridgeRequest(method, parameters, options) as Promise<unknown>,
      );
    const sendDirect = (): unknown =>
      options === undefined
        ? originalSend.call(bridge, method, parameters)
        : originalSend.call(bridge, method, parameters, options);
    if (isRemoteControlHost && method === "codexhost/thread/inspect" && threadId) {
      if (knownOfficialThreadIds.has(threadId)) return inspectKnownOfficialThread(threadId);
      return sendBridged().catch((error) => {
        if (!isUnsupportedPosixBridgeSpawn(error)) throw error;
        return inspectKnownOfficialThread(threadId).then((inspection) => {
          knownOfficialThreadIds.add(threadId);
          return inspection;
        });
      });
    }
    const unresolvedThreadId = shouldResolveThreadOwnership(method, parameters);
    if (unresolvedThreadId) {
      return resolveThreadOwnership(unresolvedThreadId).then(
        (owner) => (owner === "external" ? sendBridged() : sendDirect()),
        (error) => {
          // The bridge exists only on a controlled Windows Host. A POSIX Remote
          // Control relay rejects its Windows `cwd` before it can inspect
          // ownership, but the same unknown Thread may still be a native Codex
          // Thread. Keep this narrowly limited to the relay's exact
          // deserialization error and the two native recovery requests; other
          // bridge failures must remain visible so an external Thread is never
          // silently routed to the stock app-server.
          if (
            (method === "thread/read" || method === "thread/resume") &&
            isUnsupportedPosixBridgeSpawn(error)
          ) {
            return Promise.resolve(sendDirect()).then((result) => {
              knownOfficialThreadIds.add(unresolvedThreadId);
              knownExternalThreadIds.delete(unresolvedThreadId);
              return result;
            });
          }
          throw error;
        },
      );
    }
    return shouldUseBridge(method, parameters) ? sendBridged() : sendDirect();
  };
  // The draft's workspace reaches the Host only through this prewarm. Publish
  // it so the Composer can ask for that workspace's live Harness commands;
  // again once the prewarm settles, when a prewarmed Session may report them.
  const publishDraftWorkspace = (parameters: unknown): void => {
    if (!isRecord(parameters) || parameters.ephemeral === true) return;
    const cwd = parameters.cwd;
    if (typeof cwd !== "string" || cwd.length === 0) return;
    const drafts = isRecord(target.__codexhostDraftWorkspacesV1)
      ? target.__codexhostDraftWorkspacesV1
      : {};
    drafts[hostId] = cwd;
    Object.defineProperty(target, "__codexhostDraftWorkspacesV1", {
      configurable: true,
      value: drafts,
    });
    if (typeof target.dispatchEvent === "function" && typeof CustomEvent === "function") {
      target.dispatchEvent(
        new CustomEvent("codexhost:draft-workspace", { detail: { hostId, cwd } }),
      );
    }
  };
  const discardExternalPrewarm = (threadId: string): void => {
    externalPrewarms.delete(threadId);
    // Host atomically refuses cleanup after a user operation has adopted the Thread.
    // Cleanup failure must not turn a configuration change into a failed submission.
    try {
      void Promise.resolve(routedSend("codexhost/thread/prewarm/discard", { threadId })).catch(
        () => undefined,
      );
    } catch {
      // A retired/disconnected transport cannot clean up; never replay user work to recover it.
    }
  };
  const discardExternalPrewarms = (): void => {
    for (const threadId of externalPrewarms) discardExternalPrewarm(threadId);
  };
  const restoreConsumption = isolateConsumption(manager, discardExternalPrewarm);
  const routedPrewarm = (parameters: unknown, options?: unknown): unknown => {
    const external =
      isRecord(parameters) &&
      parameters.ephemeral !== true &&
      typeof parameters.model === "string" &&
      parameters.model.startsWith("codexhost/");
    const routedParameters = external ? { ...parameters, codexhostPrewarm: true } : parameters;
    const generation = prewarmGeneration;
    publishDraftWorkspace(routedParameters);
    const pending = shouldUseBridge("thread/start", routedParameters)
      ? routedSend("thread/start", routedParameters, options)
      : options === undefined
        ? originalPrewarm.call(bridge, routedParameters)
        : originalPrewarm.call(bridge, routedParameters, options);
    if (
      (isRecord(parameters) && parameters.ephemeral === true) ||
      (typeof pending !== "object" && typeof pending !== "function") ||
      pending === null ||
      typeof Reflect.get(pending, "then") !== "function"
    ) {
      return pending;
    }
    return Promise.resolve(pending).then((result) => {
      const threadId =
        external &&
        isRecord(result) &&
        isRecord(result.thread) &&
        typeof result.thread.id === "string"
          ? result.thread.id
          : null;
      if (disposed || generation !== prewarmGeneration) {
        if (threadId) discardExternalPrewarm(threadId);
        throw new Error("Renderer draft prewarm was invalidated by a configuration change");
      }
      if (threadId) externalPrewarms.add(threadId);
      publishDraftWorkspace(routedParameters);
      return result;
    });
  };
  bridge.sendRequest = routedSend;
  bridge.prewarmThreadStart = routedPrewarm;
  const routedWindowMessage = (event: Event): void => {
    const message = (event as Event & { data?: unknown }).data;
    if (
      !isRecord(message) ||
      message.type !== "mcp-notification" ||
      message.hostId !== hostId ||
      typeof message.method !== "string"
    ) {
      return;
    }
    handleOuterNotification(message.method, message.params);
  };
  const observesWindowNotifications =
    isRemoteControlHost &&
    typeof target.addEventListener === "function" &&
    typeof target.removeEventListener === "function";
  if (observesWindowNotifications) target.addEventListener?.("message", routedWindowMessage);
  const routedOnNotification = (method: string, parameters: unknown): void => {
    if (!handleOuterNotification(method, parameters)) {
      originalOnNotification.call(manager, method, parameters);
    }
  };
  const routedDispatchAppServerResponse = (
    method: string,
    response: Record<string, unknown>,
  ): unknown => {
    if (isRemoteControlHost && typeof response.id === "string") {
      const innerRequestId = bridgeServerRequests.get(response.id);
      if (innerRequestId !== undefined || bridgeServerRequests.has(response.id)) {
        bridgeServerRequests.delete(response.id);
        void writeBridgeFrame({ ...response, id: innerRequestId }).catch((error) =>
          failBridge(error),
        );
        return undefined;
      }
      if (response.id.startsWith(bridgeServerRequestIdPrefix)) return undefined;
    }
    return originalDispatchAppServerResponse.call(manager, method, response);
  };
  if (!observesWindowNotifications) manager.onNotification = routedOnNotification;
  manager.dispatchAppServerResponse = routedDispatchAppServerResponse;

  const policy = Object.freeze({
    state: "ready" as const,
    hostId,
    scopedCreation: restoreConsumption !== null,
    requiresCreationMode: true as const,
    owns(
      candidateManager: RendererHostRequestManager,
      candidate: RendererHostRequestBridge,
      candidateHostId: string,
      candidatePrewarmedThreadManager: RendererPrewarmedThreadManager,
      requiresCurrentManager: boolean,
    ): boolean {
      return (
        !disposed &&
        candidateManager === manager &&
        candidate === bridge &&
        candidateHostId === hostId &&
        candidatePrewarmedThreadManager === prewarmedThreadManager &&
        requiresCurrentManager === !!isCurrentManager
      );
    },
    requestTarget(): RendererHostRequestManager {
      if (disposed || (isCurrentManager && !isCurrentManager()))
        throw new Error("Renderer request manager is retired");
      return manager;
    },
    select(
      model: string | null,
      draftId?: string,
      creationModes?: readonly Record<string, unknown>[],
      deferPrewarm = false,
    ): boolean {
      if (disposed || (isCurrentManager && !isCurrentManager()))
        throw new Error("Renderer request manager is retired");
      if (model !== null && (typeof model !== "string" || !model.startsWith("codexhost/"))) {
        throw new Error("Draft route Model must be a codexhost transport carrier");
      }
      restoreConsumption?.selectDraft(draftId, model, creationModes);
      const prewarmModel = deferPrewarm ? null : model;
      if (selectedModel === prewarmModel) return false;
      selectedModel = prewarmModel;
      prewarmGeneration += 1;
      discardExternalPrewarms();
      return true;
    },
    selectRole(
      draftId: string,
      role: RendererDraftRole | null,
      creationModes?: readonly Record<string, unknown>[],
    ): void {
      if (
        disposed ||
        hostId !== "local" ||
        !restoreConsumption ||
        (isCurrentManager && !isCurrentManager())
      )
        throw new Error("Local Renderer draft routing is unavailable");
      restoreConsumption.selectRole(draftId, role, creationModes);
    },
    clear(): Promise<void> {
      if (disposed || (isCurrentManager && !isCurrentManager()))
        return Promise.reject(new Error("Renderer request manager is retired"));
      prewarmGeneration += 1;
      discardExternalPrewarms();
      prewarmedThreadManager.discardAllPrewarmedThreads();
      return Promise.resolve();
    },
    dispose(): void {
      if (disposed) return;
      discardExternalPrewarms();
      disposed = true;
      prewarmGeneration += 1;
      retireResponses();
      restoreConsumption?.dispose();
      if (bridge.sendRequest === routedSend) bridge.sendRequest = originalSend;
      if (bridge.prewarmThreadStart === routedPrewarm) {
        bridge.prewarmThreadStart = originalPrewarm;
      }
      if (observesWindowNotifications) {
        target.removeEventListener?.("message", routedWindowMessage);
      } else if (manager.onNotification === routedOnNotification) {
        manager.onNotification = originalOnNotification;
      }
      if (manager.dispatchAppServerResponse === routedDispatchAppServerResponse) {
        manager.dispatchAppServerResponse = originalDispatchAppServerResponse;
      }
      if (bridgeReadyTimeout !== null) globalThis.clearTimeout(bridgeReadyTimeout);
      bridgeReadyTimeout = null;
      if (isRemoteControlHost && (bridgeState === "starting" || bridgeState === "ready")) {
        void Promise.resolve(
          controlSend("process/kill", { processHandle: bridgeProcessHandle }),
        ).catch(() => undefined);
      }
      bridgeState = "disposed";
      const disposedError = transportError("was disposed");
      bridgeReadyReject?.(disposedError);
      for (const requestId of bridgeRequests.keys()) bridge.onError(requestId, disposedError);
      bridgeRequests.clear();
      bridgeServerRequests.clear();
      knownExternalThreadIds.clear();
      knownOfficialThreadIds.clear();
      threadOwnershipResolutions.clear();
      selectedModel = null;
    },
  });
  return policy;
}

export type RendererDraftBridgePolicy = ReturnType<typeof createDraftPrewarmPolicyBridge>;
