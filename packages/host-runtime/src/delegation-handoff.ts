import {
  threadHandoffChainParamsSchema,
  threadHandoffLinkParamsSchema,
  threadHandoffReturnParamsSchema,
  threadHandoffUnlinkParamsSchema,
  type ThreadHandoffChainParams,
  type ThreadHandoffChainResult,
  type ThreadHandoffLinkParams,
  type ThreadHandoffLinkResult,
  type ThreadHandoffReturnParams,
  type ThreadHandoffReturnResult,
  type ThreadHandoffUnlinkParams,
  type ThreadHandoffUnlinkResult,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { isRemoteHostId, parseThreadReferenceInput } from "./remote-peer-delegation.js";

export interface DelegationHandoffApi {
  handback(input: ThreadHandoffReturnParams): Promise<ThreadHandoffReturnResult>;
  link(input: ThreadHandoffLinkParams): Promise<ThreadHandoffLinkResult>;
  unlink(input: ThreadHandoffUnlinkParams): Promise<ThreadHandoffUnlinkResult>;
  chain(input: ThreadHandoffChainParams): Promise<ThreadHandoffChainResult>;
}

export const handoffRoutes = {
  handback: "/v1/thread/handoff/return",
  link: "/v1/thread/handoff/link",
  unlink: "/v1/thread/handoff/unlink",
  chain: "/v1/thread/handoff/chain",
} as const;

export function localHandoffThreadId(reference: unknown): string {
  const { threadId, hostId } = parseThreadReferenceInput(reference);
  if (isRemoteHostId(hostId))
    throw new DelegationControlError("UNSUPPORTED", "Handoff requires local Threads");
  return threadId;
}

function validated<T>(result: { success: true; data: T } | { success: false }): T {
  if (!result.success)
    throw new DelegationControlError("INVALID_ARGUMENT", "Invalid Thread handoff parameters");
  return result.data;
}

export function routeHandoff(
  api: DelegationHandoffApi | undefined,
  route: (typeof handoffRoutes)[keyof DelegationHandoffApi],
  body: Record<string, unknown>,
) {
  if (!api) throw new DelegationControlError("UNSUPPORTED", "Thread handoff is unavailable");
  const input = { ...body };
  for (const field of ["threadId", "sourceThreadId", "targetThreadId"]) {
    if (input[field] !== undefined) input[field] = localHandoffThreadId(input[field]);
  }
  switch (route) {
    case handoffRoutes.handback:
      return api.handback(validated(threadHandoffReturnParamsSchema.safeParse(input)));
    case handoffRoutes.link:
      return api.link(validated(threadHandoffLinkParamsSchema.safeParse(input)));
    case handoffRoutes.unlink:
      return api.unlink(validated(threadHandoffUnlinkParamsSchema.safeParse(input)));
    case handoffRoutes.chain:
      return api.chain(validated(threadHandoffChainParamsSchema.safeParse(input)));
  }
}
