import type { JsonObject } from "@codexhost/protocol-core";

export const CODEX_WORKSPACE_PROFILE = ":workspace";
export const CODEX_DANGER_FULL_ACCESS_PROFILE = ":danger-full-access";
export const CODEX_APPROVE_FOR_ME_MODE = ":codexhost-approve-for-me";

const codexFullAccessSettings = {
  permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
  approvalPolicy: "never",
};

export const codexApproveForMeSettings = {
  permissions: CODEX_WORKSPACE_PROFILE,
  approvalPolicy: "on-request",
  approvalsReviewer: "auto_review",
};

export function isAutomaticCodexReviewer(reviewer: unknown): boolean {
  return (
    reviewer === codexApproveForMeSettings.approvalsReviewer || reviewer === "guardian_subagent"
  );
}

function record(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type NativePermissionRequest = (method: string, params: JsonObject) => Promise<unknown>;

/** Keep the native approval policy if the server cannot confirm that it allows never. */
export async function resolveNativePermissionSettings(
  permissionModeId: string | undefined,
  request: NativePermissionRequest,
): Promise<JsonObject> {
  if (permissionModeId === CODEX_APPROVE_FOR_ME_MODE) return codexApproveForMeSettings;
  if (permissionModeId !== CODEX_DANGER_FULL_ACCESS_PROFILE) {
    return permissionModeId ? { permissions: permissionModeId } : {};
  }
  const response = await request("configRequirements/read", {}).catch(() => undefined);
  const requirements =
    record(response) && record(response.result) ? response.result.requirements : undefined;
  if (requirements === null) return codexFullAccessSettings;
  if (record(requirements)) {
    const allowed = requirements.allowedApprovalPolicies;
    if (allowed == null || (Array.isArray(allowed) && allowed.includes("never"))) {
      return codexFullAccessSettings;
    }
  }
  return { permissions: permissionModeId };
}

export async function nativeThreadStartPermissionPreset(
  params: JsonObject,
  request: NativePermissionRequest,
): Promise<JsonObject | undefined> {
  if (params.permissions === CODEX_APPROVE_FOR_ME_MODE) return codexApproveForMeSettings;
  if (
    params.permissions !== CODEX_DANGER_FULL_ACCESS_PROFILE ||
    params.approvalPolicy !== undefined ||
    (record(params.config) && Object.hasOwn(params.config, "approval_policy"))
  )
    return undefined;
  const settings = await resolveNativePermissionSettings(CODEX_DANGER_FULL_ACCESS_PROFILE, request);
  return settings.approvalPolicy === "never" ? settings : undefined;
}

export function canSelectCodexApproveForMe(result: unknown): boolean {
  if (!record(result)) return false;
  const requirements = result.requirements;
  if (requirements === null) return true;
  if (!record(requirements)) return false;
  const { allowedApprovalPolicies, allowedApprovalsReviewers } = requirements;
  return (
    (allowedApprovalPolicies == null ||
      (Array.isArray(allowedApprovalPolicies) && allowedApprovalPolicies.includes("on-request"))) &&
    (allowedApprovalsReviewers == null ||
      (Array.isArray(allowedApprovalsReviewers) &&
        allowedApprovalsReviewers.some(isAutomaticCodexReviewer)))
  );
}

export function nativePermissionSettingsMatch(settings: JsonObject, applied: JsonObject): boolean {
  const profile = applied.activePermissionProfile;
  const sandbox = applied.sandboxPolicy ?? applied.sandbox;
  const legacyFullAccess =
    settings.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE &&
    profile == null &&
    record(sandbox) &&
    sandbox.type === "dangerFullAccess";
  return (
    (settings.permissions === undefined ||
      (record(profile) && profile.id === settings.permissions) ||
      legacyFullAccess) &&
    (settings.approvalPolicy === undefined || applied.approvalPolicy === settings.approvalPolicy) &&
    (settings.approvalsReviewer === undefined ||
      applied.approvalsReviewer === settings.approvalsReviewer)
  );
}

export function nativePermissionModeId(settings: JsonObject): string | undefined {
  const profile = settings.activePermissionProfile;
  const id = record(profile) && typeof profile.id === "string" ? profile.id : undefined;
  const sandbox = settings.sandboxPolicy ?? settings.sandbox;
  const workspace =
    id === CODEX_WORKSPACE_PROFILE ||
    (id === undefined && record(sandbox) && sandbox.type === "workspaceWrite");
  if (
    workspace &&
    settings.approvalPolicy === codexApproveForMeSettings.approvalPolicy &&
    isAutomaticCodexReviewer(settings.approvalsReviewer)
  )
    return CODEX_APPROVE_FOR_ME_MODE;
  return id;
}
