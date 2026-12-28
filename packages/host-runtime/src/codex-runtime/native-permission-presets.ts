import { HARNESS_PERMISSION_MODE_CATALOG_MAX_LENGTH } from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";

export const CODEX_WORKSPACE_PROFILE = ":workspace";
export const CODEX_READ_ONLY_PROFILE = ":read-only";
export const CODEX_DANGER_FULL_ACCESS_PROFILE = ":danger-full-access";
export const CODEX_APPROVE_FOR_ME_MODE = ":codexhost-approve-for-me";

const FULL_ACCESS_USER = ":codexhost-full-access-user";
const FULL_ACCESS_AUTO = ":codexhost-full-access-auto";

const codexApproveForMeSettings = {
  permissions: CODEX_WORKSPACE_PROFILE,
  approvalPolicy: "on-request",
  approvalsReviewer: "auto_review",
};

// Only these composite IDs require an exact profile, policy and reviewer on thread/start.
export function onRequestPermissionSettings(modeId: unknown): JsonObject | undefined {
  if (modeId === CODEX_APPROVE_FOR_ME_MODE) return codexApproveForMeSettings;
  if (modeId !== FULL_ACCESS_USER && modeId !== FULL_ACCESS_AUTO) return undefined;
  return {
    permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
    approvalPolicy: "on-request",
    approvalsReviewer: modeId === FULL_ACCESS_USER ? "user" : "auto_review",
  };
}

export const codexDangerFullAccessSettings = {
  permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
  approvalPolicy: "never",
};

export function nativePermissionSettingsForMode(
  permissionModeId: string,
  options?: { readonly allowNeverApproval?: boolean },
): JsonObject {
  const onRequest = onRequestPermissionSettings(permissionModeId);
  if (onRequest) return onRequest;
  if (permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE) {
    return options?.allowNeverApproval === false
      ? { permissions: CODEX_DANGER_FULL_ACCESS_PROFILE }
      : codexDangerFullAccessSettings;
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
 * Never fabricates `"never"` when the source Thread did not report an explicit policy.
 */
export function nativeInheritedPermissionSettings(source: JsonObject): JsonObject {
  if (nativePermissionModeId(source) === CODEX_APPROVE_FOR_ME_MODE) {
    return { ...codexApproveForMeSettings };
  }
  const profile = source.activePermissionProfile;
  const profileId =
    (record(profile) ? nonEmptyText(profile.id) : undefined) ?? profileIdFromSandbox(source);
  const approvalPolicy = explicitApprovalPolicy(source.approvalPolicy);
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

const APPROVAL_POLICY_REJECTION_PATTERN =
  /approval[_ ]?policy|allowedApprovalPolicies|policy.*never|never.*(?:not allowed|disallowed|unsupported|invalid|rejected)/iu;

export function isApprovalPolicyRejectionError(error: unknown): boolean {
  if (!record(error)) return false;
  if (error.code === -32602) return true;
  return typeof error.message === "string" && APPROVAL_POLICY_REJECTION_PATTERN.test(error.message);
}

export function canUseCodexApprovalPolicy(result: unknown, policy: string): boolean {
  if (!record(result)) return true;
  const requirements = result.requirements;
  if (requirements === null || requirements === undefined) return true;
  if (!record(requirements)) return true;
  const { allowedApprovalPolicies } = requirements;
  if (allowedApprovalPolicies == null) return true;
  return Array.isArray(allowedApprovalPolicies) && allowedApprovalPolicies.includes(policy);
}

export function downgradeCodexApprovalPolicy(result: unknown): string | undefined {
  if (canUseCodexApprovalPolicy(result, "on-request")) return "on-request";
  if (!record(result) || !record(result.requirements)) return undefined;
  const { allowedApprovalPolicies } = result.requirements;
  if (!Array.isArray(allowedApprovalPolicies)) return undefined;
  return allowedApprovalPolicies.find(
    (entry): entry is string => typeof entry === "string" && entry !== "never" && entry.length > 0,
  );
}

function shouldResetReviewer(settings: JsonObject, current: unknown): boolean {
  return (
    (settings.permissions === CODEX_WORKSPACE_PROFILE ||
      settings.permissions === CODEX_READ_ONLY_PROFILE ||
      settings.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE) &&
    settings.approvalsReviewer === undefined &&
    record(current) &&
    isAutomaticCodexReviewer(current.approvalsReviewer)
  );
}

export function needsNativePermissionRequirements(settings: JsonObject, current: unknown): boolean {
  return (
    shouldResetReviewer(settings, current) ||
    (settings.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE &&
      settings.approvalPolicy === "never") ||
    ((settings.permissions === CODEX_WORKSPACE_PROFILE ||
      settings.permissions === CODEX_READ_ONLY_PROFILE) &&
      settings.approvalPolicy === undefined &&
      record(current) &&
      current.approvalPolicy === "never")
  );
}

export function resolveNativePermissionUpdateSettings(
  settings: JsonObject,
  current: unknown,
  requirementsResult: unknown,
): { readonly settings: JsonObject; readonly autoFullAccessNever: boolean } {
  let effective: JsonObject = { ...settings };
  let autoFullAccessNever = false;
  if (shouldResetReviewer(settings, current) && reviewerAllowed(requirementsResult, "user")) {
    effective.approvalsReviewer = "user";
  }
  if (
    effective.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE &&
    effective.approvalPolicy === "never"
  ) {
    if (canUseCodexApprovalPolicy(requirementsResult, "never")) {
      autoFullAccessNever = true;
    } else {
      delete effective.approvalPolicy;
    }
  } else if (
    (effective.permissions === CODEX_WORKSPACE_PROFILE ||
      effective.permissions === CODEX_READ_ONLY_PROFILE) &&
    effective.approvalPolicy === undefined &&
    record(current) &&
    current.approvalPolicy === "never"
  ) {
    const downgraded = downgradeCodexApprovalPolicy(requirementsResult);
    if (downgraded !== undefined) {
      effective = { ...effective, approvalPolicy: downgraded };
    }
  }
  return { settings: effective, autoFullAccessNever };
}

function reviewerAllowed(result: unknown, reviewer: "user" | "auto_review"): boolean {
  if (!record(result)) return false;
  if (result.requirements === null) return true;
  if (!record(result.requirements)) return false;
  const allowed = result.requirements.allowedApprovalsReviewers;
  if (allowed == null) return true;
  if (!Array.isArray(allowed)) return false;
  return reviewer === "user" ? allowed.includes("user") : allowed.some(isAutomaticCodexReviewer);
}

/** Keep the native profile first so default selection and cross-Harness handoffs still use it. */
export function addCodexApprovalModes(
  modes: { id: string; label: string; description?: string; dangerous?: boolean }[],
  result: unknown,
): void {
  if (!canUseCodexApprovalPolicy(result, "on-request")) return;
  const workspace = modes.findIndex((mode) => mode.id === CODEX_WORKSPACE_PROFILE);
  const automatic = reviewerAllowed(result, "auto_review");
  if (workspace >= 0 && automatic && modes.length < HARNESS_PERMISSION_MODE_CATALOG_MAX_LENGTH) {
    modes.splice(workspace + 1, 0, {
      id: CODEX_APPROVE_FOR_ME_MODE,
      label: "Approve for me",
      description: "Allow workspace edits and automatically review eligible approval requests.",
    });
  }
  const full = modes.findIndex((mode) => mode.id === CODEX_DANGER_FULL_ACCESS_PROFILE);
  // The base profile is the Never segment only where Codex permits that default.
  if (full < 0 || !canUseCodexApprovalPolicy(result, "never")) return;
  const variants = [];
  if (reviewerAllowed(result, "user")) {
    variants.push({ id: FULL_ACCESS_USER, label: "Full access · Ask me", dangerous: true });
  }
  if (automatic) {
    variants.push({ id: FULL_ACCESS_AUTO, label: "Full access · AI review", dangerous: true });
  }
  modes.splice(
    full + 1,
    0,
    ...variants.slice(0, HARNESS_PERMISSION_MODE_CATALOG_MAX_LENGTH - modes.length),
  );
}

export function nativePermissionSettingsMatch(settings: JsonObject, applied: JsonObject): boolean {
  return (
    (settings.permissions === undefined ||
      (record(applied.activePermissionProfile) &&
        applied.activePermissionProfile.id === settings.permissions)) &&
    (settings.approvalPolicy === undefined || applied.approvalPolicy === settings.approvalPolicy) &&
    (settings.approvalsReviewer === undefined ||
      applied.approvalsReviewer === settings.approvalsReviewer ||
      (isAutomaticCodexReviewer(settings.approvalsReviewer) &&
        isAutomaticCodexReviewer(applied.approvalsReviewer)))
  );
}

export function nativePermissionModeId(settings: JsonObject): string | undefined {
  const profile = settings.activePermissionProfile;
  const id = record(profile) && typeof profile.id === "string" ? profile.id : undefined;
  const sandbox = settings.sandboxPolicy ?? settings.sandbox;
  if (id === CODEX_DANGER_FULL_ACCESS_PROFILE) {
    if (settings.approvalPolicy === "never") return id;
    if (settings.approvalPolicy === "on-request") {
      if (settings.approvalsReviewer === "user") return FULL_ACCESS_USER;
      if (isAutomaticCodexReviewer(settings.approvalsReviewer)) return FULL_ACCESS_AUTO;
    }
    // Preserve the risk indicator without claiming Never for a granular or unreported policy.
    return ":codexhost-full-access-custom";
  }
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
