import type {
  AccountBalanceSnapshot,
  AccountCreditsSnapshot,
  HostThreadId,
  ThreadUsageInspection,
  ThreadUsageSnapshot,
  ThreadUsageSubagentRollup,
} from "@codexhost/shared-contracts";
import type { RendererModelClient } from "./renderer-model-client.js";
import { RendererMethodUnavailableError } from "./renderer-request-sender.js";
import {
  rendererUsageControlWantsSubagents,
  type RendererUsageControl,
} from "./renderer-usage-control.js";
import { threadIdFromComposerModelTarget } from "./versioned-renderer-adapter.js";

interface ComposerTarget {
  composer: Element;
  hostId: string | null;
  modelTarget: readonly unknown[] | null;
}

type UsageSnapshot = ThreadUsageInspection[
  "usage" | "subagentRollup" | "accountCredits" | "accountBalance"];

// RPC snapshots are schema-parsed JSON. Include nested quota windows, balances and indicators.
function sameUsageSnapshot(previous: UsageSnapshot, next: UsageSnapshot): boolean {
  if (previous === next) return true;
  return previous != null && next != null && JSON.stringify(previous) === JSON.stringify(next);
}

export interface ComposerUsage {
  usage: ThreadUsageSnapshot | null;
  subagentRollup: ThreadUsageSubagentRollup | null;
  accountCredits: AccountCreditsSnapshot | null;
  accountBalance: AccountBalanceSnapshot | null;
}

export function initialComposerUsage(inherited?: ComposerUsage): ComposerUsage {
  return {
    usage: inherited?.usage ?? null,
    subagentRollup: inherited?.subagentRollup ?? null,
    accountCredits: inherited?.accountCredits ?? null,
    accountBalance: inherited?.accountBalance ?? null,
  };
}

export function inspectComposerThreadUsage(
  client: RendererModelClient,
  threadId: HostThreadId,
  refresh?: "exact",
  includeSubagents?: boolean,
): Promise<ThreadUsageInspection> {
  return client.inspectThreadUsage({
    threadId,
    ...(refresh ? { refresh } : {}),
    ...(includeSubagents ? { includeSubagents: true } : {}),
  });
}

export interface ComposerUsageRefreshTarget extends ComposerTarget, ComposerUsage {
  control: { usage?: RendererUsageControl | null };
  usageRequestGeneration: number;
  accountCreditsSupported: boolean;
}

export interface ComposerUsageRefreshContext<T extends ComposerUsageRefreshTarget> {
  composers: ReadonlyMap<Element, T>;
  hasModelControl: () => boolean;
  isDisposed: () => boolean;
  clientFor: (mounted: T) => RendererModelClient | null;
  refreshDraft: (mounted: T) => Promise<void>;
  render: (mounted: T) => void;
  renderUsage: (mounted: T, result: ThreadUsageInspection) => void;
  clearRetryAttempts: (composer: Element) => void;
  shouldRetry: (
    accountCreditsSupported: boolean,
    usage: ThreadUsageSnapshot | null,
    accountCredits?: AccountCreditsSnapshot | null,
    accountBalance?: AccountBalanceSnapshot | null,
  ) => boolean;
  scheduleRetry: (mounted: T) => void;
}

export async function refreshComposerThreadUsage<T extends ComposerUsageRefreshTarget>(
  mounted: T,
  refresh: "exact" | undefined,
  includeSubagents: boolean | undefined,
  context: ComposerUsageRefreshContext<T>,
): Promise<void> {
  const wantsSubagents =
    includeSubagents ?? rendererUsageControlWantsSubagents(mounted.control.usage);
  const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
  if (!threadId) {
    await context.refreshDraft(mounted);
    return;
  }
  if (!context.hasModelControl()) {
    clearComposerUsage(mounted);
    context.clearRetryAttempts(mounted.composer);
    context.render(mounted);
    return;
  }
  const hostId = mounted.hostId;
  const client = context.clientFor(mounted);
  if (!client) return;
  const generation = ++mounted.usageRequestGeneration;
  try {
    const result = await inspectComposerThreadUsage(client, threadId, refresh, wantsSubagents);
    if (
      context.isDisposed() ||
      context.composers.get(mounted.composer) !== mounted ||
      !mounted.composer.isConnected ||
      mounted.usageRequestGeneration !== generation ||
      mounted.hostId !== hostId ||
      context.clientFor(mounted) !== client ||
      threadIdFromComposerModelTarget(mounted.modelTarget) !== threadId ||
      result.threadId !== threadId
    ) {
      return;
    }
    mounted.accountCreditsSupported = result.accountCreditsSupported ?? false;
    context.renderUsage(mounted, result);
    if (
      context.shouldRetry(
        mounted.accountCreditsSupported,
        result.usage,
        result.accountCredits ?? null,
        result.accountBalance ?? null,
      )
    ) {
      context.scheduleRetry(mounted);
    } else {
      context.clearRetryAttempts(mounted.composer);
    }
  } catch (error) {
    if (
      context.composers.get(mounted.composer) === mounted &&
      mounted.usageRequestGeneration === generation &&
      !(error instanceof RendererMethodUnavailableError) &&
      context.shouldRetry(mounted.accountCreditsSupported, null, null)
    ) {
      context.scheduleRetry(mounted);
    }
  }
}

export function clearComposerUsage(current: ComposerUsage): void {
  current.usage = null;
  current.subagentRollup = null;
  current.accountCredits = null;
  current.accountBalance = null;
}

export function updateComposerUsage(
  current: ComposerUsage,
  result: ThreadUsageInspection,
): boolean {
  const { usage, subagentRollup = null, accountCredits = null, accountBalance = null } = result;
  if (
    sameUsageSnapshot(current.usage, usage) &&
    sameUsageSnapshot(current.subagentRollup, subagentRollup) &&
    sameUsageSnapshot(current.accountCredits, accountCredits) &&
    sameUsageSnapshot(current.accountBalance, accountBalance)
  )
    return false;
  current.usage = usage;
  current.subagentRollup = subagentRollup;
  current.accountCredits = accountCredits;
  current.accountBalance = accountBalance;
  return true;
}

export function createComposerUsageSubscriptions<T extends ComposerTarget>(
  composers: ReadonlyMap<Element, T>,
  clientForHost: (hostId: string) => RendererModelClient | null,
  apply: (mounted: T, update: ThreadUsageInspection) => void,
  shouldIncludeSubagents: (mounted: T) => boolean = () => false,
) {
  const subscriptions = new Map<string, { client: RendererModelClient; dispose: () => void }>();

  // Read the live target instead of caching Thread IDs. Desktop can reuse the same Composer
  // for another Thread. Inactive tabs stay current while their Desktop window is visible.
  function* targets(hostId: string, threadId: HostThreadId) {
    for (const mounted of composers.values()) {
      if (
        mounted.hostId === hostId &&
        mounted.composer.isConnected &&
        threadIdFromComposerModelTarget(mounted.modelTarget) === threadId
      ) {
        yield mounted;
      }
    }
  }

  return {
    reconcile(): boolean {
      let changed = false;
      const hosts = new Set<string>();
      for (const mounted of composers.values()) {
        if (mounted.hostId) hosts.add(mounted.hostId);
      }
      for (const [hostId, previous] of subscriptions) {
        if (hosts.has(hostId)) continue;
        subscriptions.delete(hostId);
        previous.dispose();
        changed = true;
      }
      for (const hostId of hosts) {
        const client = clientForHost(hostId);
        const previous = subscriptions.get(hostId);
        if (previous?.client === client) continue;
        if (previous) {
          subscriptions.delete(hostId);
          previous.dispose();
          changed = true;
        }
        if (!client?.subscribeThreadUsage) continue;
        try {
          const dispose = client.subscribeThreadUsage(
            (update) => {
              if (subscriptions.get(hostId)?.client !== client || clientForHost(hostId) !== client)
                return;
              for (const mounted of targets(hostId, update.threadId)) apply(mounted, update);
            },
            (threadId) => !targets(hostId, threadId).next().done,
            globalThis.document,
            (threadId) => {
              for (const mounted of targets(hostId, threadId)) {
                if (shouldIncludeSubagents(mounted)) return true;
              }
              return false;
            },
          );
          subscriptions.set(hostId, { client, dispose });
          changed = true;
        } catch {
          // A missing notification channel must not block request-based usage reads.
        }
      }
      return changed;
    },
    clear(): void {
      for (const subscription of subscriptions.values()) subscription.dispose();
      subscriptions.clear();
    },
  };
}
