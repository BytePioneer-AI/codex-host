import type { JsonObject } from "@codexhost/protocol-core";

export const CODEX_WORKSPACE_PROFILE = ":workspace";
export const CODEX_READ_ONLY_PROFILE = ":read-only";
export const CODEX_DANGER_FULL_ACCESS_PROFILE = ":danger-full-access";
export const CODEX_APPROVE_FOR_ME_MODE = ":codexhost-approve-for-me";

export const codexApproveForMeSettings = {
  permissions: CODEX_WORKSPACE_PROFILE,
  approvalPolicy: "on-request",
  approvalsReviewer: "auto_review",
};

export const codexDangerFullAccessSettings = {
  permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
  approvalPolicy: "never",
};

export function nativePermissionSettingsForMode(permissionModeId: string): JsonObject {
  if (permissionModeId === CODEX_APPROVE_FOR_ME_MODE) return codexApproveForMeSettings;
  if (permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE) {
    return codexDangerFullAccessSettings;
  }
  return { permissions: permissionModeId };
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function explicitApprovalPolicy(value: unknown): string | JsonObject | undefined {
  const text = nonEmptyText(value);
  if (text !== undefined) return text;
  if (record(value) && Object.keys(value).length > 0) return structuredClone(value);
  return undefined;
}

function profileIdFromSandbox(settings: JsonObject): string | undefined {
  const sandbox = settings.sandboxPolicy ?? settings.sandbox;
  if (!record(sandbox) || typeof sandbox.type !== "string") return undefined;
  if (sandbox.type === "dangerFullAccess") return CODEX_DANGER_FULL_ACCESS_PROFILE;
  if (sandbox.type === "readOnly") return CODEX_READ_ONLY_PROFILE;
  if (sandbox.type === "workspaceWrite") return CODEX_WORKSPACE_PROFILE;
  return undefined;
}

export function hasCompleteNativePermissionSettings(source: JsonObject): boolean {
  const profile = source.activePermissionProfile;
  const hasProfile =
    (record(profile) && nonEmptyText(profile.id) !== undefined) ||
    profileIdFromSandbox(source) !== undefined;
  return hasProfile && explicitApprovalPolicy(source.approvalPolicy) !== undefined;
}

/**
 * Extracts official Codex permission & approval settings from a resumed/read source
 * Thread so a Codex -> Codex handoff preserves the source Thread's access policy.
 */
export function nativeInheritedPermissionSettings(source: JsonObject): JsonObject {
  if (nativePermissionModeId(source) === CODEX_APPROVE_FOR_ME_MODE) {
    return { ...codexApproveForMeSettings };
  }
  const profile = source.activePermissionProfile;
  const profileId =
    (record(profile) ? nonEmptyText(profile.id) : undefined) ?? profileIdFromSandbox(source);
  const approvalPolicy =
    explicitApprovalPolicy(source.approvalPolicy) ??
    (profileId === CODEX_DANGER_FULL_ACCESS_PROFILE ? "never" : undefined);
  const approvalsReviewer = nonEmptyText(source.approvalsReviewer);
  return {
    ...(profileId ? { permissions: profileId } : {}),
    ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
    ...(approvalsReviewer ? { approvalsReviewer } : {}),
  };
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
