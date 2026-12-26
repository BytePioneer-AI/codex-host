import type {
  HarnessId,
  HarnessSessionImportResult,
  HarnessSessionImportSourcesResult,
  HarnessSessionListParams,
  HarnessSessionListResult,
  HostThreadId,
} from "@codexhost/shared-contracts";
import {
  RendererSessionImportUnavailableError,
  type RendererSessionImportClient,
} from "../renderer-session-import-client.js";
export type { RendererSessionImportClient } from "../renderer-session-import-client.js";
import { connectionHostName, type RendererConnectionDiagnostics } from "./connections-page.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";
import { loadSessionImportSources } from "./session-import-sources.js";

export type RendererImportedThreadOpener = (
  threadId: HostThreadId,
  signal: AbortSignal,
  hostId?: string,
) => Promise<void>;

export class SessionImportSelectHostError extends Error {
  constructor() {
    super("Select the Host to import sessions from");
    this.name = "SessionImportSelectHostError";
  }
}

export type DesktopSessionImportErrorKind = "unavailable" | "select-host" | "other";

export interface DesktopSessionImportHostOption {
  readonly id: string;
  readonly label: string;
}

export interface DesktopSessionImportHostSnapshot {
  readonly hosts: readonly DesktopSessionImportHostOption[];
  readonly selectedHostId?: string | undefined;
}

export interface DesktopSessionImportHostAdapter {
  readonly host: "desktop";
  getHostSnapshot(selectedHostId?: string): DesktopSessionImportHostSnapshot;
  subscribeHosts(listener: () => void): () => void;
  listSources(query: {
    readonly hostId?: string | undefined;
    readonly refresh?: boolean | undefined;
    readonly signal: AbortSignal;
  }): Promise<HarnessSessionImportSourcesResult>;
  listCandidates(
    query: HarnessSessionListParams & {
      readonly hostId?: string | undefined;
      readonly signal: AbortSignal;
    },
  ): Promise<HarnessSessionListResult>;
  importSession(request: {
    readonly hostId?: string | undefined;
    readonly harnessId: HarnessId;
    readonly nativeSessionId: string;
    readonly sourceKey?: string | undefined;
    readonly signal: AbortSignal;
  }): Promise<HarnessSessionImportResult>;
  readonly openSession:
    ((threadId: string, signal: AbortSignal, hostId?: string) => Promise<void>) | null;
  classifyError(error: unknown): DesktopSessionImportErrorKind;
  readonly useRemoteHarnessIcons: false;
  readonly showProjectRecoveryOnOpenFailure: true;
}

function readColorScheme(doc: Document | undefined): "light" | "dark" {
  const root = doc?.documentElement;
  if (!root) return "light";
  const theme = root.getAttribute?.("data-theme");
  if (theme === "dark" || theme === "light") return theme;
  if (root.classList?.contains("dark")) return "dark";
  if (root.classList?.contains("light")) return "light";
  const computed = doc.defaultView?.getComputedStyle?.(root).colorScheme;
  if (computed === "dark" || computed === "light") return computed;
  return doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function classifyDesktopSessionImportError(error: unknown): DesktopSessionImportErrorKind {
  if (
    error instanceof SessionImportSelectHostError ||
    (error instanceof Error && error.name === "SessionImportSelectHostError")
  ) {
    return "select-host";
  }
  if (
    error instanceof RendererSessionImportUnavailableError ||
    (error instanceof Error &&
      (error.name === "RendererSessionImportUnavailableError" ||
        (error as { code?: unknown }).code === -32601 ||
        (error as { code?: unknown }).code === -32076))
  ) {
    return "unavailable";
  }
  return "other";
}

export function createDesktopSessionImportHostAdapter(options: {
  readonly messages: RendererSettingsMessages;
  readonly getClient: (hostId?: string) => RendererSessionImportClient | null;
  readonly openImportedThread: RendererImportedThreadOpener | null;
  readonly getDiagnostics?: (() => RendererConnectionDiagnostics | null) | undefined;
}): DesktopSessionImportHostAdapter {
  const { messages, getClient, openImportedThread, getDiagnostics = () => null } = options;

  let loadedClient: RendererSessionImportClient | null = null;
  let loadedHostKey: string | undefined;
  const committedHostByThreadId = new Map<string, string | undefined>();

  // Desktop's reserved durable Host cannot import external Harness sessions.
  const resolveClient = (requestedHostId?: string): RendererSessionImportClient | null => {
    const normalizedId = requestedHostId === "durable" ? "local" : requestedHostId;
    let client = getClient(normalizedId);
    if (client?.hostId === "durable") {
      client = getClient("local");
    }
    return client;
  };

  const getHostSnapshot = (requestedHostId?: string): DesktopSessionImportHostSnapshot => {
    const client = resolveClient(requestedHostId);
    const normalizedRequested =
      requestedHostId === "durable"
        ? "local"
        : requestedHostId !== undefined && requestedHostId.length > 0
          ? requestedHostId
          : undefined;
    const current = normalizedRequested ?? (client ? (client.hostId ?? "local") : "");
    const availableHostIds = [
      ...new Set([
        ...(getDiagnostics()
          ?.snapshot()
          .hosts.map(({ hostId }) => hostId) ?? []),
        ...(current ? [current] : []),
      ]),
    ].filter((hostId) => hostId !== "durable");
    return {
      hosts: availableHostIds.map((id) => ({ id, label: connectionHostName(id, messages) })),
      selectedHostId: current || undefined,
    };
  };

  return {
    host: "desktop",
    useRemoteHarnessIcons: false,
    showProjectRecoveryOnOpenFailure: true,
    getHostSnapshot,
    subscribeHosts(listener) {
      return getDiagnostics()?.subscribe?.(() => listener()) ?? (() => {});
    },
    async listSources({ hostId, refresh = false, signal }) {
      const client = resolveClient(hostId);
      const snapshot = getHostSnapshot(hostId);
      if (!client) {
        loadedClient = null;
        loadedHostKey = undefined;
        if (!snapshot.selectedHostId && snapshot.hosts.length > 1) {
          throw new SessionImportSelectHostError();
        }
        throw new RendererSessionImportUnavailableError();
      }
      const harnesses = await loadSessionImportSources(
        client,
        getDiagnostics(),
        signal,
        Boolean(refresh),
      );
      loadedClient = client;
      loadedHostKey = hostId;
      return { harnesses };
    },
    async listCandidates({ hostId, harnessId, query, offset, limit, signal }) {
      const client =
        loadedClient && loadedHostKey === hostId ? loadedClient : resolveClient(hostId);
      if (!client) {
        throw new RendererSessionImportUnavailableError();
      }
      const result = await client.listHarnessSessions({ harnessId, query, offset, limit });
      signal.throwIfAborted();
      loadedClient = client;
      loadedHostKey = hostId;
      return result;
    },
    async importSession({ hostId, harnessId, nativeSessionId, sourceKey, signal }) {
      const client =
        loadedClient && loadedHostKey === hostId ? loadedClient : resolveClient(hostId);
      if (!client) {
        throw new RendererSessionImportUnavailableError();
      }
      const result = await client.importHarnessSession({
        harnessId,
        nativeSessionId,
        ...(sourceKey === undefined ? {} : { sourceKey }),
      });
      committedHostByThreadId.set(result.threadId, client.hostId);
      signal.throwIfAborted();
      return result;
    },
    openSession: openImportedThread
      ? (threadId, signal, hostId) =>
          openImportedThread(
            threadId as HostThreadId,
            signal,
            committedHostByThreadId.has(threadId) ? committedHostByThreadId.get(threadId) : hostId,
          )
      : null,
    classifyError: classifyDesktopSessionImportError,
  };
}

export function createSessionImportSettingsPage(
  messages: RendererSettingsMessages,
  getClient: (hostId?: string) => RendererSessionImportClient | null,
  // Web imports end at a success message; Desktop supplies its native navigator.
  openImportedThread: RendererImportedThreadOpener | null,
  // Reuse the connection cache and its Host-scoped inspection path.
  getDiagnostics: () => RendererConnectionDiagnostics | null = () => null,
): RendererSettingsPageDefinition {
  return Object.freeze<RendererSettingsPageDefinition>({
    id: "session-import",
    label: messages.pageLabels["session-import"],
    icon: "session-import",
    mount(context: RendererSettingsPageMountContext) {
      const doc = context.content.ownerDocument;
      const ownerWindow = doc.defaultView;
      const mountSettingsSurface = ownerWindow?.__codexhostDesktopSurfacesV1?.mountSettingsSurface;
      if (typeof mountSettingsSurface !== "function") {
        throw new Error("Desktop session import React surface runtime is unavailable");
      }

      const surfaceHost = doc.createElement("div");
      surfaceHost.className = "settings-session-import__surface-host";
      context.content.append(surfaceHost);

      let currentScheme = readColorScheme(doc);
      const schemeListeners = new Set<(scheme: "light" | "dark") => void>();
      const syncScheme = () => {
        const next = readColorScheme(doc);
        if (next === currentScheme) return;
        currentScheme = next;
        for (const listener of [...schemeListeners]) listener(next);
      };
      const mediaQuery = ownerWindow?.matchMedia?.("(prefers-color-scheme: dark)");
      mediaQuery?.addEventListener?.("change", syncScheme);
      const ObserverCtor = (ownerWindow as (Window & typeof globalThis) | null)?.MutationObserver;
      const themeObserver = ObserverCtor ? new ObserverCtor(syncScheme) : null;
      if (doc.documentElement) {
        themeObserver?.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "class", "style"],
        });
      }

      const sessionImportAdapter = createDesktopSessionImportHostAdapter({
        messages,
        getClient,
        openImportedThread,
        getDiagnostics,
      });

      const shadowRoot = surfaceHost.attachShadow({ mode: "open" });
      const surfaceHandle = mountSettingsSurface("session-import", shadowRoot, {
        get locale() {
          return messages.locale;
        },
        get colorScheme() {
          return currentScheme;
        },
        subscribeLocale: () => () => {},
        subscribeColorScheme: (listener: (scheme: "light" | "dark") => void) => {
          schemeListeners.add(listener);
          return () => schemeListeners.delete(listener);
        },
        sessionImport: sessionImportAdapter,
      });

      context.registerOverlayDetector?.(() => surfaceHandle.hasOpenOverlay());

      return () => {
        themeObserver?.disconnect();
        mediaQuery?.removeEventListener?.("change", syncScheme);
        schemeListeners.clear();
        surfaceHandle.unmount();
        surfaceHost.remove();
      };
    },
  });
}
