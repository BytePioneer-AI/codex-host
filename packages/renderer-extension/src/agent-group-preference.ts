import {
  DEFAULT_HARNESS_DISPLAY_ORDER,
  type HarnessDisplayEntries,
} from "@codexhost/shared-contracts";
import type { RendererAgent } from "./agent-selection-state.js";

/** Display-only grouping; never affects installation or availability. */
export type AgentGroupSection = "main" | "more";
export interface AgentGroupEntry {
  readonly agent: RendererAgent;
  readonly section: AgentGroupSection;
}
export type AgentGroupSyncStatus = "loading" | "ready" | "saving" | "error";
type AgentDisplayCatalog = readonly { readonly id: RendererAgent; readonly name: string }[];
export interface AgentGroupPreferenceStore {
  list(
    notInstalled?: ReadonlySet<RendererAgent>,
    catalog?: AgentDisplayCatalog,
  ): readonly AgentGroupEntry[];
  sectionOf(agent: RendererAgent, notInstalled?: boolean): AgentGroupSection;
  moveAgent(
    agent: RendererAgent,
    section: AgentGroupSection,
    beforeAgent?: RendererAgent | null,
    catalog?: AgentDisplayCatalog,
  ): void;
  resetToDefault(): void;
  subscribe(listener: () => void): () => void;
  legacyEntries(): HarnessDisplayEntries;
  replace(entries: HarnessDisplayEntries): void;
  syncStatus(): AgentGroupSyncStatus;
  setSyncStatus(status: AgentGroupSyncStatus): void;
  setWriter(writer: ((entries: HarnessDisplayEntries) => void) | null): void;
}
export const AGENT_GROUP_PREFERENCE_STORAGE_KEY = "codexhost.agentGroupPreference.v1";

// Display preference only: this list never registers or synthesizes plugins.
const defaultRank = new Map(DEFAULT_HARNESS_DISPLAY_ORDER.map((id, index) => [id, index]));
function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Host-confirmed state stays in memory; localStorage is read only for migration. */
export function createAgentGroupPreferenceStore(
  storage: Pick<Storage, "getItem"> | null = safeLocalStorage(),
): AgentGroupPreferenceStore {
  let entries: HarnessDisplayEntries = [];
  const normalize = (input: HarnessDisplayEntries): HarnessDisplayEntries => {
    const seen = new Set<string>();
    const result = input.filter((entry) => {
      if (seen.has(entry.agent)) return false;
      seen.add(entry.agent);
      return true;
    });
    return result;
  };
  const withDefaults = (catalog: AgentDisplayCatalog = []): HarnessDisplayEntries => {
    const recorded = new Set(entries.map(({ agent }) => agent));
    const unrecordedCodex = !recorded.has("codex") && catalog.some(({ id }) => id === "codex");
    const missing = catalog
      .filter(({ id }) => !recorded.has(id) && !(unrecordedCodex && id === "codex"))
      .slice()
      .sort((left, right) => {
        const rank =
          (defaultRank.get(left.id) ?? Infinity) - (defaultRank.get(right.id) ?? Infinity);
        return rank || left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
      });
    return normalize([
      ...(unrecordedCodex ? [{ agent: "codex", section: "auto" as const }] : []),
      ...entries,
      ...missing.map(({ id }) => ({ agent: id, section: "auto" as const })),
    ]);
  };
  const legacyEntries = (): HarnessDisplayEntries => {
    try {
      const value: unknown = JSON.parse(
        storage?.getItem(AGENT_GROUP_PREFERENCE_STORAGE_KEY) ?? "null",
      );
      if (Array.isArray(value)) {
        return normalize(
          value.filter(
            (entry): entry is HarnessDisplayEntries[number] =>
              entry &&
              typeof entry.agent === "string" &&
              ["main", "more", "auto"].includes(entry.section),
          ),
        );
      }
    } catch {
      /* Missing or inaccessible legacy data uses the default order. */
    }
    return normalize([]);
  };
  entries = normalize([]);
  let status: AgentGroupSyncStatus = "loading";
  let writer: ((entries: HarnessDisplayEntries) => void) | null = null;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const replace = (input: HarnessDisplayEntries): void => {
    const next = normalize(input);
    if (JSON.stringify(next) === JSON.stringify(entries)) return;
    entries = next;
    notify();
  };
  const commit = (next: HarnessDisplayEntries): void => {
    if (status !== "ready" && status !== "error") return;
    writer?.(next);
  };
  return {
    legacyEntries,
    replace,
    syncStatus: () => status,
    setSyncStatus(next) {
      if (status !== next) {
        status = next;
        notify();
      }
    },
    setWriter(next) {
      writer = next;
    },
    list(notInstalled, catalog) {
      const available = catalog && new Set(catalog.map(({ id }) => id));
      return withDefaults(catalog)
        .filter((entry) => !available || available.has(entry.agent))
        .map((entry) => ({
          agent: entry.agent as RendererAgent,
          section:
            entry.section === "auto"
              ? notInstalled?.has(entry.agent as RendererAgent)
                ? "more"
                : "main"
              : entry.section,
        }));
    },
    sectionOf(agent, notInstalled = false) {
      const section = entries.find((entry) => entry.agent === agent)?.section;
      return section && section !== "auto" ? section : notInstalled ? "more" : "main";
    },
    moveAgent(agent, section, beforeAgent = null, catalog) {
      const next = withDefaults(catalog).filter((entry) => entry.agent !== agent);
      const index =
        beforeAgent && beforeAgent !== agent
          ? next.findIndex((entry) => entry.agent === beforeAgent)
          : -1;
      const moved = { agent, section };
      if (index >= 0) next.splice(index, 0, moved);
      else next.push(moved);
      commit(next);
    },
    resetToDefault() {
      commit([]);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
// Each Host owns its own `harness-display-settings-v1.json`, so each Host has its own store.
const hostStores = new Map<string, AgentGroupPreferenceStore>();
export function getAgentGroupPreferenceStore(hostId = "local"): AgentGroupPreferenceStore {
  let store = hostStores.get(hostId);
  if (!store) {
    store = createAgentGroupPreferenceStore();
    hostStores.set(hostId, store);
    store.subscribe(() => {
      if (hostId === composerHostId) notifyComposerStore();
    });
  }
  return store;
}

let composerHostId = "local";
const composerListeners = new Set<() => void>();
function notifyComposerStore(): void {
  for (const listener of [...composerListeners]) listener();
}
/** Points the shared store at the Composer's Host; the local Host when none is connected. */
export function setComposerAgentGroupHost(hostId: string): void {
  if (hostId === composerHostId) return;
  composerHostId = hostId;
  notifyComposerStore();
}

const current = () => getAgentGroupPreferenceStore(composerHostId);
const composerStore: AgentGroupPreferenceStore = {
  list: (notInstalled, catalog) => current().list(notInstalled, catalog),
  sectionOf: (agent, notInstalled) => current().sectionOf(agent, notInstalled),
  moveAgent: (agent, section, beforeAgent, catalog) =>
    current().moveAgent(agent, section, beforeAgent, catalog),
  resetToDefault: () => current().resetToDefault(),
  subscribe(listener) {
    composerListeners.add(listener);
    return () => {
      composerListeners.delete(listener);
    };
  },
  legacyEntries: () => current().legacyEntries(),
  replace: (entries) => current().replace(entries),
  syncStatus: () => current().syncStatus(),
  setSyncStatus: (status) => current().setSyncStatus(status),
  setWriter: (writer) => current().setWriter(writer),
};
/** Follows the Composer's Host store, so the quick menu shows that Host's order. */
export function getSharedAgentGroupPreferenceStore(): AgentGroupPreferenceStore {
  return composerStore;
}
