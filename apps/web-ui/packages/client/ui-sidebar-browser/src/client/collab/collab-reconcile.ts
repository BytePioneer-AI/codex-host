/** Deduplication and server-authoritative reconciliation for collaborative sidebar browser tabs. */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { SidebarBrowserCollabTabSummary } from "@codexhost/shared-contracts/sidebar-browser";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { BrowserTabState } from "../browser/BrowserPersistence.ts";
import { BROWSER_STORE_PERSIST_KEY } from "../browser/store.ts";
import { isCollabTabKey } from "./collab-store.ts";

/** Legacy server-minted Agent collab keys created before `createdByAgent` was persisted. */
const SERVER_MINTED_COLLAB_UUID_KEY =
  /^collab:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface InspectedBrowserTab {
  readonly tabId: TabId;
  readonly tabKey?: string;
  readonly collabTab?: boolean;
  readonly createdByAgent?: boolean;
  readonly hasLiveBinding?: boolean;
}

export interface CollabTabReconciliationPlan {
  readonly closeTabIds: readonly TabId[];
}

function tabIdNumericOrder(tabId: string): number {
  const match = /(\d+)$/u.exec(tabId);
  return match === null ? -1 : Number(match[1]);
}

/** True when a tab belongs to collaborative browser routing rather than a plain user browser tab. */
export function isCollabBrowserTab(tab: InspectedBrowserTab): boolean {
  return isCollabTabKey(tab.tabKey) || tab.collabTab === true || tab.createdByAgent === true;
}

/**
 * True when a tab represents an Agent-created collaborative page eligible for stale cleanup
 * if it disappears from the server's active collaborative tab snapshot.
 * Explicitly returns `false` for normal user tabs and user-opened collaborative tabs (`createdByAgent === false`).
 */
export function isAgentCreatedCollabTab(tab: InspectedBrowserTab): boolean {
  if (tab.createdByAgent === true) return true;
  if (tab.createdByAgent === false) return false;
  return (
    tab.collabTab === true &&
    typeof tab.tabKey === "string" &&
    SERVER_MINTED_COLLAB_UUID_KEY.test(tab.tabKey)
  );
}

/**
 * Choose the single surviving tab among duplicates sharing one `tabKey`:
 * prefer the active tab, then a live mounted binding, then the newest tab id.
 */
export function selectPreferredCollabTab(
  candidates: readonly InspectedBrowserTab[],
  activeTabId: TabId | undefined,
): InspectedBrowserTab | undefined {
  if (candidates.length === 0) return undefined;
  let best = candidates[0]!;
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const bestIsActive = activeTabId !== undefined && best.tabId === activeTabId;
    const candidateIsActive = activeTabId !== undefined && candidate.tabId === activeTabId;
    if (candidateIsActive !== bestIsActive) {
      if (candidateIsActive) best = candidate;
      continue;
    }
    const bestBound = best.hasLiveBinding === true;
    const candidateBound = candidate.hasLiveBinding === true;
    if (candidateBound !== bestBound) {
      if (candidateBound) best = candidate;
      continue;
    }
    if (tabIdNumericOrder(candidate.tabId) >= tabIdNumericOrder(best.tabId)) {
      best = candidate;
    }
  }
  return best;
}

/** Scan all `BROWSER_KIND` tabs in a session for an existing tab matching `tabKey`. */
export function findExistingCollabTabForKey(
  tabs: readonly InspectedBrowserTab[],
  tabKey: string,
  activeTabId?: TabId,
): InspectedBrowserTab | undefined {
  const matches = tabs.filter((tab) => tab.tabKey === tabKey);
  return selectPreferredCollabTab(matches, activeTabId);
}

/**
 * Reconcile a session's open `BROWSER_KIND` tabs against the server's authoritative collab list:
 * - Closes duplicate collab tabs sharing the same `tabKey` (keeping active/live/newest).
 * - Closes expired `createdByAgent` collab tabs absent from the server snapshot.
 * - Never closes normal user browser tabs or user-opened collab tabs.
 */
export function planCollabTabReconciliation(
  tabs: readonly InspectedBrowserTab[],
  serverTabs: readonly SidebarBrowserCollabTabSummary[],
  activeTabId?: TabId,
): CollabTabReconciliationPlan {
  const activeServerKeys = new Set(serverTabs.map((tab) => tab.tabKey));
  const closeSet = new Set<TabId>();
  const survivingByKey = new Map<string, InspectedBrowserTab[]>();

  for (const tab of tabs) {
    if (!isCollabBrowserTab(tab)) continue;
    if (
      isAgentCreatedCollabTab(tab) &&
      (tab.tabKey === undefined || !activeServerKeys.has(tab.tabKey))
    ) {
      closeSet.add(tab.tabId);
      continue;
    }
    if (tab.tabKey !== undefined) {
      const group = survivingByKey.get(tab.tabKey) ?? [];
      group.push(tab);
      survivingByKey.set(tab.tabKey, group);
    }
  }

  for (const group of survivingByKey.values()) {
    if (group.length <= 1) continue;
    const keep = selectPreferredCollabTab(group, activeTabId);
    for (const tab of group) {
      if (tab.tabId !== keep?.tabId) closeSet.add(tab.tabId);
    }
  }

  return {
    closeTabIds: tabs.filter((tab) => closeSet.has(tab.tabId)).map((tab) => tab.tabId),
  };
}

/**
 * Read persisted `BrowserTabState` records for a session before its React slot store is mounted.
 * Non-fatal when storage is unavailable or corrupt.
 */
export function readPersistedBrowserTabStates(
  sessionId: string,
): Readonly<Record<string, BrowserTabState>> | undefined {
  if (typeof localStorage === "undefined" || !sessionId) return undefined;
  try {
    const key = `${scopeRelayV2StorageKey(BROWSER_STORE_PERSIST_KEY)}.${sessionId}`;
    const raw = localStorage.getItem(key);
    if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const byTab = (parsed as { byTab?: unknown }).byTab;
    if (typeof byTab !== "object" || byTab === null || Array.isArray(byTab)) return undefined;
    return byTab as Readonly<Record<string, BrowserTabState>>;
  } catch {
    return undefined;
  }
}
