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
  invalidateAll(): void;
  recheck(hostId: string, agent: ExternalRendererAgent): void;
} {
  const panels = new Map<string, HarnessVersionPanel>();
  const installation = diagnostics?.installation?.bind(diagnostics);
  const sessions = diagnostics ? getSessionStore(diagnostics) : null;
  const sessionKey = (hostId: string, agent: ExternalRendererAgent): string =>
    JSON.stringify([hostId, agent]);

  return {
    isUpdating(hostId, agent) {
      return Boolean(sessions?.get(sessionKey(hostId, agent))?.updating);
    },
    invalidateAll() {
      if (!sessions) return;
      for (const session of sessions.values()) {
        session.invalidate();
      }
    },
    recheck(hostId, agent) {
      if (signal.aborted || !sessions) return;
      const key = sessionKey(hostId, agent);
      const session = sessions.get(key);
      if (session && panels.has(key)) {
        void session.check({ force: true });
      }
    },
    get(hostId, agent, name) {
      if (!installation || signal.aborted) return undefined;
      const key = sessionKey(hostId, agent);
      let panel = panels.get(key);
      if (!panel) {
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
        panel = createHarnessVersionPanel(
          container.ownerDocument,
          messages,
          signal,
          agent,
          { run },
          onChange,
          session,
          (target, verified) =>
            confirmHarnessUpdate(container, messages, signal, name, target, verified),
        );
        panels.set(key, panel);
      }
      return panel;
    },
  };
}
