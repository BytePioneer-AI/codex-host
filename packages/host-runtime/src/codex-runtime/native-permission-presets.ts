import type { JsonObject } from "@codexhost/protocol-core";

export const CODEX_WORKSPACE_PROFILE = ":workspace";
export const CODEX_DANGER_FULL_ACCESS_PROFILE = ":danger-full-access";
export const CODEX_APPROVE_FOR_ME_MODE = ":codexhost-approve-for-me";

export const codexFullAccessSettings = {
  permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
  approvalPolicy: "never",
};

export const codexApproveForMeSettings = {
  permissions: CODEX_WORKSPACE_PROFILE,
  approvalPolicy: "on-request",
  approvalsReviewer: "auto_review",
};

export function nativePermissionSettings(permissionModeId: string | undefined): JsonObject {
  if (permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE) return codexFullAccessSettings;
  if (permissionModeId === CODEX_APPROVE_FOR_ME_MODE) return codexApproveForMeSettings;
  return permissionModeId ? { permissions: permissionModeId } : {};
}

export function isAutomaticCodexReviewer(reviewer: unknown): boolean {
  return (
    reviewer === codexApproveForMeSettings.approvalsReviewer || reviewer === "guardian_subagent"
  );
}

function record(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  return (
    (settings.permissions === undefined ||
      (record(applied.activePermissionProfile) &&
        applied.activePermissionProfile.id === settings.permissions)) &&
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
