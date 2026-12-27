import type { HostThreadId } from "@codexhost/shared-contracts";
import { isPeerOrigin, isSyntheticOrigin } from "./external-client-origin.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True when `threadId` descends from a remote-peer delegation (`peer:<scope>`), or when its
 * persisted lineage cannot be safely bounded (cycle or excessive depth). Handoff skips
 * reparenting in that case so delegated children retain their persisted 1-hop remote lineage
 * across Host restarts.
 */
export async function hasPeerDelegationAncestor(
  repository: Pick<ExternalThreadRepository, "getDelegationByChild">,
  threadId: HostThreadId,
): Promise<boolean> {
  const visited = new Set<string>();
  let current: HostThreadId | undefined = threadId;
  for (let depth = 0; depth < 64 && current; depth += 1) {
    if (visited.has(current)) return true;
    visited.add(current);
    if (isPeerOrigin(current)) return true;
    const delegation = await repository.getDelegationByChild(current);
    current = delegation?.parentHostThreadId;
  }
  return current !== undefined;
}

/**
 * Moves direct delegated children from the handoff source to the handoff target on regular
 * latest-turn handoffs, skipping synthetic origins and remote-peer-rooted lineages.
 */
export async function reparentDelegationsAfterHandoff(input: {
  repository: Pick<ExternalThreadRepository, "getDelegationByChild" | "reparentDelegations">;
  sourceThreadId: HostThreadId;
  targetThreadId: HostThreadId;
  diagnose: (error: unknown) => void;
}): Promise<void> {
  if (isSyntheticOrigin(input.sourceThreadId) || isSyntheticOrigin(input.targetThreadId)) {
    return;
  }
  try {
    if (await hasPeerDelegationAncestor(input.repository, input.sourceThreadId)) {
      return;
    }
    await input.repository.reparentDelegations(input.sourceThreadId, input.targetThreadId, {
      onError: (error, delegationId) => {
        input.diagnose(
          new Error(
            `Delegation reparent failed after handoff (${delegationId}): ${errorMessage(error)}`,
          ),
        );
      },
    });
  } catch (error) {
    input.diagnose(error);
  }
}
