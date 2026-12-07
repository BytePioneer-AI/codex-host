import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_DISPATCH_METHOD,
  GROUPS_EXPLAIN_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_STATUS_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_WAIT_METHOD,
  groupsAddMemberParamsSchema,
  groupsCreateParamsSchema,
  groupsDeleteParamsSchema,
  groupsDispatchParamsSchema,
  groupsExplainParamsSchema,
  groupsGetParamsSchema,
  groupsInspectCwdParamsSchema,
  groupsInspectMemberConfigParamsSchema,
  groupsListParamsSchema,
  groupsPostMessageParamsSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMessagesParamsSchema,
  groupsRebindMemberParamsSchema,
  groupsRemoveMemberParamsSchema,
  groupsResetMemberParamsSchema,
  groupsStatusParamsSchema,
  groupsStopParamsSchema,
  groupsUpdateMemberConfigParamsSchema,
  groupsUpdateMemberParamsSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateParamsSchema,
  groupsWaitParamsSchema,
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
  | "resetMember"
  | "dispatch"
  | "status"
  | "wait"
  | "explain"
  | "post"
  | "read"
  | "readMemory"
  | "updateMemory"
  | "inspectCwd"
  | "inspectMemberConfig"
  | "updateMemberConfig"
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
  [GROUPS_RESET_MEMBER_METHOD]: endpoint(groupsResetMemberParamsSchema, (groups, params) =>
    groups.resetMember(params),
  ),
  [GROUPS_DISPATCH_METHOD]: endpoint(groupsDispatchParamsSchema, (groups, params) =>
    groups.dispatch(params),
  ),
  [GROUPS_STATUS_METHOD]: endpoint(groupsStatusParamsSchema, (groups, params) =>
    groups.status(params),
  ),
  [GROUPS_WAIT_METHOD]: endpoint(groupsWaitParamsSchema, (groups, params) => groups.wait(params)),
  [GROUPS_EXPLAIN_METHOD]: endpoint(groupsExplainParamsSchema, (groups, params) =>
    groups.explain(params),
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
  [GROUPS_INSPECT_CWD_METHOD]: endpoint(groupsInspectCwdParamsSchema, (groups, params) =>
    groups.inspectCwd(params),
  ),
  [GROUPS_INSPECT_MEMBER_CONFIG_METHOD]: endpoint(
    groupsInspectMemberConfigParamsSchema,
    (groups, params) => groups.inspectMemberConfig(params),
  ),
  [GROUPS_UPDATE_MEMBER_CONFIG_METHOD]: endpoint(
    groupsUpdateMemberConfigParamsSchema,
    (groups, params) => groups.updateMemberConfig(params),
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
