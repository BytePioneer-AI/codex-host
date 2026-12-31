import { createHash } from "node:crypto";
import {
  CdpClient,
  CdpConnectionClosedError,
  listCdpTargets,
  type CdpClientOptions,
  type CdpFetch,
  type CdpTarget,
  cdpExceptionMessage,
} from "./cdp-client.js";
import {
  installRendererDraftPrewarmPolicyDirect,
  type RendererDraftPrewarmPolicyStatus,
} from "./renderer-draft-prewarm-policy.js";

import {
  installRendererLoadedModules,
  type RendererModuleCdpClient,
} from "./renderer-loaded-modules.js";
import { installNativeRpcRemoteControlDirect } from "./renderer-native-rpc-install.js";
import { installRendererRpcSteeringDirect } from "./renderer-rpc-steering.js";
import type { RendererDesktopExtensions } from "./renderer-desktop-extensions.js";

export interface ProductionRendererStatus {
  version: 2;
  enabledAgents: string[];
  adapter: {
    state: "ready";
    reason: string;
  };
}

export interface RendererCdpControlSnapshot {
  target: CdpTarget;
  draftPrewarmPolicy: RendererDraftPrewarmPolicyStatus;
  binding: ProductionRendererStatus;
}

interface RendererCdpClient extends RendererModuleCdpClient {
  evaluate<T>(expression: string, timeoutMs?: number): Promise<T>;
  onClose?(listener: () => void): () => void;
  close(): void;
}

interface RendererCdpControlOperations {
  listTargets(endpoint: string, signal?: AbortSignal): Promise<CdpTarget[]>;
  connect(webSocketDebuggerUrl: string): Promise<RendererCdpClient>;
  installDraftPrewarmPolicy(renderer: RendererCdpClient): Promise<RendererDraftPrewarmPolicyStatus>;
}

export interface RendererCdpControlSession {
  readonly snapshot: RendererCdpControlSnapshot;
  ensureInstalled(): Promise<RendererCdpControlSnapshot>;
  activateDesktop(): Promise<number>;
  executeRenderer<T>(expression: string, timeoutMs?: number): Promise<T>;
  onInvalidate?(listener: () => void): () => void;
  close(): void;
}

export interface InstallRendererCdpControlOptions {
  rendererCdpEndpoint: string;
  rendererSource: string;
  enabledAgents?: readonly string[];
  pollIntervalMs?: number;
  timeoutMs?: number;
  desktopExtensions?: RendererDesktopExtensions;
  signal?: AbortSignal;
}

interface CreateRendererCdpControlOptions extends InstallRendererCdpControlOptions {
  operations?: RendererCdpControlOperations;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function discoveryTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function abortFailure(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMessage: string,
): Promise<T> {
  if (signal.aborted) return Promise.reject(abortFailure(signal, timeoutMessage));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(abortFailure(signal, timeoutMessage));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sameAgents(actual: readonly string[], expected: readonly string[] | undefined): boolean {
  // Production discovers plugins after mounting. Explicit tooling expectations stay exact.
  if (!actual.includes("codex") || new Set(actual).size !== actual.length) return false;
  if (!expected) return true;
  const expectedSet = new Set(expected);
  return actual.length === expected.length && actual.every((agent) => expectedSet.has(agent));
}

const LOCAL_CONVERSATION_ROUTE_PATTERN = /^\/local\/[A-Za-z0-9._-]+$/;

function isLocalConversationInitialRoute(route: string): boolean {
  if (!LOCAL_CONVERSATION_ROUTE_PATTERN.test(route)) return false;
  const threadId = route.slice("/local/".length);
  return threadId !== "." && threadId !== "..";
}

function classifyRendererTargetUrl(value: string): "primary" | "initial-route" | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "app:" ||
      url.hostname !== "-" ||
      url.pathname !== "/index.html" ||
      url.hash !== ""
    ) {
      return null;
    }
    if (url.search === "") return value.includes("?") ? null : "primary";
    const entries = [...url.searchParams.entries()];
    const entry = entries.length === 1 ? entries[0] : undefined;
    if (!entry || entry[0] !== "initialRoute") return null;
    return isLocalConversationInitialRoute(entry[1]) ? "initial-route" : null;
  } catch {
    return null;
  }
}

export function selectPrimaryRendererTarget(
  targets: readonly CdpTarget[],
  preferredTargetId?: string,
): CdpTarget | null {
  const primaryCandidates: CdpTarget[] = [];
  const initialRouteCandidates: CdpTarget[] = [];
  for (const target of targets) {
    if (target.type !== "page") continue;
    const kind = classifyRendererTargetUrl(target.url);
    if (kind === "primary") primaryCandidates.push(target);
    else if (kind === "initial-route") initialRouteCandidates.push(target);
  }
  if (primaryCandidates.length > 0) {
    return (
      primaryCandidates.find((target) => target.id === preferredTargetId) ??
      primaryCandidates[0] ??
      null
    );
  }
  const preferredFallback = initialRouteCandidates.find(
    (target) => target.id === preferredTargetId,
  );
  if (preferredFallback) return preferredFallback;
  return initialRouteCandidates.length === 1 ? (initialRouteCandidates[0] ?? null) : null;
}

class RendererAdapterReadinessError extends Error {
  constructor(
    readonly state: string,
    readonly reason: string,
  ) {
    super(`Production Renderer Adapter is ${state}: ${reason}`);
    this.name = "RendererAdapterReadinessError";
  }
}

function validateBindingStatus(
  value: unknown,
  expectedAgents: readonly string[] | undefined,
): ProductionRendererStatus {
  if (
    !isRecord(value) ||
    value.version !== 2 ||
    !Array.isArray(value.enabledAgents) ||
    value.enabledAgents.some((agent) => typeof agent !== "string") ||
    !sameAgents(value.enabledAgents as string[], expectedAgents) ||
    !isRecord(value.adapter)
  ) {
    throw new Error("Production Renderer binding returned an invalid status");
  }
  if (value.adapter.state !== "ready" || typeof value.adapter.reason !== "string") {
    const state = typeof value.adapter.state === "string" ? value.adapter.state : "invalid";
    const reason = typeof value.adapter.reason === "string" ? value.adapter.reason : "unknown";
    throw new RendererAdapterReadinessError(state, reason);
  }
  return value as unknown as ProductionRendererStatus;
}

async function waitForPrimaryTarget(
  endpoint: string,
  operations: RendererCdpControlOperations,
  timeoutMs: number,
  pollIntervalMs: number,
  preferredTargetId?: string,
  signal?: AbortSignal,
): Promise<CdpTarget> {
  const discovery = discoveryTimeoutSignal(timeoutMs, signal);
  let lastError: unknown;
  while (!discovery.aborted) {
    try {
      const target = selectPrimaryRendererTarget(
        await awaitWithSignal(
          operations.listTargets(endpoint, discovery),
          discovery,
          "Renderer CDP target discovery timed out",
        ),
        preferredTargetId,
      );
      if (target) return target;
      lastError = new Error("Renderer CDP has no primary app://-/index.html page target");
    } catch (error) {
      lastError = error;
      if (discovery.aborted) break;
    }
    if (discovery.aborted) break;
    try {
      await awaitWithSignal(
        sleep(pollIntervalMs),
        discovery,
        "Renderer CDP target discovery timed out",
      );
    } catch (error) {
      lastError = error;
      break;
    }
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(`Primary Codex Renderer CDP target did not become ready${detail}`);
}

async function evaluateSource(renderer: RendererCdpClient, source: string): Promise<void> {
  const response = await renderer.command("Runtime.evaluate", {
    expression: source,
    awaitPromise: true,
  });
  if (!isRecord(response)) throw new Error("Renderer source evaluation returned an invalid result");
  if (isRecord(response.exceptionDetails)) {
    throw new Error(
      cdpExceptionMessage(response.exceptionDetails, "Renderer source evaluation failed"),
    );
  }
}

const RENDERER_HEALTH_CHECK_EXPRESSION = `(() => {
  const routing = window.__codexhostHostRoutingV1;
  if (!routing) {
    return {
      binding: window.__codexhostRendererBindingProbeV1?.status() ?? null,
      healthy: false,
    };
  }
  const localRoute = routing.forHost?.("local") ?? null;
  const connected =
    localRoute?.manager?.kind === "main-process-rpc" ||
    routing.forComposer?.() != null ||
    localRoute != null ||
    (routing.knownHostIds?.() ?? []).some((id) => routing.forHost?.(id) != null);
  const binding = window.__codexhostRendererBindingProbeV1?.status() ?? null;
  if (!binding || !connected) return { binding, healthy: false };
  const steering = window.__codexhostRpcSteeringV1;
  const steeringOk = Boolean(steering && steering.controller?.forHost === steering.forHost);
  const nativeRpcInstalled = Boolean(window.__codexhostNativeRpcRemoteControlV1);
  if (steeringOk && nativeRpcInstalled) return { binding, healthy: true };
  const localManager = localRoute?.manager ?? routing.forHost?.("local")?.manager;
  const isMainProcessRpc = localManager?.kind === "main-process-rpc";
  const needsSteering =
    !steeringOk &&
    (isMainProcessRpc ||
      (routing.knownHostIds?.() ?? []).some(
        (id) => id !== "local" && routing.forHost?.(id)?.manager?.kind === "main-process-rpc",
      ));
  if (needsSteering || (steering && !steeringOk)) return { binding, healthy: false };
  if (isMainProcessRpc && !nativeRpcInstalled) {
    const catalog = window.__codexhostLoadedModulesV1;
    if (catalog?.complete) {
      const key = JSON.stringify([
        catalog.owner,
        catalog.urls.filter((url) => /renderer-app-server-managers|app-shared/.test(url)).sort(),
      ]);
      const prev = window.__codexhostNativeRpcDiscoveryV1;
      const settled =
        prev?.key === key &&
        prev.owner === localManager &&
        (prev.state !== "unavailable" || prev.attempts >= 3 || Date.now() < prev.nextRetryAt);
      if (!settled) return { binding, healthy: false };
    }
  }
  return { binding, healthy: true };
})()`;

async function readBinding(renderer: RendererCdpClient): Promise<unknown> {
  return renderer.evaluate<unknown>("window.__codexhostRendererBindingProbeV1?.status() ?? null");
}

async function readRendererHealth(
  renderer: RendererCdpClient,
): Promise<{ binding: unknown; healthy: boolean }> {
  const value = await renderer.evaluate<unknown>(RENDERER_HEALTH_CHECK_EXPRESSION);
  if (isRecord(value) && "binding" in value && typeof value.healthy === "boolean") {
    return { binding: value.binding, healthy: value.healthy };
  }
  return { binding: value, healthy: false };
}

async function waitForBinding(
  renderer: RendererCdpClient,
  enabledAgents: readonly string[] | undefined,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<ProductionRendererStatus> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await readBinding(renderer);
      if (value !== null) return validateBindingStatus(value, enabledAgents);
    } catch (error) {
      lastError = error;
      if (error instanceof CdpConnectionClosedError) throw error;
      if (error instanceof RendererAdapterReadinessError && error.state !== "installing") {
        throw error;
      }
    }
    await sleep(pollIntervalMs);
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(`Production Renderer binding did not become ready${detail}`);
}

/** Reconnecting CDP must not dispose an already installed instance of this bundle. */
function reconnectableRendererSource(source: string): string {
  const hash = JSON.stringify(createHash("sha256").update(source).digest("hex"));
  return `if (window.top === window && (window.__codexhostControllerBundleHash !== ${hash} || !window.__codexhostRendererBindingProbeV1)) {\n${source}\nwindow.__codexhostControllerBundleHash = ${hash};\n}`;
}

async function installTarget(
  target: CdpTarget,
  rendererSource: string,
  enabledAgents: readonly string[] | undefined,
  timeoutMs: number,
  pollIntervalMs: number,
  operations: RendererCdpControlOperations,
  extensions?: RendererDesktopExtensions,
  replacingSession = false,
): Promise<{
  renderer: RendererCdpClient;
  snapshot: RendererCdpControlSnapshot;
  attachExtensions(): void;
  disposeModules(retireSurfaces?: boolean): Promise<void> | undefined;
}> {
  const renderer = await operations.connect(target.webSocketDebuggerUrl);
  let modules: (() => void) | undefined;
  let detach: ((retireSurfaces?: boolean) => Promise<void>) | undefined;
  const attachExtensions = () => {
    detach ??= extensions?.attach(target.id, renderer);
  };
  try {
    modules = await installRendererLoadedModules(
      renderer,
      extensions ? () => extensions.hint() : undefined,
    );
    await renderer.command("Page.enable");
    const source = extensions ? reconnectableRendererSource(rendererSource) : rendererSource;
    await renderer.command("Page.addScriptToEvaluateOnNewDocument", { source });
    // Attach before waiting for the binding: emergency reload must also work
    // when neither the Renderer bridge nor the Host is usable.
    if (!replacingSession) attachExtensions();
    await evaluateSource(renderer, source);
    const draftPrewarmPolicy = await operations.installDraftPrewarmPolicy(renderer);
    const binding = await waitForBinding(renderer, enabledAgents, timeoutMs, pollIntervalMs);
    extensions?.hint();
    return {
      renderer,
      snapshot: { target, draftPrewarmPolicy, binding },
      attachExtensions,
      disposeModules: (retireSurfaces) => {
        modules?.();
        return detach?.(retireSurfaces);
      },
    };
  } catch (error) {
    modules?.();
    try {
      await detach?.();
    } finally {
      renderer.close();
    }
    throw error;
  }
}

class InstalledRendererCdpControlSession implements RendererCdpControlSession {
  #closed = false;
  #needsReconcile = false;
  #invalidateListeners = new Set<() => void>();
  #unsubscribeRenderer: (() => void) | undefined;

  constructor(
    private renderer: RendererCdpClient,
    private readonly rendererCdpEndpoint: string,
    private readonly rendererSource: string,
    private readonly enabledAgents: readonly string[] | undefined,
    private readonly timeoutMs: number,
    private readonly pollIntervalMs: number,
    private readonly operations: RendererCdpControlOperations,
    private currentSnapshot: RendererCdpControlSnapshot,
    private disposeModules: (retireSurfaces?: boolean) => Promise<void> | undefined,
    private readonly extensions?: RendererDesktopExtensions,
  ) {
    this.#subscribeRenderer(this.renderer);
  }

  get snapshot(): RendererCdpControlSnapshot {
    return this.currentSnapshot;
  }

  onInvalidate(listener: () => void): () => void {
    if (this.#closed) return () => {};
    this.#invalidateListeners.add(listener);
    if (this.#needsReconcile) listener();
    return () => {
      this.#invalidateListeners.delete(listener);
    };
  }

  #invalidate(): void {
    if (this.#closed) return;
    this.#needsReconcile = true;
    for (const listener of [...this.#invalidateListeners]) {
      try {
        listener();
      } catch {
        // Invalidation listeners must not disrupt CDP event handling.
      }
    }
  }

  #subscribeRenderer(renderer: RendererCdpClient): void {
    this.#unsubscribeRenderer?.();
    const unsubscribes = [
      renderer.on("Runtime.executionContextsCleared", () => {
        this.#invalidate();
      }),
      renderer.on("Page.frameNavigated", (params) => {
        if (isRecord(params) && isRecord(params.frame) && !params.frame.parentId) {
          this.#invalidate();
        }
      }),
    ];
    if (renderer.onClose) {
      unsubscribes.push(
        renderer.onClose(() => {
          this.#invalidate();
        }),
      );
    }
    this.#unsubscribeRenderer = () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }

  async ensureInstalled(): Promise<RendererCdpControlSnapshot> {
    if (this.#closed) throw new Error("Renderer CDP Control Session is closed");
    const target = await waitForPrimaryTarget(
      this.rendererCdpEndpoint,
      this.operations,
      this.timeoutMs,
      this.pollIntervalMs,
      this.currentSnapshot.target.id,
    );
    if (target.id === this.currentSnapshot.target.id) {
      try {
        const health = await readRendererHealth(this.renderer);
        if (!this.#needsReconcile && health.healthy && health.binding !== null) {
          let validated: ProductionRendererStatus | null = null;
          try {
            const status = validateBindingStatus(health.binding, this.enabledAgents);
            if (status.adapter.reason === "ready") validated = status;
          } catch {
            // Fall through to full reconciliation when the Adapter is installing or invalid.
          }
          if (validated) {
            this.currentSnapshot = {
              target,
              draftPrewarmPolicy: this.currentSnapshot.draftPrewarmPolicy,
              binding: validated,
            };
            this.extensions?.ensureInstalled();
            return this.currentSnapshot;
          }
        }
        this.#needsReconcile = false;
        if (health.binding === null) await evaluateSource(this.renderer, this.rendererSource);
        // A Host switch can temporarily leave the Adapter installing. Reconcile
        // native owners before validating readiness; that is not a lost CDP page.
        const draftPrewarmPolicy = await this.operations.installDraftPrewarmPolicy(this.renderer);
        const binding = await waitForBinding(
          this.renderer,
          this.enabledAgents,
          this.timeoutMs,
          this.pollIntervalMs,
        );
        this.currentSnapshot = { target, draftPrewarmPolicy, binding };
        this.extensions?.ensureInstalled();
        return this.currentSnapshot;
      } catch {
        // Keep the previous session until a replacement is ready.
      }
    }

    const replacement = await installTarget(
      target,
      this.rendererSource,
      this.enabledAgents,
      this.timeoutMs,
      this.pollIntervalMs,
      this.operations,
      this.extensions,
      true,
    );
    try {
      if (!this.#closed) {
        const switchingTarget = target.id !== this.currentSnapshot.target.id;
        await this.disposeModules(switchingTarget);
        if (switchingTarget && !this.#closed) {
          await this.renderer
            .evaluate("window.__codexhostRendererBindingProbeV1?.dispose?.()", 1_000)
            .catch(() => undefined);
        }
        this.#unsubscribeRenderer?.();
        this.#unsubscribeRenderer = undefined;
        this.renderer.close();
      }
      if (this.#closed) throw new Error("Renderer CDP Control Session is closed");
      // Retire the old extension snapshot before registering on the new session.
      replacement.attachExtensions();
    } catch (error) {
      replacement.disposeModules();
      replacement.renderer.close();
      throw error;
    }
    this.renderer = replacement.renderer;
    this.disposeModules = replacement.disposeModules;
    this.currentSnapshot = replacement.snapshot;
    this.#needsReconcile = false;
    this.#subscribeRenderer(this.renderer);
    return this.currentSnapshot;
  }

  async activateDesktop(): Promise<number> {
    if (this.#closed) throw new Error("Renderer CDP Control Session is closed");
    await this.renderer.command("Page.bringToFront");
    return 1;
  }

  executeRenderer<T>(expression: string, timeoutMs?: number): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Renderer CDP Control Session is closed"));
    return this.renderer.evaluate<T>(expression, timeoutMs);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribeRenderer?.();
    this.#unsubscribeRenderer = undefined;
    this.#invalidateListeners.clear();
    const renderer = this.renderer;
    const detached = this.disposeModules();
    if (detached)
      void detached.then(
        () => renderer.close(),
        () => renderer.close(),
      );
    else renderer.close();
  }
}

const defaultOperations: RendererCdpControlOperations = {
  listTargets: (endpoint, signal) => listCdpTargets(endpoint, fetch, signal),
  connect: (webSocketDebuggerUrl) => CdpClient.connect(webSocketDebuggerUrl),
  async installDraftPrewarmPolicy(renderer) {
    const status = await installRendererDraftPrewarmPolicyDirect(renderer);
    await installNativeRpcRemoteControlDirect(renderer);
    await installRendererRpcSteeringDirect(renderer);
    return status;
  },
};

export async function createRendererCdpControlSession(
  options: CreateRendererCdpControlOptions,
): Promise<RendererCdpControlSession> {
  const enabledAgents = options.enabledAgents;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const operations = options.operations ?? defaultOperations;
  const target = await waitForPrimaryTarget(
    options.rendererCdpEndpoint,
    operations,
    timeoutMs,
    pollIntervalMs,
    undefined,
    options.signal,
  );
  const installed = await installTarget(
    target,
    options.rendererSource,
    enabledAgents,
    timeoutMs,
    pollIntervalMs,
    operations,
    options.desktopExtensions,
  );
  return new InstalledRendererCdpControlSession(
    installed.renderer,
    options.rendererCdpEndpoint,
    options.rendererSource,
    enabledAgents,
    timeoutMs,
    pollIntervalMs,
    operations,
    installed.snapshot,
    installed.disposeModules,
    options.desktopExtensions,
  );
}

export function installRendererCdpControlSession(
  options: InstallRendererCdpControlOptions,
): Promise<RendererCdpControlSession> {
  return createRendererCdpControlSession(options);
}

export type RendererCdpFetch = CdpFetch;
export type RendererCdpClientOptions = CdpClientOptions;
