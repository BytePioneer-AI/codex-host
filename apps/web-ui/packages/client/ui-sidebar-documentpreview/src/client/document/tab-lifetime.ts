/** Document view state belongs to tab records, including while their bodies are hidden. */
import type { Context } from "@deepseek-ai/cordis";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";

interface RetainedTabEntry {
  forgetTab: (tabId: TabId) => void;
  readonly dispose: () => void;
}

/**
 * Release retained view state on tab closure or plugin disposal.
 *
 * Repeated holds for the same `signal` (for example after SessionKeepalive recreates a
 * session store while the TabDomain occurrence survives) update the target `forget`
 * callback so tab closure notifies the latest store instance instead of a stale one.
 * @param ctx - owning preview plugin context.
 * @returns a callback accepting the tab, its lifetime signal, and its store's forget action.
 */
export function retainDocumentTabs(
  ctx: Context,
): (tabId: TabId, signal: AbortSignal, forget: (tabId: TabId) => void) => void {
  const retained = new Map<AbortSignal, RetainedTabEntry>();
  ctx.effect(() => () => {
    for (const entry of retained.values()) entry.dispose();
  });
  return (tabId, signal, forgetTab) => {
    if (signal.aborted) {
      forgetTab(tabId);
      return;
    }
    const existing = retained.get(signal);
    if (existing !== undefined) {
      existing.forgetTab = forgetTab;
      return;
    }
    const entry: RetainedTabEntry = {
      forgetTab,
      dispose: () => {
        signal.removeEventListener("abort", entry.dispose);
        retained.delete(signal);
        entry.forgetTab(tabId);
      },
    };
    retained.set(signal, entry);
    signal.addEventListener("abort", entry.dispose, { once: true });
  };
}

/**
 * Remember the last `navigation.revision` answered for each surviving tab occurrence.
 *
 * Scoped to the live `AbortSignal` of a `TabDomain` occurrence (WeakMap -> zero leaks)
 * so SessionKeepalive store eviction does not replay an already-answered `#line` jump,
 * while newer navigations (higher revision) still take priority and full page reloads
 * naturally start fresh.
 */
const answeredNavigationBySignal = new WeakMap<AbortSignal, number>();

export function answeredNavigationRevision(signal: AbortSignal): number | undefined {
  return answeredNavigationBySignal.get(signal);
}

export function markNavigationAnswered(signal: AbortSignal, revision: number): void {
  answeredNavigationBySignal.set(signal, revision);
}
