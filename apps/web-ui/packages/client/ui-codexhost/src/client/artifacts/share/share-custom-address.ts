/** Pure validation, normalization, and URL preview helpers for official custom-domain Artifact sharing. */
import {
  ARTIFACT_SHARE_RESERVED_SUBDOMAINS,
  normalizeArtifactShareCustomPath,
  normalizeArtifactShareSubdomain,
  slugifyArtifactSharePath,
} from "@codexhost/shared-contracts/artifacts";

export const DEFAULT_OFFICIAL_SHARE_BASE_DOMAIN = "chost.page";
export const NEW_SUBDOMAIN_OPTION_VALUE = "__new_subdomain__";

export type OfficialShareAddressMode = "random" | "custom";
export type SubdomainValidationIssue = "empty" | "reserved" | "invalid" | "already_claimed";
export type CustomPathValidationIssue = "invalid";

const RESERVED_SUBDOMAIN_SET = new Set<string>(ARTIFACT_SHARE_RESERVED_SUBDOMAINS);

export function normalizeBaseDomain(baseDomain?: string | null): string {
  const trimmed =
    baseDomain
      ?.trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/gu, "") ?? "";
  return trimmed.length > 0 ? trimmed : DEFAULT_OFFICIAL_SHARE_BASE_DOMAIN;
}

export interface SubdomainValidationResult {
  readonly normalized: string | null;
  readonly issue: SubdomainValidationIssue | null;
}

/** Validate a user-typed subdomain against DNS label, reserved list, and optional existing list. */
export function validateOfficialShareSubdomainInput(
  raw: string,
  existingSubdomains?: readonly string[],
): SubdomainValidationResult {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return { normalized: null, issue: "empty" };
  }
  const normalized = normalizeArtifactShareSubdomain(trimmed);
  if (normalized === null) {
    if (RESERVED_SUBDOMAIN_SET.has(trimmed)) {
      return { normalized: null, issue: "reserved" };
    }
    return { normalized: null, issue: "invalid" };
  }
  if (existingSubdomains !== undefined && existingSubdomains.includes(normalized)) {
    return { normalized, issue: "already_claimed" };
  }
  return { normalized, issue: null };
}

export interface CustomPathValidationResult {
  readonly normalized: string | null;
  readonly issue: CustomPathValidationIssue | null;
}

/** Validate an optional custom URL path (empty string means subdomain root `/`). */
export function validateOfficialShareCustomPathInput(raw: string): CustomPathValidationResult {
  const normalized = normalizeArtifactShareCustomPath(raw);
  if (normalized === null) {
    return { normalized: null, issue: "invalid" };
  }
  return { normalized, issue: null };
}

/** Build the full canonical origin URL for a claimed subdomain. */
export function buildOfficialSubdomainUrl(subdomain: string, baseDomain?: string | null): string {
  return `https://${subdomain}.${normalizeBaseDomain(baseDomain)}/`;
}

/** Build the full canonical share URL preview for a custom subdomain and optional normalized path. */
export function buildOfficialCustomShareUrl(
  subdomain: string,
  normalizedPath: string,
  baseDomain?: string | null,
): string {
  const domain = normalizeBaseDomain(baseDomain);
  return normalizedPath.length > 0
    ? `https://${subdomain}.${domain}/${normalizedPath}/`
    : `https://${subdomain}.${domain}/`;
}

export function suggestCustomPathFromTitle(title?: string | null): string {
  if (!title) return "";
  return slugifyArtifactSharePath(title);
}

export interface OfficialCustomAddressDraftInput {
  readonly addressMode: OfficialShareAddressMode;
  readonly claimedSubdomains: readonly string[];
  readonly maxSubdomains: number;
  readonly selectedSubdomain: string;
  readonly newSubdomainInput: string;
  readonly customPathInput: string;
  readonly baseDomain?: string | null | undefined;
}

export interface OfficialCustomAddressDraftState {
  readonly baseDomain: string;
  readonly canClaimMore: boolean;
  readonly usingNewSubdomain: boolean;
  readonly effectiveSubdomain: string | null;
  readonly subdomainIssue: SubdomainValidationIssue | null;
  readonly effectivePath: string | null;
  readonly pathIssue: CustomPathValidationIssue | null;
  readonly previewUrl: string | null;
  readonly canPublish: boolean;
  readonly publishParams: {
    readonly customSubdomain?: string | undefined;
    readonly customPath?: string | undefined;
  };
}

/** Resolve live validation, URL preview, and RPC payload for official share custom addressing. */
export function resolveOfficialCustomAddressDraft(
  input: OfficialCustomAddressDraftInput,
): OfficialCustomAddressDraftState {
  const baseDomain = normalizeBaseDomain(input.baseDomain);
  const canClaimMore = input.claimedSubdomains.length < input.maxSubdomains;
  const usingNewSubdomain =
    input.claimedSubdomains.length === 0 || input.selectedSubdomain === NEW_SUBDOMAIN_OPTION_VALUE;

  if (input.addressMode === "random") {
    return {
      baseDomain,
      canClaimMore,
      usingNewSubdomain,
      effectiveSubdomain: null,
      subdomainIssue: null,
      effectivePath: null,
      pathIssue: null,
      previewUrl: null,
      canPublish: true,
      publishParams: {},
    };
  }

  let effectiveSubdomain: string | null = null;
  let subdomainIssue: SubdomainValidationIssue | null = null;

  if (usingNewSubdomain) {
    const check = validateOfficialShareSubdomainInput(input.newSubdomainInput);
    effectiveSubdomain = check.normalized;
    subdomainIssue = check.issue;
  } else if (input.claimedSubdomains.includes(input.selectedSubdomain)) {
    effectiveSubdomain = input.selectedSubdomain;
  } else if (input.claimedSubdomains.length > 0) {
    effectiveSubdomain = input.claimedSubdomains[0]!;
  } else {
    subdomainIssue = "empty";
  }

  const pathCheck = validateOfficialShareCustomPathInput(input.customPathInput);
  const effectivePath = pathCheck.normalized;
  const pathIssue = pathCheck.issue;

  const canPublish = effectiveSubdomain !== null && effectivePath !== null;
  const previewUrl =
    effectiveSubdomain !== null
      ? buildOfficialCustomShareUrl(effectiveSubdomain, effectivePath ?? "", baseDomain)
      : null;

  return {
    baseDomain,
    canClaimMore,
    usingNewSubdomain,
    effectiveSubdomain,
    subdomainIssue,
    effectivePath,
    pathIssue,
    previewUrl,
    canPublish,
    publishParams:
      canPublish && effectiveSubdomain !== null && effectivePath !== null
        ? {
            customSubdomain: effectiveSubdomain,
            customPath: effectivePath,
          }
        : {},
  };
}
