import { createHash, randomUUID } from "node:crypto";
import { hostThreadIdSchema, type HarnessId, type HostThreadId } from "@codexhost/shared-contracts";
import { isPeerOrigin, isSyntheticOrigin } from "./external-client-origin.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function handoffParentTaskDigest(
  sourceThreadId: HostThreadId,
  targetThreadId: HostThreadId,
): string {
  return createHash("sha256")
    .update(`handoff-parent:${sourceThreadId}:${targetThreadId}`)
    .digest("hex");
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
 * Preserves local delegation tree lineage across regular latest-turn handoffs:
 * 1. If the source Thread itself is a live local delegated child (`parent -> source`), attaches
 *    the handoff target under the same parent (`parent -> target`) so it replaces the source
 *    in place.
 * 2. Moves direct delegated children (`source -> child`) to the handoff target (`target -> child`).
 *
 * Skips synthetic origins and remote-peer-rooted lineages.
 */
export async function reparentDelegationsAfterHandoff(input: {
  repository: Pick<
    ExternalThreadRepository,
    "getDelegationByChild" | "createDelegation" | "reparentDelegations"
  >;
  sourceThreadId: HostThreadId;
  targetThreadId: HostThreadId;
  targetHarnessId?: HarnessId;
  diagnose: (error: unknown) => void;
}): Promise<void> {
  if (isSyntheticOrigin(input.sourceThreadId) || isSyntheticOrigin(input.targetThreadId)) {
    return;
  }
  try {
    if (await hasPeerDelegationAncestor(input.repository, input.sourceThreadId)) {
      return;
    }
    try {
      const sourceParentDelegation = await input.repository.getDelegationByChild(
        input.sourceThreadId,
      );
      if (
        sourceParentDelegation &&
        !isSyntheticOrigin(sourceParentDelegation.parentHostThreadId) &&
        sourceParentDelegation.parentHostThreadId !== input.targetThreadId
      ) {
        const existingTargetDelegation = await input.repository.getDelegationByChild(
          input.targetThreadId,
          { includeDetached: true },
        );
        if (!existingTargetDelegation) {
          await input.repository.createDelegation({
            delegationId: hostThreadIdSchema.parse(randomUUID()),
            parentHostThreadId: sourceParentDelegation.parentHostThreadId,
            childHostThreadId: input.targetThreadId,
            sourceHarnessId: sourceParentDelegation.sourceHarnessId,
            targetHarnessId: input.targetHarnessId ?? sourceParentDelegation.targetHarnessId,
            status: "completed",
            taskDigest: handoffParentTaskDigest(input.sourceThreadId, input.targetThreadId),
          });
        }
      }
    } catch (error) {
      input.diagnose(
        new Error(
          `Delegation parent carry-over failed after handoff (${input.targetThreadId}): ${errorMessage(error)}`,
        ),
      );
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
