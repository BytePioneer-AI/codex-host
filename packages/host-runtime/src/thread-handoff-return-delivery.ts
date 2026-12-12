import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { GroupRoomHost } from "./group-room-host.js";
import type { DelegationControlRegistry } from "./delegation-control-registry.js";
import { DelegationControlError } from "./delegation-types.js";
import { errorMessage } from "./desktop-rpc.js";
import { MappingStoreError, type HandoffReturnEffects } from "@codexhost/mapping-store";
import type {
  ThreadHandoffReturnParams,
  ThreadHandoffReturnResult,
} from "@codexhost/shared-contracts";
import type { ReturnHistory } from "./thread-handoff-return-package.js";

export type HandbackTarget = Pick<ReturnHistory, "archived" | "cwd">;
export type WatchRebindGuard = Awaited<ReturnType<DelegationControlRegistry["beginWatchRebind"]>>;
export interface HandbackDeliveryHost {
  repository: ExternalThreadRepository;
  groups: GroupRoomHost;
  notify?(
    source: string,
    target: string,
    operationId: string,
    beforePublish?: () => void,
  ): Promise<void>;
}

/** Resume only unfinished steps of a published operation, using the identities frozen in its journal. */
export async function finishPublishedHandback(
  host: HandbackDeliveryHost,
  params: ThreadHandoffReturnParams,
  operationId: string,
  target: HandbackTarget,
  watches?: WatchRebindGuard,
  signal?: AbortSignal,
): Promise<ThreadHandoffReturnResult> {
  const { sourceThreadId, targetThreadId } = params;
  try {
    return await host.repository.finishThreadHandoffReturn(
      targetThreadId,
      operationId,
      async (op, checkpoint, checkChain) => {
        const assertCurrent = () => {
          signal?.throwIfAborted();
          checkChain();
        };
        const saveEffect = (updates: HandoffReturnEffects) => {
          assertCurrent();
          return checkpoint(updates);
        };
        assertCurrent();
        const context = op.context!;
        const effects: HandoffReturnEffects = { ...op.effects };
        let unfinishedRooms: { error: unknown } | undefined;
        if (context.rebindGroupMembers && !effects.groups) {
          assertCurrent();
          if (context.groupSeats) {
            const { reboundGroups, failures, unfinished } =
              await host.groups.rebindThreadsForHandoff({
                sourceThreadId,
                targetThread: {
                  threadId: targetThreadId,
                  harnessId: op.handoffReturn.targetHarnessId,
                  cwd: target.cwd,
                },
                returnToFormerSeat: true,
                returnSeats: context.groupSeats,
                handbackOperationId: operationId,
                beforePublish: assertCurrent,
                ...(op.receipt?.groupPosition !== undefined
                  ? { handbackInjection: op.receipt.groupPosition }
                  : {}),
              });
            unfinishedRooms = unfinished;
            if (!unfinished) {
              effects.groups = {
                ...(reboundGroups.length ? { reboundGroups } : {}),
                ...(failures.length ? { groupRebindFailures: failures } : {}),
              };
            }
          } else {
            effects.groups = {
              groupRebindFailures: [
                {
                  message:
                    "The original group seats could not be identified. Check the room before rebinding manually.",
                },
              ],
            };
          }
          if (effects.groups) await saveEffect({ groups: effects.groups });
        }
        if (watches && !effects.watches) {
          assertCurrent();
          if (context.watchIds) {
            const inFlight = new Map(context.inFlightWatches?.map((watch) => [watch.id, watch]));
            const eligible = context.watchIds.filter((id) => !inFlight.has(id));
            const result = await watches.apply(targetThreadId, eligible, assertCurrent);
            for (const watch of result.inFlightWatches) inFlight.set(watch.id, watch);
            effects.watches = { ...result, inFlightWatches: [...inFlight.values()] };
          } else {
            effects.watches = {
              watchRebindFailures: [
                {
                  message:
                    "The original watch IDs could not be recovered. Check the source subscriptions.",
                },
              ],
            };
          }
          await saveEffect({ watches: effects.watches });
        }
        if (!effects.notice) {
          assertCurrent();
          await host.notify?.(sourceThreadId, targetThreadId, operationId, assertCurrent);
          await saveEffect({ notice: true });
        }
        // Keep the room step pending after moving the frozen watches under their original holds.
        if (unfinishedRooms) {
          assertCurrent();
          throw unfinishedRooms.error;
        }
        return {
          threadId: targetThreadId,
          handoffReturn: op.handoffReturn,
          ...effects.groups,
          ...effects.watches,
        };
      },
    );
  } catch (error) {
    if (error instanceof MappingStoreError && error.code === "MAPPING_CONFLICT")
      throw new DelegationControlError("CONFLICT", error.message);
    throw new DelegationControlError(
      "DELEGATION_FAILED",
      `Handback ${operationId} was published. Retry the original handback to finish delivery: ${errorMessage(error)}`,
      { published: true, retryable: true },
    );
  }
}
