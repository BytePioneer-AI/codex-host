/** Shared-service (`externalOnly`) Desktop RPC allowlist and worktree method guard. */
import {
  ANNUAL_REPORT_METHOD,
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
  EXTENSION_AUTO_STAR_GET_METHOD,
  EXTENSION_AUTO_STAR_SET_METHOD,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
  IDLE_RELEASE_SETTINGS_METHOD,
  LOADED_SESSIONS_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  SESSIONS_RECYCLE_METHOD,
  USAGE_STATISTICS_METHOD,
  WORKTREE_CREATE_METHOD,
  WORKTREE_INSPECT_METHOD,
  isHostExtensionManagementMethod,
  isNetworkProxyMethod,
  isStorageRpcMethod,
  isWorkspaceFilesRpcMethod,
} from "@codexhost/shared-contracts";
import { isGroupMethod } from "./group-room-requests.js";
import { isModelPriceOverridesMethod } from "./model-price-overrides-file.js";
import { isRoleMethod } from "./roles-host.js";
import { isScheduleMethod } from "./schedule-requests.js";
import { isArtifactsMethod } from "./artifacts/requests.js";
import { isUiCardsMethod } from "./ui-cards-requests.js";

/** True for single-chat worktree RPC methods routed to `handleClientRequest`. */
export function isWorktreeDesktopMethod(method: string): boolean {
  return method === WORKTREE_INSPECT_METHOD || method === WORKTREE_CREATE_METHOD;
}

/** True when a Desktop RPC method is served by an `externalOnly` shared Thread host. */
export function isExternalOnlyDesktopMethod(method: string): boolean {
  return (
    method.startsWith("thread/") ||
    method.startsWith("turn/") ||
    method.startsWith("codexhost/thread/") ||
    method.startsWith("codexhost/harness/") ||
    method === RELATED_THREADS_HOST_READ_METHOD ||
    method === LOADED_SESSIONS_METHOD ||
    method === PROJECTLESS_WORKSPACE_GET_METHOD ||
    method === PROJECTLESS_WORKSPACE_SET_METHOD ||
    method === SESSIONS_RECYCLE_METHOD ||
    method === IDLE_RELEASE_SETTINGS_METHOD ||
    method === USAGE_STATISTICS_METHOD ||
    method === ANNUAL_REPORT_METHOD ||
    method === ANNUAL_REPORT_PROMPT_GET_METHOD ||
    method === ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD ||
    // Settings requests from Web clients; the shared service owns these handlers too.
    method.startsWith("codexhost/codex/") ||
    method.startsWith("codexhost/account/") ||
    method.startsWith("codexhost/update/") ||
    method === GITHUB_STAR_STATUS_METHOD ||
    method === GITHUB_STAR_ADD_METHOD ||
    method === GITHUB_STAR_PROMPT_GET_METHOD ||
    method === GITHUB_STAR_PROMPT_ACTION_METHOD ||
    method === EXTENSION_AUTO_STAR_GET_METHOD ||
    method === EXTENSION_AUTO_STAR_SET_METHOD ||
    method === EXTENSION_STAR_BACKFILL_GET_METHOD ||
    method === EXTENSION_STAR_BACKFILL_SET_METHOD ||
    method === RELEASE_ANNOUNCEMENT_GET_METHOD ||
    method === RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD ||
    isWorktreeDesktopMethod(method) ||
    isModelPriceOverridesMethod(method) ||
    isRoleMethod(method) ||
    isGroupMethod(method) ||
    isScheduleMethod(method) ||
    isUiCardsMethod(method) ||
    isArtifactsMethod(method) ||
    isHostExtensionManagementMethod(method) ||
    isStorageRpcMethod(method) ||
    isNetworkProxyMethod(method) ||
    isWorkspaceFilesRpcMethod(method)
  );
}
