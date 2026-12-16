/** Cross-Harness context handoff: Host owns extraction, creation, injection, and persistence. */
import {
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  THREAD_HANDOFF_METHOD,
  threadHandoffCapabilitiesResultSchema,
  threadHandoffHistoryPageSchema,
  threadHandoffHistoryParamsSchema,
  threadHandoffParamsSchema,
  threadHandoffResultSchema,
  type ThreadHandoffExpectedGroupMember,
  type ThreadHandoffHistoryPage,
  type ThreadHandoffResult,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThreadView } from "./ch-thread-view.ts";
import { RpcError, isMethodUnavailableError } from "./transport.ts";

export interface HandoffChThreadInput {
  atSeq?: number;
  targetHarnessId: string;
  targetModel?: string;
  targetThinkingOptionId?: string;
  targetRoleSlug?: string;
  rebindGroupMembers?: boolean;
  rebindWatches?: boolean;
  expectedGroupMember?: ThreadHandoffExpectedGroupMember;
}

export function handoffUnavailable(sessionId: string, message: string): never {
  throw new RpcError("session/handoff-unavailable", message, { sessionId });
}

/** Read only the source message Turns that preceded the stored handoff point. */
export async function readHandoffHistory(
  host: ChHostClient,
  targetThreadId: string,
  beforeTurn: unknown,
): Promise<ThreadHandoffHistoryPage> {
  const params = threadHandoffHistoryParamsSchema.safeParse({ targetThreadId, beforeTurn });
  if (!params.success)
    throw new RpcError("session/handoff-invalid", "Invalid handoff history request.");
  return threadHandoffHistoryPageSchema.parse(
    await host.request(THREAD_HANDOFF_HISTORY_METHOD, params.data),
  );
}

async function supportsWatchRebind(host: ChHostClient, sourceThreadId: string): Promise<boolean> {
  try {
    const raw = await host.request(THREAD_HANDOFF_CAPABILITIES_METHOD, { sourceThreadId });
    return threadHandoffCapabilitiesResultSchema.parse(raw).watchRebindV1;
  } catch (error) {
    if (isMethodUnavailableError(error)) return false;
    throw error;
  }
}

export async function handoffChThread(
  host: ChHostClient,
  view: ChThreadView,
  input: HandoffChThreadInput,
): Promise<Omit<ThreadHandoffResult, "threadId"> & { sessionId: string }> {
  const threadId = view.thread.id;
  // Resolve boundary from the current view so a retired window cannot hand off a stale cut.
  const boundary = view.handoffTurnBoundary(input.atSeq);
  if (boundary.kind === "unavailable") {
    return handoffUnavailable(
      threadId,
      "No completed Turn exists at this handoff point. Reopen the conversation.",
    );
  }
  const params = threadHandoffParamsSchema.safeParse({
    sourceThreadId: threadId,
    ...(boundary.kind === "turn" ? { lastTurnId: boundary.lastTurnId } : {}),
    targetHarnessId: input.targetHarnessId,
    ...(input.rebindWatches !== undefined ? { rebindWatches: input.rebindWatches } : {}),
    ...(input.targetModel !== undefined ? { targetModel: input.targetModel } : {}),
    ...(input.targetThinkingOptionId !== undefined
      ? { targetThinkingOptionId: input.targetThinkingOptionId }
      : {}),
    ...(input.targetRoleSlug !== undefined ? { targetRoleSlug: input.targetRoleSlug } : {}),
    ...(input.rebindGroupMembers !== undefined
      ? { rebindGroupMembers: input.rebindGroupMembers }
      : {}),
    ...(input.expectedGroupMember !== undefined
      ? { expectedGroupMember: input.expectedGroupMember }
      : {}),
  });
  if (!params.success) {
    throw new RpcError("session/handoff-invalid", "Invalid handoff request.");
  }
  if (
    params.data.rebindWatches !== undefined &&
    !(await supportsWatchRebind(host, params.data.sourceThreadId))
  ) {
    if (params.data.rebindWatches) {
      return handoffUnavailable(
        threadId,
        "This Host does not support watch rebinding. Update the Host or disable watch rebinding to hand off.",
      );
    }
    delete params.data.rebindWatches;
  }
  const raw = await host.request(THREAD_HANDOFF_METHOD, params.data);
  const result = threadHandoffResultSchema.parse(raw);
  if (result.threadId === threadId) {
    throw new RpcError(
      "session/handoff-unconfirmed",
      "Host did not confirm a distinct handoff Thread. Do not retry automatically.",
      { sessionId: threadId },
    );
  }
  return {
    sessionId: result.threadId,
    handoff: result.handoff,
    ...(result.reboundGroups?.length ? { reboundGroups: result.reboundGroups } : {}),
    ...(result.groupRebindFailures?.length
      ? { groupRebindFailures: result.groupRebindFailures }
      : {}),
    ...(result.reboundWatches && { reboundWatches: result.reboundWatches }),
    ...(result.inFlightWatches && { inFlightWatches: result.inFlightWatches }),
    ...(result.watchRebindFailures && { watchRebindFailures: result.watchRebindFailures }),
  };
}
