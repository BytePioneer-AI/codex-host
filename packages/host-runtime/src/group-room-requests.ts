import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_MEMORY_CONSOLIDATE_METHOD,
  GROUPS_MEMORY_HISTORY_METHOD,
  GROUPS_MEMORY_ITEM_ADD_METHOD,
  GROUPS_MEMORY_ITEM_GET_METHOD,
  GROUPS_MEMORY_ITEM_REINFORCE_METHOD,
  GROUPS_MEMORY_ITEM_TRANSITION_METHOD,
  GROUPS_MEMORY_ITEMS_LIST_METHOD,
  GROUPS_MEMORY_PROMOTE_APPLY_METHOD,
  GROUPS_MEMORY_PROMOTE_PLAN_METHOD,
  GROUPS_MEMORY_ROLLBACK_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REFLECT_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  groupsAddMemberParamsSchema,
  groupsCreateParamsSchema,
  groupsDeleteParamsSchema,
  groupsGetParamsSchema,
  groupsInspectCwdParamsSchema,
  groupsListParamsSchema,
  groupsMemoryConsolidateParamsSchema,
  groupsMemoryHistoryParamsSchema,
  groupsMemoryItemAddParamsSchema,
  groupsMemoryItemGetParamsSchema,
  groupsMemoryItemReinforceParamsSchema,
  groupsMemoryItemTransitionParamsSchema,
  groupsMemoryItemsListParamsSchema,
  groupsMemoryPromoteApplyParamsSchema,
  groupsMemoryPromotePlanParamsSchema,
  groupsMemoryRollbackParamsSchema,
  groupsPostMessageParamsSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMessagesParamsSchema,
  groupsRebindMemberParamsSchema,
  groupsReflectParamsSchema,
  groupsRemoveMemberParamsSchema,
  groupsStopParamsSchema,
  groupsUpdateMemberParamsSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateParamsSchema,
  jsonValueSchema,
} from "@codexhost/shared-contracts";
import { rpcEnvelope, rpcError } from "./desktop-rpc.js";
import { DelegationControlError } from "./delegation-types.js";
import type { GroupRoomHost } from "./group-room-host.js";

export type GroupRoomRpc = Pick<
  GroupRoomHost,
  | "list"
  | "get"
  | "create"
  | "update"
  | "stop"
  | "delete"
  | "addMember"
  | "removeMember"
  | "updateMember"
  | "rebindMember"
  | "post"
  | "read"
  | "readMemory"
  | "updateMemory"
  | "listMemoryItems"
  | "getMemoryItem"
  | "addMemoryItem"
  | "reinforceMemoryItem"
  | "transitionMemoryItem"
  | "consolidateMemory"
  | "readMemoryHistory"
  | "rollbackMemory"
  | "planMemoryPromotion"
  | "applyMemoryPromotion"
  | "reflect"
  | "inspectCwd"
>;

function endpoint<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  invoke: (groups: GroupRoomRpc, value: T) => Promise<unknown>,
) {
  return (groups: GroupRoomRpc, params: unknown) => {
    const parsed = schema.safeParse(params);
    if (!parsed.success)
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid Group Room request");
    return invoke(groups, parsed.data);
  };
}

const handlers = {
  [GROUPS_LIST_METHOD]: endpoint(groupsListParamsSchema, (groups) => groups.list()),
  [GROUPS_GET_METHOD]: endpoint(groupsGetParamsSchema, (groups, params) => groups.get(params)),
  [GROUPS_CREATE_METHOD]: endpoint(groupsCreateParamsSchema, (groups, params) =>
    groups.create(params),
  ),
  [GROUPS_UPDATE_METHOD]: endpoint(groupsUpdateParamsSchema, (groups, params) =>
    groups.update(params),
  ),
  [GROUPS_STOP_METHOD]: endpoint(groupsStopParamsSchema, (groups, params) => groups.stop(params)),
  [GROUPS_DELETE_METHOD]: endpoint(groupsDeleteParamsSchema, (groups, params) =>
    groups.delete(params),
  ),
  [GROUPS_ADD_MEMBER_METHOD]: endpoint(groupsAddMemberParamsSchema, (groups, params) =>
    groups.addMember(params),
  ),
  [GROUPS_UPDATE_MEMBER_METHOD]: endpoint(groupsUpdateMemberParamsSchema, (groups, params) =>
    groups.updateMember(params),
  ),
  [GROUPS_REMOVE_MEMBER_METHOD]: endpoint(groupsRemoveMemberParamsSchema, (groups, params) =>
    groups.removeMember(params),
  ),
  [GROUPS_REBIND_MEMBER_METHOD]: endpoint(groupsRebindMemberParamsSchema, (groups, params) =>
    groups.rebindMember(params),
  ),
  [GROUPS_POST_MESSAGE_METHOD]: endpoint(groupsPostMessageParamsSchema, (groups, params) =>
    groups.post(params),
  ),
  [GROUPS_READ_MESSAGES_METHOD]: endpoint(groupsReadMessagesParamsSchema, (groups, params) =>
    groups.read(params),
  ),
  [GROUPS_READ_MEMORY_METHOD]: endpoint(groupsReadMemoryParamsSchema, (groups, params) =>
    groups.readMemory(params),
  ),
  [GROUPS_UPDATE_MEMORY_METHOD]: endpoint(groupsUpdateMemoryParamsSchema, (groups, params) =>
    groups.updateMemory(params),
  ),
  [GROUPS_MEMORY_ITEMS_LIST_METHOD]: endpoint(groupsMemoryItemsListParamsSchema, (groups, params) =>
    groups.listMemoryItems(params),
  ),
  [GROUPS_MEMORY_ITEM_GET_METHOD]: endpoint(groupsMemoryItemGetParamsSchema, (groups, params) =>
    groups.getMemoryItem(params),
  ),
  [GROUPS_MEMORY_ITEM_ADD_METHOD]: endpoint(groupsMemoryItemAddParamsSchema, (groups, params) =>
    groups.addMemoryItem(params),
  ),
  [GROUPS_MEMORY_ITEM_REINFORCE_METHOD]: endpoint(
    groupsMemoryItemReinforceParamsSchema,
    (groups, params) => groups.reinforceMemoryItem(params),
  ),
  [GROUPS_MEMORY_ITEM_TRANSITION_METHOD]: endpoint(
    groupsMemoryItemTransitionParamsSchema,
    (groups, params) => groups.transitionMemoryItem(params),
  ),
  [GROUPS_MEMORY_CONSOLIDATE_METHOD]: endpoint(
    groupsMemoryConsolidateParamsSchema,
    (groups, params) => groups.consolidateMemory(params),
  ),
  [GROUPS_MEMORY_HISTORY_METHOD]: endpoint(groupsMemoryHistoryParamsSchema, (groups, params) =>
    groups.readMemoryHistory(params),
  ),
  [GROUPS_MEMORY_ROLLBACK_METHOD]: endpoint(groupsMemoryRollbackParamsSchema, (groups, params) =>
    groups.rollbackMemory(params),
  ),
  [GROUPS_REFLECT_METHOD]: endpoint(groupsReflectParamsSchema, (groups, params) =>
    groups.reflect(params),
  ),
  [GROUPS_MEMORY_PROMOTE_PLAN_METHOD]: endpoint(
    groupsMemoryPromotePlanParamsSchema,
    (groups, params) => groups.planMemoryPromotion(params),
  ),
  [GROUPS_MEMORY_PROMOTE_APPLY_METHOD]: endpoint(
    groupsMemoryPromoteApplyParamsSchema,
    (groups, params) => groups.applyMemoryPromotion(params),
  ),
  [GROUPS_INSPECT_CWD_METHOD]: endpoint(groupsInspectCwdParamsSchema, (groups, params) =>
    groups.inspectCwd(params),
  ),
};

export function isGroupMethod(method: string): method is keyof typeof handlers {
  return Object.hasOwn(handlers, method);
}

export async function handleGroupRoomRequest(request: JsonRpcRequest, groups: GroupRoomRpc) {
  const { method } = request;
  if (!isGroupMethod(method)) return rpcError(request, -32601, "Unknown Group Room method");
  try {
    return rpcEnvelope(request, {
      result: jsonValueSchema.parse(await handlers[method](groups, request.params ?? {})),
    });
  } catch (error) {
    if (!(error instanceof DelegationControlError)) throw error;
    const code = error.code === "INVALID_ARGUMENT" ? -32602 : -32000;
    if (error.details !== undefined) {
      return rpcEnvelope(request, {
        error: {
          code,
          message: error.message,
          data: jsonValueSchema.parse(error.details),
        },
      });
    }
    return rpcError(request, code, error.message);
  }
}
