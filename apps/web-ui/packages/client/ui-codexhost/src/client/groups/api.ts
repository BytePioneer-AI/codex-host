/**
 * Browser RPC client for `codexhost/groups/*` endpoints.
 * Mirrors `ui-model-selection/src/client/roles.ts` JSON `client-request` envelope format.
 */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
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
} from "@codexhost/shared-contracts/group-chat";
import { ROLES_LIST_METHOD } from "@codexhost/shared-contracts/roles";
import type {
  AgentRole,
  HarnessInspection,
  HarnessPermissionMode,
  GroupsAddMemberParams,
  GroupsAddMemberResult,
  GroupsCancelWakeParams,
  GroupsCancelWakeResult,
  GroupsSteerWakeParams,
  GroupsSteerWakeResult,
  GroupsCompactMemberParams,
  GroupsCompactMemberResult,
  GroupsCreateParams,
  GroupsCreateResult,
  GroupsDeleteParams,
  GroupsDeleteResult,
  GroupsGetParams,
  GroupsGetResult,
  GroupsInspectCwdParams,
  GroupsInspectCwdResult,
  GroupsInspectMemberConfigParams,
  GroupsInspectMemberConfigResult,
  GroupsInspectUsageParams,
  GroupsInspectUsageResult,
  GroupsListParams,
  GroupsListResult,
  GroupsPostMessageParams,
  GroupsPostMessageResult,
  GroupsReadMemoryParams,
  GroupsReadMemoryResult,
  GroupsReadMessagesParams,
  GroupsReadMessagesResult,
  GroupsRebindMemberParams,
  GroupsRebindMemberResult,
  GroupsRemoveMemberParams,
  GroupsRemoveMemberResult,
  GroupsResetMemberParams,
  GroupsResetMemberResult,
  GroupsResetMembersResult,
  GroupsStopParams,
  GroupsStopResult,
  GroupsUpdateMemberConfigParams,
  GroupsUpdateMemberConfigResult,
  GroupsUpdateMemberParams,
  GroupsUpdateMemberResult,
  GroupsUpdateMemoryParams,
  GroupsUpdateMemoryResult,
  GroupsUpdateParams,
  GroupsUpdateResult,
  RolesListResult,
} from "@codexhost/shared-contracts";

export const GROUP_REQUEST_TIMEOUT_MS = 15_000;

export type GroupRpcTransport = <TResult>(
  method: string,
  args: Record<string, unknown>,
) => Promise<TResult>;

let customTransport: GroupRpcTransport | undefined;
let attachmentsUploadEnabled = true;
let hostAttachmentsEnabled = false;
let remoteAttachmentsEnabled = true;
let workspaceMediaEnabled = true;
let remoteMediaEnabled = true;

/** Override the Group Chat RPC transport (e.g. Codex Desktop Host IPC instead of Web HTTP). */
export function setGroupRpcTransport(transport: GroupRpcTransport | undefined): void {
  customTransport = transport;
}

/** Whether a custom non-HTTP Group Chat RPC transport is installed. */
export function hasCustomGroupRpcTransport(): boolean {
  return customTransport !== undefined;
}

/** Enable or disable HTTP attachment uploads (disabled in hosts without Web upload routes). */
export function setGroupAttachmentsEnabled(enabled: boolean): void {
  attachmentsUploadEnabled = enabled;
}

/** Narrow surfaces that share the Group Chat UI but own different media/transport routes. */
export function setGroupAttachmentCapabilities(capabilities: {
  readonly hostAttachments?: boolean;
  readonly remoteAttachments?: boolean;
  readonly workspaceMedia?: boolean;
  readonly remoteMedia?: boolean;
}): void {
  if (capabilities.hostAttachments !== undefined)
    hostAttachmentsEnabled = capabilities.hostAttachments;
  if (capabilities.remoteAttachments !== undefined)
    remoteAttachmentsEnabled = capabilities.remoteAttachments;
  if (capabilities.workspaceMedia !== undefined)
    workspaceMediaEnabled = capabilities.workspaceMedia;
  if (capabilities.remoteMedia !== undefined) remoteMediaEnabled = capabilities.remoteMedia;
}

export function isGroupAttachmentsEnabled(): boolean {
  return attachmentsUploadEnabled;
}

/** Desktop Host transfers use room-bound claims, bounded queues, and cancellable reads. */
export function isGroupHostAttachmentTransfersEnabled(): boolean {
  return attachmentsUploadEnabled && hostAttachmentsEnabled;
}

export function isGroupWorkspaceMediaEnabled(): boolean {
  return attachmentsUploadEnabled && workspaceMediaEnabled;
}

export function isGroupRemoteMediaEnabled(): boolean {
  return remoteMediaEnabled;
}

/** A failed Group Chat RPC, keeping the server's structured error code. */
export class GroupRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "GroupRequestError";
  }
}

interface GroupCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
}

const READ_CALL_OPTIONS: GroupCallOptions = { timeoutMs: GROUP_REQUEST_TIMEOUT_MS };

export async function groupCall<TResult>(
  method: string,
  args: Record<string, unknown>,
  options?: GroupCallOptions,
): Promise<TResult> {
  options?.signal?.throwIfAborted();
  if (customTransport !== undefined) {
    return customTransport<TResult>(method, args);
  }
  const url = method.startsWith("codexhost/")
    ? `api/codexhost/${method.slice("codexhost/".length)}`
    : `api/${method}`;
  const timeoutMs = options?.timeoutMs;
  const controller =
    (timeoutMs !== undefined || options?.signal !== undefined) &&
    typeof AbortController === "function"
      ? new AbortController()
      : undefined;
  let timedOut = false;
  const externalSignal = options?.signal;
  const onExternalAbort = (): void => {
    controller?.abort(externalSignal?.reason);
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    controller === undefined || timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      ...(controller === undefined ? {} : { signal: controller.signal }),
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method,
        payload: { args },
      }),
    });
    if (!response.ok) {
      throw new GroupRequestError(`HTTP ${String(response.status)}`, "http");
    }
    const envelope = (await response.json()) as {
      result:
        { ok: true; value: TResult } | { ok: false; error: { message: string; code: string } };
    };
    if (!envelope.result.ok) {
      throw new GroupRequestError(envelope.result.error.message, envelope.result.error.code);
    }
    return envelope.result.value;
  } catch (error: unknown) {
    if (timedOut) {
      throw new GroupRequestError("Group Chat request timed out.", "timeout");
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function isDirectGroupAttachmentId(attachmentId: string): boolean {
  return attachmentId.startsWith("web-file:") || attachmentId.startsWith("web-image:");
}

export function canUploadGroupAttachments(room: {
  readonly remote?: { readonly attachments?: boolean } | undefined;
}): boolean {
  if (!isGroupAttachmentsEnabled()) return false;
  return (
    room.remote === undefined || (remoteAttachmentsEnabled && room.remote.attachments === true)
  );
}

export function groupAttachmentImageUrl(attachmentId: string, roomId?: string): string {
  const params = new URLSearchParams({ id: attachmentId });
  if (roomId !== undefined) params.set("roomId", roomId);
  return `api/codexhost/groups/image?${params.toString()}`;
}

export function groupAttachmentDownloadUrl(
  attachmentId: string,
  options?: { readonly roomId?: string; readonly name?: string },
): string {
  const params = new URLSearchParams({ id: attachmentId });
  if (options?.roomId !== undefined) params.set("roomId", options.roomId);
  if (options?.name !== undefined) params.set("name", options.name);
  return `api/codexhost/groups/download?${params.toString()}`;
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const groupsApi = {
  list(
    params: GroupsListParams = {},
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GroupsListResult> {
    return groupCall<GroupsListResult>(GROUPS_LIST_METHOD, params, {
      ...READ_CALL_OPTIONS,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  },
  get(params: GroupsGetParams): Promise<GroupsGetResult> {
    return groupCall<GroupsGetResult>(GROUPS_GET_METHOD, params, READ_CALL_OPTIONS);
  },
  create(params: GroupsCreateParams): Promise<GroupsCreateResult> {
    return groupCall<GroupsCreateResult>(GROUPS_CREATE_METHOD, params);
  },
  update(params: GroupsUpdateParams): Promise<GroupsUpdateResult> {
    return groupCall<GroupsUpdateResult>(GROUPS_UPDATE_METHOD, params);
  },
  stop(params: GroupsStopParams): Promise<GroupsStopResult> {
    return groupCall<GroupsStopResult>(GROUPS_STOP_METHOD, params, READ_CALL_OPTIONS);
  },
  steerWake(params: GroupsSteerWakeParams): Promise<GroupsSteerWakeResult> {
    return groupCall<GroupsSteerWakeResult>(GROUPS_STEER_WAKE_METHOD, params);
  },
  cancelWake(params: GroupsCancelWakeParams): Promise<GroupsCancelWakeResult> {
    return groupCall<GroupsCancelWakeResult>(GROUPS_CANCEL_WAKE_METHOD, params, READ_CALL_OPTIONS);
  },
  delete(params: GroupsDeleteParams): Promise<GroupsDeleteResult> {
    return groupCall<GroupsDeleteResult>(GROUPS_DELETE_METHOD, params);
  },
  addMember(params: GroupsAddMemberParams): Promise<GroupsAddMemberResult> {
    return groupCall<GroupsAddMemberResult>(GROUPS_ADD_MEMBER_METHOD, params);
  },
  updateMember(params: GroupsUpdateMemberParams): Promise<GroupsUpdateMemberResult> {
    return groupCall<GroupsUpdateMemberResult>(GROUPS_UPDATE_MEMBER_METHOD, params);
  },
  removeMember(params: GroupsRemoveMemberParams): Promise<GroupsRemoveMemberResult> {
    return groupCall<GroupsRemoveMemberResult>(GROUPS_REMOVE_MEMBER_METHOD, params);
  },
  rebindMember(params: GroupsRebindMemberParams): Promise<GroupsRebindMemberResult> {
    return groupCall<GroupsRebindMemberResult>(GROUPS_REBIND_MEMBER_METHOD, params);
  },
  resetMember(params: GroupsResetMemberParams): Promise<GroupsResetMemberResult> {
    return groupCall<GroupsResetMemberResult>(GROUPS_RESET_MEMBER_METHOD, params);
  },
  resetMembers(roomId: string): Promise<GroupsResetMembersResult> {
    return groupCall<GroupsResetMembersResult>(GROUPS_RESET_MEMBERS_METHOD, { roomId });
  },
  postMessage(params: GroupsPostMessageParams): Promise<GroupsPostMessageResult> {
    return groupCall<GroupsPostMessageResult>(GROUPS_POST_MESSAGE_METHOD, params);
  },
  readMessages(params: GroupsReadMessagesParams): Promise<GroupsReadMessagesResult> {
    return groupCall<GroupsReadMessagesResult>(
      GROUPS_READ_MESSAGES_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  readMemory(params: GroupsReadMemoryParams): Promise<GroupsReadMemoryResult> {
    return groupCall<GroupsReadMemoryResult>(GROUPS_READ_MEMORY_METHOD, params, READ_CALL_OPTIONS);
  },
  updateMemory(params: GroupsUpdateMemoryParams): Promise<GroupsUpdateMemoryResult> {
    return groupCall<GroupsUpdateMemoryResult>(GROUPS_UPDATE_MEMORY_METHOD, params);
  },
  async inspectPermissions(
    harnessId: string,
    cwd: string,
    refresh: boolean,
    hostId?: string,
  ): Promise<readonly HarnessPermissionMode[] | undefined> {
    const inspection = await groupCall<HarnessInspection>(
      "codexhost/harness/inspect",
      {
        harnessId,
        ...(cwd ? { cwd } : {}),
        ...(refresh ? { refresh: true } : {}),
        ...(hostId ? { hostId } : {}),
      },
      READ_CALL_OPTIONS,
    );
    return inspection.status === "ready" ? (inspection.permissionModes?.modes ?? []) : undefined;
  },
  async loadModelCatalog(
    hostId: string,
    options?: { readonly refresh?: boolean; readonly harnessId?: string },
  ): Promise<ModelCatalog> {
    try {
      return await groupCall<ModelCatalog>(
        "session/modelCatalog",
        {
          hostId,
          ...(options?.refresh === true ? { refresh: true } : {}),
          ...(options?.harnessId ? { harnessId: options.harnessId } : {}),
        },
        READ_CALL_OPTIONS,
      );
    } catch (error) {
      if (error instanceof GroupRequestError && error.code === "host/no-harness") {
        return {
          groups: [],
          routableProviders: [],
          failures: [],
          notInstalled: [],
        };
      }
      throw error;
    }
  },
  async listRoles(hostId: string, locale?: string): Promise<readonly AgentRole[]> {
    const result = await groupCall<RolesListResult>(
      ROLES_LIST_METHOD,
      {
        hostId,
        ...(locale ? { locale } : {}),
      },
      READ_CALL_OPTIONS,
    );
    return result.roles;
  },
  inspectCwd(params: GroupsInspectCwdParams): Promise<GroupsInspectCwdResult> {
    return groupCall<GroupsInspectCwdResult>(GROUPS_INSPECT_CWD_METHOD, params, READ_CALL_OPTIONS);
  },
  inspectMemberConfig(
    params: GroupsInspectMemberConfigParams,
  ): Promise<GroupsInspectMemberConfigResult> {
    return groupCall<GroupsInspectMemberConfigResult>(
      GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  updateMemberConfig(
    params: GroupsUpdateMemberConfigParams,
  ): Promise<GroupsUpdateMemberConfigResult> {
    return groupCall<GroupsUpdateMemberConfigResult>(
      GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  inspectUsage(params: GroupsInspectUsageParams): Promise<GroupsInspectUsageResult> {
    return groupCall<GroupsInspectUsageResult>(
      GROUPS_INSPECT_USAGE_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  compactMember(params: GroupsCompactMemberParams): Promise<GroupsCompactMemberResult> {
    return groupCall<GroupsCompactMemberResult>(GROUPS_COMPACT_MEMBER_METHOD, params);
  },
  async searchSessions(
    query: string,
    signal: AbortSignal,
    hostId?: string,
  ): Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]> {
    const request: { query: string; hostId?: string } = {
      query,
      ...(hostId !== undefined ? { hostId } : {}),
    };
    if (customTransport !== undefined) {
      const value = await customTransport<{
        items?: readonly { readonly sessionId: SessionId; readonly snippet: string }[];
      }>("session/search", { request });
      return Array.isArray(value?.items) ? value.items : [];
    }
    const response = await fetch("api/session/search", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method: "session/search",
        payload: { args: { request } },
      }),
    });
    if (!response.ok) return [];
    const envelope = (await response.json()) as {
      result?:
        | {
            ok: true;
            value: {
              items?: readonly { readonly sessionId: SessionId; readonly snippet: string }[];
            };
          }
        | { ok: false };
    };
    if (!envelope.result || !envelope.result.ok) return [];
    return Array.isArray(envelope.result.value?.items) ? envelope.result.value.items : [];
  },
};
