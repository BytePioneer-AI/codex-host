import type { ExternalRendererAgent } from "../agent-selection-state.js";
import type { RendererConnectionDiagnostics } from "./connections-page.js";
import {
  createHarnessVersionPanel,
  createHarnessVersionSession,
  type HarnessVersionPanel,
  type HarnessVersionSession,
} from "./harness-version-panel.js";
import type { RendererSettingsMessages } from "./localization.js";
import { confirmHarnessUpdate } from "./harness-update-confirmation.js";

const sessionStores = new WeakMap<
  RendererConnectionDiagnostics,
  Map<string, HarnessVersionSession>
>();

function getSessionStore(
  diagnostics: RendererConnectionDiagnostics,
): Map<string, HarnessVersionSession> {
  let store = sessionStores.get(diagnostics);
  if (!store) {
    store = new Map();
    sessionStores.set(diagnostics, store);
  }
  return store;
}

/**
 * Connection-owned version sessions outlive individual page mounts so an
 * in-flight update keeps reporting its progress when Settings is reopened.
 */
export function createConnectionVersions(
  container: HTMLElement,
  messages: RendererSettingsMessages,
  signal: AbortSignal,
  diagnostics: RendererConnectionDiagnostics | null,
  onChange: () => void,
): {
  get(hostId: string, agent: ExternalRendererAgent, name: string): HarnessVersionPanel | undefined;
  isUpdating(hostId: string, agent: ExternalRendererAgent): boolean;
  reset(hostId: string, agent: ExternalRendererAgent): void;
  invalidateAll(): void;
} {
  const panels = new Map<string, { panel: HarnessVersionPanel; abort: AbortController }>();
  const needsRecheck = new Set<string>();
  const installation = diagnostics?.installation?.bind(diagnostics);
  const sessions = diagnostics ? getSessionStore(diagnostics) : null;
  const sessionKey = (hostId: string, agent: ExternalRendererAgent): string =>
    JSON.stringify([hostId, agent]);

  return {
    reset(hostId, agent) {
      const key = sessionKey(hostId, agent);
      panels.get(key)?.abort.abort();
      panels.delete(key);
      needsRecheck.delete(key);
      sessions?.get(key)?.invalidate();
      sessions?.delete(key);
    },
    isUpdating(hostId, agent) {
      return Boolean(sessions?.get(sessionKey(hostId, agent))?.updating);
    },
    invalidateAll() {
      if (!sessions) return;
      for (const session of sessions.values()) {
        session.invalidate();
      }
      for (const key of panels.keys()) {
        needsRecheck.add(key);
      }
    },
    get(hostId, agent, name) {
      if (!installation || signal.aborted) return undefined;
      const key = sessionKey(hostId, agent);
      let entry = panels.get(key);
      if (!entry) {
        const run = (action: "check" | "update", confirmedVersion?: string) =>
          confirmedVersion === undefined
            ? installation(hostId, agent, action)
            : installation(hostId, agent, action, confirmedVersion);
        let session = sessions?.get(key);
        if (!session) {
          session = createHarnessVersionSession(
            { run },
            hostId === "local"
              ? {
                  readCached: () => diagnostics?.installationCache?.getHarness(agent),
                  onStateChange: (state, checkedAt) => {
                    diagnostics?.installationCache?.setHarness(agent, state, {
                      checkedAt,
                      pluginName: name,
                    });
                  },
                  onInvalidate: () => {
                    diagnostics?.installationCache?.invalidateHarness(agent);
                  },
                }
              : undefined,
          );
          sessions?.set(key, session);
        }
        const abort = new AbortController();
        const panelSignal = AbortSignal.any([signal, abort.signal]);
        const panel = createHarnessVersionPanel(
          container.ownerDocument,
          messages,
          panelSignal,
          agent,
          { run },
          onChange,
          session,
          (target, verified) =>
            confirmHarnessUpdate(container, messages, panelSignal, name, target, verified),
        );
        entry = { panel, abort };
        panels.set(key, entry);
      } else if (needsRecheck.delete(key)) {
        const session = sessions?.get(key);
        if (session) void session.check({ force: true });
      }
      return entry.panel;
    },
  };
}
