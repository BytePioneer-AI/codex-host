import {
  parseHarnessAccountBalance,
  parseHarnessAccountCredits,
  type HarnessUsageSubagentEdge,
  type HostUsage,
  type HostUsageRequest,
} from "@codexhost/harness-adapter";
import { usageSessionTitle } from "@codexhost/harness-adapter/usage-statistics";
import type { StoredDelegationRecordV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import {
  cacheWrite1hPrice,
  type UsagePriceLookup,
} from "@codexhost/session-runtime/usage-metering";
import {
  threadUsageInspectionSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type ThreadSubagentUsageEntry,
  type ThreadUsageInspection,
  type ThreadUsageInspectionParams,
  type ThreadUsageSubagentRollup,
  type UsageStatisticsSession,
  type UsageStatisticsSubagent,
  type UsageStatisticsTotals,
} from "@codexhost/shared-contracts";

const TOKENS_PER_PRICE_UNIT = 1_000_000;
const MODELS_PER_SESSION = 16;
const MAX_SERIALIZED_SUBAGENTS = 200;
const MAX_TREE_DEPTH = 32;
const CODEX_USAGE_HARNESS = "codex-usage";
const TEXT_COLLATOR = new Intl.Collator();

export interface SubagentSessionKey {
  readonly harness: string;
  readonly sessionId: string;
}

export interface SubagentRelationEdge {
  readonly parentHarness: string;
  readonly parentSessionId: string;
  readonly childHarness: string;
  readonly childSessionId: string;
  readonly childTitle?: string;
  readonly parentTitle?: string;
  readonly parentProject?: string;
  readonly childUpdatedAtMs?: number;
}

export interface UsageStatisticsSessionGroupInput {
  readonly harness: string;
  readonly sessionId: string;
  readonly project: string | null;
  readonly title?: string;
  readonly models: ReadonlyMap<string, number>;
  readonly firstAtMs: number;
  readonly lastAtMs: number;
  readonly totals: UsageStatisticsTotals;
}

export interface SessionRollupMetadata {
  readonly title?: string;
  readonly project?: string | null;
}

export interface ThreadSubagentRollupNodeInput {
  readonly threadId: string;
  readonly parentThreadId: string;
  readonly depth: number;
  readonly title?: string;
  readonly requests?: readonly HostUsageRequest[];
  readonly complete: boolean;
  readonly fallbackUsage?: HostUsage | null;
  readonly truncated?: boolean;
}

export function sessionCompositeKey(harness: string, sessionId: string): string {
  return `${harness}\u0000${sessionId}`;
}

export function parseSessionCompositeKey(key: string): SubagentSessionKey {
  const sep = key.indexOf("\u0000");
  return {
    harness: sep >= 0 ? key.slice(0, sep) : "",
    sessionId: sep >= 0 ? key.slice(sep + 1) : key,
  };
}

function emptyTotals(): UsageStatisticsTotals {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheKnownInputTokens: 0,
    cacheHitCachedInputTokens: 0,
    cacheHitInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    costUsd: 0,
    unpricedRequests: 0,
    unmeteredRequests: 0,
  };
}

function addTotals(target: UsageStatisticsTotals, source: UsageStatisticsTotals): void {
  target.requests += source.requests;
  target.inputTokens += source.inputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheWriteInputTokens += source.cacheWriteInputTokens;
  target.cacheKnownInputTokens += source.cacheKnownInputTokens;
  target.cacheHitCachedInputTokens += source.cacheHitCachedInputTokens;
  target.cacheHitInputTokens += source.cacheHitInputTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.costUsd += source.costUsd;
  target.unpricedRequests += source.unpricedRequests;
  target.unmeteredRequests += source.unmeteredRequests;
}

function tokensWithoutCache(totals: UsageStatisticsTotals): number {
  return (
    totals.inputTokens -
    totals.cachedInputTokens -
    totals.cacheWriteInputTokens +
    totals.outputTokens
  );
}

export interface CanonicalSubagentForest {
  readonly parentOf: ReadonlyMap<string, string>;
  readonly childrenOf: ReadonlyMap<string, readonly string[]>;
  readonly edgeByChild: ReadonlyMap<string, SubagentRelationEdge>;
  rootOf(nodeKey: string): string;
  depthFromRoot(nodeKey: string): number;
  descendantsOf(
    rootKey: string,
    maxNodes?: number,
  ): Array<{ key: string; parentKey: string; depth: number }>;
}

/**
 * Builds a deterministic, strictly cycle-free forest from confirmed subagent edges.
 * - Drops self-loops.
 * - First edge for a given child wins (callers supply native edges before Host delegation edges).
 * - Deterministically breaks any cycle by deleting the parent link entering the lexicographically
 *   smallest node in the cycle, so no node is dropped and no traversal can ever loop.
 */
export function buildCanonicalSubagentForest(
  edges: readonly SubagentRelationEdge[],
): CanonicalSubagentForest {
  const parentOf = new Map<string, string>();
  const edgeByChild = new Map<string, SubagentRelationEdge>();

  for (const edge of edges) {
    if (
      !edge.parentHarness ||
      !edge.parentSessionId ||
      !edge.childHarness ||
      !edge.childSessionId
    ) {
      continue;
    }
    const parentKey = sessionCompositeKey(edge.parentHarness, edge.parentSessionId);
    const childKey = sessionCompositeKey(edge.childHarness, edge.childSessionId);
    if (parentKey === childKey) continue;
    const existingParent = parentOf.get(childKey);
    if (existingParent !== undefined) {
      if (existingParent === parentKey) {
        const existingEdge = edgeByChild.get(childKey);
        if (existingEdge) {
          edgeByChild.set(childKey, {
            ...existingEdge,
            ...(existingEdge.childTitle === undefined && edge.childTitle !== undefined
              ? { childTitle: edge.childTitle }
              : {}),
            ...(existingEdge.parentTitle === undefined && edge.parentTitle !== undefined
              ? { parentTitle: edge.parentTitle }
              : {}),
            ...(existingEdge.parentProject === undefined && edge.parentProject !== undefined
              ? { parentProject: edge.parentProject }
              : {}),
            ...(existingEdge.childUpdatedAtMs === undefined && edge.childUpdatedAtMs !== undefined
              ? { childUpdatedAtMs: edge.childUpdatedAtMs }
              : {}),
          });
        }
      }
      continue;
    }
    parentOf.set(childKey, parentKey);
    edgeByChild.set(childKey, edge);
  }

  // Deterministic cycle detection & breaking across all edges.
  const settled = new Set<string>();
  for (const start of [...parentOf.keys()].sort()) {
    if (settled.has(start) || !parentOf.has(start)) continue;
    const path: string[] = [];
    const indexInPath = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && !settled.has(current)) {
      const seenAt = indexInPath.get(current);
      if (seenAt !== undefined) {
        const cycle = path.slice(seenAt);
        let smallest = cycle[0]!;
        for (const node of cycle) {
          if (node < smallest) smallest = node;
        }
        parentOf.delete(smallest);
        edgeByChild.delete(smallest);
        break;
      }
      indexInPath.set(current, path.length);
      path.push(current);
      current = parentOf.get(current);
    }
    for (const node of path) settled.add(node);
  }

  const childrenOf = new Map<string, string[]>();
  for (const [childKey, parentKey] of parentOf) {
    let children = childrenOf.get(parentKey);
    if (!children) {
      children = [];
      childrenOf.set(parentKey, children);
    }
    children.push(childKey);
  }
  for (const list of childrenOf.values()) list.sort();

  const rootOf = (nodeKey: string): string => {
    let current = nodeKey;
    let steps = 0;
    while (steps < MAX_TREE_DEPTH) {
      const parent = parentOf.get(current);
      if (parent === undefined) return current;
      current = parent;
      steps += 1;
    }
    return current;
  };

  const depthFromRoot = (nodeKey: string): number => {
    let current = nodeKey;
    let depth = 0;
    while (depth < MAX_TREE_DEPTH) {
      const parent = parentOf.get(current);
      if (parent === undefined) break;
      current = parent;
      depth += 1;
    }
    return depth;
  };

  const descendantsOf = (
    rootKey: string,
    maxNodes = 2_000,
  ): Array<{ key: string; parentKey: string; depth: number }> => {
    const out: Array<{ key: string; parentKey: string; depth: number }> = [];
    const visited = new Set<string>([rootKey]);
    const visit = (parentKey: string, depth: number): void => {
      if (depth > MAX_TREE_DEPTH || out.length >= maxNodes) return;
      const children = childrenOf.get(parentKey);
      if (!children) return;
      for (const childKey of children) {
        if (out.length >= maxNodes) return;
        if (visited.has(childKey)) continue;
        visited.add(childKey);
        out.push({ key: childKey, parentKey, depth });
        visit(childKey, depth + 1);
      }
    };
    visit(rootKey, 1);
    return out;
  };

  return { parentOf, childrenOf, edgeByChild, rootOf, depthFromRoot, descendantsOf };
}

/**
 * Converts plugin-level native subagent edges (for one Harness) and Host mapping-store records
 * (external `subagent` records and non-detached `delegation` records) into unified edges.
 * Ordinary forks (`forkSource`) and attached Side Chats (`attachedToThreadId`) are never included.
 */
export function collectUnifiedSubagentEdges(input: {
  readonly pluginEdgesByHarness: ReadonlyMap<string, readonly HarnessUsageSubagentEdge[]>;
  readonly hostRecords?: readonly StoredThreadSummaryV1[];
  readonly hostDelegations?: readonly StoredDelegationRecordV1[];
}): SubagentRelationEdge[] {
  const edges: SubagentRelationEdge[] = [];

  // Native plugin edges (e.g. Codex `thread_spawn_edges`) take priority.
  for (const [harness, pluginEdges] of input.pluginEdgesByHarness) {
    for (const edge of pluginEdges) {
      if (
        !edge.parentSessionId ||
        !edge.childSessionId ||
        edge.parentSessionId === edge.childSessionId
      ) {
        continue;
      }
      edges.push({
        parentHarness: harness,
        parentSessionId: edge.parentSessionId,
        childHarness: harness,
        childSessionId: edge.childSessionId,
        ...(edge.childTitle ? { childTitle: edge.childTitle } : {}),
        ...(edge.parentTitle ? { parentTitle: edge.parentTitle } : {}),
        ...(edge.parentCwd ? { parentProject: edge.parentCwd } : {}),
        ...(edge.childUpdatedAtMs !== undefined ? { childUpdatedAtMs: edge.childUpdatedAtMs } : {}),
      });
    }
  }

  const recordsByHostId = new Map<string, StoredThreadSummaryV1>();
  for (const record of input.hostRecords ?? []) {
    recordsByHostId.set(record.hostThreadId, record);
  }

  const resolveHostThread = (
    hostThreadId: string,
    hintHarnessId?: string,
  ): { harness: string; sessionId: string; title?: string; cwd?: string } | null => {
    const record = recordsByHostId.get(hostThreadId);
    if (record) {
      const ref = record.nativeSessionRef;
      if (record.state !== "ready" || !ref) return null;
      const title = usageSessionTitle(record.title);
      return {
        harness: ref.harnessId,
        sessionId: ref.nativeSessionId,
        ...(title ? { title } : {}),
        ...(record.cwd ? { cwd: record.cwd } : {}),
      };
    }
    // Official Codex Threads are not in external mapping-store; their Host Thread ID is the Codex UUID.
    if (
      hintHarnessId === undefined ||
      hintHarnessId === "codex" ||
      hintHarnessId === CODEX_USAGE_HARNESS
    ) {
      return { harness: CODEX_USAGE_HARNESS, sessionId: hostThreadId };
    }
    return null;
  };

  // Host-owned external subagent records (`record.subagent`), excluding forks and Side Chats.
  for (const record of input.hostRecords ?? []) {
    if (!record.subagent) continue;
    const child = resolveHostThread(record.hostThreadId, record.harnessId);
    const parent = resolveHostThread(record.subagent.parentHostThreadId);
    if (!child || !parent) continue;
    const childUpdatedAtMs = Date.parse(record.updatedAt);
    edges.push({
      parentHarness: parent.harness,
      parentSessionId: parent.sessionId,
      childHarness: child.harness,
      childSessionId: child.sessionId,
      ...(child.title ? { childTitle: child.title } : {}),
      ...(parent.title ? { parentTitle: parent.title } : {}),
      ...(parent.cwd ? { parentProject: parent.cwd } : {}),
      ...(Number.isFinite(childUpdatedAtMs) && childUpdatedAtMs > 0 ? { childUpdatedAtMs } : {}),
    });
  }

  // Non-detached Host delegation links (`StoredDelegationRecordV1`).
  for (const delegation of input.hostDelegations ?? []) {
    if (delegation.detached) continue;
    const parent = resolveHostThread(delegation.parentHostThreadId, delegation.sourceHarnessId);
    const child = resolveHostThread(delegation.childHostThreadId, delegation.targetHarnessId);
    if (!parent || !child) continue;
    const childUpdatedAtMs = Date.parse(delegation.updatedAt);
    edges.push({
      parentHarness: parent.harness,
      parentSessionId: parent.sessionId,
      childHarness: child.harness,
      childSessionId: child.sessionId,
      ...(child.title ? { childTitle: child.title } : {}),
      ...(parent.title ? { parentTitle: parent.title } : {}),
      ...(parent.cwd ? { parentProject: parent.cwd } : {}),
      ...(Number.isFinite(childUpdatedAtMs) && childUpdatedAtMs > 0 ? { childUpdatedAtMs } : {}),
    });
  }

  return edges;
}

function sortedTopModels(models: ReadonlyMap<string, number>): string[] {
  return [...models]
    .sort((left, right) => right[1] - left[1] || TEXT_COLLATOR.compare(left[0], right[0]))
    .slice(0, MODELS_PER_SESSION)
    .map(([name]) => name);
}

function compareSessionGroupForTree(
  left: UsageStatisticsSessionGroupInput,
  right: UsageStatisticsSessionGroupInput,
): number {
  return (
    right.totals.costUsd - left.totals.costUsd ||
    tokensWithoutCache(right.totals) - tokensWithoutCache(left.totals) ||
    right.lastAtMs - left.lastAtMs ||
    TEXT_COLLATOR.compare(left.sessionId, right.sessionId)
  );
}

/**
 * Rolls up filtered Usage Statistics sessions recursively under their canonical root session.
 * Every input session contributes to exactly one root, so the sum of rolled-up totals equals the
 * sum of input session totals (strictly preserving global totals across the toggle).
 */
export function rollupUsageStatisticsSessions(input: {
  readonly sessions: readonly UsageStatisticsSessionGroupInput[];
  readonly edges: readonly SubagentRelationEdge[];
  readonly harnessFilter: string | null;
  readonly knownSessionKeys?: ReadonlySet<string>;
  readonly rangeUtcBounds?: { readonly minMs: number; readonly maxMs: number } | null;
  readonly isTimestampInRange?: (timestampMs: number) => boolean;
  readonly hasNarrowingFilter?: boolean;
}): UsageStatisticsSession[] {
  const activeEdges =
    input.harnessFilter === null
      ? input.edges
      : input.edges.filter(
          (edge) =>
            edge.parentHarness === input.harnessFilter && edge.childHarness === input.harnessFilter,
        );
  const forest = buildCanonicalSubagentForest(activeEdges);

  // Collect metadata from edges for roots or children whose metadata may be absent from filtered entries.
  const metaByKey = new Map<string, SessionRollupMetadata>();
  for (const edge of activeEdges) {
    const parentKey = sessionCompositeKey(edge.parentHarness, edge.parentSessionId);
    const childKey = sessionCompositeKey(edge.childHarness, edge.childSessionId);
    if (edge.parentTitle || edge.parentProject) {
      const prev = metaByKey.get(parentKey);
      const title = prev?.title ?? edge.parentTitle;
      metaByKey.set(parentKey, {
        ...(title ? { title } : {}),
        project: prev?.project ?? edge.parentProject ?? null,
      });
    }
    if (edge.childTitle) {
      const prev = metaByKey.get(childKey);
      const title = prev?.title ?? edge.childTitle;
      metaByKey.set(childKey, {
        ...(title ? { title } : {}),
        project: prev?.project ?? null,
      });
    }
  }

  interface RootAccumulator {
    readonly rootKey: string;
    self: UsageStatisticsSessionGroupInput | null;
    readonly descendantsByKey: Map<string, UsageStatisticsSessionGroupInput>;
  }

  const groups = new Map<string, RootAccumulator>();
  for (const session of input.sessions) {
    const key = sessionCompositeKey(session.harness, session.sessionId);
    const rootKey = forest.rootOf(key);
    let group = groups.get(rootKey);
    if (!group) {
      group = { rootKey, self: null, descendantsByKey: new Map() };
      groups.set(rootKey, group);
    }
    if (key === rootKey) {
      group.self = session;
    } else {
      group.descendantsByKey.set(key, session);
    }
  }

  const results: UsageStatisticsSession[] = [];
  for (const group of groups.values()) {
    const rootIdentity = parseSessionCompositeKey(group.rootKey);
    const rootMeta = metaByKey.get(group.rootKey);
    const allDescendants = [...group.descendantsByKey.values()];

    // Check for confirmed descendants whose usage data is completely missing from disk/cache.
    let missingSubagentCount = 0;
    if (input.knownSessionKeys) {
      const expectedDescendants = forest.descendantsOf(group.rootKey);
      for (const desc of expectedDescendants) {
        if (group.descendantsByKey.has(desc.key)) continue;
        if (input.knownSessionKeys.has(desc.key)) continue;
        // If a narrowing date/model/project filter is active, only count missing subagents whose
        // known activity falls within the query range (or has unknown timestamp when unfiltered).
        const edge = forest.edgeByChild.get(desc.key);
        const childUpdatedAtMs = edge?.childUpdatedAtMs;
        if (input.isTimestampInRange && childUpdatedAtMs !== undefined) {
          if (!input.isTimestampInRange(childUpdatedAtMs)) {
            continue;
          }
        } else if (input.rangeUtcBounds && childUpdatedAtMs !== undefined) {
          if (
            childUpdatedAtMs < input.rangeUtcBounds.minMs ||
            childUpdatedAtMs > input.rangeUtcBounds.maxMs
          ) {
            continue;
          }
        } else if (input.hasNarrowingFilter && childUpdatedAtMs === undefined) {
          continue;
        }
        missingSubagentCount += 1;
      }
    }

    if (allDescendants.length === 0 && missingSubagentCount === 0 && group.self !== null) {
      results.push({
        harness: group.self.harness,
        sessionId: group.self.sessionId,
        project: group.self.project,
        ...(group.self.title ? { title: group.self.title } : {}),
        models: sortedTopModels(group.self.models),
        firstAtMs: group.self.firstAtMs,
        lastAtMs: group.self.lastAtMs,
        ...group.self.totals,
      });
      continue;
    }

    // Build tree-ordered subagent breakdown (siblings sorted by cost/tokens/recency).
    const orderedSubagents: UsageStatisticsSubagent[] = [];
    const visitedInTree = new Set<string>([group.rootKey]);
    const treeChildrenByParent = new Map<string, string[]>();
    for (const [descKey] of group.descendantsByKey) {
      // Climb to the nearest ancestor present in this root's filtered subtree (or rootKey).
      let ancestor = forest.parentOf.get(descKey) ?? group.rootKey;
      let hops = 0;
      while (
        ancestor !== group.rootKey &&
        !group.descendantsByKey.has(ancestor) &&
        hops < MAX_TREE_DEPTH
      ) {
        ancestor = forest.parentOf.get(ancestor) ?? group.rootKey;
        hops += 1;
      }
      let siblings = treeChildrenByParent.get(ancestor);
      if (!siblings) {
        siblings = [];
        treeChildrenByParent.set(ancestor, siblings);
      }
      siblings.push(descKey);
    }

    const emitTree = (parentKey: string, depth: number): void => {
      const childKeys = treeChildrenByParent.get(parentKey);
      if (!childKeys) return;
      childKeys.sort((leftKey, rightKey) =>
        compareSessionGroupForTree(
          group.descendantsByKey.get(leftKey)!,
          group.descendantsByKey.get(rightKey)!,
        ),
      );
      for (const childKey of childKeys) {
        if (visitedInTree.has(childKey)) continue;
        visitedInTree.add(childKey);
        const child = group.descendantsByKey.get(childKey)!;
        const directParentKey = forest.parentOf.get(childKey) ?? parentKey;
        const directParent = parseSessionCompositeKey(directParentKey);
        const childTitle = child.title ?? metaByKey.get(childKey)?.title;
        const childIncomplete =
          child.totals.unpricedRequests > 0 || child.totals.unmeteredRequests > 0;
        if (orderedSubagents.length < MAX_SERIALIZED_SUBAGENTS) {
          orderedSubagents.push({
            harness: child.harness,
            sessionId: child.sessionId,
            parentSessionId: directParent.sessionId,
            depth: Math.min(64, Math.max(1, forest.depthFromRoot(childKey) || depth)),
            project: child.project,
            ...(childTitle ? { title: childTitle } : {}),
            models: sortedTopModels(child.models),
            firstAtMs: child.firstAtMs,
            lastAtMs: child.lastAtMs,
            ...(childIncomplete ? { incomplete: true as const } : {}),
            ...child.totals,
          });
        }
        emitTree(childKey, depth + 1);
      }
    };
    emitTree(group.rootKey, 1);

    const combinedTotals = emptyTotals();
    const selfTotals = group.self ? { ...group.self.totals } : emptyTotals();
    const combinedModels = new Map<string, number>();
    let firstAtMs = group.self ? group.self.firstAtMs : Number.MAX_SAFE_INTEGER;
    let lastAtMs = group.self ? group.self.lastAtMs : 0;

    if (group.self) {
      addTotals(combinedTotals, group.self.totals);
      for (const [model, count] of group.self.models) {
        combinedModels.set(model, (combinedModels.get(model) ?? 0) + count);
      }
    }

    let anySubagentIncomplete = missingSubagentCount > 0;
    for (const child of allDescendants) {
      addTotals(combinedTotals, child.totals);
      for (const [model, count] of child.models) {
        combinedModels.set(model, (combinedModels.get(model) ?? 0) + count);
      }
      if (child.firstAtMs < firstAtMs) firstAtMs = child.firstAtMs;
      if (child.lastAtMs > lastAtMs) lastAtMs = child.lastAtMs;
      if (child.totals.unpricedRequests > 0 || child.totals.unmeteredRequests > 0) {
        anySubagentIncomplete = true;
      }
    }

    if (firstAtMs === Number.MAX_SAFE_INTEGER) firstAtMs = lastAtMs;
    const title = group.self?.title ?? rootMeta?.title;
    const project =
      group.self?.project ??
      rootMeta?.project ??
      allDescendants.find((child) => child.project !== null)?.project ??
      null;

    results.push({
      harness: rootIdentity.harness,
      sessionId: rootIdentity.sessionId,
      project,
      ...(title ? { title } : {}),
      models: sortedTopModels(combinedModels),
      firstAtMs,
      lastAtMs,
      ...combinedTotals,
      selfTotals,
      subagentCount: allDescendants.length + missingSubagentCount,
      ...(orderedSubagents.length > 0 ? { subagents: orderedSubagents } : {}),
      ...(anySubagentIncomplete ? { subagentIncomplete: true as const } : {}),
      ...(missingSubagentCount > 0 ? { missingSubagentCount } : {}),
    });
  }

  return results;
}

interface SummarizedNode {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  totalCostUsd?: number;
  costSource?: "publicPrice" | "native";
  unpricedModels?: string[];
  incomplete: boolean;
  pricedCount: number;
  hasTokens: boolean;
}

function hasCumulativeFallbackUsage(usage: HostUsage | null | undefined): boolean {
  if (!usage) return false;
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.totalTokens !== undefined ||
    usage.totalCostUsd !== undefined
  );
}

function summarizeRequestsForRollup(
  requests: readonly HostUsageRequest[],
  complete: boolean,
  prices: UsagePriceLookup,
  fallbackUsage?: HostUsage | null,
): SummarizedNode {
  if (requests.length === 0 && fallbackUsage) {
    const hasTokens =
      fallbackUsage.inputTokens !== undefined ||
      fallbackUsage.outputTokens !== undefined ||
      fallbackUsage.totalTokens !== undefined;
    const hasCumulative = hasCumulativeFallbackUsage(fallbackUsage);
    const inputTokens = fallbackUsage.inputTokens;
    const outputTokens = fallbackUsage.outputTokens;
    const totalTokens =
      fallbackUsage.totalTokens ??
      (inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens
        : undefined);
    const hasNonZeroTokens =
      (inputTokens ?? 0) > 0 || (outputTokens ?? 0) > 0 || (totalTokens ?? 0) > 0;
    const missingFallbackCost = hasNonZeroTokens && fallbackUsage.totalCostUsd === undefined;
    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(fallbackUsage.cachedInputTokens !== undefined
        ? { cachedInputTokens: fallbackUsage.cachedInputTokens }
        : {}),
      ...(fallbackUsage.cacheWriteInputTokens !== undefined
        ? { cacheWriteInputTokens: fallbackUsage.cacheWriteInputTokens }
        : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(fallbackUsage.totalCostUsd !== undefined
        ? { totalCostUsd: fallbackUsage.totalCostUsd }
        : {}),
      ...(fallbackUsage.costSource ? { costSource: fallbackUsage.costSource } : {}),
      ...(fallbackUsage.unpricedModels?.length
        ? { unpricedModels: [...fallbackUsage.unpricedModels] }
        : {}),
      incomplete:
        !complete ||
        !hasCumulative ||
        Boolean(fallbackUsage.unpricedModels?.length) ||
        missingFallbackCost,
      pricedCount: fallbackUsage.totalCostUsd !== undefined ? 1 : 0,
      hasTokens,
    };
  }

  if (requests.length === 0) {
    if (!complete) {
      return { incomplete: true, pricedCount: 0, hasTokens: false };
    }
    return {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      costSource: "publicPrice",
      incomplete: false,
      pricedCount: 1,
      hasTokens: true,
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let allCacheReadKnown = true;
  let allCacheWriteKnown = true;
  let totalCostUsd = 0;
  let pricedCount = 0;
  let missingCostInputs = false;
  const unpriced = new Set<string>();

  for (const request of requests) {
    inputTokens += request.inputTokens;
    outputTokens += request.outputTokens;
    if (request.cachedInputTokens === undefined) {
      allCacheReadKnown = false;
    } else {
      cachedInputTokens += request.cachedInputTokens;
    }
    if (request.cacheWriteInputTokens === undefined) {
      allCacheWriteKnown = false;
    } else {
      cacheWriteInputTokens += request.cacheWriteInputTokens;
    }

    const cacheRead = request.cachedInputTokens;
    const cacheWrite = request.cacheWriteInputTokens;
    if (request.model === undefined || cacheRead === undefined || cacheWrite === undefined) {
      missingCostInputs = true;
      continue;
    }
    const price = prices.find(request.model, request.provider);
    const cacheWrite1h = request.cacheWrite1hInputTokens ?? 0;
    const cacheWrite5m = Math.max(0, cacheWrite - cacheWrite1h);
    if (
      !price ||
      (cacheRead > 0 && price.cacheRead === undefined) ||
      (cacheWrite5m > 0 && price.cacheWrite === undefined)
    ) {
      unpriced.add(request.model);
      continue;
    }
    pricedCount += 1;
    totalCostUsd +=
      ((request.inputTokens - cacheRead - cacheWrite) * price.input +
        cacheRead * (price.cacheRead ?? 0) +
        cacheWrite5m * (price.cacheWrite ?? 0) +
        cacheWrite1h * cacheWrite1hPrice(price) +
        request.outputTokens * price.output) /
      TOKENS_PER_PRICE_UNIT;
  }

  const unpricedModels = [...unpriced].sort();
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(allCacheReadKnown ? { cachedInputTokens } : {}),
    ...(allCacheWriteKnown ? { cacheWriteInputTokens } : {}),
    ...(pricedCount > 0 ? { totalCostUsd, costSource: "publicPrice" as const } : {}),
    ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
    incomplete: !complete || missingCostInputs || unpricedModels.length > 0,
    pricedCount,
    hasTokens: true,
  };
}

function toContributionFields(node: SummarizedNode) {
  return {
    ...(node.inputTokens !== undefined ? { inputTokens: node.inputTokens } : {}),
    ...(node.cachedInputTokens !== undefined ? { cachedInputTokens: node.cachedInputTokens } : {}),
    ...(node.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: node.cacheWriteInputTokens }
      : {}),
    ...(node.outputTokens !== undefined ? { outputTokens: node.outputTokens } : {}),
    ...(node.totalTokens !== undefined ? { totalTokens: node.totalTokens } : {}),
    ...(node.totalCostUsd !== undefined ? { totalCostUsd: node.totalCostUsd } : {}),
    ...(node.costSource !== undefined ? { costSource: node.costSource } : {}),
    ...(node.unpricedModels?.length ? { unpricedModels: node.unpricedModels } : {}),
    ...(node.incomplete ? { incomplete: true } : {}),
  };
}

const SESSION_LOCAL_ORDINAL_REQUEST_ID = /^(?:step|turn|msg|item):\d+$/iu;

function inheritedRequestFingerprint(request: HostUsageRequest): string | null {
  // Session-local ordinal IDs (such as Antigravity `step:<index>`) are only unique within their own
  // native session and must never be conflated across distinct sessions.
  if (SESSION_LOCAL_ORDINAL_REQUEST_ID.test(request.requestId)) return null;
  return [
    request.requestId,
    request.provider ?? "",
    request.model ?? "",
    request.inputTokens,
    request.cachedInputTokens ?? "",
    request.cacheWriteInputTokens ?? "",
    request.cacheWrite1hInputTokens ?? "",
    request.outputTokens,
  ].join("\0");
}

/**
 * Computes the recursive Usage popover rollup across `self + confirmed descendants`.
 * Deduplicates requests within each session by `requestId`, and only deduplicates inherited
 * requests across ancestor -> descendant chains when the exact request fingerprint matches a
 * non-ordinal request from an ancestor so distinct sessions with local IDs never collide.
 */
export function buildThreadUsageSubagentRollup(input: {
  readonly selfRequests: readonly HostUsageRequest[];
  readonly selfComplete: boolean;
  readonly selfUsage: HostUsage | null;
  readonly descendants: readonly ThreadSubagentRollupNodeInput[];
  readonly prices: UsagePriceLookup;
  readonly truncated?: boolean;
}): ThreadUsageSubagentRollup | undefined {
  if (input.descendants.length === 0) return undefined;

  const dedupeNodeRequests = (
    requests: readonly HostUsageRequest[],
    ancestorFingerprints?: ReadonlySet<string>,
  ): { readonly deduped: HostUsageRequest[]; readonly fingerprints: Set<string> } => {
    const seenLocal = new Set<string>();
    const fingerprints = new Set<string>(ancestorFingerprints);
    const deduped: HostUsageRequest[] = [];
    for (const request of requests) {
      if (seenLocal.has(request.requestId)) continue;
      seenLocal.add(request.requestId);
      const fp = inheritedRequestFingerprint(request);
      if (fp !== null && ancestorFingerprints?.has(fp)) continue;
      if (fp !== null) fingerprints.add(fp);
      deduped.push(request);
    }
    return { deduped, fingerprints };
  };

  const { deduped: selfDeduped, fingerprints: selfFingerprints } = dedupeNodeRequests(
    input.selfRequests,
  );
  const selfSummary = summarizeRequestsForRollup(
    selfDeduped,
    input.selfComplete,
    input.prices,
    selfDeduped.length === 0 ? input.selfUsage : null,
  );

  const subagentEntries: ThreadSubagentUsageEntry[] = [];
  let incompleteSubagentCount = 0;

  let totalInput = 0;
  let hasInput = false;
  let totalOutput = 0;
  let hasOutput = false;
  let totalTokens = 0;
  let hasTotalTokens = false;
  let totalCacheRead = 0;
  let cacheReadKnownCount = 0;
  let cacheReadNodeCount = 0;
  let totalCacheWrite = 0;
  let cacheWriteKnownCount = 0;
  let totalCostUsd = 0;
  let hasCost = false;
  let costSource: "publicPrice" | "native" | undefined;
  const allUnpriced = new Set<string>();

  const accumulateNode = (summary: SummarizedNode): void => {
    if (summary.inputTokens !== undefined) {
      totalInput += summary.inputTokens;
      hasInput = true;
      cacheReadNodeCount += 1;
      if (summary.cachedInputTokens !== undefined) {
        totalCacheRead += summary.cachedInputTokens;
        cacheReadKnownCount += 1;
      }
      if (summary.cacheWriteInputTokens !== undefined) {
        totalCacheWrite += summary.cacheWriteInputTokens;
        cacheWriteKnownCount += 1;
      }
    }
    if (summary.outputTokens !== undefined) {
      totalOutput += summary.outputTokens;
      hasOutput = true;
    }
    if (summary.totalTokens !== undefined) {
      totalTokens += summary.totalTokens;
      hasTotalTokens = true;
    }
    if (summary.totalCostUsd !== undefined) {
      totalCostUsd += summary.totalCostUsd;
      hasCost = true;
      costSource = costSource ?? summary.costSource ?? "publicPrice";
    }
    for (const model of summary.unpricedModels ?? []) allUnpriced.add(model);
  };

  accumulateNode(selfSummary);

  const seenThreads = new Set<string>();
  const ancestorFingerprintsByThread = new Map<string, Set<string>>();
  let totalDescendants = 0;
  let anyTruncated = Boolean(input.truncated);
  for (const descendant of input.descendants) {
    if (seenThreads.has(descendant.threadId)) continue;
    seenThreads.add(descendant.threadId);
    totalDescendants += 1;
    if (descendant.truncated) anyTruncated = true;

    const parentFingerprints =
      ancestorFingerprintsByThread.get(descendant.parentThreadId) ?? selfFingerprints;
    const hasRawRequests = (descendant.requests?.length ?? 0) > 0;
    const { deduped, fingerprints } = descendant.requests
      ? dedupeNodeRequests(descendant.requests, parentFingerprints)
      : { deduped: [], fingerprints: new Set<string>(parentFingerprints) };
    ancestorFingerprintsByThread.set(descendant.threadId, fingerprints);
    const summary = summarizeRequestsForRollup(
      deduped,
      descendant.complete,
      input.prices,
      hasRawRequests ? null : descendant.fallbackUsage,
    );
    accumulateNode(summary);
    if (summary.incomplete) incompleteSubagentCount += 1;

    if (subagentEntries.length < MAX_SERIALIZED_SUBAGENTS) {
      const sanitizedTitle = descendant.title ? usageSessionTitle(descendant.title) : undefined;
      subagentEntries.push({
        threadId: descendant.threadId,
        parentThreadId: descendant.parentThreadId,
        depth: Math.min(64, Math.max(1, descendant.depth)),
        ...(sanitizedTitle ? { title: sanitizedTitle } : {}),
        ...toContributionFields(summary),
      });
    } else {
      anyTruncated = true;
    }
  }

  if (totalDescendants === 0) return undefined;

  const unpricedModels = [...allUnpriced].sort();
  const incomplete =
    selfSummary.incomplete ||
    incompleteSubagentCount > 0 ||
    unpricedModels.length > 0 ||
    anyTruncated;

  return {
    subagentCount: totalDescendants,
    ...(hasInput ? { inputTokens: totalInput } : {}),
    ...(cacheReadNodeCount > 0 && cacheReadKnownCount === cacheReadNodeCount
      ? { cachedInputTokens: totalCacheRead }
      : {}),
    ...(cacheWriteKnownCount > 0 ? { cacheWriteInputTokens: totalCacheWrite } : {}),
    ...(hasOutput ? { outputTokens: totalOutput } : {}),
    ...(hasTotalTokens ? { totalTokens } : {}),
    ...(hasCost ? { totalCostUsd, costSource: costSource ?? "publicPrice" } : {}),
    ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
    incomplete,
    ...(incompleteSubagentCount > 0 ? { incompleteSubagentCount } : {}),
    self: toContributionFields(selfSummary),
    subagents: subagentEntries,
  };
}

/**
 * Recursively collects confirmed Host-recorded subagent (`record.subagent`) and non-detached
 * delegation (`StoredDelegationRecordV1`) descendants of `rootThreadId` for the Usage popover.
 * Ordinary forks (`forkSource`) and attached Side Chats (`attachedToThreadId`) are excluded.
 */
export async function readHostDelegationDescendants(input: {
  readonly rootThreadId: string;
  readonly records: readonly StoredThreadSummaryV1[];
  readonly delegations: readonly StoredDelegationRecordV1[];
  readonly excludeThreadIds?: ReadonlySet<string>;
  readonly seedNodes?: readonly { readonly threadId: string; readonly depth: number }[];
  readonly readThreadUsage: (threadId: string) => Promise<{
    readonly requests?: readonly HostUsageRequest[];
    readonly complete: boolean;
    readonly fallbackUsage?: HostUsage | null;
    readonly nativeSubagents?: readonly ThreadSubagentRollupNodeInput[];
  }>;
}): Promise<ThreadSubagentRollupNodeInput[]> {
  const childrenByParent = new Map<string, Array<{ childId: string; title?: string }>>();
  const titleById = new Map<string, string>();
  const addChild = (parentId: string, childId: string, title?: string): void => {
    if (!parentId || !childId || parentId === childId) return;
    let list = childrenByParent.get(parentId);
    if (!list) {
      list = [];
      childrenByParent.set(parentId, list);
    }
    if (!list.some((item) => item.childId === childId)) {
      list.push({ childId, ...(title ? { title } : {}) });
    }
  };
  for (const record of input.records) {
    const title = usageSessionTitle(record.title);
    if (title) titleById.set(record.hostThreadId, title);
    if (record.subagent) {
      addChild(record.subagent.parentHostThreadId, record.hostThreadId, title);
    }
  }
  for (const delegation of input.delegations) {
    if (delegation.detached) continue;
    addChild(
      delegation.parentHostThreadId,
      delegation.childHostThreadId,
      titleById.get(delegation.childHostThreadId),
    );
  }

  const visited = new Set<string>([input.rootThreadId, ...(input.excludeThreadIds ?? [])]);
  const seeds: Array<{ threadId: string; depth: number }> = [
    { threadId: input.rootThreadId, depth: 0 },
    ...(input.seedNodes ?? []),
  ];
  if (!seeds.some((seed) => childrenByParent.has(seed.threadId))) return [];

  const nodes: ThreadSubagentRollupNodeInput[] = [];
  let truncated = false;
  const expandFrom = async (parentId: string, parentDepth: number): Promise<void> => {
    const nextDepth = parentDepth + 1;
    const children = childrenByParent.get(parentId);
    if (!children || children.length === 0) return;
    if (nextDepth > MAX_TREE_DEPTH) {
      if (children.some((child) => !visited.has(child.childId))) truncated = true;
      return;
    }
    for (const child of children) {
      if (visited.has(child.childId)) continue;
      if (nodes.length >= MAX_SERIALIZED_SUBAGENTS) {
        truncated = true;
        return;
      }
      visited.add(child.childId);
      const data = await input.readThreadUsage(child.childId);
      nodes.push({
        threadId: child.childId,
        parentThreadId: parentId,
        depth: nextDepth,
        ...(child.title ? { title: child.title } : {}),
        ...(data.requests ? { requests: data.requests } : {}),
        complete: data.complete,
        ...(data.fallbackUsage !== undefined ? { fallbackUsage: data.fallbackUsage } : {}),
      });
      await expandFrom(child.childId, nextDepth);
      if (data.nativeSubagents && data.nativeSubagents.length > 0) {
        const addedNative: Array<{ threadId: string; depth: number }> = [];
        for (const sub of data.nativeSubagents) {
          if (sub.truncated) truncated = true;
          if (visited.has(sub.threadId)) continue;
          if (nodes.length >= MAX_SERIALIZED_SUBAGENTS) {
            truncated = true;
            break;
          }
          visited.add(sub.threadId);
          const subDepth = Math.min(MAX_TREE_DEPTH, nextDepth + Math.max(1, sub.depth));
          nodes.push({ ...sub, depth: subDepth });
          addedNative.push({ threadId: sub.threadId, depth: subDepth });
        }
        for (const nativeNode of addedNative) {
          await expandFrom(nativeNode.threadId, nativeNode.depth);
        }
      }
    }
  };
  for (const seed of seeds) {
    if (nodes.length >= MAX_SERIALIZED_SUBAGENTS) {
      const remaining = childrenByParent.get(seed.threadId);
      if (remaining?.some((child) => !visited.has(child.childId))) truncated = true;
      break;
    }
    await expandFrom(seed.threadId, seed.depth);
  }
  if (truncated && nodes.length > 0) {
    const last = nodes[nodes.length - 1]!;
    nodes[nodes.length - 1] = { ...last, truncated: true };
  }
  return nodes;
}

/**
 * Collects deduplicated usage-update notification targets including the seed thread IDs,
 * provider-native ancestors, and Host-recorded subagent / non-detached delegation ancestors.
 */
export async function collectUsageNotificationTargets(
  seedThreadIds: Iterable<string>,
  deps: {
    readonly nativeAncestors?: (threadId: string) => readonly string[];
    readonly listSummaries: () => Promise<readonly StoredThreadSummaryV1[]>;
    readonly listDelegations: () => Promise<readonly StoredDelegationRecordV1[]>;
  },
): Promise<string[]> {
  const notified = new Set<string>();
  const queue: string[] = [];
  const enqueue = (threadId: string | undefined): void => {
    if (!threadId || notified.has(threadId)) return;
    notified.add(threadId);
    queue.push(threadId);
  };
  for (const id of seedThreadIds) enqueue(id);
  if (queue.length === 0) return [];

  const [records, delegations] = await Promise.all([
    deps.listSummaries().catch(() => []),
    deps.listDelegations().catch(() => []),
  ]);
  const hostParentByChild = new Map<string, string>();
  for (const record of records) {
    if (
      record.subagent?.parentHostThreadId &&
      record.subagent.parentHostThreadId !== record.hostThreadId
    ) {
      hostParentByChild.set(record.hostThreadId, record.subagent.parentHostThreadId);
    }
  }
  for (const delegation of delegations) {
    if (
      !delegation.detached &&
      delegation.parentHostThreadId &&
      delegation.parentHostThreadId !== delegation.childHostThreadId &&
      !hostParentByChild.has(delegation.childHostThreadId)
    ) {
      hostParentByChild.set(delegation.childHostThreadId, delegation.parentHostThreadId);
    }
  }

  for (
    let index = 0;
    index < queue.length && notified.size < MAX_SERIALIZED_SUBAGENTS + 1;
    index++
  ) {
    const current = queue[index]!;
    if (deps.nativeAncestors) {
      for (const ancestor of deps.nativeAncestors(current)) enqueue(ancestor);
    }
    let hostParent = hostParentByChild.get(current);
    let hops = 0;
    while (hostParent && hops < MAX_TREE_DEPTH) {
      enqueue(hostParent);
      hostParent = hostParentByChild.get(hostParent);
      hops += 1;
    }
  }
  return [...notified];
}

/**
 * Inspects recursive subagent rollup for an External Thread using Host-recorded subagent and
 * non-detached delegation links, reading each child's live meter, persisted summary, or official
 * Codex usage without duplicating requests.
 */
export async function inspectExternalThreadSubagentRollup(input: {
  readonly rootThreadId: string;
  readonly selfRequests: readonly HostUsageRequest[];
  readonly selfComplete: boolean;
  readonly selfUsage: HostUsage | null;
  readonly listSummaries: () => Promise<readonly StoredThreadSummaryV1[]>;
  readonly listDelegations: () => Promise<readonly StoredDelegationRecordV1[]>;
  readonly readChildUsage: (threadId: string) => Promise<{
    readonly requests?: readonly HostUsageRequest[];
    readonly complete: boolean;
    readonly fallbackUsage?: HostUsage | null;
    readonly nativeSubagents?: readonly ThreadSubagentRollupNodeInput[];
  }>;
  readonly prices: UsagePriceLookup;
}): Promise<ThreadUsageSubagentRollup | undefined> {
  const [records, delegations] = await Promise.all([
    input.listSummaries().catch(() => []),
    input.listDelegations().catch(() => []),
  ]);
  const descendants = await readHostDelegationDescendants({
    rootThreadId: input.rootThreadId,
    records,
    delegations,
    readThreadUsage: input.readChildUsage,
  });
  if (descendants.length === 0) return undefined;
  return buildThreadUsageSubagentRollup({
    selfRequests: input.selfRequests,
    selfComplete: input.selfComplete,
    selfUsage: input.selfUsage,
    descendants,
    prices: input.prices,
  });
}

export interface HostRollupInspector {
  readonly readObserved: (
    threadId: string,
    includeSubagents: boolean,
    readExtraDescendants?: (
      seen: ReadonlySet<string>,
      discoveredNative: readonly ThreadSubagentRollupNodeInput[],
    ) => Promise<readonly ThreadSubagentRollupNodeInput[]>,
  ) => Promise<{
    readonly usage: HostUsage | null;
    readonly subagentRollup?: ThreadUsageSubagentRollup;
  }>;
  readonly readObservedSnapshot: (threadId: string) => Promise<{
    readonly usage: HostUsage | null;
    readonly requests: readonly HostUsageRequest[];
    readonly complete: boolean;
  }>;
  readonly readObservedSubagents?: (
    threadId: string,
  ) => Promise<readonly ThreadSubagentRollupNodeInput[]>;
  readonly locateChild: (threadId: string) => Promise<
    | { readonly kind: "official" }
    | { readonly kind: "error" }
    | {
        readonly kind: "external";
        readonly requests?: readonly HostUsageRequest[] | undefined;
        readonly metered: boolean;
        readonly complete: boolean;
        readonly fallbackUsage: HostUsage | null;
      }
  >;
  readonly listSummaries: () => Promise<readonly StoredThreadSummaryV1[]>;
  readonly listDelegations: () => Promise<readonly StoredDelegationRecordV1[]>;
  readonly lookupPrices: () => Promise<UsagePriceLookup>;
  readonly noteMissingPrice: () => void;
}

function makeChildReader(inspector: HostRollupInspector) {
  return async (childId: string) => {
    const child = await inspector.locateChild(childId);
    if (child.kind === "official") {
      const snap = await inspector.readObservedSnapshot(childId);
      const nativeSubagents = inspector.readObservedSubagents
        ? await inspector.readObservedSubagents(childId).catch(() => [])
        : [];
      return {
        requests: snap.requests,
        complete: snap.complete,
        fallbackUsage: snap.usage,
        ...(nativeSubagents.length > 0 ? { nativeSubagents } : {}),
      };
    }
    if (child.kind === "error") return { complete: false, fallbackUsage: null };
    return {
      ...(child.metered && child.requests ? { requests: child.requests } : {}),
      complete: child.metered ? child.complete : hasCumulativeFallbackUsage(child.fallbackUsage),
      fallbackUsage: child.fallbackUsage,
    };
  };
}

/** Inspect official Thread usage plus recursive Codex + Host delegation subagent rollup. */
export async function inspectOfficialThreadWithRollup(
  threadId: string,
  includeSubagents: boolean,
  inspector: HostRollupInspector,
): Promise<{
  readonly usage: HostUsage | null;
  readonly subagentRollup?: ThreadUsageSubagentRollup;
}> {
  const readChildUsage = makeChildReader(inspector);
  return inspector.readObserved(threadId, includeSubagents, async (seen, discoveredNative) =>
    readHostDelegationDescendants({
      rootThreadId: threadId,
      records: await inspector.listSummaries().catch(() => []),
      delegations: await inspector.listDelegations().catch(() => []),
      excludeThreadIds: seen,
      seedNodes: discoveredNative.map((node) => ({ threadId: node.threadId, depth: node.depth })),
      readThreadUsage: readChildUsage,
    }),
  );
}

/** Convenience wrapper binding Host-side observed usage + mapping repository. */
export function collectHostUsageNotificationTargets(
  seedThreadIds: Iterable<string>,
  observed: { ancestorSessionIds(threadId: string): readonly string[] },
  repository: {
    listSummaries: () => Promise<readonly StoredThreadSummaryV1[]>;
    listDelegations: () => Promise<readonly StoredDelegationRecordV1[]>;
  },
): Promise<string[]> {
  return collectUsageNotificationTargets(seedThreadIds, {
    nativeAncestors: (id) => observed.ancestorSessionIds(id),
    listSummaries: () => repository.listSummaries(),
    listDelegations: () => repository.listDelegations(),
  });
}

export function createHostRollupInspector(deps: {
  readonly observed: {
    readWithSubagents: HostRollupInspector["readObserved"];
    readSnapshot: HostRollupInspector["readObservedSnapshot"];
    readNativeSubagents?: HostRollupInspector["readObservedSubagents"];
  };
  readonly repository: {
    listSummaries: HostRollupInspector["listSummaries"];
    listDelegations: HostRollupInspector["listDelegations"];
  };
  readonly prices: {
    lookup: HostRollupInspector["lookupPrices"];
    missing: HostRollupInspector["noteMissingPrice"];
  };
  readonly locateChild: HostRollupInspector["locateChild"];
}): HostRollupInspector {
  return {
    readObserved: (id, inc, extra) => deps.observed.readWithSubagents(id, inc, extra),
    readObservedSnapshot: (id) => deps.observed.readSnapshot(id),
    ...(deps.observed.readNativeSubagents
      ? { readObservedSubagents: (id: string) => deps.observed.readNativeSubagents!(id) }
      : {}),
    listSummaries: () => deps.repository.listSummaries(),
    listDelegations: () => deps.repository.listDelegations(),
    lookupPrices: () => deps.prices.lookup(),
    noteMissingPrice: () => deps.prices.missing(),
    locateChild: deps.locateChild,
  };
}

/** Inspects official or external Thread subagent rollup with a single compact call site. */
export async function inspectAnyThreadSubagentRollup(input: {
  readonly threadId: string;
  readonly includeSubagents: boolean;
  readonly kind: "official" | "external";
  readonly self?: {
    readonly requests?: readonly HostUsageRequest[] | undefined;
    readonly metered: boolean;
    readonly complete: boolean;
    readonly usage: HostUsage | null;
  };
  readonly inspector: HostRollupInspector;
}): Promise<{
  readonly usage: HostUsage | null;
  readonly subagentRollup?: ThreadUsageSubagentRollup;
}> {
  if (input.kind === "official") {
    return inspectOfficialThreadWithRollup(input.threadId, input.includeSubagents, input.inspector);
  }
  const usage = input.self?.usage ?? null;
  let subagentRollup: ThreadUsageSubagentRollup | undefined;
  if (input.includeSubagents && input.self) {
    subagentRollup = await inspectExternalThreadSubagentRollup({
      rootThreadId: input.threadId,
      selfRequests: input.self.metered && input.self.requests ? input.self.requests : [],
      selfComplete: input.self.metered ? input.self.complete : hasCumulativeFallbackUsage(usage),
      selfUsage: usage,
      listSummaries: input.inspector.listSummaries,
      listDelegations: input.inspector.listDelegations,
      readChildUsage: makeChildReader(input.inspector),
      prices: await input.inspector.lookupPrices(),
    });
    if (subagentRollup?.unpricedModels?.length) input.inspector.noteMissingPrice();
  }
  return subagentRollup ? { usage, subagentRollup } : { usage };
}

export interface ThreadUsageInspectHostContext {
  readonly inspector: HostRollupInspector;
  readonly waitForPlugins: () => Promise<void>;
  readonly currentCodexAccountId: () => Promise<string | null>;
  readonly refreshOfficialRateLimits: (accountId: string) => Promise<unknown>;
  readonly officialAccountCredits: (accountId: string | undefined) => AccountCreditsSnapshot | null;
  readonly inspectExternal: (
    threadId: string,
    refresh: "exact" | undefined,
  ) => Promise<{
    readonly usage: HostUsage | null;
    readonly selfRequests?: readonly HostUsageRequest[] | undefined;
    readonly selfMetered: boolean;
    readonly selfComplete: boolean;
    readonly session?: { readAccountCredits?: () => Promise<unknown> } | undefined;
    readonly adapter?:
      | {
          credits?: () => unknown;
          refreshCredits?: () => unknown;
          balance?: () => unknown;
          refreshBalance?: () => unknown;
        }
      | undefined;
  }>;
}

/**
 * Orchestrates `codexhost/thread/usage/inspect` for official and external Threads, including
 * optional recursive subagent rollup when `params.includeSubagents === true`.
 */
export async function runThreadUsageInspection(
  params: ThreadUsageInspectionParams,
  kind: "official" | "external",
  ctx: ThreadUsageInspectHostContext,
): Promise<ThreadUsageInspection> {
  if (kind === "official") {
    await ctx.waitForPlugins();
    const accountId = await ctx.currentCodexAccountId();
    if (accountId) await ctx.refreshOfficialRateLimits(accountId);
    const accountCredits = ctx.officialAccountCredits(accountId ?? undefined);
    const inspected = await inspectAnyThreadSubagentRollup({
      threadId: params.threadId,
      includeSubagents: params.includeSubagents === true,
      kind: "official",
      inspector: ctx.inspector,
    });
    return threadUsageInspectionSchema.parse({
      threadId: params.threadId,
      usage: inspected.usage,
      accountCreditsSupported: true,
      ...(accountCredits ? { accountCredits } : {}),
      ...(inspected.subagentRollup ? { subagentRollup: inspected.subagentRollup } : {}),
    });
  }

  const ext = await ctx.inspectExternal(params.threadId, params.refresh);
  const { session, adapter } = ext;
  if (!session?.readAccountCredits && adapter?.credits && adapter.refreshCredits) {
    void Promise.resolve()
      .then(() => adapter.refreshCredits?.())
      .catch(() => undefined);
  }
  if (adapter?.balance && adapter.refreshBalance) {
    void Promise.resolve()
      .then(() => adapter.refreshBalance?.())
      .catch(() => undefined);
  }
  let credits: AccountCreditsSnapshot | null = null;
  let balance: AccountBalanceSnapshot | null = null;
  try {
    credits = parseHarnessAccountCredits(
      session?.readAccountCredits ? await session.readAccountCredits() : adapter?.credits?.(),
    );
  } catch {
    // Optional account telemetry cannot fail the Thread's usage inspection.
  }
  try {
    if (!credits) balance = parseHarnessAccountBalance(adapter?.balance?.());
  } catch {
    // Same isolation as credits.
  }
  const { subagentRollup } = await inspectAnyThreadSubagentRollup({
    threadId: params.threadId,
    includeSubagents: params.includeSubagents === true,
    kind: "external",
    self: {
      requests: ext.selfRequests,
      metered: ext.selfMetered,
      complete: ext.selfComplete,
      usage: ext.usage,
    },
    inspector: ctx.inspector,
  });
  return threadUsageInspectionSchema.parse({
    threadId: params.threadId,
    usage: ext.usage,
    accountCreditsSupported:
      typeof session?.readAccountCredits === "function" ||
      typeof adapter?.credits === "function" ||
      typeof adapter?.balance === "function",
    ...(credits ? { accountCredits: credits } : {}),
    ...(balance ? { accountBalance: balance } : {}),
    ...(subagentRollup ? { subagentRollup } : {}),
  });
}
