import type { HarnessAuthStatus, HarnessId } from "@codexhost/shared-contracts";

import type { UnifiedExternalAccountRow } from "./accounts-list.js";
import { formatHarnessAuthError, resolveCachedQuotaSummary } from "./harness-auth.js";
import type { RendererSettingsMessages } from "./localization.js";

type Messages = RendererSettingsMessages["harnessAuth"];
type Feedback = { state: "loading" | "success" } | { state: "error"; reason: string };

export interface RowQuotaRefresh {
  readonly harnessId: HarnessId;
  readonly accountId: string;
  readonly disabled: boolean;
  readonly feedback: Feedback | undefined;
  readonly run: () => void;
}

/** A status reply can carry the old snapshot even when the provider failed to respond. */
export function standbyRefreshError(
  before: HarnessAuthStatus | undefined,
  after: HarnessAuthStatus,
  accountId: string,
  messages: Messages,
): string | undefined {
  if (after.error) return formatHarnessAuthError(after.error, messages, after.harnessId);
  const slot = after.accounts.find((entry) => entry.id === accountId);
  if (
    before?.harnessId !== after.harnessId ||
    !slot ||
    slot.active ||
    after.activeAccountId === accountId
  ) {
    return messages.quotaAccountChanged;
  }
  const summary = resolveCachedQuotaSummary(slot.cachedQuotaSummary, messages);
  if (summary?.expired) return summary.text;
  const previous = before?.accounts.find((entry) => entry.id === accountId);
  if (
    (!slot.cachedCredits && !slot.cachedBalance) ||
    !slot.cachedQuotaUpdatedAt ||
    slot.cachedQuotaUpdatedAt === previous?.cachedQuotaUpdatedAt
  ) {
    return messages.quotaNoFreshResult;
  }
  return undefined;
}

/** Only a single native source can be addressed by a Harness-level inspect request. */
export function canInspectCurrentAccount(
  item: UnifiedExternalAccountRow,
  sourceCount: number,
): boolean {
  return (
    sourceCount <= 1 && (item.isCurrent || (item.telemetry !== undefined && !item.isSecondarySlot))
  );
}

export function createRowQuotaRefresh(signal: AbortSignal, render: () => void, messages: Messages) {
  const results = new Map<string, Feedback>();
  const pending = new Set<HarnessId>();
  function clear(harnessId?: HarnessId): void {
    for (const [key, feedback] of results) {
      if (feedback.state !== "loading" && (!harnessId || key.startsWith(`${harnessId}:`))) {
        results.delete(key);
      }
    }
  }

  function control(
    harnessId: HarnessId,
    accountId: string,
    disabled: boolean,
    request: () => Promise<void>,
  ): RowQuotaRefresh {
    const key = `${harnessId}:${accountId}`;
    const run = async (): Promise<void> => {
      if (disabled || signal.aborted || pending.has(harnessId)) return;
      pending.add(harnessId);
      results.set(key, { state: "loading" });
      render();
      try {
        await request();
        if (signal.aborted) return;
        results.set(key, { state: "success" });
      } catch (error) {
        const reason =
          error instanceof Error && error.message ? error.message : messages.quotaNoFreshResult;
        results.set(key, { state: "error", reason });
      } finally {
        pending.delete(harnessId);
        if (!signal.aborted) render();
      }
    };
    return {
      harnessId,
      accountId,
      feedback: results.get(key),
      disabled: disabled || pending.has(harnessId),
      run,
    };
  }
  return { control, pending, clear };
}
