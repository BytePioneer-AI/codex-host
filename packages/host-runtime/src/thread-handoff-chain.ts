import {
  THREAD_HANDOFF_CHAIN_MAX_THREADS,
  type HostThreadId,
  type ThreadHandoffChainLink,
  type ThreadHandoffChainResult,
} from "@codexhost/shared-contracts";

/** Edges are undirected for membership. Keep their creation order to resolve tied receipts. */
export function threadHandoffComponentLinks(
  threadId: HostThreadId,
  links: readonly ThreadHandoffChainLink[],
): ThreadHandoffChainLink[] {
  const neighbors = new Map<HostThreadId, HostThreadId[]>();
  for (const { sourceThreadId, targetThreadId } of links) {
    for (const [a, b] of [
      [sourceThreadId, targetThreadId],
      [targetThreadId, sourceThreadId],
    ] as const) {
      const adjacent = neighbors.get(a);
      if (adjacent) adjacent.push(b);
      else neighbors.set(a, [b]);
    }
  }
  const members = new Set([threadId]);
  for (const id of members) {
    for (const neighbor of neighbors.get(id) ?? []) members.add(neighbor);
  }
  return links.filter((link) => members.has(link.targetThreadId));
}

export function buildThreadHandoffChain(
  threadId: HostThreadId,
  links: readonly ThreadHandoffChainLink[],
): ThreadHandoffChainResult {
  const component = threadHandoffComponentLinks(threadId, links);
  const received = new Map<HostThreadId, { time: number; order: number }>();
  const members = new Set([threadId]);
  for (const [order, { sourceThreadId, targetThreadId, createdAtMs }] of component.entries()) {
    members.add(sourceThreadId);
    members.add(targetThreadId);
    if (createdAtMs >= (received.get(targetThreadId)?.time ?? -1)) {
      received.set(targetThreadId, { time: createdAtMs, order });
    }
  }
  const ranked = [...members].sort(
    (left, right) =>
      (received.get(right)?.time ?? -1) - (received.get(left)?.time ?? -1) ||
      (received.get(right)?.order ?? -1) - (received.get(left)?.order ?? -1) ||
      (left < right ? -1 : left > right ? 1 : 0),
  );
  const headThreadId = ranked[0]!;
  const shown = ranked.slice(0, THREAD_HANDOFF_CHAIN_MAX_THREADS);
  if (!shown.includes(threadId)) shown[shown.length - 1] = threadId;
  const visible = new Set(shown);
  return {
    headThreadId,
    threads: shown.map((threadId) => {
      const receipt = received.get(threadId);
      return receipt ? { threadId, receivedAtMs: receipt.time } : { threadId };
    }),
    links: component.filter(
      (link) => visible.has(link.sourceThreadId) && visible.has(link.targetThreadId),
    ),
  };
}
