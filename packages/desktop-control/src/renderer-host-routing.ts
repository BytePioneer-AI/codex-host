import type {
  discoverRendererHosts,
  resolveRendererHostManager,
  RendererHostDiscovery,
  RendererHostRoot,
  RendererNativeRequestManager,
} from "./renderer-host-discovery.js";
import type {
  createDraftPrewarmPolicyBridge,
  DraftPrewarmPolicyTarget,
  RendererDraftBridgePolicy,
} from "./renderer-draft-prewarm-runtime.js";
import type { RendererConnectionGeneration } from "./renderer-connection-generation.js";
import type { RendererDraftRole } from "./renderer-draft-role.js";

/** A main-process AppServerManager reached through its Renderer RPC client. It
 * exposes only Host requests and notifications, never native manager internals. */
export interface RendererHostRpcManager {
  getConversation?(threadId: string): Promise<unknown>;
  discardConversationFromCache?(threadId: string): Promise<unknown>;
  replyWithCommandExecutionApprovalDecision?(
    threadId: string,
    requestId: string | number,
    decision: string,
  ): Promise<unknown>;
  replyWithFileChangeApprovalDecision?(
    threadId: string,
    requestId: string | number,
    decision: string,
  ): Promise<unknown>;
  readonly kind: "main-process-rpc";
  getHostId(): string;
  sendRequest(method: string, params: unknown, options?: unknown): Promise<unknown>;
  addNotificationCallback(
    methods: string | readonly string[],
    listener: (notification: unknown) => void,
  ): () => void;
}

export interface RendererHostRoutePolicy {
  readonly state: "ready";
  readonly hostId: string;
  readonly scopedCreation: boolean;
  /** Background creation on this route may start with a different client Thread id. */
  readonly requiresCreationMode?: true;
  requestTarget(): unknown;
  select(
    model: string | null,
    draftId?: string,
    creationModes?: readonly Record<string, unknown>[],
    deferPrewarm?: boolean,
  ): boolean;
  selectRole(
    draftId: string,
    role: RendererDraftRole | null,
    creationModes?: readonly Record<string, unknown>[],
  ): void;
  clear(): Promise<void>;
  dispose(): void;
}

export interface RendererHostRoute {
  readonly hostId: string;
  readonly manager: RendererNativeRequestManager | RendererHostRpcManager;
  readonly policy: RendererHostRoutePolicy;
}

interface RendererNativeHostRoute extends RendererHostRoute {
  readonly manager: RendererNativeRequestManager;
  readonly policy: RendererDraftBridgePolicy;
}

export interface RendererHostRouting {
  forHost(hostId: string): RendererHostRoute | null;
  connectionGeneration?(hostId: string): RendererConnectionGeneration | null | undefined;
  /** Observed native Host identities, independent of Composer route ambiguity. */
  knownHostIds?(): readonly string[];
  hostIdForComposer(composer?: RendererHostRoot): string | null;
  forComposer(composer?: RendererHostRoot): RendererHostRoute | null;
  dispose(): void;
}

/** One policy per native connection, not one connection per active Composer.
 * Native registries remain the source of truth: this map owns only our hooks.
 * Self-contained for injection; dependencies are supplied by the Controller. */
export function installRendererHostRouting(
  root: RendererHostRoot,
  target: DraftPrewarmPolicyTarget,
  discover: typeof discoverRendererHosts,
  resolve: typeof resolveRendererHostManager,
  createPolicy: typeof createDraftPrewarmPolicyBridge,
  readConnection?: (hostId: string) => RendererConnectionGeneration | null | undefined,
  publishRouting = true,
): RendererHostRouting {
  const existing = target.__codexhostHostRoutingV1 as RendererHostRouting | undefined;
  if (publishRouting && existing) return existing;
  if (publishRouting)
    (target.__codexhostDraftPrewarmPolicyV1 as RendererDraftBridgePolicy | undefined)?.dispose?.();
  let disposed = false;
  let lastDiscovery: RendererHostDiscovery | null = null;
  const routes = new Map<
    string,
    {
      route: RendererNativeHostRoute;
      bridge: RendererNativeRequestManager["requestClient"];
      prewarmed: RendererNativeRequestManager["prewarmedThreadManager"];
      connection: RendererConnectionGeneration | undefined;
    }
  >();
  const read = (composer?: RendererHostRoot): RendererHostDiscovery => {
    const source = composer?.matches?.(
      '[data-codex-composer], [contenteditable="true"][role="textbox"]',
    )
      ? { querySelectorAll: () => [composer] }
      : (composer ?? root);
    const discovery = discover(source);
    if (composer) return discovery;
    // Settings may unmount all editors. Retain the last native registry, but
    // still resolve its current entry on every request (never cache that entry).
    if (discovery.editorCount === 0 && lastDiscovery) return lastDiscovery;
    lastDiscovery = discovery;
    return discovery;
  };
  const lookup = (
    hostId: string,
    discovery?: RendererHostDiscovery,
  ): RendererNativeRequestManager | null => {
    if (disposed || hostId === "durable") return null;
    try {
      return resolve(discovery ?? read(), hostId);
    } catch {
      return null;
    }
  };
  const retire = (hostId: string): void => {
    const entry = routes.get(hostId);
    routes.delete(hostId);
    entry?.route.policy.dispose();
  };
  const connectionGeneration = (hostId: string) => {
    try {
      return readConnection?.(hostId);
    } catch {
      return null;
    }
  };
  const connectionFor = (hostId: string) =>
    hostId.startsWith("remote-control:") ? connectionGeneration(hostId) : undefined;
  const sameConnection = (
    expected: RendererConnectionGeneration | undefined,
    current: RendererConnectionGeneration | null | undefined,
  ): boolean =>
    expected === undefined
      ? current === undefined
      : current?.owner === expected.owner && current.revision === expected.revision;
  const routeFor = (
    hostId: string,
    discovery?: RendererHostDiscovery,
  ): RendererNativeHostRoute | null => {
    const manager = lookup(hostId, discovery);
    const connection = connectionFor(hostId);
    const previous = routes.get(hostId);
    if (
      manager &&
      previous?.route.manager === manager &&
      previous.bridge === manager.requestClient &&
      previous.prewarmed === manager.prewarmedThreadManager &&
      sameConnection(previous.connection, connection) &&
      previous.route.policy.owns(
        manager,
        manager.requestClient,
        hostId,
        manager.prewarmedThreadManager,
        true,
      )
    ) {
      return previous.route;
    }
    retire(hostId);
    if (!manager || connection === null) return null;
    const bridge = manager.requestClient;
    const prewarmed = manager.prewarmedThreadManager;
    const policy = createPolicy(
      manager,
      bridge,
      hostId,
      target,
      prewarmed,
      () =>
        lookup(hostId) === manager &&
        sameConnection(connection, connectionFor(hostId)) &&
        manager.requestClient === bridge &&
        manager.prewarmedThreadManager === prewarmed,
    );
    const route = { hostId, manager, policy };
    routes.set(hostId, { route, bridge, prewarmed, connection });
    return route;
  };
  const publish = (route: RendererHostRoute | null): void => {
    if (!publishRouting) return;
    const policy = route?.policy;
    if (target.__codexhostDraftPrewarmPolicyV1 === policy) return;
    Object.defineProperty(target, "__codexhostDraftPrewarmPolicyV1", {
      configurable: true,
      value: policy,
    });
    if (typeof target.dispatchEvent === "function" && typeof CustomEvent === "function") {
      target.dispatchEvent(new CustomEvent("codexhost:draft-prewarm-policy-changed"));
    }
  };
  const composerHostId = (discovery: RendererHostDiscovery): string | null => {
    // A local hook beside a registry is not proof that a mounting Composer is
    // local. Registry-backed layouts must expose their actual Host identity.
    if (discovery.hostIds.length === 0 && discovery.registries.length > 0) return null;
    const hostIds = new Set(
      discovery.hostIds.length
        ? discovery.hostIds
        : discovery.managers.map(
            (manager) => manager.getHostId?.() ?? manager.requestClient.hostId,
          ),
    );
    const hostId = hostIds.size === 1 ? hostIds.values().next().value : null;
    return typeof hostId === "string" && hostId ? hostId : null;
  };
  const routing: RendererHostRouting = {
    connectionGeneration,
    knownHostIds() {
      if (disposed) return [];
      try {
        return [...read().hostIds].filter(
          (hostId) => hostId !== "durable" && connectionFor(hostId) !== null,
        );
      } catch {
        return [];
      }
    },
    forHost(hostId) {
      return hostId ? routeFor(hostId) : null;
    },
    hostIdForComposer(composer) {
      if (disposed) return null;
      try {
        return composerHostId(read(composer));
      } catch {
        return null;
      }
    },
    forComposer(composer) {
      if (disposed) return null;
      let discovery: RendererHostDiscovery;
      try {
        discovery = read(composer);
      } catch {
        publish(null);
        return null;
      }
      // A switch does not retire a different Host. Only native owner replacement
      // or disconnection retires its hooks and connection-scoped observations.
      if (!composer) {
        for (const [hostId, entry] of routes) {
          const manager = lookup(hostId, discovery);
          if (
            manager !== entry.route.manager ||
            manager.requestClient !== entry.bridge ||
            manager.prewarmedThreadManager !== entry.prewarmed ||
            !sameConnection(entry.connection, connectionFor(hostId))
          )
            retire(hostId);
        }
      }
      const hostId = composerHostId(discovery);
      const route = hostId ? routeFor(hostId, discovery) : null;
      if (!composer) publish(route);
      return route;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const hostId of routes.keys()) retire(hostId);
      lastDiscovery = null;
      if (target.__codexhostHostRoutingV1 === routing) {
        delete target.__codexhostHostRoutingV1;
        publish(null);
      }
    },
  };
  if (publishRouting)
    Object.defineProperty(target, "__codexhostHostRoutingV1", {
      configurable: true,
      value: routing,
    });
  return routing;
}
