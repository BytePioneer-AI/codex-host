import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_CREATE_MEMBER_THREAD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUP_RECORD_INTERACTION_ANSWER_METHOD,
  GROUPS_SCHEDULES_LIST_METHOD,
  GROUPS_SCHEDULES_CREATE_METHOD,
  GROUPS_SCHEDULES_UPDATE_METHOD,
  GROUPS_SCHEDULES_DELETE_METHOD,
  GROUPS_SCHEDULES_RUN_METHOD,
  GROUPS_SCHEDULES_LOGS_METHOD,
  groupsAddMemberParamsSchema,
  groupsCancelWakeParamsSchema,
  groupsSteerWakeParamsSchema,
  groupsCreateParamsSchema,
  groupsDeleteParamsSchema,
  groupsGetParamsSchema,
  groupsInspectCwdParamsSchema,
  groupsInspectMemberConfigParamsSchema,
  groupsInspectUsageParamsSchema,
  groupsCompactMemberParamsSchema,
  groupsCreateMemberThreadParamsSchema,
  groupsListParamsSchema,
  groupsPostMessageParamsSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMessagesParamsSchema,
  groupsRebindMemberParamsSchema,
  groupsRemoveMemberParamsSchema,
  groupsResetMemberParamsSchema,
  groupsResetMembersParamsSchema,
  groupsStopParamsSchema,
  groupsUpdateMemberConfigParamsSchema,
  groupsUpdateMemberParamsSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateParamsSchema,
  groupsUploadAttachmentParamsSchema,
  groupsReadAttachmentImageParamsSchema,
  groupsOpenLocalFileParamsSchema,
  groupsListInteractionsParamsSchema,
  groupsRespondInteractionParamsSchema,
  groupsRecordInteractionAnswerParamsSchema,
  groupsSchedulesListParamsSchema,
  groupsSchedulesCreateParamsSchema,
  groupsSchedulesUpdateParamsSchema,
  groupsSchedulesDeleteParamsSchema,
  groupsSchedulesRunParamsSchema,
  groupsSchedulesLogsParamsSchema,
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
  | "cancelWake"
  | "steerWake"
  | "delete"
  | "addMember"
  | "removeMember"
  | "updateMember"
  | "rebindMember"
  | "resetMember"
  | "resetMembers"
  | "post"
  | "read"
  | "readMemory"
  | "updateMemory"
  | "inspectCwd"
  | "createMemberThread"
  | "inspectMemberConfig"
  | "updateMemberConfig"
  | "inspectUsage"
  | "compactMember"
  | "uploadAttachment"
  | "readAttachmentImage"
  | "openLocalFile"
  | "listInteractions"
  | "respondInteraction"
  | "recordInteractionAnswer"
  | "listSchedules"
  | "createSchedule"
  | "updateSchedule"
  | "deleteSchedule"
  | "runSchedule"
  | "listScheduleLogs"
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
  [GROUPS_STEER_WAKE_METHOD]: endpoint(groupsSteerWakeParamsSchema, (groups, params) =>
    groups.steerWake(params),
  ),
  [GROUPS_CANCEL_WAKE_METHOD]: endpoint(groupsCancelWakeParamsSchema, (groups, params) =>
    groups.cancelWake(params),
  ),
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
  [GROUPS_RESET_MEMBERS_METHOD]: endpoint(groupsResetMembersParamsSchema, (groups, params) =>
    groups.resetMembers(params),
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
  [GROUPS_CREATE_MEMBER_THREAD_METHOD]: endpoint(
    groupsCreateMemberThreadParamsSchema,
    (groups, params) => groups.createMemberThread(params),
  ),
  [GROUPS_INSPECT_MEMBER_CONFIG_METHOD]: endpoint(
    groupsInspectMemberConfigParamsSchema,
    (groups, params) => groups.inspectMemberConfig(params),
  ),
  [GROUPS_UPDATE_MEMBER_CONFIG_METHOD]: endpoint(
    groupsUpdateMemberConfigParamsSchema,
    (groups, params) => groups.updateMemberConfig(params),
  ),
  [GROUPS_INSPECT_USAGE_METHOD]: endpoint(groupsInspectUsageParamsSchema, (groups, params) =>
    groups.inspectUsage(params),
  ),
  [GROUPS_COMPACT_MEMBER_METHOD]: endpoint(groupsCompactMemberParamsSchema, (groups, params) =>
    groups.compactMember(params),
  ),
  [GROUPS_UPLOAD_ATTACHMENT_METHOD]: endpoint(
    groupsUploadAttachmentParamsSchema,
    (groups, params) => groups.uploadAttachment(params),
  ),
  [GROUPS_READ_ATTACHMENT_IMAGE_METHOD]: endpoint(
    groupsReadAttachmentImageParamsSchema,
    (groups, params) => groups.readAttachmentImage(params),
  ),
  [GROUPS_OPEN_LOCAL_FILE_METHOD]: endpoint(groupsOpenLocalFileParamsSchema, (groups, params) =>
    groups.openLocalFile(params),
  ),
  [GROUPS_LIST_INTERACTIONS_METHOD]: endpoint(
    groupsListInteractionsParamsSchema,
    (groups, params) => groups.listInteractions(params),
  ),
  [GROUPS_RESPOND_INTERACTION_METHOD]: endpoint(
    groupsRespondInteractionParamsSchema,
    (groups, params) => groups.respondInteraction(params),
  ),
  [GROUP_RECORD_INTERACTION_ANSWER_METHOD]: endpoint(
    groupsRecordInteractionAnswerParamsSchema,
    (groups, params) => groups.recordInteractionAnswer(params),
  ),
  [GROUPS_SCHEDULES_LIST_METHOD]: endpoint(groupsSchedulesListParamsSchema, (groups, params) =>
    groups.listSchedules(params),
  ),
  [GROUPS_SCHEDULES_CREATE_METHOD]: endpoint(groupsSchedulesCreateParamsSchema, (groups, params) =>
    groups.createSchedule(params),
  ),
  [GROUPS_SCHEDULES_UPDATE_METHOD]: endpoint(groupsSchedulesUpdateParamsSchema, (groups, params) =>
    groups.updateSchedule(params),
  ),
  [GROUPS_SCHEDULES_DELETE_METHOD]: endpoint(groupsSchedulesDeleteParamsSchema, (groups, params) =>
    groups.deleteSchedule(params),
  ),
  [GROUPS_SCHEDULES_RUN_METHOD]: endpoint(groupsSchedulesRunParamsSchema, (groups, params) =>
    groups.runSchedule(params),
  ),
  [GROUPS_SCHEDULES_LOGS_METHOD]: endpoint(groupsSchedulesLogsParamsSchema, (groups, params) =>
    groups.listScheduleLogs(params),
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
