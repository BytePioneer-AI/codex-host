import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { KnownHarnessAccountKeys, QuotaOrbEdge } from "./ops-preferences-store.ts";

/**
 * Whether a right-edge resting quota capsule should gently recess into a slim edge handle
 * so it never overlaps the right edge of an expanded right sidebar (e.g. Sidebar Browser).
 */
export function shouldAvoidRightSidebarEdge(params: {
  readonly rightSidebarExpanded: boolean;
  readonly edge: QuotaOrbEdge | null;
  readonly dockMode: "dragging" | "compact" | "expanded" | "tucked" | "floating";
}): boolean {
  return params.rightSidebarExpanded && params.edge === "right" && params.dockMode === "tucked";
}

/**
 * Per-context mirror of `sidebarRight.expanded` so the floating quota orb can subscribe eagerly
 * without delaying registration when `sidebarRight` binds asynchronously.
 */
export function createRightSidebarMirror(): {
  readonly expanded: ObservableSnapshot<boolean>;
  readonly bind: (source: ObservableSnapshot<boolean>) => () => void;
} {
  const store = createSnapshotStore<boolean>(false);
  return {
    expanded: store,
    bind: (source) => {
      const sync = (): void => {
        const next = source.getSnapshot();
        if (store.getSnapshot() !== next) store.set(next);
      };
      sync();
      const off = source.subscribe(sync);
      return () => {
        off();
        if (store.getSnapshot()) store.set(false);
      };
    },
  };
}

/** Vertical pixels one orb occupies on the rail (28px orb + 8px list gap, module.css). */
export const ORB_ROW_STEP_PX = 36;
/** Dock surface padding plus the reserved `+N` overflow row height. */
const ORB_RAIL_CHROME_PX = 34;
/** Overflow row height including its top margin (module.css). */
export const ORB_OVERFLOW_ROW_PX = 24;
/**
 * Share of the viewport height the orb rail may claim before folding into `+N`; the default
 * dock position sits around 46% of the viewport, so the rail grows into roughly its own space.
 */
const ORB_RAIL_VIEWPORT_RATIO = 0.45;
/** Mobile keeps the historical compact cap: the rail overlays content on small screens. */
const MOBILE_MAX_ORBS = 3;

/** Stable preference key for one Codex account, independent of list positions. */
export function codexAccountKey(accountId: string): string {
  return `codex:${accountId}`;
}

/**
 * Stable preference key for one Harness account. The identity keeps BOTH the native label and
 * the email (same mailbox on two Providers must not collide), still free of indexes and plan.
 */
export function harnessAccountKey(harnessId: string, identity: string): string {
  const normalized = identity.trim().toLowerCase();
  return `harness:${harnessId}:${normalized.length > 0 ? normalized : "default"}`;
}

/** The identity segment a Harness account contributes to its stable key. */
export function harnessAccountIdentity(account: {
  readonly label?: string;
  readonly email?: string;
  readonly balance?: { readonly label?: string };
}): string {
  const label = account.label?.trim() ?? "";
  const email = account.email?.trim() ?? "";
  if (label.length > 0 && email.length > 0) {
    // Distinct label and email both identify the billing source; join them so same-mailbox
    // Provider accounts never share one key.
    return label.toLowerCase() === email.toLowerCase() ? label : `${label}\u0000${email}`;
  }
  if (label.length > 0) return label;
  if (email.length > 0) return email;
  return account.balance?.label?.trim() ?? "";
}

/**
 * Stable keys for a Harness's reported accounts, order-stable and collision-safe: identical
 * identities inside one Harness report get a `#2`-style suffix so one switch can never govern
 * two accounts.
 */
export function harnessReportedAccountKeys(
  harnessId: string,
  identities: readonly string[],
): string[] {
  const used = new Set<string>();
  const keys: string[] = [];
  for (const identity of identities) {
    let key = harnessAccountKey(harnessId, identity);
    for (let suffix = 2; used.has(key); suffix += 1) {
      key = `${harnessAccountKey(harnessId, identity)}#${String(suffix)}`;
    }
    used.add(key);
    keys.push(key);
  }
  return keys;
}

/**
 * Upper bound of simultaneously visible orbs for the current viewport: every enabled account
 * fits until the rail would exceed its viewport share, then the rest fold into `+N`.
 */
export function computeMaxVisibleOrbs(viewportHeight: number, mobile: boolean): number {
  if (mobile) return MOBILE_MAX_ORBS;
  const safeHeight = Math.max(200, viewportHeight);
  return Math.max(
    1,
    Math.floor((safeHeight * ORB_RAIL_VIEWPORT_RATIO - ORB_RAIL_CHROME_PX) / ORB_ROW_STEP_PX),
  );
}

/** Estimated on-screen height of the vertical orb rail, for anchor clamping. */
export function railHeightPx(orbCount: number, showOverflow: boolean): number {
  return Math.max(1, orbCount) * ORB_ROW_STEP_PX + (showOverflow ? ORB_OVERFLOW_ROW_PX : 2);
}

/**
 * Whether a whole Harness can skip a passive probe: only when every account key ever observed
 * for it is hidden. Harnesses never probed (no known keys) and partially hidden Harnesses are
 * always probed.
 */
export function shouldSkipHarnessProbe(
  harnessId: string,
  hiddenKeys: ReadonlySet<string>,
  knownHarnessAccountKeys: KnownHarnessAccountKeys,
): boolean {
  const known = knownHarnessAccountKeys[harnessId];
  return known !== undefined && known.length > 0 && known.every((key) => hiddenKeys.has(key));
}

/** Which accounts a passive quota fetch should skip, or undefined when nothing is hidden. */
export interface QuotaProbeFilter {
  /** Codex account keys to skip probing individually. */
  readonly hiddenCodexKeys: ReadonlySet<string>;
  /** Harness ids whose every known account is hidden, skipped as a whole. */
  readonly skippedHarnessIds: ReadonlySet<string>;
}

/**
 * Derives the passive-probe filter from the hidden-account preferences; manual refreshes pass
 * no filter so they always probe everything.
 */
export function buildQuotaProbeFilter(
  hiddenAccounts: readonly { readonly key: string; readonly harnessId: string }[],
  knownHarnessAccountKeys: KnownHarnessAccountKeys,
): QuotaProbeFilter | undefined {
  if (hiddenAccounts.length === 0) return undefined;
  const hiddenKeys = new Set(hiddenAccounts.map((account) => account.key));
  const skippedHarnessIds = new Set<string>();
  for (const harnessId of Object.keys(knownHarnessAccountKeys)) {
    if (shouldSkipHarnessProbe(harnessId, hiddenKeys, knownHarnessAccountKeys)) {
      skippedHarnessIds.add(harnessId);
    }
  }
  return {
    hiddenCodexKeys: new Set(
      hiddenAccounts
        .filter((account) => account.harnessId === "codex")
        .map((account) => account.key),
    ),
    skippedHarnessIds,
  };
}

/**
 * Whether a session-published live quota entry must not merge into the orb state. Fully hidden
 * Harnesses are never resurrected from sessions, and a hidden Codex account is not recreated
 * as a placeholder: the session entry carries no account id, so its synthesized key would be
 * bogus and could leak into the hidden-account preferences.
 */
export function shouldBlockLiveQuotaMerge(
  previous: readonly { readonly harnessId: string; readonly accountKey: string }[],
  entry: { readonly harnessId: string },
  hiddenAccounts: readonly { readonly key: string; readonly harnessId: string }[],
  knownHarnessAccountKeys: KnownHarnessAccountKeys,
): boolean {
  const hiddenKeys = new Set(hiddenAccounts.map((account) => account.key));
  if (shouldSkipHarnessProbe(entry.harnessId, hiddenKeys, knownHarnessAccountKeys)) {
    return true;
  }
  if (entry.harnessId === "codex" && hiddenAccounts.some((a) => a.harnessId === "codex")) {
    return !previous.some((account) => account.harnessId === "codex");
  }
  return false;
}

/**
 * Placeholder entries synthesized from a live session carry no stable identity and must neither
 * be hidden nor persisted into the custom ring order.
 */
export function isSortableQuotaAccount(account: { readonly isLivePlaceholder?: boolean }): boolean {
  return account.isLivePlaceholder !== true;
}

/**
 * Applies a user-defined account key order on top of the default quota sort. Temporary live
 * placeholders keep their default slots; only stable accounts are reordered into the remaining
 * stable slots, with newly observed stable accounts following in their default relative order.
 */
export function orderQuotaOrbAccounts<
  T extends { readonly accountKey: string; readonly isLivePlaceholder?: boolean },
>(accounts: readonly T[], customOrder: readonly string[]): readonly T[] {
  if (customOrder.length === 0 || accounts.length <= 1) return accounts;
  const rankByKey = new Map<string, number>();
  customOrder.forEach((key, index) => {
    if (!rankByKey.has(key)) rankByKey.set(key, index);
  });
  if (rankByKey.size === 0) return accounts;
  const stableAccounts = accounts.filter(isSortableQuotaAccount);
  if (stableAccounts.length <= 1) return accounts;
  if (!stableAccounts.some((account) => rankByKey.has(account.accountKey))) return accounts;
  const sortedStable = [...stableAccounts].sort((left, right) => {
    const leftRank = rankByKey.get(left.accountKey);
    const rightRank = rankByKey.get(right.accountKey);
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    return 0;
  });
  let stableCursor = 0;
  return accounts.map((account) =>
    isSortableQuotaAccount(account) ? sortedStable[stableCursor++]! : account,
  );
}

/**
 * Computes the next persisted account order after moving `activeKey` to `overKey`'s slot among
 * `visibleKeys`, preserving any hidden or temporarily absent keys in their saved positions.
 */
export function reorderQuotaOrbAccountKeys(
  visibleKeys: readonly string[],
  existingOrder: readonly string[],
  activeKey: string,
  overKey: string,
): readonly string[] {
  const from = visibleKeys.indexOf(activeKey);
  const to = visibleKeys.indexOf(overKey);
  if (from < 0 || to < 0 || from === to) return existingOrder;

  const nextVisible = [...visibleKeys];
  nextVisible.splice(from, 1);
  nextVisible.splice(to, 0, activeKey);

  const visibleSet = new Set(visibleKeys);
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const key of existingOrder) {
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(key);
    }
  }
  for (const key of visibleKeys) {
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(key);
    }
  }

  let visibleCursor = 0;
  return merged.map((key) => (visibleSet.has(key) ? nextVisible[visibleCursor++]! : key));
}
