import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_ATTACHMENT_ABORT_METHOD,
  GROUPS_ATTACHMENT_BEGIN_METHOD,
  GROUPS_ATTACHMENT_CLOSE_METHOD,
  GROUPS_ATTACHMENT_FINISH_METHOD,
  GROUPS_ATTACHMENT_OPEN_METHOD,
  GROUPS_ATTACHMENT_READ_METHOD,
  GROUPS_ATTACHMENT_WRITE_METHOD,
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
  groupsAddMemberParamsSchema,
  groupsAttachmentAbortParamsSchema,
  groupsAttachmentBeginParamsSchema,
  groupsAttachmentCloseParamsSchema,
  groupsAttachmentFinishParamsSchema,
  groupsAttachmentOpenParamsSchema,
  groupsAttachmentReadParamsSchema,
  groupsAttachmentWriteParamsSchema,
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
  jsonValueSchema,
  type GroupPostAttachment,
} from "@codexhost/shared-contracts";
import { rpcEnvelope, rpcError, type HostRequestOrigin } from "./desktop-rpc.js";
import { DelegationControlError } from "./delegation-types.js";
import type { GroupAttachmentsHost } from "./desktop-group-attachments.js";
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
>;

function endpointFor<Host>(invalidRequest: string) {
  return <T>(
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
    invoke: (host: Host, value: T) => Promise<unknown>,
  ) => {
    return (host: Host, params: unknown) => {
      const parsed = schema.safeParse(params);
      if (!parsed.success) throw new DelegationControlError("INVALID_ARGUMENT", invalidRequest);
      return invoke(host, parsed.data);
    };
  };
}

const endpoint = endpointFor<GroupRoomRpc>("Invalid Group Room request");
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
};

const attachmentEndpoint = endpointFor<GroupAttachmentsHost>("Invalid Group Attachment request");
const attachmentHandlers = {
  [GROUPS_ATTACHMENT_BEGIN_METHOD]: attachmentEndpoint(groupsAttachmentBeginParamsSchema, (a, p) =>
    a.begin(p),
  ),
  [GROUPS_ATTACHMENT_WRITE_METHOD]: attachmentEndpoint(groupsAttachmentWriteParamsSchema, (a, p) =>
    a.write(p),
  ),
  [GROUPS_ATTACHMENT_FINISH_METHOD]: attachmentEndpoint(
    groupsAttachmentFinishParamsSchema,
    (a, p) => a.finish(p),
  ),
  [GROUPS_ATTACHMENT_ABORT_METHOD]: attachmentEndpoint(groupsAttachmentAbortParamsSchema, (a, p) =>
    a.abort(p),
  ),
  [GROUPS_ATTACHMENT_OPEN_METHOD]: attachmentEndpoint(groupsAttachmentOpenParamsSchema, (a, p) =>
    a.open(p),
  ),
  [GROUPS_ATTACHMENT_READ_METHOD]: attachmentEndpoint(groupsAttachmentReadParamsSchema, (a, p) =>
    a.read(p),
  ),
  [GROUPS_ATTACHMENT_CLOSE_METHOD]: attachmentEndpoint(groupsAttachmentCloseParamsSchema, (a, p) =>
    a.close(p),
  ),
};

export function isGroupAttachmentMethod(method: string): method is keyof typeof attachmentHandlers {
  return Object.hasOwn(attachmentHandlers, method);
}

function isGroupRoomMethod(method: string): method is keyof typeof handlers {
  return Object.hasOwn(handlers, method);
}

/** Desktop's Group Chat post must use a Host-issued upload claim, never a client path. */
export const DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE =
  "Desktop Group Chat posts must attach files uploaded to this Host. Remove the attachment and select the file again to resend.";
export const GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE =
  "Group Chat attachment upload claims are only accepted from Codex Desktop.";

/** Origin and claim boundary for one already parsed post. */
function postAttachmentBoundaryViolation(
  origin: HostRequestOrigin,
  attachments: readonly GroupPostAttachment[] | undefined,
): { readonly code: number; readonly message: string } | undefined {
  const entries = attachments ?? [];
  if (origin === "desktop") {
    return entries.some((attachment) => attachment.uploadId === undefined)
      ? { code: -32602, message: DESKTOP_GROUP_ATTACHMENT_CLAIM_REQUIRED_MESSAGE }
      : undefined;
  }
  return entries.some((attachment) => attachment.uploadId !== undefined)
    ? { code: -32602, message: GROUP_ATTACHMENT_CLAIM_DESKTOP_ONLY_MESSAGE }
    : undefined;
}

/**
 * Origin gate for a proxying Host: Desktop posts must carry a claim for every attachment, and
 * non-Desktop origins must never send claims. Malformed posts pass through so the owning Group
 * Room handler reports them with its own validation error.
 */
export function groupPostBoundaryViolation(
  origin: HostRequestOrigin,
  request: JsonRpcRequest,
): { readonly code: number; readonly message: string } | undefined {
  if (request.method !== GROUPS_POST_MESSAGE_METHOD) return undefined;
  const parsed = groupsPostMessageParamsSchema.safeParse(request.params ?? {});
  if (!parsed.success) return undefined;
  return postAttachmentBoundaryViolation(origin, parsed.data.attachments);
}

export function isGroupMethod(
  method: string,
): method is
  keyof typeof handlers | keyof typeof attachmentHandlers | typeof GROUPS_POST_MESSAGE_METHOD {
  return (
    method === GROUPS_POST_MESSAGE_METHOD ||
    isGroupRoomMethod(method) ||
    isGroupAttachmentMethod(method)
  );
}

/**
 * Origin context for the Group room and attachment dispatch boundary. `origin` carries the
 * post claim judgment: Desktop posts must carry a claim, other origins must not send one.
 */
export interface GroupRoomRequestBoundary {
  readonly origin: HostRequestOrigin;
  /**
   * Creates the Desktop attachment service on first use. Only Desktop origins get it, so
   * ordinary Web posts and legacy path attachments never enter the claim-resolving flow.
   */
  readonly attachments?: (() => GroupAttachmentsHost) | undefined;
}

function controlErrorResponse(request: JsonRpcRequest, error: DelegationControlError) {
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

export async function handleGroupRoomRequest(
  request: JsonRpcRequest,
  groups: GroupRoomRpc,
  boundary?: GroupRoomRequestBoundary,
) {
  const { method } = request;
  try {
    if (isGroupAttachmentMethod(method)) {
      const attachments = boundary?.attachments?.();
      if (!attachments)
        return rpcError(request, -32000, "Group Chat attachment service is unavailable");
      return rpcEnvelope(request, {
        result: jsonValueSchema.parse(
          await attachmentHandlers[method](attachments, request.params ?? {}),
        ),
      });
    }
    if (method === GROUPS_POST_MESSAGE_METHOD) {
      const parsed = groupsPostMessageParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success)
        throw new DelegationControlError("INVALID_ARGUMENT", "Invalid Group Room request");
      // This single parse also applies the origin and claim boundary, so the Host that
      // executes a post never parses it twice.
      const violation = postAttachmentBoundaryViolation(
        boundary?.origin ?? "client",
        parsed.data.attachments,
      );
      if (violation) throw new DelegationControlError("INVALID_ARGUMENT", violation.message);
      const postedAttachments = parsed.data.attachments;
      if (
        postedAttachments !== undefined &&
        postedAttachments.length > 0 &&
        boundary?.attachments
      ) {
        // Desktop claim post: swap each claim for the server's stored attachment.
        const host = boundary.attachments();
        const result = await host.postWithAttachments(
          parsed.data.roomId,
          postedAttachments,
          (attachments, onAppended) => groups.post({ ...parsed.data, attachments }, onAppended),
        );
        return rpcEnvelope(request, {
          result: jsonValueSchema.parse(result),
        });
      }
      return rpcEnvelope(request, {
        result: jsonValueSchema.parse(await groups.post(parsed.data)),
      });
    }
    if (!isGroupRoomMethod(method)) return rpcError(request, -32601, "Unknown Group Room method");
    return rpcEnvelope(request, {
      result: jsonValueSchema.parse(await handlers[method](groups, request.params ?? {})),
    });
  } catch (error) {
    if (!(error instanceof DelegationControlError)) throw error;
    return controlErrorResponse(request, error);
  }
}
